// Media time in Rushes is elapsed presentation time in integer microseconds,
// measured from the source's playback origin. Ranges are half-open [in, out).
//
// Microseconds are held in a JS number rather than bigint: the 20-hour source
// cap is 7.2e10 µs, far below Number.MAX_SAFE_INTEGER (9e15), and plain numbers
// keep arithmetic and JSON readable. Every boundary asserts integrality so a
// fractional value can never leak in silently.
//
// Frame rates are rationals (30000/1001, not 29.97) so NTSC frame boundaries are
// exact. Frame snapping applies only to constant-frame-rate sources; variable
// frame rate sources must be cut on measured presentation timestamps instead.

export interface Rational {
  readonly num: number;
  readonly den: number;
}

export interface MediaRange {
  readonly inUs: number;
  readonly outUs: number;
}

const US_PER_SECOND = 1_000_000;

export function assertMicroseconds(us: number, label: string): void {
  if (!Number.isSafeInteger(us) || us < 0) {
    throw new Error(`${label} must be a non-negative integer microsecond count, got ${us}`);
  }
}

export function assertRange(range: MediaRange): void {
  assertMicroseconds(range.inUs, "inUs");
  assertMicroseconds(range.outUs, "outUs");
  if (range.outUs <= range.inUs) {
    throw new Error(`range out ${range.outUs} must be after in ${range.inUs}`);
  }
}

export function parseRational(text: string): Rational {
  const match = /^(\d+)\/(\d+)$/.exec(text.trim());
  if (!match?.[1] || !match[2]) throw new Error(`invalid rational ${JSON.stringify(text)}`);
  const num = Number(match[1]);
  const den = Number(match[2]);
  if (num === 0 || den === 0) throw new Error(`rational ${text} has a zero term`);
  return { num, den };
}

// Frame index containing the instant `us`: floor(us * num / (den * 1e6)).
// BigInt keeps the product exact for long sources at high rates.
function frameAt(us: number, rate: Rational): bigint {
  return (BigInt(us) * BigInt(rate.num)) / (BigInt(rate.den) * BigInt(US_PER_SECOND));
}

function frameStartUs(frame: bigint, rate: Rational): number {
  const scaled = frame * BigInt(rate.den) * BigInt(US_PER_SECOND);
  const num = BigInt(rate.num);
  // Ceiling division: the first whole microsecond at or after the frame boundary.
  return Number((scaled + num - 1n) / num);
}

// snapToFrames widens a requested range outward to whole frames on a CFR
// source: the start rounds down to its frame, the end rounds up to the next
// frame boundary. The caller records both requested and actual ranges.
export function snapToFrames(range: MediaRange, rate: Rational): MediaRange {
  assertRange(range);
  const firstFrame = frameAt(range.inUs, rate);
  const endFrame = frameAt(range.outUs, rate);
  const endsOnBoundary = frameStartUs(endFrame, rate) === range.outUs;
  const outFrame = endsOnBoundary ? endFrame : endFrame + 1n;
  return { inUs: frameStartUs(firstFrame, rate), outUs: frameStartUs(outFrame, rate) };
}

// formatElapsed renders HH:MM:SS.mmm, truncating to the millisecond. It is the
// default display for every source because it never depends on a frame rate.
export function formatElapsed(us: number): string {
  assertMicroseconds(us, "elapsed");
  const totalMs = Math.floor(us / 1000);
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(seconds, 2)}.${pad(ms, 3)}`;
}

// formatSrtTime renders HH:MM:SS,mmm as SubRip requires.
export function formatSrtTime(us: number): string {
  return formatElapsed(us).replace(".", ",");
}

// formatSmpte renders HH:MM:SS:FF (or HH:MM:SS;FF drop-frame) for a frame count
// at a CFR rate. Drop-frame applies only to 30000/1001 and 60000/1001: it skips
// frame numbers 0 and 1 (or 0-3 at 60) at the start of every minute except each
// tenth minute, so the label tracks wall-clock time (SMPTE ST 12-1).
export function formatSmpte(frame: number, rate: Rational, dropFrame: boolean): string {
  if (!Number.isSafeInteger(frame) || frame < 0) throw new Error(`invalid frame ${frame}`);
  const nominal = Math.round(rate.num / rate.den);
  let label = frame;
  if (dropFrame) {
    const isNtsc = rate.den === 1001 && (rate.num === 30000 || rate.num === 60000);
    if (!isNtsc)
      throw new Error(`drop-frame timecode needs an NTSC rate, got ${rate.num}/${rate.den}`);
    const dropped = nominal / 15;
    const framesPer10Min = nominal * 600 - dropped * 9;
    const framesPerMin = nominal * 60 - dropped;
    const tens = Math.floor(frame / framesPer10Min);
    const rest = frame % framesPer10Min;
    const extraMinutes = rest < dropped ? 0 : Math.floor((rest - dropped) / framesPerMin);
    label = frame + dropped * 9 * tens + dropped * extraMinutes;
  }
  const ff = label % nominal;
  const totalSeconds = Math.floor(label / nominal);
  const separator = dropFrame ? ";" : ":";
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60) % 60;
  const hh = Math.floor(totalSeconds / 3600);
  return `${pad(hh, 2)}:${pad(mm, 2)}:${pad(ss, 2)}${separator}${pad(ff, 2)}`;
}

export function secondsToUs(seconds: number): number {
  return Math.round(seconds * US_PER_SECOND);
}

export function usToSeconds(us: number): string {
  // Six decimal places is exact for integer microseconds, so FFmpeg receives
  // the same instant the database holds.
  assertMicroseconds(us, "time");
  return (us / US_PER_SECOND).toFixed(6);
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}
