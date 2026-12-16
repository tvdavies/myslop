import { expect, test } from "bun:test";
import worker from "../src/index";

test("the reserved mailbox cannot enter disposable storage or be recovered with a prior lease", async () => {
  // No bucket or hub. The only permitted DB calls authenticate and simulate an old lease.
  const env = {
    DB: { prepare(sql: string) {
      return {
        bind() { return this; },
        async first() {
          if (sql.includes("FROM sessions")) return { id: "alice" };
          if (sql.includes("FROM tokens")) return { id: "token", user_id: "alice" };
          throw new Error("unexpected ownership access");
        },
        async run() { expect(sql).toContain("UPDATE tokens"); },
        async all() { return { results: [{ name: "sal" }] }; },
      };
    } },
  };
  const ctx = { waitUntil() {} };
  for (const to of ["Sal@myslop.app", "sal+tag@myslop.app", "SAL@myslop.app"]) {
    let rejected = false;
    await worker.email({ to, rawSize: 1, setReject() { rejected = true; } } as never, env as never, ctx as never);
    expect(rejected).toBe(true);
  }
  async function request(path: string, method = "GET") {
    const req = new Request("https://mail.myslop.app" + path, { method,
      headers: { authorization: "Bearer msm_synthetic", cookie: "sid=" + "a".repeat(32) },
      ...(method === "POST" ? { body: JSON.stringify({ name: "SAL" }) } : {}),
    });
    return await worker.fetch(req as never, env as never, ctx as never) as unknown as Response;
  }
  for (const path of ["/inbox/sal", "/inbox/sal/id", "/inbox/sal/stream", "/api/addresses/sal",
    "/api/addresses/%73al/stream", "/api/message/sal/id"]) {
    expect([400, 404]).toContain((await request(path)).status);
  }
  for (const path of ["/claim", "/api/addresses"]) expect((await request(path, "POST")).status).toBe(400);
  for (const path of ["/claim/sal", "/api/addresses/sal", "/inbox/sal"]) expect([400, 404]).toContain((await request(path, "DELETE")).status);
  expect(await (await request("/claims")).json() as object).toEqual({ claims: [] });
  expect(await (await request("/api/addresses")).json() as object).toEqual({ addresses: [] });
});
