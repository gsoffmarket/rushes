// CSV and OTIO outputs are checked with independent parsers (Python's csv
// module and the official opentimelineio package), not with this code.

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  cuesFromWords,
  type DeliverySelect,
  otioTimeline,
  paperEdit,
  retimeForStringout,
  selectsCsv,
  srt,
} from "./deliverables.js";
import type { SourceWord } from "./speech.js";

const run = promisify(execFile);
const python = process.env.OTIO_PYTHON ?? resolve(import.meta.dirname, "../../../.venv/bin/python");

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rushes-deliverables-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const base: DeliverySelect = {
  sceneOrder: 1,
  sceneId: "scene-1",
  sceneTitle: "The flood",
  selectId: "select-1",
  selectionRevision: "rev-1",
  sourceName: "interview, ada.mov",
  sourceBoxItemId: "1001",
  sourceVersion: "v1",
  sourceSha256: "a".repeat(64),
  sourceRate: { num: 25, den: 1 },
  embeddedStartTimecode: "10:00:00:00",
  speaker: "0:A",
  evidenceType: "speech",
  inUs: 12_000_000,
  outUs: 20_000_000,
  handleInUs: 2_000_000,
  handleOutUs: 2_000_000,
  quote: 'She said "the water came at night"',
  visualNote: null,
  rationale: '=HYPERLINK("http://evil")',
  reviewStatus: "approved",
  contextWarning: null,
  clipRelativePath: "clips/01_select-1_part01.mp4",
  sourceRelativePath: "sources/interview, ada.mov",
};

const second: DeliverySelect = {
  ...base,
  sceneOrder: 2,
  sceneId: "scene-2",
  sceneTitle: "Rebuilding",
  selectId: "select-2",
  sourceRate: { num: 30000, den: 1001 },
  inUs: 1_001_000,
  outUs: 3_003_000,
  quote: "We rebuilt it",
  rationale: "Answers the rebuilding objective",
  reviewStatus: "proposed",
};

describe("selectsCsv", () => {
  test("parses with Python's csv module and neutralises formulas", async () => {
    const path = join(dir, "selects.csv");
    await writeFile(path, selectsCsv([base, second]));
    const { stdout } = await run(python, [
      "-c",
      "import csv,json,sys; print(json.dumps(list(csv.DictReader(open(sys.argv[1], newline='')))))",
      path,
    ]);
    const rows = JSON.parse(stdout) as Record<string, string>[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      source_name: "interview, ada.mov",
      quote: 'She said "the water came at night"',
      rationale: '\'=HYPERLINK("http://evil")',
      in_elapsed: "00:00:12.000",
      duration_us: "8000000",
      source_rate: "25/1",
    });
    expect(rows[1]?.source_rate).toBe("30000/1001");
  });
});

describe("otioTimeline", () => {
  test("loads in opentimelineio with source ranges and order intact", async () => {
    const path = join(dir, "timeline.otio");
    await writeFile(path, otioTimeline("Flood film", { num: 25, den: 1 }, [base, second]));
    const script = [
      "import json, sys, opentimelineio as otio",
      "t = otio.adapters.read_from_file(sys.argv[1])",
      "v = t.video_tracks()[0]",
      "print(json.dumps({",
      " 'clips': [[c.name, c.source_range.start_time.to_seconds(), c.source_range.duration.to_seconds(), c.media_reference.target_url] for c in v],",
      " 'duration': t.duration().to_seconds(),",
      " 'roundtrip': otio.adapters.read_from_string(otio.adapters.write_to_string(t)).name,",
      "}))",
    ].join("\n");
    const { stdout } = await run(python, ["-c", script, path]);
    const parsed = JSON.parse(stdout) as {
      clips: [string, number, number, string][];
      duration: number;
      roundtrip: string;
    };
    expect(parsed.clips.map((clip) => clip[0])).toEqual([
      "1. The flood — interview, ada.mov",
      "2. Rebuilding — interview, ada.mov",
    ]);
    expect(parsed.clips[0]?.slice(1)).toEqual([12, 8, "sources/interview, ada.mov"]);
    expect(parsed.clips[1]?.[1]).toBeCloseTo(1.001, 6);
    expect(parsed.clips[1]?.[2]).toBeCloseTo(2.002, 6);
    expect(parsed.duration).toBeCloseTo(10.002, 6);
    expect(parsed.roundtrip).toBe("Flood film");
  });
});

const word = (
  ordinal: number,
  text: string,
  startMs: number,
  endMs: number,
  speaker = "0:A",
): SourceWord => ({
  ordinal,
  chunkOrdinal: 0,
  text,
  startUs: startMs * 1000,
  endUs: endMs * 1000,
  speaker,
  confidence: 0.9,
});

describe("captions", () => {
  test("splits cues at speaker changes and pauses, never overlapping", () => {
    const words = [
      word(0, "Where", 0, 300),
      word(1, "were", 300, 500),
      word(2, "you?", 500, 900),
      word(3, "Upstairs.", 1000, 1600, "0:B"),
      word(4, "Later", 4000, 4400, "0:B"),
    ];
    const cues = cuesFromWords(words);
    expect(cues.map((cue) => cue.text)).toEqual(["Where were you?", "Upstairs.", "Later"]);
    expect(srt(cues)).toBe(
      "1\n00:00:00,000 --> 00:00:00,900\nWhere were you?\n\n2\n00:00:01,000 --> 00:00:01,600\nUpstairs.\n\n3\n00:00:04,000 --> 00:00:04,400\nLater\n",
    );
  });

  test("wraps long cues onto two balanced lines", () => {
    const words = "the river rose so fast that by morning the whole street was gone"
      .split(" ")
      .map((text, index) => word(index, text, index * 300, index * 300 + 250));
    const [cue] = cuesFromWords(words);
    const lines = srt(cuesFromWords(words)).split("\n").slice(2, 4);
    expect(cue?.text.length).toBeGreaterThan(42);
    expect(lines.every((line) => line.length <= 42)).toBe(true);
  });

  test("no words produce an empty file, not an invented caption", () => {
    expect(srt(cuesFromWords([]))).toBe("");
  });

  test("stringout captions are retimed back to back", () => {
    const words = new Map([
      ["v1", [word(0, "outside", 1_000, 1_500), word(1, "inside", 13_000, 13_500)]],
    ]);
    const cues = retimeForStringout(
      [
        { ...base, inUs: 12_000_000, outUs: 14_000_000 },
        { ...base, inUs: 0, outUs: 2_000_000 },
      ],
      words,
    );
    expect(cues).toEqual([
      { startUs: 1_000_000, endUs: 1_500_000, text: "inside" },
      { startUs: 3_000_000, endUs: 3_500_000, text: "outside" },
    ]);
  });
});

test("paper edit lists quotes with source ranges and gaps in scene order", () => {
  const markdown = paperEdit(
    "Flood film",
    "draft",
    [second, base],
    [
      {
        sceneOrder: 3,
        sceneTitle: "Aftermath",
        reason: "No suitable passage found",
        searchedSourceCount: 4,
      },
    ],
  );
  expect(markdown).toContain(
    '## 1. The flood\n\n> She said "the water came at night"\n\ninterview, ada.mov · 00:00:12.000–00:00:20.000 · 8.0 s · approved',
  );
  expect(markdown.indexOf("## 1.")).toBeLessThan(markdown.indexOf("## 2."));
  expect(markdown).toContain(
    "## 3. Aftermath\n\nGap: No suitable passage found (4 sources searched)",
  );
});
