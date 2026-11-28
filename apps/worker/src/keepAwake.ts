// A Sprite suspends about 30 s after it goes idle, and an open TCP
// connection or a running service does not count as activity. While the
// worker holds tasks it registers an active task with the Sprite's local
// Tasks API (a Unix socket at /.sprite/api.sock): a 5-minute expiry refreshed
// every minute, as the Sprites docs recommend, and deleted when idle.
// Expiry means a crashed worker cannot keep a Sprite awake for long.

import { existsSync } from "node:fs";
import { request } from "node:http";
import { log } from "./log.ts";

const TASK_NAME = "rushes-worker";
const REFRESH_MS = 60_000;

export class KeepAwake {
  #timer: NodeJS.Timeout | null = null;

  constructor(private readonly socketPath: string) {}

  get isAvailable(): boolean {
    return existsSync(this.socketPath);
  }

  async hold(): Promise<void> {
    if (this.#timer || !this.isAvailable) return;
    await this.call("PUT", { expire: "5m" });
    this.#timer = setInterval(() => {
      this.call("PUT", { expire: "5m" }).catch((error: Error) =>
        log("keep_awake_refresh_failed", error.message),
      );
    }, REFRESH_MS);
  }

  async release(): Promise<void> {
    if (!this.#timer) return;
    clearInterval(this.#timer);
    this.#timer = null;
    await this.call("DELETE", undefined);
  }

  private call(method: "PUT" | "DELETE", body: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          socketPath: this.socketPath,
          host: "sprite",
          path: `/v1/tasks/${TASK_NAME}`,
          method,
          timeout: 5_000,
          headers: payload
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
            : {},
        },
        (response) => {
          response.resume();
          const status = response.statusCode ?? 0;
          if ((status >= 200 && status < 300) || (method === "DELETE" && status === 404)) resolve();
          else reject(new Error(`sprite tasks API ${method}: HTTP ${status}`));
        },
      );
      req.on("timeout", () => req.destroy(new Error("sprite tasks API timed out")));
      req.on("error", reject);
      req.end(payload);
    });
  }
}
