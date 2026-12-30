import dashboardHtml from "./dashboard.html";
import skillMd from "./skill.md";
import skillHtmlTemplate from "./skill.html";
import setupShB64, { uploadScript } from "./setup-sh.generated";
import { platformIdentity, resolvePlatformUser } from "../../../platform/src/app-identity";
import { PLATFORM_ORIGIN } from "../../../platform/src/domains";

// Decoded lazily-once; stored base64 because raw shell text in the bundle
// trips the Cloudflare API WAF on deploy.
const setupSh = new TextDecoder().decode(
  Uint8Array.from(atob(setupShB64), (c) => c.charCodeAt(0)),
);

interface Env {
  FILES: R2Bucket;
  DB: D1Database;
  EVENTS_SECRET: string; // shared with events/storage: verifies per-app scoped tokens
}

const SHOO_ISSUER = "https://shoo.dev";
const SHOO_JWKS_URL = "https://shoo.dev/.well-known/jwks.json";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_COOKIE = "sid";
const TOKEN_PREFIX = "msf_";

const enc = new TextEncoder();
const dec = new TextDecoder();

// --- Small helpers ---

function unb64url(s: string): Uint8Array {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  s += "=".repeat((4 - (s.length % 4)) % 4);
  return new Uint8Array([...atob(s)].map((c) => c.charCodeAt(0)));
}

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(input: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(input))));
}

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extra },
  });
}

// --- Shoo id_token verification (ES256 via JWKS, no SDK) ---

let jwksCache: { keys: Map<string, CryptoKey>; fetchedAt: number } | null = null;

async function loadJwks(force = false): Promise<Map<string, CryptoKey>> {
  const fresh = jwksCache && Date.now() - jwksCache.fetchedAt < 60 * 60 * 1000;
  if (jwksCache && fresh && !force) return jwksCache.keys;
  const res = await fetch(SHOO_JWKS_URL);
  if (!res.ok) throw new Error(`jwks fetch failed: ${res.status}`);
  const { keys } = (await res.json()) as { keys: JsonWebKey[] & { kid?: string }[] };
  const map = new Map<string, CryptoKey>();
  for (const jwk of keys) {
    if ((jwk as { kty?: string }).kty !== "EC") continue;
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    map.set((jwk as { kid?: string }).kid ?? "", key);
  }
  jwksCache = { keys: map, fetchedAt: Date.now() };
  return map;
}

interface ShooClaims {
  iss: string;
  aud: string;
  exp: number;
  pairwise_sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
}

async function verifyShooIdToken(idToken: string, expectedAud: string): Promise<ShooClaims | null> {
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  let header: { alg?: string; kid?: string };
  let payload: ShooClaims;
  try {
    header = JSON.parse(dec.decode(unb64url(parts[0])));
    payload = JSON.parse(dec.decode(unb64url(parts[1])));
  } catch {
    return null;
  }
  if (header.alg !== "ES256") return null;

  let keys = await loadJwks();
  let key = keys.get(header.kid ?? "");
  if (!key) {
    keys = await loadJwks(true); // key rotation: refetch on unknown kid
    key = keys.get(header.kid ?? "");
  }
  if (!key) return null;

  const ok = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    unb64url(parts[2]) as BufferSource,
    enc.encode(`${parts[0]}.${parts[1]}`),
  );
  if (!ok) return null;

  if (payload.iss !== SHOO_ISSUER) return null;
  if (payload.aud !== expectedAud) return null;
  if (typeof payload.exp !== "number" || Date.now() / 1000 > payload.exp) return null;
  if (typeof payload.pairwise_sub !== "string" || !payload.pairwise_sub) return null;
  if (payload.email !== undefined && typeof payload.email !== "string") return null;
  if (payload.email_verified !== undefined && typeof payload.email_verified !== "boolean") return null;
  return payload;
}

// --- Sessions ---

type ShooIdentity = Pick<ShooClaims, "pairwise_sub" | "email" | "email_verified" | "name" | "picture">;

export async function resolveShooUserId(env: Env, claims: ShooIdentity): Promise<string> {
  if (!claims.email || claims.email_verified !== true) return claims.pairwise_sub;
  const existing = await env.DB.prepare(
    "SELECT id FROM users WHERE email = ? COLLATE NOCASE LIMIT 1",
  )
    .bind(claims.email)
    .first<{ id: string }>();
  return existing?.id ?? claims.pairwise_sub;
}

export async function createShooSession(
  env: Env,
  claims: ShooIdentity,
  now = Date.now(),
  sid = randomId(32),
): Promise<string> {
  const verifiedEmail = claims.email_verified === true ? claims.email ?? null : null;
  let userId = await resolveShooUserId(env, claims);
  try {
    await env.DB.prepare(
      `INSERT INTO users (id, email, name, picture, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         email = COALESCE(excluded.email, email),
         name = COALESCE(excluded.name, name),
         picture = COALESCE(excluded.picture, picture)`,
    )
      .bind(userId, verifiedEmail, claims.name ?? null, claims.picture ?? null, now)
      .run();
  } catch (error) {
    if (!verifiedEmail) throw error;
    const concurrentUserId = await resolveShooUserId(env, claims);
    if (concurrentUserId === claims.pairwise_sub) throw error;
    userId = concurrentUserId;
    await env.DB.prepare(
      `UPDATE users SET name=COALESCE(?,name),picture=COALESCE(?,picture) WHERE id=?`,
    ).bind(claims.name ?? null, claims.picture ?? null, userId).run();
  }
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
  )
    .bind(sid, userId, now, now + SESSION_TTL_MS)
    .run();
  return sid;
}

interface User {
  id: string;
  email: string | null;
  name: string | null;
  picture: string | null;
}

function readCookie(req: Request, name: string): string | null {
  const cookie = req.headers.get("Cookie") ?? "";
  for (const part of cookie.split(/;\s*/)) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq) === name) return part.slice(eq + 1);
  }
  return null;
}

async function getSessionUser(req: Request, env: Env): Promise<User | null> {
  const sid = readCookie(req, SESSION_COOKIE);
  if (!sid || !/^[a-f0-9]{32,64}$/.test(sid)) return null;
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.picture FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND s.expires_at > ?`,
  )
    .bind(sid, Date.now())
    .first<User>();
  return row ?? null;
}

function sessionCookie(sid: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

// --- Scoped-token verification (shared secret with events/storage) ---

function validAppId(id: unknown): id is string {
  return typeof id === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(id);
}

async function verifyAppToken(token: string, secret: string): Promise<string | null> {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify("HMAC", key, unb64url(sig) as BufferSource, enc.encode(body));
  if (!ok) return null;
  try {
    const payload = JSON.parse(dec.decode(unb64url(body)));
    if (typeof payload.exp === "number" && Date.now() > payload.exp) return null;
    return validAppId(payload.appId) ? payload.appId : null;
  } catch {
    return null;
  }
}

// --- Upload auth: platform identity headers or legacy msf_ tokens ---

interface TokenOwner {
  userId: string;
  tokenId: string | null;
}

// Platform identity (dispatcher-verified, injected for msa_ tokens and
// platform sessions) is preferred; legacy per-app msf_ tokens keep working.
async function uploadOwner(req: Request, env: Env, candidate: string): Promise<TokenOwner | null> {
  const identity = platformIdentity(req);
  if (identity) return { userId: await resolvePlatformUser(env.DB, identity), tokenId: null };
  return verifyUploadToken(env, candidate);
}

async function verifyUploadToken(env: Env, secret: string): Promise<TokenOwner | null> {
  if (!secret.startsWith(TOKEN_PREFIX)) return null;
  const hash = await sha256Hex(secret);
  const row = await env.DB.prepare(
    "SELECT id, user_id FROM tokens WHERE hash = ? AND revoked_at IS NULL",
  )
    .bind(hash)
    .first<{ id: string; user_id: string }>();
  return row ? { userId: row.user_id, tokenId: row.id } : null;
}

// --- CORS (browser scoped-upload endpoint for myslop apps) ---

function allowedOrigin(origin: string): boolean {
  try {
    const h = new URL(origin).hostname;
    return h === "myslop.app" || h.endsWith(".myslop.app");
  } catch {
    return false;
  }
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    "access-control-allow-origin": allowedOrigin(origin) ? origin : "null",
    "access-control-allow-methods": "PUT, OPTIONS",
    "access-control-allow-headers": "authorization, content-type, x-upload-token",
  };
}

// --- Content types ---

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  wasm: "application/wasm",
};

function guessType(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return MIME[ext] ?? "application/octet-stream";
}

// Keys minted by direct upload: a 10-char hex prefix and one filename segment.
const UPLOAD_KEY = /^[a-f0-9]{10}\/[^/]+$/;

function uploadContentType(req: Request, filename: string): string {
  const clientType = req.headers.get("Content-Type");
  return clientType && clientType !== "application/octet-stream" ? clientType : guessType(filename);
}

// If-None-Match uses weak comparison: any listed tag (W/ ignored) or "*".
function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
  return header.split(",").some((tag) => tag.trim() === "*" || opaque(tag) === opaque(etag));
}

// --- Visibility ---

// private: the owner only. protected: anyone signed in to myslop. public:
// anyone with the link. Untracked objects (app uploads) are public.
type Visibility = "private" | "protected" | "public";

const DEFAULT_VISIBILITY: Visibility = "protected";
const RESTRICTIVENESS: Record<Visibility, number> = { public: 0, protected: 1, private: 2 };

function isVisibility(value: unknown): value is Visibility {
  return typeof value === "string" && Object.hasOwn(RESTRICTIVENESS, value);
}

// ?visibility= wins; the legacy ?private=1 / ?private=0 still mean private /
// public. Returns null when neither is given, undefined when invalid.
function requestedVisibility(params: URLSearchParams): Visibility | null | undefined {
  const visibility = params.get("visibility");
  if (visibility !== null) return isVisibility(visibility) ? visibility : undefined;
  const legacy = params.get("private");
  if (legacy === "1") return "private";
  if (legacy === "0") return "public";
  return null;
}

// The local account behind dispatcher-injected identity, without creating
// one: an identity with no local account cannot own a file.
async function platformUserId(req: Request, env: Env): Promise<string | null> {
  const identity = platformIdentity(req);
  if (!identity) return null;
  if (identity.email) {
    const row = await env.DB.prepare("SELECT id FROM users WHERE email = ? COLLATE NOCASE LIMIT 1")
      .bind(identity.email)
      .first<{ id: string }>();
    if (row) return row.id;
  }
  return identity.id;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function wantsHtml(req: Request): boolean {
  return !req.headers.has("Authorization") && (req.headers.get("Accept") ?? "").includes("text/html");
}

// A signed-in viewer who is not the owner of a private file. Browsers get a
// page saying so, so a shared link doesn't look broken.
function privateFileRefusal(req: Request, url: URL, viewerEmail: string | null): Response {
  const headers = { "cache-control": "no-store" };
  if (!wantsHtml(req)) {
    return new Response("this file is private to the person who uploaded it\n", { status: 403, headers });
  }
  const filename = escapeHtml(decodeURIComponent(url.pathname.split("/").pop() ?? "this file"));
  const viewer = viewerEmail ? `<p class="muted">You're signed in as ${escapeHtml(viewerEmail)}.</p>` : "";
  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Private file · myslop files</title>
<style>
  body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f5f2;color:#1d1d1f}
  main{max-width:30rem;padding:2rem}
  h1{font-size:1.4rem;margin:0 0 .75rem}
  code{background:#ebe9e4;padding:.1rem .35rem;border-radius:4px;word-break:break-all}
  .muted{color:#6b6b70;font-size:.9rem}
</style></head>
<body><main>
  <h1>This file is private</h1>
  <p>Only the person who uploaded <code>${filename}</code> can open it.</p>
  <p>Ask them to share it with everyone signed in to myslop: they can change it to “Signed in” in the
  <a href="/dashboard">Files dashboard</a>.</p>
  ${viewer}
</main></body></html>`;
  return new Response(page, {
    status: 403,
    headers: { ...headers, "content-type": "text/html; charset=utf-8" },
  });
}

// Private files are only served to their owner; protected files to anyone
// signed in, through the platform (session or msa_ token) or this app's
// dashboard session. Returns the refusal, or null when the viewer may read.
async function deniedAccess(
  req: Request,
  env: Env,
  url: URL,
  visibility: Visibility,
  ownerId: string | undefined,
): Promise<Response | null> {
  if (visibility === "public") return null;
  const identity = platformIdentity(req);
  const sessionUser = await getSessionUser(req, env);
  if (visibility === "private") {
    if (identity && (await platformUserId(req, env)) === ownerId) return null;
    if (sessionUser?.id === ownerId) return null;
  } else if (identity || sessionUser) {
    return null;
  }
  // Signed in but not the owner of a private file.
  if (identity || sessionUser) {
    return privateFileRefusal(req, url, identity?.email ?? sessionUser?.email ?? null);
  }
  // Nobody signed in: browsers sign in at the platform and come back with a
  // session for this host; everything else gets a plain 401.
  if (wantsHtml(req)) {
    return Response.redirect(`${PLATFORM_ORIGIN}/?returnTo=${encodeURIComponent(url.toString())}`, 302);
  }
  return new Response("sign in to myslop to view this file\n", {
    status: 401,
    headers: { "cache-control": "no-store" },
  });
}

function randomId(bytes: number): string {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

// --- Dashboard API ---

async function handleApi(
  req: Request,
  env: Env,
  url: URL,
  ctx: ExecutionContext,
): Promise<Response> {
  const path = url.pathname;

  // CSRF: mutating requests must come from our own origin (cookies are
  // SameSite=Lax as well; this is belt-and-braces).
  if (req.method !== "GET" && req.method !== "HEAD") {
    const origin = req.headers.get("Origin");
    if (origin && origin !== url.origin) return json({ error: "bad origin" }, 403);
  }

  // POST /api/session — exchange a verified shoo id_token for our own session.
  if (path === "/api/session" && req.method === "POST") {
    let idToken: string;
    try {
      const body = (await req.json()) as { id_token?: string };
      idToken = body.id_token ?? "";
    } catch {
      return json({ error: "invalid body" }, 400);
    }
    const claims = await verifyShooIdToken(idToken, `origin:${url.origin}`);
    if (!claims) return json({ error: "invalid token" }, 401);

    const now = Date.now();
    const sid = await createShooSession(env, claims, now);

    // Opportunistic cleanup of expired sessions.
    ctx.waitUntil(
      env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now).run(),
    );

    return json(
      { ok: true },
      200,
      { "set-cookie": sessionCookie(sid, SESSION_TTL_MS / 1000) },
    );
  }

  // GET /api/verify — check upload credentials (used by setup.sh). Accepts
  // platform identity or a legacy msf_ bearer, not sessions.
  if (path === "/api/verify" && req.method === "GET") {
    const bearer = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const owner = await uploadOwner(req, env, bearer);
    if (!owner) return json({ error: "invalid token" }, 401);
    const u = await env.DB.prepare("SELECT name, email FROM users WHERE id = ?")
      .bind(owner.userId)
      .first<{ name: string | null; email: string | null }>();
    return json({ ok: true, user: { name: u?.name ?? null, email: u?.email ?? null } });
  }

  // Everything below requires a session.
  const user = await getSessionUser(req, env);
  if (!user) return json({ error: "unauthorized" }, 401);

  // DELETE /api/session — sign out.
  if (path === "/api/session" && req.method === "DELETE") {
    const sid = readCookie(req, SESSION_COOKIE);
    if (sid) await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(sid).run();
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
  }

  // GET /api/me
  if (path === "/api/me" && req.method === "GET") {
    return json({ user });
  }

  // GET /api/files
  if (path === "/api/files" && req.method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT key, filename, size, content_type, visibility, created_at
       FROM files WHERE user_id = ? ORDER BY created_at DESC LIMIT 500`,
    )
      .bind(user.id)
      .all();
    const files = (results as Record<string, unknown>[]).map((f) => ({
      ...f,
      url: `${url.origin}/${f.key}`,
    }));
    return json({ files });
  }

  // PATCH or DELETE /api/files/<key> (key contains a slash)
  if (path.startsWith("/api/files/")) {
    const key = decodeURIComponent(path.slice("/api/files/".length));
    const row = await env.DB.prepare("SELECT key FROM files WHERE key = ? AND user_id = ?")
      .bind(key, user.id)
      .first();
    if (!row) return json({ error: "not found" }, 404);

    if (req.method === "DELETE") {
      await env.FILES.delete(key);
      await env.DB.prepare("DELETE FROM files WHERE key = ?").bind(key).run();
      return json({ ok: true });
    }
    if (req.method === "PATCH") {
      let body: { visibility?: unknown; private?: unknown };
      try {
        body = (await req.json()) as { visibility?: unknown; private?: unknown };
      } catch {
        return json({ error: "invalid body" }, 400);
      }
      const visibility = isVisibility(body.visibility)
        ? body.visibility
        : typeof body.private === "boolean" && body.visibility === undefined
          ? (body.private ? "private" : "public")
          : null;
      if (!visibility) {
        return json({ error: "expected {visibility: 'private' | 'protected' | 'public'}" }, 400);
      }
      await env.DB.prepare("UPDATE files SET visibility = ?, private = ? WHERE key = ?")
        .bind(visibility, visibility === "public" ? 0 : 1, key)
        .run();
      return json({ ok: true, visibility });
    }
    return json({ error: "method not allowed" }, 405);
  }

  // GET /api/tokens
  if (path === "/api/tokens" && req.method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT id, name, prefix, created_at, last_used_at
       FROM tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`,
    )
      .bind(user.id)
      .all();
    return json({ tokens: results });
  }

  // POST /api/tokens {name} — mint; full secret returned exactly once.
  if (path === "/api/tokens" && req.method === "POST") {
    let name = "unnamed";
    try {
      const body = (await req.json()) as { name?: string };
      if (typeof body.name === "string" && body.name.trim()) name = body.name.trim().slice(0, 64);
    } catch {
      // default name
    }
    const secret = TOKEN_PREFIX + b64url(crypto.getRandomValues(new Uint8Array(32)));
    const token = {
      id: randomId(8),
      hash: await sha256Hex(secret),
      prefix: secret.slice(0, 12),
      created_at: Date.now(),
    };
    await env.DB.prepare(
      "INSERT INTO tokens (id, user_id, hash, name, prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(token.id, user.id, token.hash, name, token.prefix, token.created_at)
      .run();
    return json({ token: { id: token.id, name, prefix: token.prefix, created_at: token.created_at, secret } }, 201);
  }

  // DELETE /api/tokens/<id> — revoke.
  if (path.startsWith("/api/tokens/") && req.method === "DELETE") {
    const id = path.slice("/api/tokens/".length);
    const res = await env.DB.prepare(
      "UPDATE tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
    )
      .bind(Date.now(), id, user.id)
      .run();
    if (!res.meta.changes) return json({ error: "not found" }, 404);
    return json({ ok: true });
  }

  return json({ error: "not found" }, 404);
}

// --- Main handler ---

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const key = decodeURIComponent(url.pathname.slice(1));
    const origin = req.headers.get("Origin") ?? "";

    // CORS preflight for the browser scoped-upload endpoint.
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    // /setup is the same SPA in token-setup mode: it signs the user in and
    // auto-mints a token named from ?name=, shown on a clean copy page.
    if (url.pathname === "/dashboard" || url.pathname === "/dashboard/" || url.pathname === "/setup" || url.pathname === "/shoo/callback") {
      return new Response(dashboardHtml as unknown as string, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    if (url.pathname === "/upload.mjs" && req.method === "GET") {
      return new Response(uploadScript, { headers: { "content-type": "text/javascript" } });
    }

    if (url.pathname === "/setup.sh") {
      return new Response(setupSh, {
        headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "public, max-age=300" },
      });
    }

    // Raw markdown: what agents fetch and install.
    if (url.pathname === "/skill.md") {
      return new Response(skillMd, {
        headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "public, max-age=300" },
      });
    }

    // Human-readable page rendering the same skill verbatim, plus install steps.
    if (url.pathname === "/skill") {
      const escaped = skillMd.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
      return new Response((skillHtmlTemplate as unknown as string).replace("__SKILL_MD__", escaped), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" },
      });
    }

    if (url.pathname.startsWith("/api/")) {
      return handleApi(req, env, url, ctx);
    }

    // Scoped upload: apps upload with their per-app token (no upload secret in
    // the browser). Files land under app/<appId>/ and get a public URL.
    if (req.method === "PUT" && url.pathname.startsWith("/app-upload/")) {
      const auth = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      const appId = await verifyAppToken(auth, env.EVENTS_SECRET);
      if (!appId) {
        return new Response("unauthorized\n", { status: 401, headers: corsHeaders(origin) });
      }
      const filename = decodeURIComponent(url.pathname.slice("/app-upload/".length))
        .split("/")
        .pop() ?? "";
      if (!filename) {
        return new Response("missing filename\n", { status: 400, headers: corsHeaders(origin) });
      }
      const id = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
      const objectKey = `app/${appId}/${id}/${filename}`;
      const clientType = req.headers.get("Content-Type");
      await env.FILES.put(objectKey, req.body, {
        httpMetadata: {
          contentType:
            clientType && clientType !== "application/octet-stream"
              ? clientType
              : guessType(filename),
        },
      });
      return new Response(`https://${url.hostname}/${objectKey}\n`, {
        status: 201,
        headers: corsHeaders(origin),
      });
    }

    // Direct upload: per-user API token minted at /dashboard, via
    // Authorization: Bearer or X-Upload-Token.
    if (req.method === "PUT" || (req.method === "POST" && url.searchParams.has("multipart"))) {
      const bearer = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      const candidate = bearer || req.headers.get("X-Upload-Token") || "";

      const owner = await uploadOwner(req, env, candidate);
      if (!owner) return new Response("unauthorized\n", { status: 401 });

      const filename = key.split("/").pop() ?? "";
      if (!filename) return new Response("missing filename\n", { status: 400 });

      const visibility = requestedVisibility(url.searchParams);
      if (visibility === undefined) {
        return new Response("visibility must be private, protected or public\n", { status: 400 });
      }

      const replacing = UPLOAD_KEY.test(key);
      let objectKey = replacing ? key : crypto.randomUUID().replaceAll("-", "").slice(0, 10) + "/" + filename;
      const options = { customMetadata: { managed: "true" }, httpMetadata: { contentType: uploadContentType(req, filename) } };
      let write = () => env.FILES.put(objectKey, req.body, options);
      let previous: Visibility | undefined;
      if (replacing) {
        const existing = await env.DB.prepare("SELECT user_id, visibility FROM files WHERE key = ?")
          .bind(key)
          .first<{ user_id: string; visibility: Visibility }>();
        if (!existing || existing.user_id !== owner.userId) {
          return new Response("not found\n", { status: 404 });
        }
        previous = existing.visibility;
      }

      if (req.method === "POST") {
        const action = url.searchParams.get("multipart");
        const secret = await crypto.subtle.importKey("raw", enc.encode(env.EVENTS_SECRET),
          { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
        // Bind R2's opaque ID to this owner, target and visibility across requests.
        const message = (session: string) =>
          enc.encode(JSON.stringify(["files-multipart", owner.userId, key, visibility, session]));
        if (action === "start") {
          const upload = await env.FILES.createMultipartUpload(objectKey, options);
          const session = b64url(enc.encode(JSON.stringify([objectKey, upload.uploadId])));
          const signature = await crypto.subtle.sign("HMAC", secret, message(session));
          return new Response(session + "." + b64url(new Uint8Array(signature)));
        }
        const [session, signature] = (req.headers.get("X-Upload-Session") ?? "").split(".");
        const invalid = () => new Response("invalid upload session", { status: 403 });
        if (!session || !signature || !/^[\w-]+$/.test(signature) || signature.length !== 43 ||
            !await crypto.subtle.verify("HMAC", secret, unb64url(signature) as BufferSource, message(session))) {
          return invalid();
        }
        const [target, uploadId] = JSON.parse(dec.decode(unb64url(session)));
        objectKey = target;
        const upload = env.FILES.resumeMultipartUpload(objectKey, uploadId);
        if (action === "abort") {
          await upload.abort();
          return new Response(null, { status: 204 });
        }
        // 80 parts of at most 64 MiB each = 5 GiB.
        if (action === "part") {
          const number = Number(url.searchParams.get("part"));
          const size = Number(req.headers.get("content-length"));
          if (!Number.isInteger(number) || number < 1 || number > 80 || !req.body ||
              size <= 0 || size > 64 * 1024 ** 2) return new Response("invalid part", { status: 400 });
          const { partNumber, etag } = await upload.uploadPart(number, req.body);
          return json({ partNumber, etag });
        }
        if (action !== "complete" || Number(req.headers.get("content-length") ?? Infinity) > 32768) {
          return new Response("invalid multipart request", { status: 400 });
        }
        const parts = await req.json<R2UploadedPart[]>().catch(() => null);
        if (!Array.isArray(parts) || !parts.length || parts.length > 80 ||
            parts.some((p, i) => p?.partNumber !== i + 1 || typeof p.etag !== "string")) {
          return new Response("invalid part list", { status: 400 });
        }
        write = () => upload.complete(parts);
      }

      if (previous) {
        // Tightening visibility takes effect before the new bytes land, so
        // they are never served under the old, looser setting. Loosening
        // waits until after.
        if (visibility && RESTRICTIVENESS[visibility] > RESTRICTIVENESS[previous]) {
          await env.DB.prepare("UPDATE files SET visibility = ?, private = 1 WHERE key = ?")
            .bind(visibility, key)
            .run();
        }
        const replaced = await write();
        const updated = await env.DB.prepare(
          `UPDATE files SET size = ?1, content_type = ?2, visibility = COALESCE(?3, visibility),
             private = COALESCE(?3, visibility) <> 'public' WHERE key = ?4`,
        )
          .bind(
            replaced?.size ?? null,
            replaced?.httpMetadata?.contentType ?? guessType(filename),
            visibility,
            key,
          )
          .run();
        // Deleted while the body was uploading: don't leave an untracked
        // object behind, which GET would otherwise serve as public.
        if (!updated.meta?.changes) {
          await env.FILES.delete(key);
          return new Response("not found\n", { status: 404 });
        }
        return new Response(`https://${url.hostname}/${key}\n`, { status: 200 });
      }

      const obj = await write();

      if (owner) {
        const fileVisibility = visibility ?? DEFAULT_VISIBILITY;
        await env.DB.prepare(
          `INSERT INTO files (key, user_id, filename, size, content_type, visibility, private, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
          .bind(
            objectKey,
            owner.userId,
            filename,
            obj?.size ?? null,
            obj?.httpMetadata?.contentType ?? guessType(filename),
            fileVisibility,
            fileVisibility === "public" ? 0 : 1,
            Date.now(),
          )
          .run();
        if (owner.tokenId) {
          ctx.waitUntil(
            env.DB.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?")
              .bind(Date.now(), owner.tokenId)
              .run(),
          );
        }
      }

      return new Response(`https://${url.hostname}/${objectKey}\n`, {
        status: 201,
      });
    }

    // Delete: the owner removes their own upload with the same credentials
    // used to upload it. Unknown or someone else's key is a 404.
    if (req.method === "DELETE" && UPLOAD_KEY.test(key)) {
      const bearer = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      const owner = await uploadOwner(req, env, bearer || req.headers.get("X-Upload-Token") || "");
      if (!owner) return new Response("unauthorized\n", { status: 401 });
      const existing = await env.DB.prepare("SELECT user_id FROM files WHERE key = ?")
        .bind(key)
        .first<{ user_id: string }>();
      if (!existing || existing.user_id !== owner.userId) {
        return new Response("not found\n", { status: 404 });
      }
      await env.FILES.delete(key);
      await env.DB.prepare("DELETE FROM files WHERE key = ?").bind(key).run();
      return new Response("deleted\n", { status: 200 });
    }

    if (req.method === "GET" || req.method === "HEAD") {
      if (!key) return Response.redirect(`${url.origin}/dashboard`, 302);

      // The object is read before its metadata. A replacement tightens
      // visibility before writing new bytes, so the bytes read here are never
      // newer than the visibility checked against them.
      const obj = await env.FILES.get(key);
      if (!obj) return new Response("not found\n", { status: 404 });
      const meta = await env.DB.prepare("SELECT user_id, visibility FROM files WHERE key = ?")
        .bind(key)
        .first<{ user_id: string; visibility: Visibility }>();
      if (!meta && obj.customMetadata?.managed === "true") {
        await obj.body?.cancel();
        return new Response("not found", { status: 404 });
      }
      const visibility = meta?.visibility ?? "public";
      const denied = await deniedAccess(req, env, url, visibility, meta?.user_id);
      if (denied) {
        await obj.body?.cancel();
        return denied;
      }
      const isPrivate = visibility === "private";

      const headers = new Headers();
      obj.writeHttpMetadata(headers);
      // Owners can replace a file in place, so files revalidate by ETag
      // rather than caching as immutable. Only public files may land in a
      // shared cache, and private ones are not cached at all.
      headers.set(
        "cache-control",
        { private: "private, no-store", protected: "private, no-cache", public: "public, no-cache" }[visibility],
      );
      if (!headers.get("content-type")) {
        headers.set("content-type", guessType(key));
      }
      headers.set("x-content-type-options", "nosniff");
      // User content is served from the same origin as the authenticated
      // dashboard, so scriptable documents (HTML/SVG/XML) must run in an
      // opaque origin: CSP sandbox WITHOUT allow-same-origin. Scripts still
      // work, but the document gets no cookies and cannot call /api/*.
      const ct = (headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      const scriptable = [
        "text/html",
        "application/xhtml+xml",
        "image/svg+xml",
        "application/xml",
        "text/xml",
      ];
      if (scriptable.includes(ct)) {
        headers.set(
          "content-security-policy",
          "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads",
        );
      }
      // The validator covers the content type as well as the bytes, so a
      // replacement that only changes the type is never answered with a 304.
      const etag = `"${obj.httpEtag.replace(/^W\/|"/g, "")}-${(await sha256Hex(ct)).slice(0, 8)}"`;
      headers.set("etag", etag);
      if (!isPrivate && etagMatches(req.headers.get("If-None-Match"), etag)) {
        await obj.body?.cancel();
        return new Response(null, { status: 304, headers });
      }
      return new Response(req.method === "HEAD" ? null : obj.body, { headers });
    }

    return new Response("method not allowed\n", {
      status: 405,
      headers: { allow: "GET, HEAD, PUT, PATCH, DELETE, OPTIONS" },
    });
  },
} satisfies ExportedHandler<Env>;
