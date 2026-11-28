// These tests run the real FFmpeg and FFprobe binaries against fixtures that
// FFmpeg generates deterministically (lavfi test sources). They are test
// fixtures, not documentary footage.

import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  concatList,
  concatSegments,
  extractSpeechProxy,
  probe,
  renderClip,
  renderStringoutSegment,
  runTool,
  stringoutCanvas,
  type Tools,
} from "./ffmpeg.js";

const tools: Tools = {
  ffmpeg: process.env.FFMPEG_BIN ?? "ffmpeg",
  ffprobe: process.env.FFPROBE_BIN ?? "ffprobe",
};

let dir: string;
const fixture = (name: string) => join(dir, name);

async function generate(name: string, args: string[]): Promise<void> {
  await runTool(tools.ffmpeg, ["-nostdin", "-v", "error", ...args, "-y", fixture(name)], 60_000);
}

async function countVideoFrames(path: string): Promise<number> {
  const out = await runTool(
    tools.ffprobe,
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-count_frames",
      "-show_entries",
      "stream=nb_read_frames",
      "-of",
      "csv=p=0",
      path,
    ],
    60_000,
  );
  return Number(out.trim());
}

async function streamSummary(path: string): Promise<string> {
  const out = await runTool(
    tools.ffprobe,
    [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,codec_name,width,height,sample_rate,channels",
      "-of",
      "compact=p=0:nk=1",
      path,
    ],
    60_000,
  );
  return out.trim();
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rushes-media-"));
  await Promise.all([
    generate("cfr25.mp4", [
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=25:duration=10",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=10",
      "-c:v",
      "libx264",
      "-g",
      "250",
      "-c:a",
      "aac",
      "-shortest",
    ]),
    generate("ntsc.mp4", [
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=30000/1001:duration=10",
      "-c:v",
      "libx264",
      "-g",
      "300",
    ]),
    generate("portrait.mp4", [
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=360x640:rate=25:duration=4",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:sample_rate=44100:duration=4",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-shortest",
    ]),
    generate("voice.m4a", [
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=330:sample_rate=44100:duration=30",
      "-c:a",
      "aac",
    ]),
  ]);
  await writeFile(fixture("corrupt.mp4"), Buffer.alloc(4096, 7));
}, 120_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("probe", () => {
  test("reads CFR video and audio stream facts", async () => {
    const source = await probe(tools, fixture("cfr25.mp4"));
    expect(source.durationUs).toBeGreaterThanOrEqual(9_900_000);
    expect(source.video).toMatchObject({
      codec: "h264",
      width: 640,
      height: 360,
      frameRate: { num: 25, den: 1 },
    });
    expect(source.video?.isVariableFrameRate).toBe(false);
    expect(source.audio).toHaveLength(1);
    expect(source.audio[0]).toMatchObject({ codec: "aac", sampleRate: 48000 });
  });

  test("keeps the NTSC rate as an exact rational", async () => {
    const source = await probe(tools, fixture("ntsc.mp4"));
    expect(source.video?.frameRate).toEqual({ num: 30000, den: 1001 });
    expect(source.audio).toHaveLength(0);
  });

  test("treats an audio file as audio-only", async () => {
    const source = await probe(tools, fixture("voice.m4a"));
    expect(source.video).toBeNull();
    expect(source.audio[0]?.codec).toBe("aac");
  });

  test("rejects a corrupt file with a readable error", async () => {
    await expect(probe(tools, fixture("corrupt.mp4"))).rejects.toThrow(/ffprobe/);
  });
});

describe("renderClip", () => {
  test("cuts exactly 50 frames for a 2 s range off a keyframe at 25 fps", async () => {
    const source = await probe(tools, fixture("cfr25.mp4"));
    const out = fixture("clip25.mp4");
    // 2.12 s is mid-GOP (one keyframe per 10 s), so a stream copy could not start here.
    await renderClip(
      tools,
      fixture("cfr25.mp4"),
      source,
      { inUs: 2_120_000, outUs: 4_120_000 },
      out,
      {
        maxHeight: 1080,
        videoCrf: 20,
      },
    );
    expect(await countVideoFrames(out)).toBe(50);
    const clip = await probe(tools, out);
    expect(Math.abs(clip.durationUs - 2_000_000)).toBeLessThanOrEqual(40_000);
  });

  test("cuts a frame-snapped NTSC range to the right frame count", async () => {
    const source = await probe(tools, fixture("ntsc.mp4"));
    const out = fixture("clipntsc.mp4");
    // Frames 30..90 at 30000/1001: [1,001,000, 3,003,000) µs is 60 frames.
    await renderClip(
      tools,
      fixture("ntsc.mp4"),
      source,
      { inUs: 1_001_000, outUs: 3_003_000 },
      out,
      {
        maxHeight: 1080,
        videoCrf: 20,
      },
    );
    expect(await countVideoFrames(out)).toBe(60);
  });

  test("renders audio-only sources without inventing video", async () => {
    const source = await probe(tools, fixture("voice.m4a"));
    const out = fixture("clip.m4a");
    await renderClip(
      tools,
      fixture("voice.m4a"),
      source,
      { inUs: 5_000_000, outUs: 8_000_000 },
      out,
      {
        maxHeight: 1080,
        videoCrf: 20,
      },
    );
    const clip = await probe(tools, out);
    expect(clip.video).toBeNull();
    expect(Math.abs(clip.durationUs - 3_000_000)).toBeLessThanOrEqual(30_000);
  });
});

test("speech proxy is mono 16 kHz MP3 of the requested range", async () => {
  const out = fixture("speech.mp3");
  await extractSpeechProxy(
    tools,
    fixture("voice.m4a"),
    0,
    { inUs: 10_000_000, outUs: 20_000_000 },
    out,
  );
  const proxy = await probe(tools, out);
  expect(proxy.audio[0]).toMatchObject({ codec: "mp3", sampleRate: 16000, channels: 1 });
  // FFprobe estimates MP3 duration from frame headers, and builds differ by up
  // to the encoder's padding. Two MP3 frames at 16 kHz (2 × 1152 samples, 144 ms)
  // bounds that; word offsets are checked against a known reference live.
  expect(Math.abs(proxy.durationUs - 10_000_000)).toBeLessThanOrEqual(144_000);
  expect((await stat(out)).size).toBeLessThan(80_000);
});

test("stringout segments from mixed sources concatenate onto one canvas", async () => {
  const segments = [
    { source: "cfr25.mp4", range: { inUs: 1_000_000, outUs: 3_000_000 } },
    { source: "portrait.mp4", range: { inUs: 0, outUs: 2_000_000 } },
    { source: "voice.m4a", range: { inUs: 0, outUs: 2_000_000 } },
    { source: "ntsc.mp4", range: { inUs: 0, outUs: 2_000_000 } },
  ];
  const paths: string[] = [];
  for (const [index, segment] of segments.entries()) {
    const source = await probe(tools, fixture(segment.source));
    const out = fixture(`segment${index}.mp4`);
    await renderStringoutSegment(
      tools,
      fixture(segment.source),
      source,
      segment.range,
      out,
      stringoutCanvas,
    );
    expect(await streamSummary(out)).toBe("h264|video|1920|1080\naac|audio|48000|2");
    paths.push(out);
  }
  const list = fixture("concat.txt");
  await writeFile(list, concatList(paths));
  const stringout = fixture("stringout.mp4");
  await concatSegments(tools, list, stringout);
  const result = await probe(tools, stringout);
  expect(Math.abs(result.durationUs - 8_000_000)).toBeLessThanOrEqual(80_000);
  expect(await countVideoFrames(stringout)).toBe(200);
}, 120_000);
