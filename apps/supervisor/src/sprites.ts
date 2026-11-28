// The only code that holds the Sprites credential. It creates a worker
// Sprite, installs the pinned worker bundle and checks its SHA-256 on the
// Sprite, then starts the worker as a Sprite service so it runs with no
// client connected. It never passes the Sprites token to a worker.

import { createHash } from "node:crypto";
import { SpritesClient } from "@fly/sprites";

const WORKER_DIR = "/home/sprite/rushes";
const BUNDLE_PATH = `${WORKER_DIR}/rushes-worker.mjs`;
const SERVICE = "rushes-worker";

export interface WorkerLaunch {
  readonly spriteName: string;
  readonly bundle: Buffer;
  readonly bundleSha256: string;
  readonly environment: Record<string, string>;
}

export class SpriteFleet {
  readonly #client: SpritesClient;

  constructor(
    token: string,
    private readonly labels: readonly string[],
  ) {
    this.#client = new SpritesClient(token);
  }

  async launch(worker: WorkerLaunch): Promise<void> {
    const sprite = await this.#client.createSprite(worker.spriteName, {
      labels: [...this.labels],
      waitForCapacity: true,
    });
    // FFmpeg is not part of the Sprite base image, so the worker's media
    // engine is installed from the distribution's packages on first boot.
    // exec does not run a shell, so shell syntax goes through bash -c.
    await sprite.execFile(
      "bash",
      [
        "-c",
        "command -v ffmpeg >/dev/null || (sudo apt-get update -q && sudo DEBIAN_FRONTEND=noninteractive apt-get install -yq --no-install-recommends ffmpeg)",
      ],
      { timeout: 10 * 60_000 },
    );
    await sprite.execFile("mkdir", ["-p", `${WORKER_DIR}/data`]);
    await sprite.execFile("chmod", ["700", `${WORKER_DIR}/data`]);
    await sprite.filesystem().writeFile(BUNDLE_PATH, worker.bundle, { mode: 0o644 });
    const { stdout } = await sprite.execFile("sha256sum", [BUNDLE_PATH]);
    const installed = String(stdout).split(/\s+/)[0];
    if (installed !== worker.bundleSha256) {
      throw new Error(
        `worker bundle on ${worker.spriteName} hashes to ${installed}, expected ${worker.bundleSha256}`,
      );
    }
    const logs = await sprite.createService(SERVICE, {
      cmd: "node",
      args: [BUNDLE_PATH],
      dir: WORKER_DIR,
      env: { ...worker.environment, WORKER_DATA_DIR: `${WORKER_DIR}/data` },
    });
    // The creation stream reports the service starting; it is not needed
    // beyond that, and the worker's own bootstrap proves it is running.
    await Promise.race([logs.next(), new Promise((resolve) => setTimeout(resolve, 15_000))]);
  }

  // stop halts a worker's service but keeps its Sprite for inspection; the
  // control plane has already fenced it, so anything it still sends is refused.
  async stop(spriteName: string): Promise<void> {
    await this.#client.sprite(spriteName).stopService(SERVICE);
  }

  async remove(spriteName: string): Promise<void> {
    await this.#client.deleteSprite(spriteName);
  }
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
