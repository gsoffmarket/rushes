// The Rushes worker: a Sprite service that claims tasks for one production,
// runs them, and commits their results. It holds no durable state of its own
// that matters: the spool is a cache, and every confirmed result lives in the
// control plane and Box. If this Sprite is lost, a replacement bootstraps
// with a new generation and continues from what was committed.
//
// The loop stops for good when the control plane says this worker was
// fenced; it never tries to outlive its replacement.

import { join } from "node:path";
import { ConnectorError } from "@rushes/connectors/gateway";
import { modelClient } from "@rushes/connectors/model";
import type { OperationType } from "@rushes/pipeline/operations";
import { loadConfig } from "./config.ts";
import { ControlClient, FencedError, type Task } from "./control.ts";
import { buildDelivery, renderSelect } from "./deliver.ts";
import { ingest, scan } from "./ingest.ts";
import { KeepAwake } from "./keepAwake.ts";
import { log } from "./log.ts";
import { matchSceneTask } from "./match.ts";
import { type Handler, type Runtime, TaskFailure } from "./runtime.ts";
import { mergeTranscript, transcribeChunk } from "./transcribe.ts";

const HEARTBEAT_MS = 10_000;
const IDLE_POLL_MS = 3_000;
const SLOTS = 2;

const handlers: Record<OperationType, Handler> = {
  SCAN: scan,
  INGEST: ingest,
  TRANSCRIBE_CHUNK: transcribeChunk,
  MERGE_TRANSCRIPT: mergeTranscript,
  TRANSCRIPTS_READY: async () => ({ output: {}, receipt: null }),
  MATCH_SCENE: matchSceneTask,
  RENDER_SELECT: renderSelect,
  BUILD_DELIVERY: buildDelivery,
};

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const control = await ControlClient.connect(
    config.WORKER_API_BASE_URL,
    config.WORKER_BOOTSTRAP_NONCE,
    join(config.WORKER_DATA_DIR, "token"),
  );
  delete process.env.WORKER_BOOTSTRAP_NONCE;
  log("worker_ready", "bootstrapped", {
    productionId: control.productionId,
    generation: control.generation,
  });

  const runtime: Runtime = {
    config,
    control,
    box: { apiBase: config.BOX_GATEWAY_URL, uploadBase: config.BOX_UPLOAD_GATEWAY_URL },
    assemblyai: { apiBase: config.ASSEMBLYAI_GATEWAY_URL },
    model: modelClient({ apiBase: config.MODEL_GATEWAY_URL }),
    tools: { ffmpeg: config.FFMPEG_BIN, ffprobe: config.FFPROBE_BIN },
    random: Math.random,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  const keepAwake = new KeepAwake(config.SPRITE_API_SOCKET);
  let fenced: FencedError | null = null;
  const heartbeat = setInterval(() => {
    control.heartbeat().catch((error: Error) => {
      if (error instanceof FencedError) fenced = error;
      log("heartbeat_failed", error.message);
    });
  }, HEARTBEAT_MS);

  const running = new Set<Promise<void>>();
  while (!fenced) {
    if (running.size < SLOTS) {
      let claimed: Task[] = [];
      try {
        claimed = await control.claim(
          Object.keys(handlers) as OperationType[],
          SLOTS - running.size,
        );
      } catch (error) {
        if (error instanceof FencedError) {
          fenced = error;
          break;
        }
        log("claim_failed", (error as Error).message);
      }
      for (const task of claimed) {
        const run = execute(runtime, task)
          .catch((error: Error) => {
            if (error instanceof FencedError) fenced = error;
          })
          .finally(() => running.delete(run));
        running.add(run);
      }
    }
    if (running.size > 0)
      await keepAwake.hold().catch((error: Error) => log("keep_awake_failed", error.message));
    else await keepAwake.release().catch((error: Error) => log("keep_awake_failed", error.message));
    await Promise.race([...running, runtime.sleep(running.size >= SLOTS ? 60_000 : IDLE_POLL_MS)]);
  }
  clearInterval(heartbeat);
  await Promise.allSettled(running);
  await keepAwake.release().catch(() => undefined);
  log("worker_stopped", (fenced as FencedError | null)?.message ?? "stopped");
}

// execute runs one task with its lease renewed in the background, then
// commits the result or reports a classified failure.
async function execute(runtime: Runtime, task: Task): Promise<void> {
  const started = Date.now();
  log("task_started", task.operationType, { taskId: task.taskId, attempt: task.attempt });
  const renew = setInterval(() => {
    runtime.control
      .renew(task, false)
      .catch((error: Error) => log("renew_failed", error.message, { taskId: task.taskId }));
  }, 15_000);
  try {
    const reused = await runtime.control.operation(task.operationKey);
    const result = reused
      ? { output: reused.output, receipt: null }
      : await handlers[task.operationType](runtime, task);
    const committed = await runtime.control.commit(task, result.output, result.receipt);
    log("task_confirmed", task.operationType, {
      taskId: task.taskId,
      reused: reused !== null,
      adopted: committed.adopted,
      ms: Date.now() - started,
    });
  } catch (error) {
    if (error instanceof FencedError) throw error;
    const failure = classify(error);
    log("task_failed", failure.message, {
      taskId: task.taskId,
      code: failure.code,
      retryable: failure.retryable,
    });
    await runtime.control.fail(task, failure);
  } finally {
    clearInterval(renew);
  }
}

function classify(error: unknown): {
  code: string;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
} {
  if (error instanceof TaskFailure)
    return { code: error.code, message: error.message, retryable: error.retryable };
  if (error instanceof ConnectorError) {
    const code =
      error.code === "AUTH_REVOKED"
        ? "AUTH_REVOKED"
        : `${error.provider.toUpperCase()}_${error.code}`;
    return {
      code,
      message: error.message.slice(0, 500),
      retryable: error.isRetryable,
      ...(error.retryAfterMs === null
        ? {}
        : { retryAfterMs: Math.min(error.retryAfterMs, 3_600_000) }),
    };
  }
  return { code: "WORKER_ERROR", message: (error as Error).message.slice(0, 500), retryable: true };
}

main().catch((error: Error) => {
  log("worker_crashed", error.message);
  process.exit(1);
});
