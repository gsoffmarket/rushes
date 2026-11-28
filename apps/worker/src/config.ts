// Worker configuration, injected by the supervisor when it starts the Sprite
// service. Gateway URLs come from the Fly dashboard (or the gateway's own
// /v1/gateway/list) and carry no secret: the gateway authenticates the Sprite
// itself. The bootstrap nonce is single-use and exchanged for a token at once.

import { z } from "zod";

const schema = z.object({
  WORKER_API_BASE_URL: z.url(),
  WORKER_BOOTSTRAP_NONCE: z.string().min(40),
  WORKER_DATA_DIR: z.string().startsWith("/"),
  BOX_GATEWAY_URL: z.url(),
  BOX_UPLOAD_GATEWAY_URL: z.url(),
  ASSEMBLYAI_GATEWAY_URL: z.url(),
  MODEL_GATEWAY_URL: z.url(),
  FFMPEG_BIN: z.string().default("ffmpeg"),
  FFPROBE_BIN: z.string().default("ffprobe"),
  // The Sprite's control socket; absent when the worker runs outside a Sprite
  // in development, where there is nothing to keep awake.
  SPRITE_API_SOCKET: z.string().default("/.sprite/api.sock"),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(environment: NodeJS.ProcessEnv): Config {
  const parsed = schema.safeParse(environment);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );
    throw new Error(`invalid worker configuration:\n${problems.join("\n")}`);
  }
  return parsed.data;
}
