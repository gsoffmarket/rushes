// Worker bearer tokens: an HMAC-SHA256 signed claim naming one worker, its
// production and its generation, valid for 15 minutes and refreshed on each
// heartbeat. The token only proves who is calling; whether that generation
// may still write is checked against Postgres on every request, so a fenced
// worker holding an unexpired token is still refused.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { WorkerIdentity } from "@rushes/control/control";
import { z } from "zod";

const TOKEN_TTL_MS = 15 * 60_000;
const AUDIENCE = "rushes-worker";

const claims = z.object({
  aud: z.literal(AUDIENCE),
  w: z.uuid(),
  p: z.uuid(),
  g: z.number().int().positive(),
  exp: z.number().int(),
});

export function signWorkerToken(key: string, worker: WorkerIdentity, now: number): string {
  const payload = Buffer.from(
    JSON.stringify({
      aud: AUDIENCE,
      w: worker.workerId,
      p: worker.productionId,
      g: worker.generation,
      exp: now + TOKEN_TTL_MS,
    }),
  ).toString("base64url");
  return `${payload}.${mac(key, payload)}`;
}

export function verifyWorkerToken(key: string, token: string, now: number): WorkerIdentity | null {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = Buffer.from(mac(key, payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const parsed = claims.safeParse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
  if (!parsed.success || parsed.data.exp <= now) return null;
  return { workerId: parsed.data.w, productionId: parsed.data.p, generation: parsed.data.g };
}

function mac(key: string, payload: string): string {
  return createHmac("sha256", Buffer.from(key, "base64url")).update(payload).digest("base64url");
}
