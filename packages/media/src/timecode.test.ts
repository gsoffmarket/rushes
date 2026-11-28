import { describe, expect, test } from "vitest";
import {
  formatElapsed,
  formatSmpte,
  formatSrtTime,
  parseRational,
  snapToFrames,
  usToSeconds,
} from "./timecode.ts";

const ntsc = { num: 30000, den: 1001 };
const film = { num: 24000, den: 1001 };
const pal = { num: 25, den: 1 };

describe("formatElapsed", () => {
  test.each([
    [0, "00:00:00.000"],
    [999, "00:00:00.000"],
    [1_000, "00:00:00.001"],
    [59_999_999, "00:00:59.999"],
    [3_600_000_000, "01:00:00.000"],
    [14_399_999_999, "03:59:59.999"],
  ])("formats %i µs as %s", (us, expected) => {
    expect(formatElapsed(us)).toBe(expected);
  });

  test("rejects fractional and negative input", () => {
    expect(() => formatElapsed(1.5)).toThrow(/integer microsecond/);
    expect(() => formatElapsed(-1)).toThrow(/integer microsecond/);
  });

  test("SRT uses a comma before milliseconds", () => {
    expect(formatSrtTime(61_250_000)).toBe("00:01:01,250");
  });
});

describe("snapToFrames", () => {
  test("keeps a range already on 25 fps boundaries", () => {
    expect(snapToFrames({ inUs: 40_000, outUs: 120_000 }, pal)).toEqual({
      inUs: 40_000,
      outUs: 120_000,
    });
  });

  test("widens start down and end up to whole 25 fps frames", () => {
    expect(snapToFrames({ inUs: 50_000, outUs: 130_000 }, pal)).toEqual({
      inUs: 40_000,
      outUs: 160_000,
    });
  });

  test("NTSC frame 1 begins at 33367 µs, the first whole microsecond after 1001/30 ms", () => {
    expect(snapToFrames({ inUs: 33_400, outUs: 40_000 }, ntsc)).toEqual({
      inUs: 33_367,
      outUs: 66_734,
    });
  });

  test("NTSC snapping does not drift over an hour", () => {
    // Frame 107892 at 30000/1001 starts at 3,599,996,400 µs exactly.
    const snapped = snapToFrames({ inUs: 3_599_996_400, outUs: 3_600_000_000 }, ntsc);
    expect(snapped.inUs).toBe(3_599_996_400);
  });

  test("23.976 end on a boundary is not widened", () => {
    // Frame 24 at 24000/1001 starts at exactly 1,001,000 µs.
    expect(snapToFrames({ inUs: 0, outUs: 1_001_000 }, film)).toEqual({
      inUs: 0,
      outUs: 1_001_000,
    });
  });

  test("rejects empty and inverted ranges", () => {
    expect(() => snapToFrames({ inUs: 10, outUs: 10 }, pal)).toThrow(/must be after/);
    expect(() => snapToFrames({ inUs: 20, outUs: 10 }, pal)).toThrow(/must be after/);
  });
});

describe("formatSmpte", () => {
  test("non-drop 25 fps", () => {
    expect(formatSmpte(25 * 3661 + 7, pal, false)).toBe("01:01:01:07");
  });

  test.each([
    [0, "00:00:00;00"],
    [1799, "00:00:59;29"],
    [1800, "00:01:00;02"],
    [17982, "00:10:00;00"],
    [107892, "01:00:00;00"],
  ])("drop-frame 29.97 frame %i is %s", (frame, expected) => {
    expect(formatSmpte(frame, ntsc, true)).toBe(expected);
  });

  test("refuses drop-frame at a non-NTSC rate", () => {
    expect(() => formatSmpte(10, pal, true)).toThrow(/NTSC/);
  });
});

describe("parseRational", () => {
  test("parses ffprobe rates", () => {
    expect(parseRational("30000/1001")).toEqual(ntsc);
  });

  test.each(["0/0", "25", "abc", "25/0"])("rejects %s", (text) => {
    expect(() => parseRational(text)).toThrow();
  });
});

test("usToSeconds is exact to the microsecond", () => {
  expect(usToSeconds(1_234_567)).toBe("1.234567");
});
