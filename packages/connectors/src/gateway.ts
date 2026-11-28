// Every external call from a worker goes through the Sprites connector
// gateway: https://api.sprites.dev/v1/gateway/<provider>/<connection>/<path>.
// The gateway identifies the calling Sprite from Fly's request signature and
// injects the stored credential, so no provider key ever exists on a worker.
// Calls made from anywhere but a Sprite are refused with 401.
//
// gatewayRequest adds a hard timeout and turns HTTP failures into
// ConnectorError with a retry classification. It never retries itself:
// whether a retry is safe depends on the operation (a read is, a paid submit
// may not be), so the caller's task policy decides.

export type Provider = "box" | "assemblyai" | "model";

export class ConnectorError extends Error {
  constructor(
    readonly provider: Provider,
    readonly operation: string,
    readonly status: number | null,
    readonly code: ConnectorErrorCode,
    readonly retryAfterMs: number | null,
    detail: string,
  ) {
    super(`${provider} ${operation}: ${detail}`);
  }

  get isRetryable(): boolean {
    return this.code === "RATE_LIMITED" || this.code === "UNAVAILABLE" || this.code === "TIMEOUT";
  }
}

export type ConnectorErrorCode =
  | "AUTH_REVOKED" // 401/403: reconnect or grant the connector in the Fly dashboard
  | "NOT_FOUND"
  | "CONFLICT"
  | "TOO_LARGE"
  | "RATE_LIMITED"
  | "UNAVAILABLE"
  | "TIMEOUT"
  | "REJECTED";

export interface GatewayRequest {
  readonly provider: Provider;
  readonly operation: string;
  readonly url: string;
  readonly method?: "GET" | "POST" | "PUT" | "DELETE";
  readonly headers?: Record<string, string>;
  readonly body?: RequestInit["body"];
  readonly timeoutMs: number;
  // Status codes that are part of the operation's contract, e.g. 206 for a
  // range read or 409 for a create that may already exist.
  readonly acceptStatus?: readonly number[];
}

export async function gatewayRequest(request: GatewayRequest): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(request.url, {
      method: request.method ?? "GET",
      headers: request.headers ?? {},
      body: request.body ?? null,
      signal: AbortSignal.timeout(request.timeoutMs),
    });
  } catch (error) {
    const isTimeout = error instanceof DOMException && error.name === "TimeoutError";
    throw new ConnectorError(
      request.provider,
      request.operation,
      null,
      isTimeout ? "TIMEOUT" : "UNAVAILABLE",
      null,
      isTimeout ? `no response within ${request.timeoutMs} ms` : (error as Error).message,
    );
  }
  if (response.ok || request.acceptStatus?.includes(response.status)) return response;
  const detail = await safeErrorDetail(response);
  throw new ConnectorError(
    request.provider,
    request.operation,
    response.status,
    codeFor(response.status),
    retryAfterMs(response.headers.get("retry-after")),
    `HTTP ${response.status}${detail ? ` ${detail}` : ""}`,
  );
}

function codeFor(status: number): ConnectorErrorCode {
  if (status === 401 || status === 403) return "AUTH_REVOKED";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 413) return "TOO_LARGE";
  if (status === 429) return "RATE_LIMITED";
  if (status === 408 || status >= 500) return "UNAVAILABLE";
  return "REJECTED";
}

// retryAfterMs accepts both forms RFC 9110 allows: delay-seconds or an
// HTTP-date.
export function retryAfterMs(header: string | null, now = Date.now()): number | null {
  if (!header) return null;
  if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

// Provider error bodies can echo request content, so only a short, single-line
// excerpt of a known error field is kept.
async function safeErrorDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown; code?: unknown };
    const field = [parsed.code, parsed.message, parsed.error].find(
      (value) => typeof value === "string",
    );
    return typeof field === "string" ? field.replace(/\s+/g, " ").slice(0, 160) : "";
  } catch {
    return "";
  }
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}
