// Speech to timed words. Each chunk is one paid AssemblyAI request, so the
// request is recorded as "sending" before it goes out and as "acknowledged"
// with its transcript ID as soon as the provider answers. A later attempt,
// on this Sprite or a replacement, resumes polling that ID. If an earlier
// attempt was cut off between sending and the answer, there is no ID to look
// up and resubmitting could pay twice, so the task blocks for the owner.

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  getTranscript,
  pollDelayMs,
  submitTranscript,
  UPLOAD_BYTES_MAX,
  uploadAudio,
} from "@rushes/connectors/assemblyai";
import { extractSpeechProxy } from "@rushes/media/ffmpeg";
import { type ChunkWord, mergeChunks } from "@rushes/media/speech";
import {
  MergeTranscriptInput,
  SPEECH_MODEL,
  TranscribeChunkInput,
} from "@rushes/pipeline/operations";
import type { Task } from "./control.ts";
import { ensurePath, uploadImmutable } from "./deliveryFolders.ts";
import { spoolSource } from "./ingest.ts";
import { type HandlerResult, type Runtime, TaskFailure } from "./runtime.ts";

const SUBMIT = "transcript.submit";
const POLL_DEADLINE_MS = 30 * 60_000;

export async function transcribeChunk(runtime: Runtime, task: Task): Promise<HandlerResult> {
  const input = TranscribeChunkInput.parse(task.input);
  const prior = task.priorRequests.filter((request) => request.operation === SUBMIT);
  const acknowledged = prior.find((request) => request.externalId !== null);
  let transcriptId = acknowledged?.externalId ?? null;
  if (
    !transcriptId &&
    prior.some((request) => request.status === "sending" || request.status === "ambiguous")
  ) {
    throw new TaskFailure(
      "AMBIGUOUS_PROVIDER_REQUEST",
      "An earlier attempt sent this chunk for transcription but its answer was lost; retrying may be charged again",
      false,
    );
  }
  if (!transcriptId) transcriptId = await submitChunk(runtime, task, input);

  const started = Date.now();
  for (let poll = 0; ; poll += 1) {
    const state = await getTranscript(runtime.assemblyai, transcriptId);
    if (state.status === "completed") {
      await runtime.control.recordProviderRequest(task, {
        provider: "assemblyai",
        operation: SUBMIT,
        externalId: transcriptId,
        status: "completed",
        estimatedUsd: "0",
      });
      const words: ChunkWord[] = state.words
        .filter((word) => word.text.trim().length > 0)
        .map((word) => ({
          text: word.text.slice(0, 200),
          startUs: word.startUs,
          endUs: word.endUs,
          speaker: word.speaker,
          confidence: word.confidence,
        }));
      return { output: { transcriptId, languageCode: state.languageCode, words }, receipt: null };
    }
    if (state.status === "error") {
      await runtime.control.recordProviderRequest(task, {
        provider: "assemblyai",
        operation: SUBMIT,
        externalId: transcriptId,
        status: "failed",
        estimatedUsd: "0",
      });
      throw new TaskFailure(
        "TRANSCRIPTION_FAILED",
        `the provider could not transcribe this chunk: ${state.error}`,
        false,
      );
    }
    if (Date.now() - started > POLL_DEADLINE_MS) {
      throw new TaskFailure(
        "PROVIDER_TIMEOUT",
        "transcription is still running after 30 minutes; polling resumes on retry",
        true,
      );
    }
    await runtime.control.renew(task, true);
    await runtime.sleep(pollDelayMs(poll, runtime.random));
  }
}

async function submitChunk(
  runtime: Runtime,
  task: Task,
  input: ReturnType<typeof TranscribeChunkInput.parse>,
): Promise<string> {
  const spooled = await spoolSource(runtime, {
    boxItemId: input.boxItemId,
    boxVersionId: input.boxVersionId,
    sizeBytes: input.sizeBytes,
    name: input.sourceName,
  });
  const proxyPath = join(runtime.config.WORKER_DATA_DIR, `${task.taskId}.mp3`);
  try {
    await extractSpeechProxy(
      runtime.tools,
      spooled.path,
      input.audioStreamIndex,
      { inUs: input.inUs, outUs: input.outUs },
      proxyPath,
    );
    const bytes = await readFile(proxyPath);
    if (bytes.length > UPLOAD_BYTES_MAX) {
      throw new TaskFailure(
        "CHUNK_TOO_LARGE",
        `speech proxy is ${bytes.length} bytes, above the ${UPLOAD_BYTES_MAX}-byte upload cap`,
        false,
      );
    }
    const audioUrl = await uploadAudio(runtime.assemblyai, bytes);
    await runtime.control.recordProviderRequest(task, {
      provider: "assemblyai",
      operation: SUBMIT,
      externalId: null,
      status: "sending",
      estimatedUsd: "0",
    });
    const transcriptId = await submitTranscript(runtime.assemblyai, {
      audioUrl,
      languageCode: input.languageCode,
      speakerLabels: input.speakerLabels,
    });
    await runtime.control.recordProviderRequest(task, {
      provider: "assemblyai",
      operation: SUBMIT,
      externalId: transcriptId,
      status: "acknowledged",
      estimatedUsd: "0",
    });
    return transcriptId;
  } finally {
    await rm(proxyPath, { force: true });
  }
}

export async function mergeTranscript(runtime: Runtime, task: Task): Promise<HandlerResult> {
  const input = MergeTranscriptInput.parse(task.input);
  const wordsByChunk = new Map<number, ChunkWord[]>();
  let languageCode: string | null = null;
  for (const chunk of input.chunks) {
    const operation = await runtime.control.operation(chunk.operationKey);
    if (!operation) throw new Error(`chunk ${chunk.ordinal} has no committed transcript`);
    const output = operation.output as { languageCode: string | null; words: ChunkWord[] };
    wordsByChunk.set(chunk.ordinal, output.words);
    languageCode ??= output.languageCode;
  }
  const merged = mergeChunks(input.chunks, wordsByChunk);
  const transcript = {
    schemaVersion: 1,
    sourceBoxItemId: input.boxItemId,
    sourceBoxVersionId: input.boxVersionId,
    speechModel: SPEECH_MODEL,
    languageCode,
    uncertainBoundariesUs: merged.uncertainBoundariesUs,
    chunks: input.chunks.map(({ ordinal, inUs, outUs }) => ({ ordinal, inUs, outUs })),
    words: merged.words,
  };
  const production = await runtime.control.context<{
    productionId: string;
    slug: string;
    outputRootId: string;
  }>("production");
  const folderId = await ensurePath(runtime, production, ["transcripts"]);
  const stored = await uploadImmutable(
    runtime,
    folderId,
    `${input.boxItemId}-${input.boxVersionId.replace(/[^\w-]/g, "_")}.json`,
    Buffer.from(`${JSON.stringify(transcript)}\n`),
    runtime.control.generation,
  );
  return {
    output: {
      languageCode,
      speechModel: SPEECH_MODEL,
      uncertainBoundariesUs: merged.uncertainBoundariesUs,
      words: merged.words,
      receiptBoxItemId: stored.boxItemId,
    },
    receipt: { boxItemId: stored.boxItemId, sha256: stored.sha256 },
  };
}
