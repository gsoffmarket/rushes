// Configuration is read from the environment once and validated; the process
// refuses to serve with missing or malformed settings rather than failing on
// the first request that needs them.

import { z } from "zod";

const schema = z.object({
  APP_BASE_URL: z.url(),
  APP_MODE: z.enum(["owner", "demo"]),
  DATABASE_URL: z.string().startsWith("postgres"),
  WORKER_SIGNING_KEY: z
    .string()
    .min(43, "WORKER_SIGNING_KEY must be at least 32 random bytes, base64url"),
  SUPERVISOR_SERVICE_TOKEN: z.string().min(43),
  MAX_JOB_USD: z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/)
    .default("3.00"),
});

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

export function env(): Env {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );
    throw new Error(
      `invalid configuration; fix these environment variables:\n${problems.join("\n")}`,
    );
  }
  cached = parsed.data;
  return cached;
}
