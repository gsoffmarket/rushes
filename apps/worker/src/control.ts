// The worker's side of the /internal/v1 protocol. Network failures and 5xx
// responses are retried with backoff because every call here is safe to
// repeat: claims are leased, commits adopt an identical result, and recorded
// provider requests are upserts. A 409 is never retried: it means this worker
// was replaced or lost its lease, and the right response is to stop.

import { readFile, writeFile } from "node:fs/promises";
import type { OperationType } from "@rushes/pipeline/operations";

export class FencedError extends Error {
  constructor(
    readonly code: string,
    detail: string,
  ) {
    super(`control plane refused this worker (${code}): ${detail}`);
  }
}

// RejectedError is a 4xx other than 401/409: a bug in this worker's request,
// which retrying cannot fix.
export class RejectedError extends Error {}

export interface PriorRequest {
  readonly provider: "assemblyai" | "model" | "box";
  readonly operation: string;
  readonly externalId: string | null;
  readonly status: "sending" | "acknowledged" | "completed" | "failed" | "ambiguous";
  readonly attempt: number;
}

export interface Task {
  readonly taskId: string;
  readonly jobId: string;
  readonly leaseToken: string;
  readonly operationType: OperationType;
  readonly operationKey: string;
  readonly input: unknown;
  readonly attempt: number;
  readonly priorRequests: readonly PriorRequest[];
}

const ATTEMPTS_MAX = 5;
const REQUEST_TIMEOUT_MS = 60_000;

export class ControlClient {
  #token: string;

  private constructor(
    private readonly baseUrl: string,
    token: string,
    readonly productionId: string,
    readonly generation: number,
    private readonly tokenPath: string,
  ) {
    this.#token = token;
  }

  // connect exchanges the single-use bootstrap nonce for a token. When the
  // service restarts after a crash the nonce is spent, so the last token saved
  // on disk is used instead; it only works while this worker's lease is still
  // live, and otherwise the supervisor replaces the Sprite.
  static async connect(baseUrl: string, nonce: string, tokenPath: string): Promise<ControlClient> {
    let token: string;
    try {
      token = (
        (await send(baseUrl, "POST", "workers/bootstrap", null, { nonce })) as { token: string }
      ).token;
    } catch (error) {
      if (!(error instanceof FencedError)) throw error;
      token = (await readFile(tokenPath, "utf8").catch(() => "")).trim();
      if (!token) throw error;
    }
    const claims = JSON.parse(
      Buffer.from(token.split(".")[0] ?? "", "base64url").toString("utf8"),
    ) as { p: string; g: number };
    const client = new ControlClient(baseUrl, token, claims.p, claims.g, tokenPath);
    await client.heartbeat();
    return client;
  }

  async heartbeat(): Promise<void> {
    const body = (await this.post("workers/heartbeat", {})) as { token: string };
    this.#token = body.token;
    await writeFile(this.tokenPath, body.token, { mode: 0o600 });
  }

  async claim(operationTypes: readonly OperationType[], limit: number): Promise<Task[]> {
    return ((await this.post("tasks/claim", { operationTypes, limit })) as { tasks: Task[] }).tasks;
  }

  async renew(task: Task, waitingProvider: boolean): Promise<void> {
    await this.post("tasks/renew", {
      taskId: task.taskId,
      leaseToken: task.leaseToken,
      waitingProvider,
    });
  }

  async recordProviderRequest(
    task: Task,
    request: {
      provider: PriorRequest["provider"];
      operation: string;
      externalId: string | null;
      status: PriorRequest["status"];
      estimatedUsd: string;
    },
  ): Promise<void> {
    await this.post("tasks/provider-request", {
      taskId: task.taskId,
      leaseToken: task.leaseToken,
      ...request,
    });
  }

  async commit(
    task: Task,
    output: unknown,
    receipt: { boxItemId: string; sha256: string } | null,
  ): Promise<{ adopted: boolean }> {
    return (await this.post("tasks/commit", {
      taskId: task.taskId,
      leaseToken: task.leaseToken,
      operationType: task.operationType,
      output,
      receiptBoxItemId: receipt?.boxItemId ?? null,
      receiptSha256: receipt?.sha256 ?? null,
    })) as { adopted: boolean };
  }

  async fail(
    task: Task,
    failure: { code: string; message: string; retryable: boolean; retryAfterMs?: number },
  ): Promise<string> {
    return (
      (await this.post("tasks/fail", {
        taskId: task.taskId,
        leaseToken: task.leaseToken,
        ...failure,
      })) as { state: string }
    ).state;
  }

  async operation(operationKey: string): Promise<{ id: string; output: unknown } | null> {
    return (
      (await this.get("operations", { key: operationKey })) as {
        operation: { id: string; output: unknown } | null;
      }
    ).operation;
  }

  async context<T>(
    name: "production" | "match" | "render" | "delivery",
    query: Record<string, string> = {},
  ): Promise<T> {
    return (await this.get(`context/${name}`, query)) as T;
  }

  private post(path: string, body: unknown): Promise<unknown> {
    return send(this.baseUrl, "POST", path, this.#token, body);
  }

  private get(path: string, query: Record<string, string>): Promise<unknown> {
    return send(
      this.baseUrl,
      "GET",
      `${path}?${new URLSearchParams(query)}`,
      this.#token,
      undefined,
    );
  }
}

async function send(
  baseUrl: string,
  method: "GET" | "POST",
  path: string,
  token: string | null,
  body: unknown,
): Promise<unknown> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= ATTEMPTS_MAX; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/internal/v1/${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await response.text();
      const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      if (response.ok) return parsed;
      if (response.status === 409 || response.status === 401) {
        throw new FencedError(String(parsed.code ?? response.status), String(parsed.detail ?? ""));
      }
      if (response.status < 500) {
        throw new RejectedError(
          `${method} ${path}: HTTP ${response.status} ${String(parsed.detail ?? "")}`,
        );
      }
      lastError = new Error(`${method} ${path}: HTTP ${response.status}`);
    } catch (error) {
      if (error instanceof FencedError || error instanceof RejectedError) throw error;
      lastError = error as Error;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(30_000, 500 * 2 ** attempt * (0.5 + Math.random()))),
    );
  }
  throw new Error(
    `control plane unreachable after ${ATTEMPTS_MAX} attempts: ${lastError?.message}`,
  );
}
