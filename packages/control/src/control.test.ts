// Integration tests against a real PostgreSQL. Each run creates and drops
// its own database. Set CONTROL_DATABASE_URL to a server where the user can
// create databases (compose.yaml provides one on port 54391).

import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import {
  acquireSupervisorLease,
  bootstrapWorker,
  ConflictingResultError,
  claimTasks,
  commitTask,
  createJob,
  eventsAfter,
  expiredWorkers,
  failTask,
  heartbeat,
  LeaseLostError,
  productionsAwaitingWorker,
  provisionWorker,
  recordProviderRequest,
  StaleWorkerError,
  sha256Hex,
  type WorkerIdentity,
} from "./control.js";
import { migrate } from "./migrate.js";

const serverUrl =
  process.env.CONTROL_DATABASE_URL ?? "postgres://rushes:rushes-local-only@127.0.0.1:54391/rushes";
const migrations = resolve(import.meta.dirname, "../../../db/migrations");
const databaseName = `rushes_test_${randomBytes(4).toString("hex")}`;
const lease = { leaseTtlMs: 45_000 };
const bundle = "b".repeat(64);
let admin: pg.Pool;
let pool: pg.Pool;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: serverUrl, max: 1 });
  await admin.query(`CREATE DATABASE ${databaseName}`);
  const url = new URL(serverUrl);
  url.pathname = `/${databaseName}`;
  pool = new pg.Pool({ connectionString: url.toString(), max: 10 });
  await migrate(pool, migrations);
});

afterAll(async () => {
  await pool?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
  await admin?.end();
});

const key = (label: string) => sha256Hex(`${label}:${randomBytes(8).toString("hex")}`);

let productionId: string;
beforeEach(async () => {
  const { rows: installation } = await pool.query<{ id: string }>(
    "INSERT INTO installations (mode) VALUES ('demo') RETURNING id",
  );
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO productions (installation_id, title, slug, source_root_item_id, output_root_item_id) VALUES ($1, 'Flood', 'flood', 'src', 'out') RETURNING id",
    [installation[0]?.id],
  );
  productionId = rows[0]?.id ?? "";
});

async function activeWorker(fault?: "induced" | "stale_lease"): Promise<WorkerIdentity> {
  const provisioned = await provisionWorker(pool, {
    productionId,
    spriteName: `rushes-test-${randomBytes(4).toString("hex")}`,
    bundleDigest: bundle,
    ...(fault ? { replacingFault: fault } : {}),
  });
  return bootstrapWorker(pool, provisioned.bootstrapNonce, 45_000);
}

async function chainJob() {
  const scan = key("scan");
  const ingest = key("ingest");
  const jobId = await createJob(pool, {
    productionId,
    kind: "PREPARE",
    budgetLimitUsd: "3.00",
    tasks: [
      { operationType: "SCAN", operationKey: scan, input: { folder: "src" }, dependsOnKeys: [] },
      {
        operationType: "INGEST",
        operationKey: ingest,
        input: { item: "1" },
        dependsOnKeys: [scan],
        maxAttempts: 2,
      },
    ],
  });
  return { jobId, scan, ingest };
}

const result = (output: unknown) => ({
  output,
  receiptBoxItemId: null,
  receiptSha256: null,
});

test("migrations are idempotent", async () => {
  expect(await migrate(pool, migrations)).toEqual([]);
});

describe("worker bootstrap", () => {
  test("a bootstrap nonce works once", async () => {
    const provisioned = await provisionWorker(pool, {
      productionId,
      spriteName: "rushes-once",
      bundleDigest: bundle,
    });
    await bootstrapWorker(pool, provisioned.bootstrapNonce, 45_000);
    await expect(bootstrapWorker(pool, provisioned.bootstrapNonce, 45_000)).rejects.toBeInstanceOf(
      StaleWorkerError,
    );
  });

  test("a fenced generation cannot bootstrap", async () => {
    const first = await provisionWorker(pool, {
      productionId,
      spriteName: "rushes-first",
      bundleDigest: bundle,
    });
    await provisionWorker(pool, {
      productionId,
      spriteName: "rushes-second",
      bundleDigest: bundle,
    });
    await expect(bootstrapWorker(pool, first.bootstrapNonce, 45_000)).rejects.toBeInstanceOf(
      StaleWorkerError,
    );
  });
});

describe("claiming", () => {
  test("a task waits for its dependency, then becomes claimable", async () => {
    const worker = await activeWorker();
    const { scan, ingest } = await chainJob();
    const first = await claimTasks(pool, worker, {
      operationTypes: ["SCAN", "INGEST"],
      limit: 4,
      ...lease,
    });
    expect(first.map((task) => task.operationKey)).toEqual([scan]);
    await commitTask(pool, worker, first[0] as never, result({ files: 1 }));
    const second = await claimTasks(pool, worker, {
      operationTypes: ["SCAN", "INGEST"],
      limit: 4,
      ...lease,
    });
    expect(second.map((task) => task.operationKey)).toEqual([ingest]);
  });

  test("concurrent claims never hand out the same task twice", async () => {
    const worker = await activeWorker();
    await createJob(pool, {
      productionId,
      kind: "PREPARE",
      budgetLimitUsd: "1",
      tasks: Array.from({ length: 12 }, (_, index) => ({
        operationType: "PROBE",
        operationKey: key(`p${index}`),
        input: {},
        dependsOnKeys: [],
      })),
    });
    const batches = await Promise.all(
      Array.from({ length: 6 }, () =>
        claimTasks(pool, worker, { operationTypes: ["PROBE"], limit: 3, ...lease }),
      ),
    );
    const ids = batches.flat().map((task) => task.taskId);
    expect(ids).toHaveLength(12);
    expect(new Set(ids).size).toBe(12);
  });

  test("claiming rejects a lease limit outside 1..16", async () => {
    const worker = await activeWorker();
    await expect(
      claimTasks(pool, worker, { operationTypes: ["SCAN"], limit: 100, ...lease }),
    ).rejects.toThrow(/1\.\.16/);
  });
});

describe("fencing", () => {
  test("a replaced worker cannot claim, heartbeat or commit, and its task moves to the replacement", async () => {
    const old = await activeWorker();
    const { scan } = await chainJob();
    const [task] = await claimTasks(pool, old, { operationTypes: ["SCAN"], limit: 1, ...lease });
    if (!task) throw new Error("expected a claimed task");

    const replacement = await activeWorker("induced");
    await expect(commitTask(pool, old, task, result({ files: 1 }))).rejects.toBeInstanceOf(
      StaleWorkerError,
    );
    await expect(heartbeat(pool, old, 45_000)).rejects.toBeInstanceOf(StaleWorkerError);
    await expect(
      claimTasks(pool, old, { operationTypes: ["SCAN"], limit: 1, ...lease }),
    ).rejects.toBeInstanceOf(StaleWorkerError);

    const [moved] = await claimTasks(pool, replacement, {
      operationTypes: ["SCAN"],
      limit: 1,
      ...lease,
    });
    expect(moved?.operationKey).toBe(scan);
    expect(moved?.attempt).toBe(2);
    await commitTask(pool, replacement, moved as never, result({ files: 1 }));

    const { rows } = await pool.query(
      "SELECT generation, state, fault_kind FROM workers WHERE production_id = $1 ORDER BY generation",
      [productionId],
    );
    expect(rows).toEqual([
      { generation: 1, state: "fenced", fault_kind: "induced" },
      { generation: 2, state: "active", fault_kind: null },
    ]);
  });

  test("a commit with a lost lease is refused even for the current worker", async () => {
    const worker = await activeWorker();
    await chainJob();
    const [task] = await claimTasks(pool, worker, { operationTypes: ["SCAN"], limit: 1, ...lease });
    if (!task) throw new Error("expected a claimed task");
    await expect(
      commitTask(pool, worker, { taskId: task.taskId, leaseToken: "forged" }, result({})),
    ).rejects.toBeInstanceOf(LeaseLostError);
  });
});

describe("exactly-once commitment", () => {
  test("an identical result from another job is adopted, a different one is refused", async () => {
    const worker = await activeWorker();
    const shared = key("transcript");
    const makeJob = () =>
      createJob(pool, {
        productionId,
        kind: "PREPARE",
        budgetLimitUsd: "1",
        tasks: [
          { operationType: "TRANSCRIBE", operationKey: shared, input: {}, dependsOnKeys: [] },
        ],
      });

    await makeJob();
    const [first] = await claimTasks(pool, worker, {
      operationTypes: ["TRANSCRIBE"],
      limit: 1,
      ...lease,
    });
    const committed = await commitTask(pool, worker, first as never, result({ words: 10 }));
    expect(committed.adopted).toBe(false);

    await makeJob();
    const [second] = await claimTasks(pool, worker, {
      operationTypes: ["TRANSCRIBE"],
      limit: 1,
      ...lease,
    });
    const adopted = await commitTask(pool, worker, second as never, result({ words: 10 }));
    expect(adopted).toEqual({ operationId: committed.operationId, adopted: true });

    await makeJob();
    const [third] = await claimTasks(pool, worker, {
      operationTypes: ["TRANSCRIBE"],
      limit: 1,
      ...lease,
    });
    await expect(
      commitTask(pool, worker, third as never, result({ words: 11 })),
    ).rejects.toBeInstanceOf(ConflictingResultError);
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM operations WHERE operation_key = $1",
      [shared],
    );
    expect(rows[0]).toEqual({ n: 1 });
  });

  test("spawned tasks are created atomically with the result and depend on it", async () => {
    const worker = await activeWorker();
    const scan = key("scan");
    await createJob(pool, {
      productionId,
      kind: "PREPARE",
      budgetLimitUsd: "1",
      tasks: [{ operationType: "SCAN", operationKey: scan, input: {}, dependsOnKeys: [] }],
    });
    const [task] = await claimTasks(pool, worker, { operationTypes: ["SCAN"], limit: 1, ...lease });
    const probes = [key("a"), key("b")];
    await commitTask(pool, worker, task as never, result({ files: 2 }), async () =>
      probes.map((operationKey) => ({
        operationType: "PROBE",
        operationKey,
        input: {},
        dependsOnKeys: [scan],
      })),
    );
    const claimed = await claimTasks(pool, worker, {
      operationTypes: ["PROBE"],
      limit: 4,
      ...lease,
    });
    expect(claimed.map((t) => t.operationKey).sort()).toEqual([...probes].sort());
  });
});

describe("failure handling", () => {
  test("retries with backoff, then fails, and settles the job as partial", async () => {
    const worker = await activeWorker();
    const { jobId } = await chainJob();
    const [scan] = await claimTasks(pool, worker, { operationTypes: ["SCAN"], limit: 1, ...lease });
    await commitTask(pool, worker, scan as never, result({}));

    const [ingest] = await claimTasks(pool, worker, {
      operationTypes: ["INGEST"],
      limit: 1,
      ...lease,
    });
    expect(
      await failTask(pool, worker, ingest as never, {
        code: "BOX_503",
        message: "unavailable",
        retryable: true,
        retryAfterMs: 0,
      }),
    ).toBe("retry_scheduled");
    const [retry] = await claimTasks(pool, worker, {
      operationTypes: ["INGEST"],
      limit: 1,
      ...lease,
    });
    expect(retry?.attempt).toBe(2);
    expect(
      await failTask(pool, worker, retry as never, {
        code: "BOX_503",
        message: "unavailable",
        retryable: true,
      }),
    ).toBe("failed");

    const { rows } = await pool.query("SELECT state FROM jobs WHERE id = $1", [jobId]);
    expect(rows[0]).toEqual({ state: "partial" });
  });

  test("an ambiguous paid request blocks the job instead of retrying", async () => {
    const worker = await activeWorker();
    const { jobId } = await chainJob();
    const [scan] = await claimTasks(pool, worker, { operationTypes: ["SCAN"], limit: 1, ...lease });
    expect(
      await failTask(pool, worker, scan as never, {
        code: "AMBIGUOUS_PROVIDER_REQUEST",
        message: "no response",
        retryable: true,
      }),
    ).toBe("blocked");
    const { rows } = await pool.query("SELECT state, error_code FROM jobs WHERE id = $1", [jobId]);
    expect(rows[0]).toEqual({ state: "blocked", error_code: "AMBIGUOUS_PROVIDER_REQUEST" });
    expect(
      await claimTasks(pool, worker, { operationTypes: ["SCAN", "INGEST"], limit: 4, ...lease }),
    ).toEqual([]);
  });

  test("an acknowledged provider request is handed to the next attempt", async () => {
    const old = await activeWorker();
    await chainJob();
    const [scan] = await claimTasks(pool, old, { operationTypes: ["SCAN"], limit: 1, ...lease });
    await recordProviderRequest(pool, old, scan as never, {
      provider: "assemblyai",
      operation: "transcript.submit",
      externalId: null,
      status: "sending",
      estimatedUsd: "0.02",
    });
    await recordProviderRequest(pool, old, scan as never, {
      provider: "assemblyai",
      operation: "transcript.submit",
      externalId: "tr_123",
      status: "acknowledged",
      estimatedUsd: "0.02",
    });

    const replacement = await activeWorker("stale_lease");
    const [moved] = await claimTasks(pool, replacement, {
      operationTypes: ["SCAN"],
      limit: 1,
      ...lease,
    });
    expect(moved?.priorRequests).toEqual([
      {
        provider: "assemblyai",
        operation: "transcript.submit",
        externalId: "tr_123",
        status: "acknowledged",
        attempt: 1,
      },
    ]);
  });
});

describe("supervision", () => {
  test("an expired worker with open work is reported for replacement", async () => {
    const worker = await activeWorker();
    await chainJob();
    expect(await expiredWorkers(pool)).not.toContainEqual(
      expect.objectContaining({ workerId: worker.workerId }),
    );
    await pool.query(
      "UPDATE workers SET lease_expires_at = now() - interval '1 second' WHERE id = $1",
      [worker.workerId],
    );
    expect(await expiredWorkers(pool)).toContainEqual(
      expect.objectContaining({ workerId: worker.workerId, generation: worker.generation }),
    );
  });

  test("a production with a queued job and no worker awaits one", async () => {
    await chainJob();
    expect(await productionsAwaitingWorker(pool)).toContain(productionId);
    await activeWorker();
    expect(await productionsAwaitingWorker(pool)).not.toContain(productionId);
  });

  test("only one supervisor holds the lease until it expires", async () => {
    const leaseKey = `supervisor-${randomBytes(4).toString("hex")}`;
    expect(await acquireSupervisorLease(pool, leaseKey, "a", 30_000)).toBe(1);
    expect(await acquireSupervisorLease(pool, leaseKey, "b", 30_000)).toBeNull();
    expect(await acquireSupervisorLease(pool, leaseKey, "a", 30_000)).toBe(1);
    await pool.query(
      "UPDATE supervisor_leases SET expires_at = now() - interval '1 second' WHERE lease_key = $1",
      [leaseKey],
    );
    expect(await acquireSupervisorLease(pool, leaseKey, "b", 30_000)).toBe(2);
  });

  test("events replay in order with worker generations", async () => {
    await activeWorker();
    await chainJob();
    const events = await eventsAfter(pool, productionId, "0", 100);
    expect(events.map((event) => event.type)).toEqual([
      "worker.provisioning",
      "worker.ready",
      "job.queued",
    ]);
    expect(Number(events[1]?.seq)).toBeGreaterThan(Number(events[0]?.seq));
  });
});

describe("work discovered mid-job", () => {
  test("a barrier still runs after a source it waits for fails", async () => {
    const worker = await activeWorker();
    const scan = key("scan");
    const barrier = key("barrier");
    const match = key("match");
    await createJob(pool, {
      productionId,
      kind: "PREPARE",
      budgetLimitUsd: "1",
      tasks: [
        { operationType: "SCAN", operationKey: scan, input: {}, dependsOnKeys: [] },
        {
          operationType: "TRANSCRIPTS_READY",
          operationKey: barrier,
          input: {},
          dependsOnKeys: [scan],
        },
        { operationType: "MATCH_SCENE", operationKey: match, input: {}, dependsOnKeys: [barrier] },
      ],
    });
    const [scanTask] = await claimTasks(pool, worker, {
      operationTypes: ["SCAN"],
      limit: 1,
      ...lease,
    });
    const corrupt = key("corrupt");
    await commitTask(pool, worker, scanTask as never, result({}), async () => [
      {
        operationType: "INGEST",
        operationKey: corrupt,
        input: {},
        dependsOnKeys: [],
        requiredByKeys: [barrier],
        maxAttempts: 1,
      },
    ]);
    const [ingest] = await claimTasks(pool, worker, {
      operationTypes: ["INGEST"],
      limit: 1,
      ...lease,
    });
    expect(
      await failTask(pool, worker, ingest as never, {
        code: "UNSUPPORTED_MEDIA",
        message: "no streams",
        retryable: false,
      }),
    ).toBe("failed");
    const [ready] = await claimTasks(pool, worker, {
      operationTypes: ["TRANSCRIPTS_READY"],
      limit: 1,
      ...lease,
    });
    expect(ready?.operationKey).toBe(barrier);
  });

  test("a spawned task can hold back a waiting barrier", async () => {
    const worker = await activeWorker();
    const scan = key("scan");
    const barrier = key("barrier");
    await createJob(pool, {
      productionId,
      kind: "PREPARE",
      budgetLimitUsd: "1",
      tasks: [
        { operationType: "SCAN", operationKey: scan, input: {}, dependsOnKeys: [] },
        {
          operationType: "TRANSCRIPTS_READY",
          operationKey: barrier,
          input: {},
          dependsOnKeys: [scan],
        },
      ],
    });
    const [scanTask] = await claimTasks(pool, worker, {
      operationTypes: ["SCAN"],
      limit: 1,
      ...lease,
    });
    const ingest = key("ingest");
    await commitTask(pool, worker, scanTask as never, result({ files: 1 }), async () => [
      {
        operationType: "INGEST",
        operationKey: ingest,
        input: {},
        dependsOnKeys: [],
        requiredByKeys: [barrier],
      },
    ]);
    const next = await claimTasks(pool, worker, {
      operationTypes: ["INGEST", "TRANSCRIPTS_READY"],
      limit: 4,
      ...lease,
    });
    expect(next.map((task) => task.operationKey)).toEqual([ingest]);
  });

  test("refuses to add a prerequisite to a task that already started", async () => {
    const worker = await activeWorker();
    const first = key("first");
    const second = key("second");
    await createJob(pool, {
      productionId,
      kind: "PREPARE",
      budgetLimitUsd: "1",
      tasks: [
        { operationType: "SCAN", operationKey: first, input: {}, dependsOnKeys: [] },
        { operationType: "PROBE", operationKey: second, input: {}, dependsOnKeys: [] },
      ],
    });
    const claimed = await claimTasks(pool, worker, {
      operationTypes: ["SCAN", "PROBE"],
      limit: 2,
      ...lease,
    });
    const scanTask = claimed.find((task) => task.operationKey === first);
    await expect(
      commitTask(pool, worker, scanTask as never, result({}), async () => [
        {
          operationType: "INGEST",
          operationKey: key("late"),
          input: {},
          dependsOnKeys: [],
          requiredByKeys: [second],
        },
      ]),
    ).rejects.toThrow(/already started/);
  });
});
