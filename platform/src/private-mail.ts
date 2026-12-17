import { Archive } from "./archive";
import type { Env } from "./types";

const DAY = 86_400_000;
const LIMIT = 32;
const MAX_ATTEMPTS = 8;
const POINTER = /^(LLE-[1-9]\d{0,6}|TEST)$/;
const encoder = new TextEncoder();

// Match the disposable app's actual grammar. No address rewriting, aliases or MIME To routing.
export function temporaryRecipient(to: string) {
  return /^[a-z0-9][a-z0-9._-]{0,63}@myslop\.app$/i.test(to) && to.toLowerCase() !== "sal@myslop.app";
}

function configured(env: Env) {
  return !!env.PRIVATE_MAIL && /^[a-f0-9]{64}$/.test(env.SAL_MAIL_KEY ?? "");
}

function queue(env: Env) {
  const binding = env.PRIVATE_MAIL!;
  return binding.get(binding.idFromName("sal-v1"));
}

export async function routePrivateMail(message: ForwardableEmailMessage, env: Env): Promise<"delivered" | "rejected"> {
  const received = Date.now();
  if (message.to.toLowerCase() !== "sal@myslop.app" || !configured(env)) {
    message.setReject("mailbox unavailable");
    return "rejected";
  }
  // Store the original bytes before any parsing, including automated and malformed mail.
  const response = await queue(env).fetch("https://queue/receive", {
    method: "POST", headers: { received: String(received) }, body: message.raw,
  });
  if (!response.ok) throw new Error("private mail queue unavailable");
  return "delivered";
}

async function signingKey(secret: string) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function mailSubscription(req: Request, env: Env): Promise<Response> {
  const deny = () => new Response(null, { status: 403 });
  if (req.method !== "GET" || !configured(env)) return deny();
  const read = req.headers.get("X-Sal-Read");
  if (read === null && req.headers.get("Upgrade")?.toLowerCase() !== "websocket") return deny();
  if (read !== null && !/^(list:\d{1,16}|raw:\d{13}\.[a-f0-9]{32})$/.test(read)) return deny();
  const match = /^Sal ((\d{13})\.[0-9a-f]{32})\.([0-9a-f]{64})$/.exec(req.headers.get("Authorization") ?? "");
  if (!match || Math.abs(Date.now() - Number(match[2])) > 60_000) return deny();
  const sig = Uint8Array.from(match[3].match(/../g)!, pair => parseInt(pair, 16));
  const purpose = read === null ? "subscribe" : "read:" + read;
  if (!await crypto.subtle.verify("HMAC", await signingKey(env.SAL_MAIL_KEY!), sig, encoder.encode(purpose + ":" + match[1]))) return deny();
  if (read !== null) return queue(env).fetch("https://queue/read", { headers: { read } });
  // Never proxy a client-selected path, request body, or queue operation.
  return queue(env).fetch("https://queue/subscribe", { headers: { Upgrade: "websocket", session: match[1] } });
}

export async function signedEvent(key: string, session: string, event: string) {
  const mac = await crypto.subtle.sign("HMAC", await signingKey(key), encoder.encode("event:" + session + ":" + event));
  return event + "." + [...new Uint8Array(mac)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

interface Entry {
  id: string;
  received: number;
  attempts: number;
  next: number;
  done: boolean;
}

interface QueueState {
  latest: number;
  entries: Entry[];
}

function token(entry: Entry) { return entry.received + "." + entry.id; }

/** One hibernatable subscription. Keep receipts after acknowledgement to coalesce resends. */
export class PrivateMail {
  private archive: Archive;
  constructor(private state: DurableObjectState, private env: Env) {
    this.archive = new Archive(state.storage);
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private async load(now: number) {
    const data = await this.state.storage.get<QueueState>("queue") ?? { latest: 0, entries: [] };
    data.entries = data.entries.filter(entry => entry.received + (entry.id === "TEST" ? 300_000 : DAY) > now);
    this.archive.clean(now);
    return data;
  }

  async fetch(req: Request) {
    const path = new URL(req.url).pathname;
    if (path === "/read") return this.archive.read(req.headers.get("read")!, Date.now());
    if (path === "/receive" && req.method === "POST") {
      const bytes = await req.arrayBuffer();
      const received = Number(req.headers.get("received"));
      return this.state.blockConcurrencyWhile(async () => {
        const now = Date.now();
        if (!bytes.byteLength || !Number.isSafeInteger(received) || received > now || received <= now - 7 * DAY)
          return new Response(null, { status: 400 });
        const data = await this.load(now);
        // Arm cleanup before committing bytes, even if delivery subsequently fails.
        const alarm = await this.state.storage.getAlarm();
        await this.state.storage.setAlarm(Math.min(alarm ?? Infinity, received + 7 * DAY));
        this.archive.save(received, bytes);
        await this.flush(data, now);
        return new Response(null, { status: 204 });
      });
    }
    if (path === "/enqueue" && req.method === "POST") {
      const { id, received } = await req.json<{ id: string; received: number }>();
      if (typeof id !== "string" || !POINTER.test(id) || !Number.isSafeInteger(received)) return new Response(null, { status: 400 });
      return this.state.blockConcurrencyWhile(async () => {
        const now = Date.now();
        const data = await this.load(now);
        if (!data.entries.some(entry => entry.id === id) && (id === "TEST" || data.entries.filter(e => e.id !== "TEST").length < LIMIT)) {
          data.entries.push({ id, received, attempts: 0, next: now, done: false });
          await this.flush(data, now);
        }
        return new Response(null, { status: 204 });
      });
    }
    const session = req.headers.get("session") ?? "";
    if (path !== "/subscribe" || !/^\d{13}\.[a-f0-9]{32}$/.test(session)) return new Response(null, { status: 403 });
    return this.state.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const data = await this.load(now);
      const timestamp = Number(session.split(".")[0]);
      if (timestamp <= data.latest) return new Response(null, { status: 403 });
      data.latest = timestamp;
      for (const ws of this.state.getWebSockets()) ws.close(1000, "replaced");
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment(session);
      await this.flush(data, now, pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string" || message.length > 50) return;
    await this.state.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const data = await this.load(now);
      if (Number(ws.deserializeAttachment().split(".")[0]) !== data.latest) return;
      const entry = data.entries.find(e => !e.done && e.attempts && "ack:" + token(e) === message);
      if (entry) entry.done = true;
      else if (!this.archive.ack(message)) return;
      await this.flush(data, now);
    });
  }

  async alarm() {
    await this.state.blockConcurrencyWhile(async () => {
      const now = Date.now();
      await this.flush(await this.load(now), now);
    });
  }

  private async flush(data: QueueState, now: number, socket = this.state.getWebSockets().find(ws => ws.readyState === 1)) {
    const pending = data.entries.filter(e => !e.done && e.attempts < MAX_ATTEMPTS).sort((a, b) => a.next - b.next);
    const mail = this.archive.pending();
    if (mail) pending.push(mail);
    const head = pending.sort((a, b) => a.next - b.next)[0];
    const available = socket && this.env.SAL_MAIL_KEY;
    const due = available && head && head.next <= now ? head : null;
    if (due) {
      due.next = now + Math.min(3600_000, 15_000 * 2 ** due.attempts);
      due.attempts++;
      if (due === mail) this.archive.retry(due.id, due.next);
    }
    const expiry = data.entries.map(e => e.received + (e.id === "TEST" ? 300_000 : DAY));
    const first = this.archive.firstExpiry();
    if (first !== null) expiry.push(first);
    const next = this.archive.pending();
    if (next) pending.push(next);
    const retry = available ? pending.map(e => Math.max(now + 1000, e.next)) : [];
    // Persist the attempt and a wake-up before sending. Disconnected clients cost no attempts.
    if (expiry.length) await this.state.storage.setAlarm(Math.min(...expiry, ...retry));
    await this.state.storage.put("queue", data);
    if (due && socket) {
      const frame = await signedEvent(this.env.SAL_MAIL_KEY!, socket.deserializeAttachment(), token(due));
      try { socket.send(frame); } catch { /* the alarm will retry */ }
    }
  }
}
