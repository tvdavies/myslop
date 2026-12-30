import { afterEach, expect, test } from "bun:test";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { handleDeploy, handleRollback, handlePruneVersions } from "../src/index";
import type { Principal } from "../src/auth";
import type { AppRow, Env } from "../src/types";

const databases: Database[] = [];

class SqliteStatement {
  private bindings: SQLQueryBindings[] = [];

  constructor(private readonly database: Database, private readonly sql: string) {}

  bind(...bindings: SQLQueryBindings[]) {
    this.bindings = bindings;
    return this;
  }

  async first<T>(): Promise<T | null> {
    return (this.database.query(this.sql).get(...this.bindings) as T | null) ?? null;
  }

  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.database.query(this.sql).all(...this.bindings) as T[] };
  }

  async run() {
    return { meta: this.database.query(this.sql).run(...this.bindings) };
  }
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const db of databases.splice(0)) db.close();
});

async function fixture(count = 5) {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec(await Bun.file(new URL("../schema.sql", import.meta.url)).text());
  db.exec(`
    INSERT INTO users (id,email,name,platform_role,created_at) VALUES ('owner','owner@example.com','Owner','owner',1);
    INSERT INTO apps (id,slug,name,owner_id,worker_name,created_at,updated_at,team_id,active_version)
    VALUES ('a','games','Games','owner','legacy',1,1,'team_default',${count}),
           ('b','other','Other','owner','other',1,1,'team_default',1);
    INSERT INTO app_migrations VALUES ('a','001.sql','hash',1,1);
  `);
  const insert = db.query(`INSERT INTO deployments
    (id,app_id,version,asset_prefix,manifest_json,status,created_by,created_at)
    VALUES (?,?,?,?,'{}','active','owner',1)`);
  for (let i = 1; i <= count; i++) insert.run("a" + i, "a", i, "apps/a/versions/" + i);
  insert.run("b1", "b", 1, "apps/b/versions/1");
  const prefixes: string[] = [];
  const removed: string[] = [];
  const env = {
    CONTROL_DB: {
      prepare: (sql: string) => new SqliteStatement(db, sql),
      batch: (statements: SqliteStatement[]) => Promise.all(statements.map((s) => s.run())),
    },
    ASSETS: {
      list: ({ prefix }: { prefix: string }) => {
        prefixes.push(prefix);
        return { objects: [{ key: prefix + "asset" }] };
      },
      delete: (keys: string[]) => removed.push(...keys),
      put() {},
    },
  } as unknown as Env;
  const app = db.query("SELECT * FROM apps WHERE id='a'").get() as AppRow;
  const principal = { user: { id: "owner", platform_role: "owner" } } as Principal;
  const request = (body: unknown) => new Request("https://myslop.cloud/", { method: "POST", body: JSON.stringify(body) });
  const prune = (body: unknown) => handlePruneVersions(request(body), env, principal, app);
  const rollback = (version: number) => handleRollback(request({ version }), env, principal, app);
  const deploy = () => handleDeploy(request({
    assets: [{ path: "index.html", data: "QQ==", type: "text/html" }],
    manifest: { version: 1, assets: true, worker: false,
      capabilities: { database: false, files: false, secrets: [], network: [] } },
  }), env, principal, app);
  return { db, prune, deploy, rollback, prefixes, removed, principal, env };
}

const confirmed = { confirm: "games", keep: 1 };

test("dry run reads live pointer under lock, keeps newest successes, pending and highest failed", async () => {
  const { db, prune, prefixes } = await fixture(15);
  db.exec(`UPDATE apps SET active_version=1 WHERE id='a';
    UPDATE deployments SET status='failed' WHERE version IN (13,15);
    UPDATE deployments SET status='pending' WHERE version=14`);
  expect(await (await prune({ dryRun: true })).json() as unknown).toEqual({
    retained: [15,14,12,11,10,9,8,7,6,5,4,3,1], deleted: [13,2], failed: [], remaining: 0,
  });
  expect(prefixes).toEqual([]);
  expect(db.query("SELECT count(*) n FROM deployments").get()).toEqual({ n: 16 });
  expect(db.query("SELECT * FROM audit_log").get()).toBeNull();
});

test("rejects unsafe inputs and non-owners", async () => {
  const { prune, principal, prefixes } = await fixture();
  for (const keep of [0, -1, 1.1, null, "2"]) expect((await prune({ ...confirmed, keep })).status).toBe(400);
  for (const body of [{}, { confirm: "other" }, { ...confirmed, dryRun: "false" }]) {
    expect((await prune(body)).status).toBe(400);
  }
  principal.user.platform_role = "member";
  principal.user.id = "viewer";
  expect((await prune(confirmed)).status).toBe(403);
  expect(prefixes).toEqual([]);
});

test("preserves shared Workers, live assets, other apps and migration history, skips empty prefixes", async () => {
  const { db, prune, prefixes, removed, rollback } = await fixture();
  db.exec(`UPDATE deployments SET worker_name='live' WHERE version IN (2,5);
    UPDATE deployments SET worker_name='legacy' WHERE version=3;
    UPDATE deployments SET asset_prefix='' WHERE id='a1';
    UPDATE deployments SET worker_name='objects' WHERE version=4;
    INSERT INTO app_durable_objects VALUES ('a',4,'CHAT','Chat',1)`);
  globalThis.fetch = (() => { throw Error("unexpected Worker deletion"); }) as unknown as typeof fetch;
  expect(await (await prune(confirmed)).json() as unknown).toEqual({
    retained: [5], deleted: [3,2,1], failed: [{ version: 4, error: "Worker owns Durable Object storage" }], remaining: 0,
  });
  expect(prefixes).toEqual(["apps/a/versions/3/", "apps/a/versions/2/"]);
  expect(removed).toEqual(prefixes.map((prefix) => prefix + "asset"));
  expect(db.query("SELECT id FROM deployments ORDER BY id").all()).toEqual([{ id: "a4" }, { id: "a5" }, { id: "b1" }]);
  expect(db.query("SELECT version FROM app_migrations").get()).toEqual({ version: 1 });
  expect(db.query("SELECT detail FROM audit_log WHERE action='app.versions.pruned'").get())
    .toEqual({ detail: JSON.stringify({ deleted: [3,2,1], retained: [5] }) });
  expect((await rollback(3)).status).toBe(404);
});

test("retries a failed Worker deletion including a subsequent 404, then no-ops", async () => {
  const { db, prune, prefixes } = await fixture(2);
  db.exec("UPDATE deployments SET worker_name='old' WHERE id='a1'");
  let calls = 0;
  globalThis.fetch = (async () => new Response(null, { status: ++calls === 1 ? 502 : 404 })) as unknown as typeof fetch;
  expect(await (await prune(confirmed)).json()).toMatchObject({ failed: [{ version: 1 }] });
  expect(prefixes).toEqual([]);
  expect(await (await prune(confirmed)).json()).toMatchObject({ deleted: [1] });
  expect(await (await prune(confirmed)).json() as unknown).toEqual({ deleted: [], retained: [2], failed: [], remaining: 0 });
  expect(calls).toBe(2);
});

test("100 deployments block a deploy until pruning, then the next deployment is 101", async () => {
  const { prune, deploy } = await fixture(100);
  expect((await deploy()).status).toBe(429);
  let remaining = 99;
  while (remaining) {
    const batch = await (await prune(confirmed)).json() as { remaining: number; retained: number[]; deleted: number[] };
    expect(batch.retained).toEqual([100]);
    expect(batch.deleted.length).toBeGreaterThan(0);
    expect(batch.deleted.length).toBeLessThan(99);
    remaining -= batch.deleted.length;
    expect(batch.remaining).toBe(remaining);
  }
  expect(await (await deploy()).json()).toMatchObject({ deployment: { version: 101 } });
});

test("an interrupted cleanup cannot be rolled back to and retries the same asset prefix", async () => {
  const { env, prune, rollback, prefixes } = await fixture(2);
  const remove = env.ASSETS.delete;
  env.ASSETS.delete = async () => { throw Error("R2 unavailable"); };
  expect(await (await prune(confirmed)).json()).toMatchObject({ failed: [{ version: 1, error: "R2 unavailable" }] });
  expect((await rollback(1)).status).toBe(404);
  env.ASSETS.delete = remove;
  expect(await (await prune(confirmed)).json()).toMatchObject({ deleted: [1] });
  expect(prefixes).toEqual(["apps/a/versions/1/", "apps/a/versions/1/"]);
});

test("CLI repeats bounded batches and exits nonzero on failure", async () => {
  let calls = 0;
  const bodies: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/api/apps") return Response.json({ apps: [{ slug: "games", id: "a" }] });
      bodies.push(await req.json());
      return Response.json(++calls === 1
        ? { deleted: [2], retained: [3], failed: [], remaining: 1 }
        : { deleted: [], retained: [3], failed: [{ version: 1, error: "busy" }], remaining: 0 });
    },
  });
  try {
    const child = Bun.spawn([process.execPath, "cli/index.ts", "prune-versions", "games", "--keep", "1", "--confirm", "games"], {
      cwd: new URL("../", import.meta.url).pathname,
      env: { ...process.env, MYSLOP_APPS_API: server.url.origin, MYSLOP_APPS_TOKEN: "test" },
      stdout: "pipe", stderr: "pipe",
    });
    expect(await child.exited).toBe(1);
    expect(bodies).toEqual(Array(2).fill({ ...confirmed, dryRun: false }));
    expect(await new Response(child.stdout).text()).toContain("Retained: v3");
    expect(await new Response(child.stderr).text()).toContain("Failed v1: busy");
  } finally {
    server.stop(true);
  }
});
