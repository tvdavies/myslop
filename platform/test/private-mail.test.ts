import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Archive } from "../src/archive";
import { createHmac } from "node:crypto";
import { acceptEmail } from "../src/runtime";
import { PrivateMail, mailSubscription, signedEvent } from "../src/private-mail";

function sqlite() {
  const db = new Database(":memory:");
  return {
    transactionSync: (fn: () => void) => db.transaction(fn)(),
    sql: { exec(query: string, ...args: any[]) {
      const stmt = db.query(query);
      if (query.startsWith("SELECT")) return { one: () => stmt.get(...args), toArray: () => stmt.all(...args) };
      return { rowsWritten: stmt.run(...args.map(a => a instanceof ArrayBuffer ? new Uint8Array(a) : a)).changes };
    } },
  };
}

test("acknowledgement never removes mail, retries never extend it, and expired bytes disappear", async () => {
  const storage = sqlite();
  const archive = new Archive(storage as never);
  const bytes = new Uint8Array(1024 * 1024 + 2);
  bytes.set([255, 0, 249], bytes.length - 3);
  const now = Date.now();
  archive.save(now, bytes.buffer);
  archive.save(now, bytes.buffer);
  const first = archive.pending()!;
  const token = now + "." + first.id;
  archive.retry(first.id, now + 60000);
  expect(archive.ack("ack:" + token)).toBe(true);
  expect(archive.pending()?.id).not.toBe(first.id);
  const end = now + 7 * 86400_000;
  expect(await archive.read("raw:" + token, end - 1).arrayBuffer()).toEqual(bytes.buffer);
  expect(await archive.read("list:0", end - 1).json()).toHaveLength(2);
  expect(archive.read("raw:" + token, end).status).toBe(404);
  expect(await archive.read("list:0", end).json()).toHaveLength(0);
  archive.clean(end);
  expect(archive.pending()).toBeUndefined();
  expect(storage.sql.exec("SELECT * FROM parts").toArray!()).toEqual([]);
});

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
      sent.push(await new Response(options.body).text());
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
  expect(sent).toHaveLength(4);
  expect(await acceptEmail(msg() as never, env as never)).toBe("delivered");
  expect(sent[4]).toEqual(await new Response(msg().raw).text());
  expect(await acceptEmail(fixture("sal@myslop.app", "Sal delivery test") as never, env as never)).toBe("delivered");
  expect(sent[5]).toContain("Sal delivery test");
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
  const read = (command: string) => mailSubscription(new Request("https://myslop.cloud/__sal/mail", {
    headers: { authorization: "Sal " + session + "." + mac("read:list:0:" + session), "X-Sal-Read": command },
  }) as never, env as never);
  expect(await (await read("list:0")).text()).toBe("https://queue/read");
  expect((await read("list:1")).status).toBe(403);
});

test("delivery survives re-instantiation, is leased before send and stops after acknowledgement, expiry or eight attempts", async () => {
  const frames: string[] = [];
  const session = Date.now() + "." + "a".repeat(32);
  const data = { latest: Number(session.split(".")[0]), entries: [] as { id: string; received: number; next: number; attempts: number }[] };
  const socket = { readyState: 1, deserializeAttachment: () => session, send(frame: string) {
    if (data.entries.length) expect(data.entries[0].attempts).toBeGreaterThan(0);
    frames.push(frame);
  } };
  let online = false;
  const state = {
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
    getWebSockets: () => online ? [socket] : [],
    setWebSocketAutoResponse() {},
    storage: { ...sqlite(), async get() { return structuredClone(data); }, async put(_k: string, value: unknown) { Object.assign(data, structuredClone(value)); },
      wake: 0, async getAlarm() { return this.wake || null; }, async setAlarm(t: number) { this.wake = t; } },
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

    const raw = "Subject: No issue key\r\n\r\nPrivate text";
    const receive = (at: number) => queue().fetch(new Request("https://queue/receive", {
      method: "POST", headers: { received: String(at) }, body: raw,
    }) as never);
    expect((await receive(received - 7 * 86400_000)).status).toBe(400);
    expect((await receive(received)).status).toBe(204);
    const frame = frames.at(-1)!;
    const token = frame.slice(0, -65);
    expect(token).toMatch(/^\d{13}\.[a-f0-9]{32}$/);
    expect(frame).toBe(await signedEvent(key, session, token));
    await queue().webSocketMessage(socket as never, "ack:" + token);
    expect(state.storage.wake).toBe(received + 7 * 86400_000);
    const response = await queue().fetch(new Request("https://queue/read", { headers: { read: "raw:" + token } }) as never);
    expect(await response.text()).toBe(raw);
    expect(response.headers.get("cache-control")).toContain("no-store");
  } finally {
    if (original) Object.defineProperty(globalThis, "WebSocketRequestResponsePair", original);
    else Reflect.deleteProperty(globalThis, "WebSocketRequestResponsePair");
  }
});
