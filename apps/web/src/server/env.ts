// Configuration is read from the environment once and validated; the process
// refuses to serve with missing or malformed settings rather than failing on
// the first request that needs them.

import { z } from "zod";

const schema = z
  .object({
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
    OIDC_ISSUER: z.url().optional(),
    OIDC_CLIENT_ID: z.string().min(1).optional(),
    OIDC_CLIENT_SECRET: z.string().min(1).optional(),
    OWNER_SUBJECT: z.string().min(1).optional(),
    // Demo mode only: the Box folders every demo production reads from and
    // delivers to, so a visitor can never point Rushes at other folders.
    DEMO_SOURCE_ROOT_ID: z
      .string()
      .regex(/^\d{1,32}$/)
      .optional(),
    DEMO_OUTPUT_ROOT_ID: z
      .string()
      .regex(/^\d{1,32}$/)
      .optional(),
  })
  .refine(
    (settings) =>
      settings.APP_MODE === "demo" ||
      (settings.OIDC_ISSUER &&
        settings.OIDC_CLIENT_ID &&
        settings.OIDC_CLIENT_SECRET &&
        settings.OWNER_SUBJECT),
    {
      message: "owner mode needs OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and OWNER_SUBJECT",
    },
  );

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

export function env(): Env {
  if (cached) return cached;
  // An empty assignment (`OIDC_ISSUER=`) means unset, as in .env.example.
  const present = Object.fromEntries(
    Object.entries(process.env).filter(([, value]) => value !== ""),
  );
  const parsed = schema.safeParse(present);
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
