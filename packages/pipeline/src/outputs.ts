// What each operation reports when it commits. The control plane parses
// every output with these schemas before projecting it, so a worker bug or a
// tampered request cannot write malformed editorial data.

import { z } from "zod";

const boxId = z.string().regex(/^\d{1,32}$/);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const us = z.number().int().nonnegative();

export const ScanOutput = z.object({
  files: z
    .array(
      z.object({
        boxItemId: boxId,
        boxVersionId: z.string().min(1).max(64),
        name: z.string().min(1).max(255),
        sizeBytes: z.number().int().positive(),
        path: z.string().max(1024),
      }),
    )
    .max(100),
  skipped: z.array(z.object({ name: z.string().max(255), reason: z.string().max(200) })).max(1000),
  truncated: z.boolean(),
});

export const IngestOutput = z.object({
  sha256,
  durationUs: us,
  probe: z.object({
    formatName: z.string(),
    sizeBytes: z.number().int(),
    startTimeUs: z.number().int(),
    embeddedTimecode: z.string().nullable(),
    video: z
      .object({
        codec: z.string(),
        width: z.number().int(),
        height: z.number().int(),
        rotationDegrees: z.number(),
        frameRate: z.object({ num: z.number().int(), den: z.number().int() }).nullable(),
        isVariableFrameRate: z.boolean(),
      })
      .nullable(),
    audio: z.array(
      z.object({
        index: z.number().int(),
        codec: z.string(),
        sampleRate: z.number().int(),
        channels: z.number().int(),
        language: z.string().nullable(),
      }),
    ),
  }),
  audioStreamIndex: z.number().int().nullable(),
});

export const ChunkWord = z.object({
  text: z.string().min(1).max(200),
  startUs: us,
  endUs: us,
  speaker: z.string().max(64).nullable(),
  confidence: z.number().min(0).max(1).nullable(),
});

export const TranscribeChunkOutput = z.object({
  transcriptId: z.string().max(256),
  languageCode: z.string().max(16).nullable(),
  words: z.array(ChunkWord).max(200_000),
});

export const MergeTranscriptOutput = z.object({
  languageCode: z.string().max(16).nullable(),
  speechModel: z.string().max(64),
  uncertainBoundariesUs: z.array(us).max(1000),
  words: z
    .array(
      z.object({
        ordinal: z.number().int().nonnegative(),
        chunkOrdinal: z.number().int().nonnegative(),
        text: z.string().min(1).max(200),
        startUs: us,
        endUs: us,
        speaker: z.string().max(64).nullable(),
        confidence: z.number().min(0).max(1).nullable(),
      }),
    )
    .max(400_000),
  receiptBoxItemId: boxId,
});

export const TranscriptsReadyOutput = z.object({});

export const MatchSceneOutput = z.object({
  searchedSourceCount: z.number().int().nonnegative(),
  candidates: z
    .array(
      z.object({
        sourceVersionId: z.uuid(),
        transcriptRevisionId: z.uuid(),
        firstWord: z.number().int().nonnegative(),
        lastWord: z.number().int().nonnegative(),
        rationale: z.string().min(1).max(600),
        relevance: z.enum(["strong", "possible", "weak"]),
        contextWarning: z.string().max(300).nullable(),
      }),
    )
    .max(10),
  gapReason: z.string().max(300).nullable(),
  modelId: z.string().max(64),
});

const uploadedArtifact = z.object({
  kind: z.enum([
    "selects_csv",
    "paper_edit",
    "transcript_json",
    "transcript_srt",
    "stringout_srt",
    "clip",
    "stringout",
    "timeline_otio",
    "source_log",
    "gaps",
    "manifest",
    "readme",
  ]),
  relativePath: z
    .string()
    .min(1)
    .max(512)
    .regex(/^(?!\/)(?!.*\.\.)[\w./ -]+$/),
  boxItemId: boxId,
  sha256,
  sizeBytes: z.number().int().positive(),
  mimeType: z.string().max(100),
});
export type UploadedArtifact = z.infer<typeof uploadedArtifact>;

export const RenderSelectOutput = z.object({
  // One clip, or consecutive parts when it exceeds the Box upload cap.
  artifacts: z.array(uploadedArtifact).min(1).max(20),
  actualInUs: us,
  actualOutUs: us,
});

export const BuildDeliveryOutput = z.object({
  boxFolderId: boxId,
  partial: z.boolean(),
  artifacts: z.array(uploadedArtifact).min(1).max(400),
  manifest: z.record(z.string(), z.unknown()),
});

export const outputSchemas = {
  SCAN: ScanOutput,
  INGEST: IngestOutput,
  TRANSCRIBE_CHUNK: TranscribeChunkOutput,
  MERGE_TRANSCRIPT: MergeTranscriptOutput,
  TRANSCRIPTS_READY: TranscriptsReadyOutput,
  MATCH_SCENE: MatchSceneOutput,
  RENDER_SELECT: RenderSelectOutput,
  BUILD_DELIVERY: BuildDeliveryOutput,
} as const;
