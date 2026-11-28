// The operations a production's job is made of, and how each one's key is
// derived. A key is the SHA-256 of canonical JSON over exactly the inputs
// that change the result, so:
//
//   - an unchanged source version keeps its INGEST and TRANSCRIBE keys across
//     jobs, and its committed transcript is reused instead of paid for again;
//   - a new Box version of a file gets new keys and is processed once;
//   - editing the brief changes MATCH keys but never transcription keys.
//
// If you change what an operation reads, add it to that operation's key
// input here, or results computed from different inputs will be adopted.

import { createHash } from "node:crypto";
import { z } from "zod";

export const ALGORITHM_VERSION = 1;
export const SPEECH_MODEL = "assemblyai-stt-3-7";

// canonicalJson sorts object keys recursively so equal values always
// serialise to equal bytes (the RFC 8785 ordering rule for the value types
// Rushes uses: strings, integers, booleans, null, arrays, objects).
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isSafeInteger(value)) {
      throw new Error(`canonical JSON accepts integers only, got ${value}`);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, field]) => field !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, field]) => `${JSON.stringify(key)}:${canonicalJson(field)}`).join(",")}}`;
}

export function operationKey(
  productionId: string,
  operationType: OperationType,
  keyInput: unknown,
): string {
  return createHash("sha256")
    .update(canonicalJson({ algorithm: ALGORITHM_VERSION, productionId, operationType, keyInput }))
    .digest("hex");
}

const boxId = z.string().regex(/^\d{1,32}$/);
const uuid = z.uuid();

export const ScanInput = z.object({
  jobId: uuid,
  sourceRootId: boxId,
  outputRootId: boxId,
  depthMax: z.number().int().min(0).max(5),
  excludedItemIds: z.array(boxId).max(1000),
});

export const IngestInput = z.object({
  sourceId: uuid,
  boxItemId: boxId,
  boxVersionId: z.string().min(1).max(64),
  sizeBytes: z.number().int().positive(),
  name: z.string().min(1).max(255),
});

export const TranscribeChunkInput = z.object({
  boxItemId: boxId,
  boxVersionId: z.string().min(1).max(64),
  sizeBytes: z.number().int().positive(),
  sourceName: z.string().min(1).max(255),
  audioStreamIndex: z.number().int().nonnegative(),
  chunkOrdinal: z.number().int().nonnegative(),
  inUs: z.number().int().nonnegative(),
  outUs: z.number().int().positive(),
  languageCode: z.string().max(16).nullable(),
  speakerLabels: z.boolean(),
});

export const MergeTranscriptInput = z.object({
  sourceId: uuid,
  boxItemId: boxId,
  boxVersionId: z.string().min(1).max(64),
  chunks: z
    .array(
      z.object({
        ordinal: z.number().int(),
        inUs: z.number().int(),
        outUs: z.number().int(),
        operationKey: z.string(),
      }),
    )
    .min(1),
});

export const TranscriptsReadyInput = z.object({ jobId: uuid });

export const MatchSceneInput = z.object({
  jobId: uuid,
  briefRevisionId: uuid,
  sceneId: uuid,
  stableSceneId: uuid,
});

export const RenderSelectInput = z.object({
  deliveryId: uuid,
  selectionRevisionId: uuid,
});

export const BuildDeliveryInput = z.object({ deliveryId: uuid, jobId: uuid });

export const inputSchemas = {
  SCAN: ScanInput,
  INGEST: IngestInput,
  TRANSCRIBE_CHUNK: TranscribeChunkInput,
  MERGE_TRANSCRIPT: MergeTranscriptInput,
  TRANSCRIPTS_READY: TranscriptsReadyInput,
  MATCH_SCENE: MatchSceneInput,
  RENDER_SELECT: RenderSelectInput,
  BUILD_DELIVERY: BuildDeliveryInput,
} as const;

export type OperationType = keyof typeof inputSchemas;
export const OPERATION_TYPES = Object.keys(inputSchemas) as OperationType[];

export interface PlannedTask<T extends OperationType = OperationType> {
  readonly operationType: T;
  readonly operationKey: string;
  readonly input: z.infer<(typeof inputSchemas)[T]>;
  readonly dependsOnKeys: readonly string[];
  // Existing tasks that must now also wait for this one: lets a barrier
  // learn about work discovered after the job started.
  readonly requiredByKeys: readonly string[];
}

function task<T extends OperationType>(
  productionId: string,
  operationType: T,
  input: z.infer<(typeof inputSchemas)[T]>,
  keyInput: unknown,
  dependsOnKeys: readonly string[] = [],
  requiredByKeys: readonly string[] = [],
): PlannedTask<T> {
  return {
    operationType,
    operationKey: operationKey(productionId, operationType, keyInput),
    input,
    dependsOnKeys,
    requiredByKeys,
  };
}

export interface SceneRef {
  readonly sceneId: string;
  readonly stableSceneId: string;
}

// preparePlan is the fixed skeleton of a PREPARE job. SCAN discovers the
// sources and fans out per-source work that it hangs on TRANSCRIPTS_READY;
// every scene is matched once all transcripts are in; the delivery is built
// last. Matching and delivery are keyed by job, so each run re-ranks against
// the current footage, while per-source work is keyed by content.
export function preparePlan(request: {
  productionId: string;
  jobId: string;
  deliveryId: string;
  sourceRootId: string;
  outputRootId: string;
  briefRevisionId: string;
  scenes: readonly SceneRef[];
  excludedItemIds: readonly string[];
}): PlannedTask[] {
  const scan = task(
    request.productionId,
    "SCAN",
    {
      jobId: request.jobId,
      sourceRootId: request.sourceRootId,
      outputRootId: request.outputRootId,
      depthMax: 5,
      excludedItemIds: [...request.excludedItemIds],
    },
    { jobId: request.jobId },
  );
  const ready = task(
    request.productionId,
    "TRANSCRIPTS_READY",
    { jobId: request.jobId },
    { jobId: request.jobId },
    [scan.operationKey],
  );
  const matches = request.scenes.map((scene) =>
    task(
      request.productionId,
      "MATCH_SCENE",
      {
        jobId: request.jobId,
        briefRevisionId: request.briefRevisionId,
        sceneId: scene.sceneId,
        stableSceneId: scene.stableSceneId,
      },
      { jobId: request.jobId, sceneId: scene.sceneId },
      [ready.operationKey],
    ),
  );
  const build = task(
    request.productionId,
    "BUILD_DELIVERY",
    { deliveryId: request.deliveryId, jobId: request.jobId },
    { deliveryId: request.deliveryId },
    matches.map((m) => m.operationKey),
  );
  return [scan, ready, ...matches, build];
}

export function transcriptsReadyKey(productionId: string, jobId: string): string {
  return operationKey(productionId, "TRANSCRIPTS_READY", { jobId });
}

export function buildDeliveryKey(productionId: string, deliveryId: string): string {
  return operationKey(productionId, "BUILD_DELIVERY", { deliveryId });
}

export function ingestTask(
  productionId: string,
  jobId: string,
  input: z.infer<typeof IngestInput>,
): PlannedTask<"INGEST"> {
  return task(
    productionId,
    "INGEST",
    input,
    { boxItemId: input.boxItemId, boxVersionId: input.boxVersionId },
    [],
    [transcriptsReadyKey(productionId, jobId)],
  );
}

// transcriptionTasks fans one probed source out into chunk transcriptions
// and the merge that joins them; the job's barrier waits for the merge.
export function transcriptionTasks(request: {
  productionId: string;
  jobId: string;
  sourceId: string;
  boxItemId: string;
  boxVersionId: string;
  sizeBytes: number;
  sourceName: string;
  audioStreamIndex: number;
  chunks: readonly { ordinal: number; inUs: number; outUs: number }[];
  languageCode: string | null;
  speakerLabels: boolean;
}): PlannedTask[] {
  const chunkTasks = request.chunks.map((chunk) => {
    const input = {
      boxItemId: request.boxItemId,
      boxVersionId: request.boxVersionId,
      sizeBytes: request.sizeBytes,
      sourceName: request.sourceName,
      audioStreamIndex: request.audioStreamIndex,
      chunkOrdinal: chunk.ordinal,
      inUs: chunk.inUs,
      outUs: chunk.outUs,
      languageCode: request.languageCode,
      speakerLabels: request.speakerLabels,
    };
    return task(request.productionId, "TRANSCRIBE_CHUNK", input, {
      ...input,
      speechModel: SPEECH_MODEL,
    });
  });
  const merge = task(
    request.productionId,
    "MERGE_TRANSCRIPT",
    {
      sourceId: request.sourceId,
      boxItemId: request.boxItemId,
      boxVersionId: request.boxVersionId,
      chunks: request.chunks.map((chunk, index) => ({
        ...chunk,
        operationKey: chunkTasks[index]?.operationKey ?? "",
      })),
    },
    {
      boxItemId: request.boxItemId,
      boxVersionId: request.boxVersionId,
      chunkKeys: chunkTasks.map((t) => t.operationKey),
    },
    chunkTasks.map((t) => t.operationKey),
    [transcriptsReadyKey(request.productionId, request.jobId)],
  );
  return [...chunkTasks, merge];
}

export function renderTasks(
  productionId: string,
  deliveryId: string,
  selectionRevisionIds: readonly string[],
): PlannedTask[] {
  return selectionRevisionIds.map((selectionRevisionId) =>
    task(
      productionId,
      "RENDER_SELECT",
      { deliveryId, selectionRevisionId },
      { deliveryId, selectionRevisionId },
      [],
      [buildDeliveryKey(productionId, deliveryId)],
    ),
  );
}
