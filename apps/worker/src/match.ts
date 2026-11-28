// Finding passages for one scene. Every eligible source's transcript is
// offered to the model, not only keyword hits, so a scene is never reported
// as a gap just because the right words were not used. Long productions are
// split into batches of whole sources and the candidates merged by relevance.
//
// A model call has no external side effect beyond its cost, so unlike a
// transcription a lost answer is simply asked again; each call is still
// recorded so its cost is traceable.

import { MODEL_ID, matchScene, type TranscriptWindow } from "@rushes/connectors/model";
import { MatchSceneInput } from "@rushes/pipeline/operations";
import type { Task } from "./control.ts";
import type { HandlerResult, Runtime } from "./runtime.ts";

const WORDS_PER_BATCH_MAX = 60_000;
const BATCHES_MAX = 6;
const CANDIDATES_MAX = 5;
const RELEVANCE_ORDER = { strong: 0, possible: 1, weak: 2 } as const;

interface MatchContext {
  scene: {
    sceneId: string;
    title: string;
    objective: string;
    targetDurationUs: number;
    excludedTopics: string[];
  };
  transcripts: {
    sourceVersionId: string;
    transcriptRevisionId: string;
    name: string;
    words: { ordinal: number; text: string; startUs: number; endUs: number }[];
  }[];
}

export async function matchSceneTask(runtime: Runtime, task: Task): Promise<HandlerResult> {
  const input = MatchSceneInput.parse(task.input);
  const context = await runtime.control.context<MatchContext>("match", { sceneId: input.sceneId });
  const transcripts = context.transcripts.filter((transcript) => transcript.words.length > 0);
  if (transcripts.length === 0) {
    return {
      output: {
        searchedSourceCount: 0,
        candidates: [],
        gapReason: "No transcribed speech is available yet.",
        modelId: MODEL_ID,
      },
      receipt: null,
    };
  }
  const labelled = transcripts.map((transcript, index) => ({
    label: `S${index + 1}`,
    ...transcript,
  }));
  const batches = batchByWords(labelled);
  if (batches.length > BATCHES_MAX) {
    throw new Error(`scene matching needs ${batches.length} batches; the limit is ${BATCHES_MAX}`);
  }
  const candidates = [];
  const gapReasons: string[] = [];
  for (const batch of batches) {
    await runtime.control.recordProviderRequest(task, {
      provider: "model",
      operation: `match.batch${batches.indexOf(batch)}`,
      externalId: null,
      status: "sending",
      estimatedUsd: "0",
    });
    const windows: TranscriptWindow[] = batch.map((transcript) => ({
      source: transcript.label,
      sourceName: transcript.name,
      words: transcript.words.map(({ ordinal, text }) => ({ ordinal, text })),
    }));
    const result = await matchScene(
      runtime.model,
      {
        title: context.scene.title,
        objective: context.scene.objective,
        targetDurationSeconds: Math.round(context.scene.targetDurationUs / 1_000_000),
        excludedTopics: context.scene.excludedTopics,
        selectSecondsMin: 8,
        selectSecondsMax: 90,
        candidatesMax: CANDIDATES_MAX,
      },
      windows,
    );
    await runtime.control.recordProviderRequest(task, {
      provider: "model",
      operation: `match.batch${batches.indexOf(batch)}`,
      externalId: null,
      status: "completed",
      estimatedUsd: "0",
    });
    if (result.gap_reason) gapReasons.push(result.gap_reason);
    for (const candidate of result.candidates) {
      const transcript = batch.find((entry) => entry.label === candidate.source);
      // Citations of unknown sources or out-of-range words are dropped here
      // and checked again, authoritatively, by the control plane.
      if (
        !transcript ||
        candidate.last_word < candidate.first_word ||
        candidate.last_word >= transcript.words.length
      )
        continue;
      candidates.push({
        sourceVersionId: transcript.sourceVersionId,
        transcriptRevisionId: transcript.transcriptRevisionId,
        firstWord: candidate.first_word,
        lastWord: candidate.last_word,
        rationale: candidate.rationale,
        relevance: candidate.relevance,
        contextWarning: candidate.context_warning,
      });
    }
  }
  candidates.sort((a, b) => RELEVANCE_ORDER[a.relevance] - RELEVANCE_ORDER[b.relevance]);
  const chosen = candidates.slice(0, CANDIDATES_MAX);
  return {
    output: {
      searchedSourceCount: transcripts.length,
      candidates: chosen,
      gapReason:
        chosen.length === 0 ? (gapReasons[0] ?? "No suitable passage found.").slice(0, 300) : null,
      modelId: MODEL_ID,
    },
    receipt: null,
  };
}

function batchByWords<T extends { words: readonly unknown[] }>(transcripts: readonly T[]): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let words = 0;
  for (const transcript of transcripts) {
    if (current.length > 0 && words + transcript.words.length > WORDS_PER_BATCH_MAX) {
      batches.push(current);
      current = [];
      words = 0;
    }
    current.push(transcript);
    words += transcript.words.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
