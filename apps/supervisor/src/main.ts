// The supervisor keeps each production's work running on a live worker. It
// runs as its own Fly Machine, independent of the web app and of every
// worker, and acts only while it holds the installation's supervisor lease,
// so a second supervisor instance waits instead of racing it.
//
// Each pass, in order:
//   1. handle requested (induced) interruptions;
//   2. replace workers whose lease expired while their production has work,
//      at most three times per job before blocking it for the owner;
//   3. provision a worker for productions that have work and none;
//   4. start due folder watches;
//   5. stop and delete Sprites of fenced or idle workers.
//
// Fencing always happens in Postgres before a replacement exists, so the old
// worker is refused even if it is still running.

import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import {
  acquireSupervisorLease,
  expiredWorkers,
  productionsAwaitingWorker,
  provisionWorker,
} from "@rushes/control/control";
import { migrate } from "@rushes/control/migrate";
import { startPreparation } from "@rushes/productions/productions";
import pg from "pg";
import { z } from "zod";
import { SpriteFleet, sha256 } from "./sprites.ts";

const PASS_MS = 10_000;
const LEASE_TTL_MS = 30_000;
const REPLACEMENTS_PER_JOB_MAX = 3;
const IDLE_RETIRE_MS = 10 * 60_000;
const FENCED_RETIRE_MS = 2 * 60_000;

const config = z
  .object({
    DATABASE_URL: z.string().startsWith("postgres"),
    SPRITES_TOKEN: z.string().min(20),
    SPRITE_NAME_PREFIX: z
      .string()
      .regex(/^[a-z][a-z0-9-]{1,20}$/)
      .default("rushes"),
    SPRITE_LABELS: z.string().default("rushes"),
    WORKER_BUNDLE_PATH: z.string().startsWith("/"),
    WORKER_API_BASE_URL: z.url(),
    BOX_GATEWAY_URL: z.url(),
    BOX_UPLOAD_GATEWAY_URL: z.url(),
    ASSEMBLYAI_GATEWAY_URL: z.url(),
    MODEL_GATEWAY_URL: z.url(),
    MAX_JOB_USD: z
      .string()
      .regex(/^\d+(\.\d{1,2})?$/)
      .default("3.00"),
    MIGRATIONS_DIR: z.string().default("/app/db/migrations"),
  })
  .parse(process.env);

// The image build records the bundle's digest next to it; refusing to start
// on a mismatch means a Sprite can only ever receive the code that was built.
const bundle = readFileSync(config.WORKER_BUNDLE_PATH);
const bundleSha256 = readFileSync(`${config.WORKER_BUNDLE_PATH}.sha256`, "utf8").trim();
if (sha256(bundle) !== bundleSha256) {
  throw new Error(
    `worker bundle at ${config.WORKER_BUNDLE_PATH} does not match its recorded SHA-256`,
  );
}

const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 4 });
const fleet = new SpriteFleet(config.SPRITES_TOKEN, config.SPRITE_LABELS.split(","));
const holderId = `${hostname()}:${process.pid}`;

function log(event: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`);
}

async function event(
  productionId: string,
  type: string,
  payload: Record<string, unknown>,
  generation: number | null = null,
): Promise<void> {
  await pool.query(
    "INSERT INTO events (production_id, type, payload, worker_generation) VALUES ($1, $2, $3, $4)",
    [productionId, type, payload, generation],
  );
}

async function launchWorker(
  productionId: string,
  fault: "induced" | "stale_lease" | null,
): Promise<void> {
  const short = productionId.replaceAll("-", "").slice(-8);
  const { rows } = await pool.query<{ generation: number }>(
    "SELECT worker_generation + 1 AS generation FROM productions WHERE id = $1",
    [productionId],
  );
  const spriteName = `${config.SPRITE_NAME_PREFIX}-${short}-g${rows[0]?.generation ?? 1}`;
  const provisioned = await provisionWorker(pool, {
    productionId,
    spriteName,
    bundleDigest: bundleSha256,
    ...(fault ? { replacingFault: fault } : {}),
  });
  try {
    await fleet.launch({
      spriteName,
      bundle,
      bundleSha256: bundleSha256,
      environment: {
        WORKER_API_BASE_URL: config.WORKER_API_BASE_URL,
        WORKER_BOOTSTRAP_NONCE: provisioned.bootstrapNonce,
        BOX_GATEWAY_URL: config.BOX_GATEWAY_URL,
        BOX_UPLOAD_GATEWAY_URL: config.BOX_UPLOAD_GATEWAY_URL,
        ASSEMBLYAI_GATEWAY_URL: config.ASSEMBLYAI_GATEWAY_URL,
        MODEL_GATEWAY_URL: config.MODEL_GATEWAY_URL,
      },
    });
    log("worker_launched", { productionId, spriteName, generation: provisioned.generation, fault });
  } catch (error) {
    await pool.query(
      "UPDATE workers SET state = 'retired', fault_kind = 'provision_failed', retired_at = now() WHERE id = $1 AND state = 'provisioning'",
      [provisioned.workerId],
    );
    await event(
      productionId,
      "worker.provision_failed",
      { spriteName, reason: (error as Error).message.slice(0, 200) },
      provisioned.generation,
    );
    throw error;
  }
}

// replacementsLeft counts workers started for the production's open job; a
// job that keeps losing workers is blocked rather than growing the fleet.
async function replacementsLeft(productionId: string): Promise<boolean> {
  const { rows } = await pool.query<{ job_id: string; replacements: number }>(
    `SELECT j.id AS job_id, (SELECT count(*)::int FROM workers w WHERE w.production_id = j.production_id AND w.created_at >= j.created_at) - 1 AS replacements
     FROM jobs j WHERE j.production_id = $1 AND j.state NOT IN ('completed', 'partial', 'failed', 'cancelled') LIMIT 1`,
    [productionId],
  );
  const job = rows[0];
  if (!job) return false;
  if (job.replacements < REPLACEMENTS_PER_JOB_MAX) return true;
  await pool.query(
    "UPDATE jobs SET state = 'blocked', error_code = 'WORKER_REPLACEMENTS_EXHAUSTED' WHERE id = $1",
    [job.job_id],
  );
  await event(productionId, "job.state", {
    state: "blocked",
    code: "WORKER_REPLACEMENTS_EXHAUSTED",
  });
  return false;
}

async function handleInterrupts(): Promise<void> {
  const { rows } = await pool.query<{
    id: string;
    production_id: string;
    sprite_name: string | null;
  }>(
    `SELECT i.id, i.production_id,
            (SELECT w.sprite_name FROM workers w JOIN productions p ON p.id = w.production_id AND w.generation = p.worker_generation
             WHERE w.production_id = i.production_id AND w.state = 'active') AS sprite_name
     FROM worker_interrupts i WHERE i.handled_at IS NULL LIMIT 5`,
  );
  for (const request of rows) {
    let outcome = "no active worker to interrupt";
    if (request.sprite_name) {
      await fleet
        .stop(request.sprite_name)
        .catch((error: Error) => log("interrupt_stop_failed", { reason: error.message }));
      await launchWorker(request.production_id, "induced");
      outcome = `stopped ${request.sprite_name} and started a replacement`;
    }
    await pool.query(
      "UPDATE worker_interrupts SET handled_at = now(), outcome = $2 WHERE id = $1",
      [request.id, outcome],
    );
  }
}

async function startDueWatches(): Promise<void> {
  const { rows } = await pool.query<{ production_id: string; interval_s: number }>(
    `SELECT production_id, interval_s FROM watch_configs
     WHERE enabled AND next_scan_at <= now() AND expires_at > now() LIMIT 10`,
  );
  for (const watch of rows) {
    await pool.query(
      "UPDATE watch_configs SET next_scan_at = now() + make_interval(secs => $2), last_scan_at = now() WHERE production_id = $1",
      [watch.production_id, watch.interval_s],
    );
    try {
      // A watch run is a prepare run: unchanged sources reuse their committed
      // work by key, so only new or changed footage costs anything.
      await startPreparation(
        pool,
        watch.production_id,
        { budgetLimitUsd: config.MAX_JOB_USD, mode: "draft" },
        config.MAX_JOB_USD,
      );
      await event(watch.production_id, "watch.scanned", { started: true });
    } catch (error) {
      log("watch_not_started", {
        productionId: watch.production_id,
        reason: (error as Error).message,
      });
    }
  }
  await pool.query(
    "UPDATE watch_configs SET enabled = false WHERE enabled AND expires_at <= now()",
  );
}

async function retireSprites(): Promise<void> {
  const { rows } = await pool.query<{
    id: string;
    sprite_name: string;
    production_id: string;
    reason: string;
  }>(
    `SELECT w.id, w.sprite_name, w.production_id,
            CASE WHEN w.state = 'fenced' THEN 'fenced' ELSE 'idle' END AS reason
     FROM workers w
     WHERE w.retired_at IS NULL AND (
       (w.state = 'fenced' AND w.lease_expires_at IS NULL AND w.created_at < now() - make_interval(secs => $1::double precision / 1000))
       OR (w.state = 'active' AND w.lease_expires_at < now() - make_interval(secs => $2::double precision / 1000)
           AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.production_id = w.production_id AND j.state NOT IN ('completed', 'partial', 'failed', 'cancelled'))))
     LIMIT 10`,
    [FENCED_RETIRE_MS, IDLE_RETIRE_MS],
  );
  for (const worker of rows) {
    await fleet
      .remove(worker.sprite_name)
      .catch((error: Error) =>
        log("sprite_delete_failed", { spriteName: worker.sprite_name, reason: error.message }),
      );
    await pool.query("UPDATE workers SET state = 'retired', retired_at = now() WHERE id = $1", [
      worker.id,
    ]);
    log("worker_retired", { spriteName: worker.sprite_name, reason: worker.reason });
  }
}

async function pass(): Promise<void> {
  const lease = await acquireSupervisorLease(pool, "supervisor", holderId, LEASE_TTL_MS);
  if (lease === null) return;
  await handleInterrupts();
  for (const worker of await expiredWorkers(pool)) {
    if (!(await replacementsLeft(worker.productionId))) continue;
    await event(
      worker.productionId,
      "worker.heartbeat_stale",
      { spriteName: worker.spriteName },
      worker.generation,
    );
    // The Sprite is often unreachable, which is why its lease expired; it is
    // already fenced, so a failed stop changes nothing and is only logged.
    await fleet
      .stop(worker.spriteName)
      .catch((error: Error) => log("stale_stop_failed", { reason: error.message }));
    await launchWorker(worker.productionId, "stale_lease");
  }
  for (const productionId of await productionsAwaitingWorker(pool)) {
    if (!(await replacementsLeft(productionId))) continue;
    await launchWorker(productionId, null);
  }
  await startDueWatches();
  await retireSprites();
}

await migrate(pool, config.MIGRATIONS_DIR);
log("supervisor_started", { holderId });
for (;;) {
  await pass().catch((error: Error) => log("pass_failed", { reason: error.message }));
  await new Promise((resolve) => setTimeout(resolve, PASS_MS));
}
