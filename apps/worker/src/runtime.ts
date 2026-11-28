import type Anthropic from "@anthropic-ai/sdk";
import type { AssemblyAiGateway } from "@rushes/connectors/assemblyai";
import type { BoxGateway } from "@rushes/connectors/box";
import type { Tools } from "@rushes/media/ffmpeg";
import type { Config } from "./config.ts";
import type { ControlClient, Task } from "./control.ts";

// Runtime is everything an operation handler may use. Handlers get no other
// way to reach the network or the disk.
export interface Runtime {
  readonly config: Config;
  readonly control: ControlClient;
  readonly box: BoxGateway;
  readonly assemblyai: AssemblyAiGateway;
  readonly model: Anthropic;
  readonly tools: Tools;
  readonly random: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export type Handler = (runtime: Runtime, task: Task) => Promise<HandlerResult>;

export interface HandlerResult {
  readonly output: unknown;
  readonly receipt: { boxItemId: string; sha256: string } | null;
}

// TaskFailure is an expected, classified failure of one task: bad media, a
// source that changed under us, an ambiguous paid request. Anything else that
// escapes a handler is a bug and is reported as such.
export class TaskFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}
