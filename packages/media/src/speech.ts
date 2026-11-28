// Long recordings are transcribed in overlapping chunks: each chunk is small
// enough for the provider's upload cap, and the overlap means no word is cut
// in half at a chunk edge. Merging keeps each word from exactly one chunk by
// splitting every overlap at its midpoint, then removes the one duplicate a
// timing jitter can leave at that split. Matching repeated token sequences
// across the whole overlap was rejected: it would delete genuine repetition
// ("no, no, no") that a documentary quote must keep.

import { assertMicroseconds, type MediaRange } from "./timecode.ts";

export const CHUNK_US = 8 * 60 * 1_000_000;
export const OVERLAP_US = 2 * 1_000_000;
const DUPLICATE_WINDOW_US = 300_000;

export interface ChunkPlan extends MediaRange {
  readonly ordinal: number;
}

// planChunks covers [0, durationUs) with chunks of CHUNK_US plus OVERLAP_US
// of overlap into the next chunk. A tail shorter than the overlap is already
// covered by the previous chunk and gets no chunk of its own.
export function planChunks(
  durationUs: number,
  chunkUs = CHUNK_US,
  overlapUs = OVERLAP_US,
): ChunkPlan[] {
  assertMicroseconds(durationUs, "duration");
  if (durationUs === 0) return [];
  if (overlapUs >= chunkUs)
    throw new Error(`overlap ${overlapUs} must be shorter than chunk ${chunkUs}`);
  const chunks: ChunkPlan[] = [];
  for (let inUs = 0; inUs < durationUs; inUs += chunkUs) {
    if (inUs > 0 && durationUs - inUs <= overlapUs) break;
    chunks.push({
      ordinal: chunks.length,
      inUs,
      outUs: Math.min(durationUs, inUs + chunkUs + overlapUs),
    });
  }
  return chunks;
}

export interface ChunkWord {
  readonly text: string;
  readonly startUs: number; // relative to the chunk start
  readonly endUs: number;
  readonly speaker: string | null;
  readonly confidence: number | null;
}

export interface SourceWord {
  readonly ordinal: number;
  readonly chunkOrdinal: number;
  readonly text: string;
  readonly startUs: number; // absolute source elapsed time
  readonly endUs: number;
  readonly speaker: string | null; // chunk-scoped label: "<chunk>:<label>"
  readonly confidence: number | null;
}

export interface MergedTranscript {
  readonly words: SourceWord[];
  // Split points where a duplicate was removed or a word sits within the
  // duplicate window: shown to the editor for review, never hidden.
  readonly uncertainBoundariesUs: number[];
}

export function mergeChunks(
  chunks: readonly ChunkPlan[],
  wordsByChunk: ReadonlyMap<number, readonly ChunkWord[]>,
): MergedTranscript {
  const words: SourceWord[] = [];
  const uncertainBoundariesUs: number[] = [];
  for (const [index, chunk] of chunks.entries()) {
    const previous = chunks[index - 1];
    const next = chunks[index + 1];
    const fromUs = previous ? midpoint(chunk.inUs, previous.outUs) : chunk.inUs;
    const toUs = next ? midpoint(next.inUs, chunk.outUs) : chunk.outUs;
    const chunkWords = wordsByChunk.get(chunk.ordinal);
    if (!chunkWords) throw new Error(`merge: transcript for chunk ${chunk.ordinal} is missing`);
    for (const word of chunkWords) {
      const startUs = chunk.inUs + word.startUs;
      if (startUs < fromUs || startUs >= toUs) continue;
      const last = words.at(-1);
      if (
        last &&
        last.chunkOrdinal !== chunk.ordinal &&
        Math.abs(last.startUs - startUs) < DUPLICATE_WINDOW_US &&
        normalise(last.text) === normalise(word.text)
      ) {
        uncertainBoundariesUs.push(fromUs);
        continue;
      }
      if (last && last.chunkOrdinal !== chunk.ordinal && startUs - fromUs < DUPLICATE_WINDOW_US) {
        uncertainBoundariesUs.push(fromUs);
      }
      words.push({
        ordinal: words.length,
        chunkOrdinal: chunk.ordinal,
        text: word.text,
        startUs,
        endUs: Math.max(startUs, chunk.inUs + word.endUs),
        speaker: word.speaker === null ? null : `${chunk.ordinal}:${word.speaker}`,
        confidence: word.confidence,
      });
    }
  }
  return { words, uncertainBoundariesUs: [...new Set(uncertainBoundariesUs)] };
}

function midpoint(a: number, b: number): number {
  return Math.floor((a + b) / 2);
}

function normalise(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

// quoteOf derives quote text strictly from stored words. Model output never
// supplies quote text; it supplies word IDs and this rebuilds the words.
export function quoteOf(
  words: readonly SourceWord[],
  firstOrdinal: number,
  lastOrdinal: number,
): string {
  if (lastOrdinal < firstOrdinal)
    throw new Error(`quote ${firstOrdinal}..${lastOrdinal} is inverted`);
  const span = words.slice(firstOrdinal, lastOrdinal + 1);
  if (span.length !== lastOrdinal - firstOrdinal + 1 || span[0]?.ordinal !== firstOrdinal) {
    throw new Error(`quote ${firstOrdinal}..${lastOrdinal} is outside the transcript`);
  }
  return span.map((word) => word.text).join(" ");
}
