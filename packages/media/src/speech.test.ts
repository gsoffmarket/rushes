import { describe, expect, test } from "vitest";
import { CHUNK_US, type ChunkWord, mergeChunks, planChunks, quoteOf } from "./speech.js";

const word = (text: string, startMs: number, endMs = startMs + 200): ChunkWord => ({
  text,
  startUs: startMs * 1000,
  endUs: endMs * 1000,
  speaker: "A",
  confidence: 0.9,
});

describe("planChunks", () => {
  test("one chunk for a short source", () => {
    expect(planChunks(60_000_000)).toEqual([{ ordinal: 0, inUs: 0, outUs: 60_000_000 }]);
  });

  test("chunks overlap by two seconds and cover the whole source", () => {
    const chunks = planChunks(CHUNK_US * 2 + 30_000_000);
    expect(chunks.map((chunk) => [chunk.inUs, chunk.outUs])).toEqual([
      [0, CHUNK_US + 2_000_000],
      [CHUNK_US, CHUNK_US * 2 + 2_000_000],
      [CHUNK_US * 2, CHUNK_US * 2 + 30_000_000],
    ]);
  });

  test("a tail inside the overlap gets no chunk of its own", () => {
    expect(planChunks(CHUNK_US + 1_500_000)).toHaveLength(1);
  });

  test("empty source has no chunks", () => {
    expect(planChunks(0)).toEqual([]);
  });
});

describe("mergeChunks", () => {
  const chunks = [
    { ordinal: 0, inUs: 0, outUs: 12_000_000 },
    { ordinal: 1, inUs: 10_000_000, outUs: 20_000_000 },
  ];

  test("keeps each overlap word once, from the chunk owning its side of the midpoint", () => {
    const merged = mergeChunks(
      chunks,
      new Map([
        [0, [word("we", 9_000), word("built", 10_500), word("it", 11_500)]],
        [1, [word("built", 500), word("it", 1_500), word("ourselves", 2_500)]],
      ]),
    );
    expect(merged.words.map((w) => [w.text, w.startUs, w.chunkOrdinal])).toEqual([
      ["we", 9_000_000, 0],
      ["built", 10_500_000, 0],
      ["it", 11_500_000, 1],
      ["ourselves", 12_500_000, 1],
    ]);
    expect(merged.words.map((w) => w.ordinal)).toEqual([0, 1, 2, 3]);
  });

  test("drops a jittered duplicate at the split and flags the boundary", () => {
    const merged = mergeChunks(
      chunks,
      new Map([
        [0, [word("then", 10_950)]],
        [1, [word("Then", 1_050), word("silence", 3_000)]],
      ]),
    );
    expect(merged.words.map((w) => w.text)).toEqual(["then", "silence"]);
    expect(merged.uncertainBoundariesUs).toEqual([11_000_000]);
  });

  test("keeps genuine repetition away from the split", () => {
    const merged = mergeChunks(
      chunks,
      new Map([
        [0, [word("no", 3_000), word("no", 3_300), word("no", 3_600)]],
        [1, []],
      ]),
    );
    expect(merged.words.map((w) => w.text)).toEqual(["no", "no", "no"]);
  });

  test("speaker labels stay scoped to their chunk", () => {
    const merged = mergeChunks(
      chunks,
      new Map([
        [0, [word("hi", 1_000)]],
        [1, [word("yes", 5_000)]],
      ]),
    );
    expect(merged.words.map((w) => w.speaker)).toEqual(["0:A", "1:A"]);
  });

  test("refuses to merge when a chunk transcript is missing", () => {
    expect(() => mergeChunks(chunks, new Map([[0, []]]))).toThrow(/chunk 1 is missing/);
  });
});

describe("quoteOf", () => {
  const merged = mergeChunks(
    [{ ordinal: 0, inUs: 0, outUs: 10_000_000 }],
    new Map([[0, [word("the", 0), word("river", 300), word("rose", 600)]]]),
  );

  test("rebuilds quote text from word ordinals", () => {
    expect(quoteOf(merged.words, 1, 2)).toBe("river rose");
  });

  test("rejects ordinals outside the transcript", () => {
    expect(() => quoteOf(merged.words, 2, 5)).toThrow(/outside/);
    expect(() => quoteOf(merged.words, 2, 1)).toThrow(/inverted/);
  });
});
