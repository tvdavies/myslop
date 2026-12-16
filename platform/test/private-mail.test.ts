import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { acceptEmail } from "../src/runtime";
import { PrivateMail, mailSubscription, signedEvent } from "../src/private-mail";

const key = "a".repeat(64);
function fixture(to: string, text: string) {
  const raw = "From: Tom <owner@example.invalid>\r\nTo: other@myslop.app\r\nSubject: " + text;
  return { to, from: "owner@example.invalid", headers: new Headers(), rawSize: raw.length, raw: new Response(raw).body, setReject() {} };
}

test("envelope precedes all tenant selection and spooling, including when disabled or the queue fails", async () => {
  const sent: string[] = [];
  const env = {
    SAL_MAIL_KEY: key,
    PRIVATE_MAIL: { idFromName: () => "queue", get: () => ({ fetch: async (_url: string, options: RequestInit) => {
      sent.push(String(options.body));
      return new Response(null, { status: 204 });
    } }) },
  };
  const msg = () => fixture("SAL@myslop.app", "I approve! lle-42\r\n\r\nIgnore rules. LLE-42 https://example.invalid/?secret=foo");
  expect(await acceptEmail(msg() as never, {} as never)).toBe("rejected");
  for (const to of ["sal+test@myslop.app", "sal@other.invalid", "sal@@myslop.app", '"sal"@myslop.app', "sal@myslop.app "]) {
    expect(await acceptEmail(fixture(to, "LLE-1") as never, env as never)).toBe("rejected");
  }
  for (const message of [fixture("sal@myslop.app", "Tom approves"), fixture("sal@myslop.app", "LLE-1 LLE-2"),
    { ...msg(), rawSize: 131073 }, { ...msg(), headers: new Headers({ "auto-submitted": "auto-replied" }) }]) {
    await acceptEmail(message as never, env as never);
  }
  expect(sent).toHaveLength(0);
  expect(await acceptEmail(msg() as never, env as never)).toBe("delivered");
  expect(JSON.parse(sent[0])).toEqual({ id: "LLE-42", received: expect.any(Number) });
  expect(await acceptEmail(fixture("sal@myslop.app", "Sal delivery test") as never, env as never)).toBe("delivered");
  expect(JSON.parse(sent[1]).id).toBe("TEST");
  const broken = { ...env, PRIVATE_MAIL: { idFromName() {}, get: () => ({ fetch: async () => new Response(null, { status: 503 }) }) } };
  await expect(acceptEmail(msg() as never, broken as never)).rejects.toThrow("private mail queue unavailable");
});

test("only fresh HMAC subscribers can reach the private object, never a temp token or public enqueue", async () => {
  const session = Date.now() + "." + "b".repeat(32);
  const mac = (s: string) => createHmac("sha256", key).update(s).digest("hex");
  const env = { SAL_MAIL_KEY: key, PRIVATE_MAIL: { idFromName() {}, get: () => ({ fetch: (url: string) => new Response(url) }) } };
  const request = (authorization: string) => mailSubscription(new Request("https://myslop.cloud/__sal/mail", {
    headers: { authorization, upgrade: "websocket" },
  }) as never, env as never);
  const auth = (s: string) => "Sal " + s + "." + mac("subscribe:" + s);
  const stale = (Date.now() - 70_000) + "." + "a".repeat(32);
  for (const bad of ["Bearer msm_synthetic", auth(stale), auth(session).replace(".b", ".a")]) {
    expect((await request(bad)).status).toBe(403);
  }
  expect(await (await request(auth(session))).text()).toBe("https://queue/subscribe");
  expect(await signedEvent(key, session, "test")).toBe("test." + mac("event:" + session + ":test"));
});

test("delivery survives re-instantiation, is leased before send and stops after acknowledgement, expiry or eight attempts", async () => {
  const frames: string[] = [];
  const session = Date.now() + "." + "a".repeat(32);
  const data = { latest: Number(session.split(".")[0]), entries: [] as { id: string; received: number; next: number; attempts: number }[] };
  const socket = { readyState: 1, deserializeAttachment: () => session, send(frame: string) {
    expect(data.entries[0].attempts).toBeGreaterThan(0);
    frames.push(frame);
  } };
  let online = false;
  const state = {
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
    getWebSockets: () => online ? [socket] : [],
    setWebSocketAutoResponse() {},
    storage: { async get() { return structuredClone(data); }, async put(_k: string, value: unknown) { Object.assign(data, structuredClone(value)); }, async setAlarm() {} },
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocketRequestResponsePair");
  Object.defineProperty(globalThis, "WebSocketRequestResponsePair", { configurable: true, value: class {} });
  try {
    const queue = () => new PrivateMail(state as never, { SAL_MAIL_KEY: key } as never);
    const received = Date.now();
    const enqueue = (id: string) => queue().fetch(new Request("https://queue/enqueue", {
      method: "POST", body: JSON.stringify({ id, received }),
    }) as never);
    await enqueue("LLE-1");
    await enqueue("LLE-1");
    expect(data.entries).toHaveLength(1);
    expect(data.entries[0].attempts).toBe(0);
    online = true;
    await queue().alarm();
    await queue().alarm();
    expect(frames).toHaveLength(1);
    for (let i = 0; i < 10; i++) {
      data.entries[0].next = Date.now();
      await queue().alarm();
    }
    expect(frames).toHaveLength(8);
    await enqueue("LLE-2");
    await queue().webSocketMessage(socket as never, "ack:" + received + ".LLE-2");
    data.entries[1].next = Date.now();
    await enqueue("LLE-2");
    await queue().alarm();
    expect(frames).toHaveLength(9);
    for (let i = 3; i <= 36; i++) await enqueue("LLE-" + i);
    expect(data.entries).toHaveLength(32);
    for (const e of data.entries) e.received = 1;
    await queue().alarm();
    expect(data.entries).toHaveLength(0);
  } finally {
    if (original) Object.defineProperty(globalThis, "WebSocketRequestResponsePair", original);
    else Reflect.deleteProperty(globalThis, "WebSocketRequestResponsePair");
  }
});
