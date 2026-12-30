import { deleteUserWorker } from "./cloudflare";
import type { AppRow, DeploymentRow, Env } from "./types";

type Version = Pick<DeploymentRow, "version" | "worker_name" | "asset_prefix" | "status"> & {
  shared_worker: number;
  owns_objects: number;
};

// A deployment has at most 500 assets and one Worker source. Budget for
// Worker DELETE, R2 list + bulk delete and D1 cleanup per version.
const BATCH_SIZE = 6;

export async function pruneVersions(env: Env, app: AppRow, keep: number, dryRun: boolean) {
  const { results: rows } = await env.CONTROL_DB.prepare(
    `SELECT d.version,d.worker_name,d.asset_prefix,d.status,
       (EXISTS (SELECT 1 FROM apps WHERE worker_name=d.worker_name)
        OR EXISTS (SELECT 1 FROM deployments other
                   WHERE other.app_id<>d.app_id AND other.worker_name=d.worker_name)) shared_worker,
       (EXISTS (SELECT 1 FROM app_durable_objects o WHERE o.app_id=d.app_id AND o.version=d.version)
        OR COALESCE(json_array_length(d.manifest_json,'$.capabilities.durableObjects'),0)>0) owns_objects
     FROM deployments d WHERE d.app_id=? ORDER BY d.version DESC`,
  ).bind(app.id).all<Version>();

  const retained: number[] = [];
  const deleted: number[] = [];
  const failed: { version: number; error: string }[] = [];
  const candidates: Version[] = [];
  const references = new Map<string, number>();
  let successful = 0;
  for (const row of rows) {
    if (row.worker_name) references.set(row.worker_name, (references.get(row.worker_name) ?? 0) + 1);
    const newest = row.status === "active" && ++successful <= keep;
    // MAX(version) is also the allocator's high-water mark.
    if (newest || row === rows[0] || row.version === app.active_version || row.status === "pending") {
      retained.push(row.version);
    } else {
      candidates.push(row);
    }
  }

  let remaining = 0;
  let attempts = 0;
  const deadline = Date.now() + 20_000;
  for (const row of candidates) {
    const { version, worker_name: worker, asset_prefix: prefix } = row;
    // uploadUserWorker creates local SQLite classes on the version's
    // script. A forced script deletion can destroy their persistent data.
    if (worker && row.owns_objects) {
      failed.push({ version, error: "Worker owns Durable Object storage" });
      continue;
    }
    if (!dryRun && (attempts >= BATCH_SIZE || Date.now() >= deadline)) {
      remaining++;
      continue;
    }
    attempts++;
    try {
      if (!dryRun) {
        // Once external deletion starts the version may be incomplete even
        // if the request times out. Keep its identifiers for retry, but
        // prevent rollback from routing traffic to a partially deleted build.
        if (row.status === "active") {
          await env.CONTROL_DB.prepare(
            "UPDATE deployments SET status='failed' WHERE app_id=? AND version=? AND status='active'",
          ).bind(app.id, version).run();
        }
        if (worker && !row.shared_worker && references.get(worker) === 1) {
          await deleteUserWorker(env, worker); // 404 is already success
        }
        if (prefix) {
          const page = await env.ASSETS.list({ prefix: prefix + "/", limit: 1000 });
          if (page.objects.length) await env.ASSETS.delete(page.objects.map(({ key }) => key));
          if (page.truncated) {
            remaining++;
            continue;
          }
        }
        await env.CONTROL_DB.batch([
          env.CONTROL_DB.prepare("DELETE FROM app_durable_objects WHERE app_id=? AND version=?").bind(app.id, version),
          env.CONTROL_DB.prepare("DELETE FROM deployments WHERE app_id=? AND version=?").bind(app.id, version),
        ]);
      }
      if (worker) references.set(worker, references.get(worker)! - 1);
      deleted.push(version);
    } catch (error) {
      failed.push({ version, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { deleted, retained, failed, remaining };
}
