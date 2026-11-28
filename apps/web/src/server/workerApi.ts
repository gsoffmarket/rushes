// The protocol a Sprite worker speaks to the control plane, under
// /internal/v1. Workers authenticate with a short-lived signed token; every
// write is then re-checked against Postgres for generation and lease, so the
// token alone never authorises a write. No route accepts a command, URL or
// path: workers report typed outputs and the control plane decides.

import {
  bootstrapWorker,
  ConflictingResultError,
  claimTasks,
  commitTask,
  failTask,
  findOperation,
  heartbeat,
  LeaseLostError,
  recordProviderRequest,
  renewTask,
  StaleWorkerError,
  type WorkerIdentity,
} from "@rushes/control/control";
import { OPERATION_TYPES, type OperationType } from "@rushes/pipeline/operations";
import { z } from "zod";
import { db } from "./db";
import { env } from "./env";
import { projectionFor } from "./projections";
import { deliveryContext, matchContext, productionContext, renderContext } from "./workerContext";
import { signWorkerToken, verifyWorkerToken } from "./workerTokens";

export const LEASE_TTL_MS = 45_000;
const BODY_BYTES_MAX = 32 * 1024 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Handler = (worker: WorkerIdentity, body: unknown, params: URLSearchParams) => Promise<unknown>;

const lease = z.object({ leaseToken: z.string().min(20).max(100) });

const routes: Record<string, Handler> = {
  "POST workers/heartbeat": async (worker) => {
    await heartbeat(db(), worker, LEASE_TTL_MS);
    return {
      token: signWorkerToken(env().WORKER_SIGNING_KEY, worker, Date.now()),
      leaseTtlMs: LEASE_TTL_MS,
    };
  },
  "POST tasks/claim": async (worker, body) => {
    const request = z
      .object({
        operationTypes: z
          .array(z.enum(OPERATION_TYPES as [OperationType, ...OperationType[]]))
          .min(1),
        limit: z.number().int().min(1).max(4),
      })
      .parse(body);
    return { tasks: await claimTasks(db(), worker, { ...request, leaseTtlMs: LEASE_TTL_MS }) };
  },
  "POST tasks/renew": async (worker, body) => {
    const request = lease.extend({ taskId: z.uuid(), waitingProvider: z.boolean() }).parse(body);
    await renewTask(db(), worker, request, {
      leaseTtlMs: LEASE_TTL_MS,
      waitingProvider: request.waitingProvider,
    });
    return {};
  },
  "POST tasks/provider-request": async (worker, body) => {
    const request = lease
      .extend({
        taskId: z.uuid(),
        provider: z.enum(["assemblyai", "model", "box"]),
        operation: z.string().min(1).max(64),
        externalId: z.string().max(256).nullable(),
        status: z.enum(["sending", "acknowledged", "completed", "failed", "ambiguous"]),
        estimatedUsd: z.string().regex(/^\d+(\.\d{1,6})?$/),
      })
      .parse(body);
    await recordProviderRequest(db(), worker, request, request);
    return {};
  },
  "POST tasks/commit": async (worker, body) => {
    const request = lease
      .extend({
        taskId: z.uuid(),
        operationType: z.enum(OPERATION_TYPES as [OperationType, ...OperationType[]]),
        output: z.unknown(),
        receiptBoxItemId: z
          .string()
          .regex(/^\d{1,32}$/)
          .nullable(),
        receiptSha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .nullable(),
      })
      .parse(body);
    const { output, project } = projectionFor(
      worker.productionId,
      request.operationType,
      request.output,
    );
    return commitTask(
      db(),
      worker,
      request,
      { output, receiptBoxItemId: request.receiptBoxItemId, receiptSha256: request.receiptSha256 },
      project,
    );
  },
  "POST tasks/fail": async (worker, body) => {
    const request = lease
      .extend({
        taskId: z.uuid(),
        code: z.string().regex(/^[A-Z0-9_]{2,64}$/),
        message: z.string().max(500),
        retryable: z.boolean(),
        retryAfterMs: z.number().int().min(0).max(3_600_000).optional(),
      })
      .parse(body);
    const { retryAfterMs, ...rest } = request;
    return {
      state: await failTask(
        db(),
        worker,
        request,
        retryAfterMs === undefined ? rest : { ...rest, retryAfterMs },
      ),
    };
  },
  "GET operations": async (worker, _body, params) => {
    const key = z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .parse(params.get("key"));
    return { operation: await findOperation(db(), worker.productionId, key) };
  },
  "GET context/production": async (worker) => productionContext(db(), worker.productionId),
  "GET context/match": async (worker, _body, params) =>
    matchContext(db(), worker.productionId, z.uuid().parse(params.get("sceneId"))),
  "GET context/render": async (worker, _body, params) =>
    renderContext(
      db(),
      worker.productionId,
      z.uuid().parse(params.get("selectionRevisionId")),
      z.uuid().parse(params.get("deliveryId")),
    ),
  "GET context/delivery": async (worker, _body, params) =>
    deliveryContext(db(), worker.productionId, z.uuid().parse(params.get("deliveryId"))),
};

export async function handleWorkerRequest(request: Request, path: string): Promise<Response> {
  try {
    if (path === "workers/bootstrap" && request.method === "POST")
      return json(200, await bootstrap(request));
    const handler = routes[`${request.method} ${path}`];
    if (!handler) throw new HttpError(404, "NOT_FOUND", "no such worker route");
    const worker = authenticate(request);
    const body = request.method === "POST" ? await readJson(request) : undefined;
    return json(200, await handler(worker, body, new URL(request.url).searchParams));
  } catch (error) {
    return errorResponse(error);
  }
}

async function bootstrap(request: Request): Promise<unknown> {
  const { nonce } = z.object({ nonce: z.string().min(40).max(64) }).parse(await readJson(request));
  const worker = await bootstrapWorker(db(), nonce, LEASE_TTL_MS);
  return {
    ...worker,
    token: signWorkerToken(env().WORKER_SIGNING_KEY, worker, Date.now()),
    leaseTtlMs: LEASE_TTL_MS,
  };
}

function authenticate(request: Request): WorkerIdentity {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const worker = verifyWorkerToken(env().WORKER_SIGNING_KEY, token, Date.now());
  if (!worker)
    throw new HttpError(401, "UNAUTHENTICATED", "worker token is missing, invalid or expired");
  return worker;
}

async function readJson(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > BODY_BYTES_MAX)
    throw new HttpError(413, "TOO_LARGE", `body exceeds ${BODY_BYTES_MAX} bytes`);
  const text = await request.text();
  if (text.length > BODY_BYTES_MAX)
    throw new HttpError(413, "TOO_LARGE", `body exceeds ${BODY_BYTES_MAX} bytes`);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "INVALID_JSON", "body is not JSON");
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) return problem(error.status, error.code, error.message);
  if (error instanceof StaleWorkerError) return problem(409, error.code, error.message);
  if (error instanceof LeaseLostError) return problem(409, error.code, error.message);
  if (error instanceof ConflictingResultError) return problem(409, error.code, error.message);
  if (error instanceof z.ZodError)
    return problem(400, "INVALID_REQUEST", z.prettifyError(error).slice(0, 2000));
  console.error(
    JSON.stringify({ level: "error", at: "worker_api", message: (error as Error).message }),
  );
  return problem(500, "INTERNAL", "the control plane could not complete this request");
}

function problem(status: number, code: string, detail: string): Response {
  return new Response(JSON.stringify({ type: "about:blank", status, code, detail }), {
    status,
    headers: { "Content-Type": "application/problem+json", "Cache-Control": "no-store" },
  });
}
