// Job control: which worker may act for a production, which tasks it may run,
// and which results become canonical.
//
// Execution is at-least-once; commitment is exactly-once. A task can run more
// than once (a worker dies after doing the work but before committing), but
// operations has one row per (production, operation key), so a second attempt
// either adopts the identical result or is refused.
//
// Fencing: productions.worker_generation names the only generation allowed to
// write. Every worker write takes the production row FOR SHARE and checks its
// generation; fencing takes it FOR UPDATE and increments it. The two lock
// modes conflict, so once a fence commits no older worker write can follow.
// Time comes from Postgres now(), never from worker clocks.

import { createHash, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";

export class StaleWorkerError extends Error {
  readonly code = "STALE_WORKER";
  constructor(detail: string) {
    super(`worker is no longer current: ${detail}`);
  }
}

export class LeaseLostError extends Error {
  readonly code = "LEASE_LOST";
  constructor(taskId: string) {
    super(`task ${taskId} lease is no longer held by this worker; drop its result`);
  }
}

export class ConflictingResultError extends Error {
  readonly code = "CONFLICTING_RESULT";
  constructor(operationKey: string) {
    super(`operation ${operationKey} already committed with a different output`);
  }
}

export interface WorkerIdentity {
  readonly workerId: string;
  readonly productionId: string;
  readonly generation: number;
}

export interface NewTask {
  readonly operationType: string;
  readonly operationKey: string;
  readonly input: unknown;
  readonly dependsOnKeys: readonly string[];
  // Tasks already in the job that must also wait for this new one. These are
  // barrier edges: the waiting task runs once this one ends, even if it
  // failed, so one corrupt source cannot stop every scene from being matched.
  readonly requiredByKeys?: readonly string[];
  readonly maxAttempts?: number;
}

export type JobKind = "PREPARE" | "WATCH_SCAN" | "REPLAN" | "DELIVER" | "RETRY";

const TERMINAL_JOB_STATES = ["completed", "partial", "failed", "cancelled"];
const CLAIMABLE_JOB_STATES = [
  "queued",
  "provisioning",
  "running",
  "waiting_provider",
  "recovering",
  "delivering",
];
const TASKS_PER_JOB_MAX = 5000;

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

export async function transaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await work(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function emit(
  client: PoolClient,
  productionId: string,
  type: string,
  payload: Record<string, unknown>,
  refs: { jobId?: string; taskId?: string; generation?: number } = {},
): Promise<void> {
  await client.query(
    "INSERT INTO events (production_id, job_id, task_id, worker_generation, type, payload) VALUES ($1, $2, $3, $4, $5, $6)",
    [productionId, refs.jobId ?? null, refs.taskId ?? null, refs.generation ?? null, type, payload],
  );
}

// insertTasks adds tasks to a job, resolving dependencies by operation key
// against tasks already in the job or in the same batch. A key already present
// is skipped, which makes re-running a scan idempotent.
async function insertTasks(
  client: PoolClient,
  jobId: string,
  productionId: string,
  tasks: readonly NewTask[],
): Promise<number> {
  if (tasks.length === 0) return 0;
  const { rows: count } = await client.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM tasks WHERE job_id = $1",
    [jobId],
  );
  if ((count[0]?.n ?? 0) + tasks.length > TASKS_PER_JOB_MAX) {
    throw new Error(`job ${jobId} would exceed ${TASKS_PER_JOB_MAX} tasks; split the production`);
  }
  let inserted = 0;
  for (const task of tasks) {
    const { rowCount } = await client.query(
      `INSERT INTO tasks (job_id, production_id, operation_type, operation_key, input, max_attempts)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (job_id, operation_key) DO NOTHING`,
      [
        jobId,
        productionId,
        task.operationType,
        task.operationKey,
        JSON.stringify(task.input),
        task.maxAttempts ?? 6,
      ],
    );
    inserted += rowCount ?? 0;
  }
  const keys = [
    ...new Set(
      tasks.flatMap((task) => [
        task.operationKey,
        ...task.dependsOnKeys,
        ...(task.requiredByKeys ?? []),
      ]),
    ),
  ];
  const { rows } = await client.query<{ id: string; operation_key: string; state: string }>(
    "SELECT id, operation_key, state FROM tasks WHERE job_id = $1 AND operation_key = ANY($2)",
    [jobId, keys],
  );
  const byKey = new Map(rows.map((row) => [row.operation_key, row]));
  const link = async (taskKey: string, dependsOnKey: string, toleratesFailure: boolean) => {
    const dependent = byKey.get(taskKey);
    const dependency = byKey.get(dependsOnKey);
    if (!dependent || !dependency) {
      throw new Error(`task ${taskKey} depends on unknown task ${dependsOnKey}`);
    }
    await client.query(
      `INSERT INTO task_dependencies (job_id, task_id, depends_on_id, tolerates_failure)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [jobId, dependent.id, dependency.id, toleratesFailure],
    );
  };
  for (const task of tasks) {
    for (const dependency of task.dependsOnKeys) await link(task.operationKey, dependency, false);
    for (const dependent of task.requiredByKeys ?? []) {
      // Adding a prerequisite to a task that has already started would let it
      // run without that input; the planner must only extend waiting tasks.
      if (byKey.get(dependent)?.state !== "pending") {
        throw new Error(
          `task ${dependent} already started; cannot add prerequisite ${task.operationKey}`,
        );
      }
      await link(dependent, task.operationKey, true);
    }
  }
  return inserted;
}

export async function createJob(
  pool: Pool,
  request: {
    productionId: string;
    kind: JobKind;
    budgetLimitUsd: string;
    tasks: readonly NewTask[];
    // Runs in the job's transaction to write rows that reference the new job
    // (its delivery) and return tasks whose inputs need its ID.
    prepare?: (client: PoolClient, jobId: string) => Promise<readonly NewTask[]>;
  },
): Promise<string> {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO jobs (installation_id, production_id, kind, state, budget_limit_usd)
       SELECT installation_id, id, $2, 'queued', $3 FROM productions WHERE id = $1 AND archived_at IS NULL
       RETURNING id`,
      [request.productionId, request.kind, request.budgetLimitUsd],
    );
    const jobId = rows[0]?.id;
    if (!jobId) throw new Error(`production ${request.productionId} does not exist or is archived`);
    const prepared = request.prepare ? await request.prepare(client, jobId) : [];
    await insertTasks(client, jobId, request.productionId, [...request.tasks, ...prepared]);
    await emit(client, request.productionId, "job.queued", { kind: request.kind }, { jobId });
    return jobId;
  });
}

export interface ProvisionedWorker extends WorkerIdentity {
  readonly bootstrapNonce: string;
}

// provisionWorker fences every earlier generation and registers the next
// one. The returned nonce is handed to the new Sprite once and exchanged for
// an active lease by bootstrapWorker.
export async function provisionWorker(
  pool: Pool,
  request: {
    productionId: string;
    spriteName: string;
    bundleDigest: string;
    replacingFault?: "induced" | "stale_lease";
  },
): Promise<ProvisionedWorker> {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<{ worker_generation: number }>(
      "UPDATE productions SET worker_generation = worker_generation + 1 WHERE id = $1 RETURNING worker_generation",
      [request.productionId],
    );
    const generation = rows[0]?.worker_generation;
    if (generation === undefined)
      throw new Error(`production ${request.productionId} does not exist`);
    const fenced = await client.query<{ generation: number; sprite_name: string }>(
      `UPDATE workers SET state = 'fenced', lease_expires_at = NULL, fault_kind = COALESCE(fault_kind, $2)
       WHERE production_id = $1 AND state IN ('provisioning', 'active') RETURNING generation, sprite_name`,
      [request.productionId, request.replacingFault ?? null],
    );
    // Expire the fenced generation's task leases now, so the replacement can
    // claim them immediately instead of waiting out each lease.
    await client.query(
      "UPDATE tasks SET lease_expires_at = now() WHERE production_id = $1 AND state IN ('leased', 'waiting_provider') AND lease_generation < $2",
      [request.productionId, generation],
    );
    for (const worker of fenced.rows) {
      await emit(
        client,
        request.productionId,
        "worker.fenced",
        { spriteName: worker.sprite_name, fault: request.replacingFault ?? null },
        { generation: worker.generation },
      );
    }
    const bootstrapNonce = newSecret();
    const { rows: inserted } = await client.query<{ id: string }>(
      `INSERT INTO workers (production_id, generation, sprite_name, state, bundle_digest, bootstrap_nonce_hash)
       VALUES ($1, $2, $3, 'provisioning', $4, $5) RETURNING id`,
      [
        request.productionId,
        generation,
        request.spriteName,
        request.bundleDigest,
        sha256Hex(bootstrapNonce),
      ],
    );
    const workerId = inserted[0]?.id;
    if (!workerId) throw new Error("insert worker returned no row");
    await emit(
      client,
      request.productionId,
      "worker.provisioning",
      { spriteName: request.spriteName },
      { generation },
    );
    return { workerId, productionId: request.productionId, generation, bootstrapNonce };
  });
}

export async function bootstrapWorker(
  pool: Pool,
  bootstrapNonce: string,
  leaseTtlMs: number,
): Promise<WorkerIdentity> {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string; production_id: string; generation: number }>(
      `UPDATE workers w SET state = 'active', bootstrap_nonce_hash = NULL, last_heartbeat_at = now(),
         lease_expires_at = now() + make_interval(secs => $2::double precision / 1000)
       FROM productions p
       WHERE w.bootstrap_nonce_hash = $1 AND w.state = 'provisioning'
         AND p.id = w.production_id AND p.worker_generation = w.generation
       RETURNING w.id, w.production_id, w.generation`,
      [sha256Hex(bootstrapNonce), leaseTtlMs],
    );
    const worker = rows[0];
    if (!worker)
      throw new StaleWorkerError("bootstrap nonce is unknown, used, or for a fenced generation");
    await emit(client, worker.production_id, "worker.ready", {}, { generation: worker.generation });
    return {
      workerId: worker.id,
      productionId: worker.production_id,
      generation: worker.generation,
    };
  });
}

// lockCurrent takes the production row FOR SHARE and proves the caller is the
// active current generation. Every worker write starts here.
async function lockCurrent(client: PoolClient, worker: WorkerIdentity): Promise<void> {
  const { rows } = await client.query<{ ok: boolean }>(
    `SELECT (p.worker_generation = $2 AND w.state = 'active' AND w.lease_expires_at > now()) AS ok
     FROM productions p JOIN workers w ON w.production_id = p.id
     WHERE p.id = $1 AND w.id = $3 FOR SHARE OF p`,
    [worker.productionId, worker.generation, worker.workerId],
  );
  if (!rows[0]?.ok)
    throw new StaleWorkerError(
      `generation ${worker.generation} of production ${worker.productionId}`,
    );
}

export async function heartbeat(
  pool: Pool,
  worker: WorkerIdentity,
  leaseTtlMs: number,
): Promise<void> {
  await transaction(pool, async (client) => {
    await lockCurrent(client, worker);
    await client.query(
      `UPDATE workers SET last_heartbeat_at = now(),
         lease_expires_at = now() + make_interval(secs => $2::double precision / 1000) WHERE id = $1`,
      [worker.workerId, leaseTtlMs],
    );
  });
}

export interface ProviderRequest {
  readonly provider: "assemblyai" | "model" | "box";
  readonly operation: string;
  readonly externalId: string | null;
  readonly status: "sending" | "acknowledged" | "completed" | "failed" | "ambiguous";
  readonly attempt: number;
}

export interface ClaimedTask {
  readonly taskId: string;
  readonly jobId: string;
  readonly leaseToken: string;
  readonly operationType: string;
  readonly operationKey: string;
  readonly input: unknown;
  readonly attempt: number;
  // Requests earlier attempts sent. A worker must reconcile these before
  // sending a new paid request.
  readonly priorRequests: readonly ProviderRequest[];
}

export async function claimTasks(
  pool: Pool,
  worker: WorkerIdentity,
  request: { operationTypes: readonly string[]; limit: number; leaseTtlMs: number },
): Promise<ClaimedTask[]> {
  if (request.limit < 1 || request.limit > 16)
    throw new Error(`claim limit ${request.limit} must be 1..16`);
  return transaction(pool, async (client) => {
    await lockCurrent(client, worker);
    const { rows } = await client.query<{
      id: string;
      job_id: string;
      operation_type: string;
      operation_key: string;
      input: unknown;
      attempt: number;
    }>(
      `SELECT t.id, t.job_id, t.operation_type, t.operation_key, t.input, t.attempt
       FROM tasks t JOIN jobs j ON j.id = t.job_id
       WHERE t.production_id = $1 AND j.state = ANY($2) AND t.operation_type = ANY($3)
         AND t.attempt < t.max_attempts
         AND ((t.state IN ('pending', 'retry_scheduled') AND t.next_attempt_at <= now())
           OR (t.state IN ('leased', 'waiting_provider') AND t.lease_expires_at <= now()))
         AND NOT EXISTS (
           SELECT 1 FROM task_dependencies d JOIN tasks p ON p.id = d.depends_on_id
           WHERE d.task_id = t.id AND p.state NOT IN ('succeeded', 'skipped')
             AND NOT (d.tolerates_failure AND p.state = 'failed'))
       ORDER BY t.created_at, t.id LIMIT $4
       FOR UPDATE OF t SKIP LOCKED`,
      [worker.productionId, CLAIMABLE_JOB_STATES, request.operationTypes, request.limit],
    );
    const claimed: ClaimedTask[] = [];
    for (const row of rows) {
      const leaseToken = newSecret();
      await client.query(
        `UPDATE tasks SET state = 'leased', attempt = attempt + 1, lease_token_hash = $2, lease_generation = $3,
           lease_expires_at = now() + make_interval(secs => $4::double precision / 1000), updated_at = now()
         WHERE id = $1`,
        [row.id, sha256Hex(leaseToken), worker.generation, request.leaseTtlMs],
      );
      const prior = await client.query<{
        provider: ProviderRequest["provider"];
        operation: string;
        external_id: string | null;
        status: ProviderRequest["status"];
        attempt: number;
      }>(
        "SELECT provider, operation, external_id, status, attempt FROM provider_requests WHERE task_id = $1 ORDER BY created_at",
        [row.id],
      );
      await client.query(
        "UPDATE jobs SET state = 'running', started_at = COALESCE(started_at, now()) WHERE id = $1 AND state IN ('queued', 'provisioning', 'recovering')",
        [row.job_id],
      );
      await emit(
        client,
        worker.productionId,
        "task.started",
        { operation: row.operation_type, attempt: row.attempt + 1 },
        { jobId: row.job_id, taskId: row.id, generation: worker.generation },
      );
      claimed.push({
        taskId: row.id,
        jobId: row.job_id,
        leaseToken,
        operationType: row.operation_type,
        operationKey: row.operation_key,
        input: row.input,
        attempt: row.attempt + 1,
        priorRequests: prior.rows.map((p) => ({
          provider: p.provider,
          operation: p.operation,
          externalId: p.external_id,
          status: p.status,
          attempt: p.attempt,
        })),
      });
    }
    return claimed;
  });
}

// lockTask proves the caller still holds this task's lease.
async function lockTask(
  client: PoolClient,
  worker: WorkerIdentity,
  taskId: string,
  leaseToken: string,
): Promise<{
  jobId: string;
  attempt: number;
  operationKey: string;
  operationType: string;
  input: unknown;
}> {
  const { rows } = await client.query<{
    job_id: string;
    attempt: number;
    operation_key: string;
    operation_type: string;
    input: unknown;
  }>(
    `SELECT job_id, attempt, operation_key, operation_type, input FROM tasks
     WHERE id = $1 AND production_id = $2 AND lease_token_hash = $3 AND lease_generation = $4
       AND state IN ('leased', 'waiting_provider') AND lease_expires_at > now()
     FOR UPDATE`,
    [taskId, worker.productionId, sha256Hex(leaseToken), worker.generation],
  );
  const task = rows[0];
  if (!task) throw new LeaseLostError(taskId);
  return {
    jobId: task.job_id,
    attempt: task.attempt,
    operationKey: task.operation_key,
    operationType: task.operation_type,
    input: task.input,
  };
}

export async function renewTask(
  pool: Pool,
  worker: WorkerIdentity,
  lease: { taskId: string; leaseToken: string },
  request: { leaseTtlMs: number; waitingProvider: boolean },
): Promise<void> {
  await transaction(pool, async (client) => {
    await lockCurrent(client, worker);
    const task = await lockTask(client, worker, lease.taskId, lease.leaseToken);
    await client.query(
      `UPDATE tasks SET state = $2, lease_expires_at = now() + make_interval(secs => $3::double precision / 1000), updated_at = now() WHERE id = $1`,
      [lease.taskId, request.waitingProvider ? "waiting_provider" : "leased", request.leaseTtlMs],
    );
    if (request.waitingProvider) {
      await emit(
        client,
        worker.productionId,
        "task.waiting",
        { operation: task.operationType },
        { jobId: task.jobId, taskId: lease.taskId, generation: worker.generation },
      );
    }
  });
}

// recordProviderRequest persists a paid call before it is sent ('sending')
// and again once the provider acknowledges it, so its ID survives the worker.
export async function recordProviderRequest(
  pool: Pool,
  worker: WorkerIdentity,
  lease: { taskId: string; leaseToken: string },
  request: {
    provider: ProviderRequest["provider"];
    operation: string;
    externalId: string | null;
    status: ProviderRequest["status"];
    estimatedUsd: string;
  },
): Promise<void> {
  await transaction(pool, async (client) => {
    await lockCurrent(client, worker);
    const task = await lockTask(client, worker, lease.taskId, lease.leaseToken);
    await client.query(
      `INSERT INTO provider_requests (task_id, attempt, provider, operation, external_id, status, estimated_usd)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (task_id, attempt, operation) DO UPDATE
         SET external_id = COALESCE(EXCLUDED.external_id, provider_requests.external_id), status = EXCLUDED.status, updated_at = now()`,
      [
        lease.taskId,
        task.attempt,
        request.provider,
        request.operation,
        request.externalId,
        request.status,
        request.estimatedUsd,
      ],
    );
  });
}

export interface TaskResult {
  readonly output: unknown;
  readonly receiptBoxItemId: string | null;
  readonly receiptSha256: string | null;
}

// A Projection runs inside the commit transaction: it writes the result into
// editorial tables and returns follow-on tasks, so a result, its projection
// and the work it unlocks become visible together or not at all. It runs for
// adopted results too, because a reused result still has to unlock this job.
export type Projection = (
  client: PoolClient,
  commit: {
    operationId: string;
    adopted: boolean;
    jobId: string;
    operationType: string;
    input: unknown;
  },
) => Promise<readonly NewTask[]>;

export async function commitTask(
  pool: Pool,
  worker: WorkerIdentity,
  lease: { taskId: string; leaseToken: string },
  result: TaskResult,
  project?: Projection,
): Promise<{ operationId: string; adopted: boolean }> {
  return transaction(pool, async (client) => {
    await lockCurrent(client, worker);
    const task = await lockTask(client, worker, lease.taskId, lease.leaseToken);
    const outputJson = JSON.stringify(result.output);
    const outputSha256 = sha256Hex(outputJson);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO operations (production_id, operation_key, operation_type, output, output_sha256, receipt_box_item_id, receipt_sha256, worker_id, generation)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (production_id, operation_key) DO NOTHING RETURNING id`,
      [
        worker.productionId,
        task.operationKey,
        task.operationType,
        outputJson,
        outputSha256,
        result.receiptBoxItemId,
        result.receiptSha256,
        worker.workerId,
        worker.generation,
      ],
    );
    let operationId = inserted.rows[0]?.id;
    let adopted = false;
    if (!operationId) {
      const existing = await client.query<{
        id: string;
        output_sha256: string;
        invalidated_at: Date | null;
      }>(
        "SELECT id, output_sha256, invalidated_at FROM operations WHERE production_id = $1 AND operation_key = $2",
        [worker.productionId, task.operationKey],
      );
      const row = existing.rows[0];
      if (!row || row.invalidated_at !== null || row.output_sha256 !== outputSha256)
        throw new ConflictingResultError(task.operationKey);
      operationId = row.id;
      adopted = true;
    }
    await client.query(
      "UPDATE tasks SET state = 'succeeded', operation_id = $2, lease_token_hash = NULL, lease_expires_at = NULL, error = NULL, updated_at = now() WHERE id = $1",
      [lease.taskId, operationId],
    );
    const spawn = project
      ? await project(client, {
          operationId,
          adopted,
          jobId: task.jobId,
          operationType: task.operationType,
          input: task.input,
        })
      : [];
    await insertTasks(client, task.jobId, worker.productionId, spawn);
    await emit(
      client,
      worker.productionId,
      "task.confirmed",
      { operation: task.operationType, adopted },
      { jobId: task.jobId, taskId: lease.taskId, generation: worker.generation },
    );
    await settleJob(client, worker.productionId, task.jobId);
    return { operationId, adopted };
  });
}

// findOperation returns a live canonical result for a key, so a task whose
// work another job already committed (an unchanged source's transcript) can
// reuse it instead of paying again.
export async function findOperation(
  pool: Pool,
  productionId: string,
  operationKey: string,
): Promise<{ id: string; output: unknown } | null> {
  const { rows } = await pool.query<{ id: string; output: unknown }>(
    "SELECT id, output FROM operations WHERE production_id = $1 AND operation_key = $2 AND invalidated_at IS NULL",
    [productionId, operationKey],
  );
  return rows[0] ?? null;
}

export async function failTask(
  pool: Pool,
  worker: WorkerIdentity,
  lease: { taskId: string; leaseToken: string },
  failure: { code: string; message: string; retryable: boolean; retryAfterMs?: number },
): Promise<"retry_scheduled" | "failed" | "blocked"> {
  return transaction(pool, async (client) => {
    await lockCurrent(client, worker);
    const task = await lockTask(client, worker, lease.taskId, lease.leaseToken);
    const { rows } = await client.query<{ max_attempts: number }>(
      "SELECT max_attempts FROM tasks WHERE id = $1",
      [lease.taskId],
    );
    const attemptsLeft = task.attempt < (rows[0]?.max_attempts ?? 1);
    const state =
      failure.code === "AMBIGUOUS_PROVIDER_REQUEST" || failure.code === "AUTH_REVOKED"
        ? "blocked"
        : failure.retryable && attemptsLeft
          ? "retry_scheduled"
          : "failed";
    // Exponential backoff 1, 2, 4 ... capped at 60 s, unless the provider said when.
    const delayMs = failure.retryAfterMs ?? Math.min(60_000, 1000 * 2 ** (task.attempt - 1));
    await client.query(
      `UPDATE tasks SET state = $2, error = $3, lease_token_hash = NULL, lease_expires_at = NULL,
         next_attempt_at = now() + make_interval(secs => $4::double precision / 1000), updated_at = now() WHERE id = $1`,
      [
        lease.taskId,
        state,
        { code: failure.code, message: failure.message.slice(0, 500) },
        delayMs,
      ],
    );
    const type = state === "retry_scheduled" ? "task.retry_scheduled" : "task.failed";
    await emit(
      client,
      worker.productionId,
      type,
      {
        operation: task.operationType,
        code: failure.code,
        attempt: task.attempt,
        delayMs: state === "retry_scheduled" ? delayMs : null,
      },
      { jobId: task.jobId, taskId: lease.taskId, generation: worker.generation },
    );
    if (state === "blocked")
      await client.query("UPDATE jobs SET state = 'blocked', error_code = $2 WHERE id = $1", [
        task.jobId,
        failure.code,
      ]);
    if (state === "failed") await skipDependents(client, lease.taskId);
    await settleJob(client, worker.productionId, task.jobId);
    return state;
  });
}

// skipDependents marks everything downstream of a failed task as skipped, so
// one corrupt source cannot hold the job open; other sources continue.
async function skipDependents(client: PoolClient, taskId: string): Promise<void> {
  await client.query(
    `WITH RECURSIVE downstream AS (
       SELECT task_id FROM task_dependencies WHERE depends_on_id = $1 AND NOT tolerates_failure
       UNION SELECT d.task_id FROM task_dependencies d JOIN downstream ds ON d.depends_on_id = ds.task_id
       WHERE NOT d.tolerates_failure)
     UPDATE tasks SET state = 'skipped', updated_at = now()
     WHERE id IN (SELECT task_id FROM downstream) AND state IN ('pending', 'retry_scheduled')`,
    [taskId],
  );
}

// settleJob closes a job once no task can make progress: completed when every
// task succeeded, partial when some failed or were skipped, failed when
// nothing succeeded.
async function settleJob(client: PoolClient, productionId: string, jobId: string): Promise<void> {
  const { rows } = await client.query<{
    open: number;
    succeeded: number;
    failed: number;
    total: number;
    state: string;
  }>(
    `SELECT count(*) FILTER (WHERE t.state IN ('pending', 'leased', 'waiting_provider', 'retry_scheduled', 'blocked'))::int AS open,
            count(*) FILTER (WHERE t.state = 'succeeded')::int AS succeeded,
            count(*) FILTER (WHERE t.state IN ('failed', 'skipped'))::int AS failed,
            count(*)::int AS total, j.state
     FROM jobs j LEFT JOIN tasks t ON t.job_id = j.id WHERE j.id = $1 GROUP BY j.state`,
    [jobId],
  );
  const summary = rows[0];
  if (!summary || summary.open > 0 || TERMINAL_JOB_STATES.includes(summary.state)) return;
  const state = summary.failed === 0 ? "completed" : summary.succeeded > 0 ? "partial" : "failed";
  await client.query("UPDATE jobs SET state = $2, finished_at = now() WHERE id = $1", [
    jobId,
    state,
  ]);
  await emit(
    client,
    productionId,
    "job.state",
    { state, succeeded: summary.succeeded, failed: summary.failed, total: summary.total },
    { jobId },
  );
}

export interface ExpiredWorker {
  readonly workerId: string;
  readonly productionId: string;
  readonly generation: number;
  readonly spriteName: string;
}

// expiredWorkers lists current workers whose lease ran out while their
// production still has open work: candidates for replacement.
export async function expiredWorkers(pool: Pool): Promise<ExpiredWorker[]> {
  const { rows } = await pool.query<{
    id: string;
    production_id: string;
    generation: number;
    sprite_name: string;
  }>(
    `SELECT w.id, w.production_id, w.generation, w.sprite_name
     FROM workers w JOIN productions p ON p.id = w.production_id AND p.worker_generation = w.generation
     WHERE w.state = 'active' AND w.lease_expires_at <= now()
       AND EXISTS (SELECT 1 FROM jobs j WHERE j.production_id = p.id AND j.state <> ALL($1))
     LIMIT 50`,
    [TERMINAL_JOB_STATES],
  );
  return rows.map((row) => ({
    workerId: row.id,
    productionId: row.production_id,
    generation: row.generation,
    spriteName: row.sprite_name,
  }));
}

// productionsAwaitingWorker lists productions with an open job and no
// current worker that is active or still provisioning.
export async function productionsAwaitingWorker(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT p.id FROM productions p
     WHERE EXISTS (SELECT 1 FROM jobs j WHERE j.production_id = p.id AND j.state = ANY($1))
       AND NOT EXISTS (SELECT 1 FROM workers w WHERE w.production_id = p.id AND w.generation = p.worker_generation
                       AND w.state IN ('active', 'provisioning'))
     LIMIT 50`,
    [CLAIMABLE_JOB_STATES],
  );
  return rows.map((row) => row.id);
}

// acquireSupervisorLease lets exactly one supervisor act at a time. It
// returns the fencing counter while held, or null when another holder has it.
export async function acquireSupervisorLease(
  pool: Pool,
  key: string,
  holderId: string,
  ttlMs: number,
): Promise<number | null> {
  const { rows } = await pool.query<{ fencing_counter: string }>(
    `INSERT INTO supervisor_leases (lease_key, holder_id, expires_at)
     VALUES ($1, $2, now() + make_interval(secs => $3::double precision / 1000))
     ON CONFLICT (lease_key) DO UPDATE
       SET holder_id = EXCLUDED.holder_id, expires_at = EXCLUDED.expires_at,
           fencing_counter = supervisor_leases.fencing_counter + (supervisor_leases.holder_id <> EXCLUDED.holder_id)::int
       WHERE supervisor_leases.holder_id = EXCLUDED.holder_id OR supervisor_leases.expires_at <= now()
     RETURNING fencing_counter`,
    [key, holderId, ttlMs],
  );
  return rows[0] ? Number(rows[0].fencing_counter) : null;
}

export interface ControlEvent {
  readonly seq: string;
  readonly type: string;
  readonly jobId: string | null;
  readonly taskId: string | null;
  readonly workerGeneration: number | null;
  readonly payload: Record<string, unknown>;
  readonly at: string;
}

export async function eventsAfter(
  pool: Pool,
  productionId: string,
  afterSeq: string,
  limit: number,
): Promise<ControlEvent[]> {
  const { rows } = await pool.query<{
    seq: string;
    type: string;
    job_id: string | null;
    task_id: string | null;
    worker_generation: number | null;
    payload: Record<string, unknown>;
    created_at: Date;
  }>(
    "SELECT seq::text, type, job_id, task_id, worker_generation, payload, created_at FROM events WHERE production_id = $1 AND seq > $2 ORDER BY seq LIMIT $3",
    [productionId, afterSeq, Math.min(Math.max(limit, 1), 500)],
  );
  return rows.map((row) => ({
    seq: row.seq,
    type: row.type,
    jobId: row.job_id,
    taskId: row.task_id,
    workerGeneration: row.worker_generation,
    payload: row.payload,
    at: row.created_at.toISOString(),
  }));
}
