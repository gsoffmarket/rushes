// The files an editor receives: a selects sheet, a paper edit, SubRip
// captions and an OpenTimelineIO timeline. Each is a pure function of a
// delivery snapshot, so the same snapshot always produces the same bytes and
// a receipt hash can prove what was delivered.
//
// OTIO is written as its JSON serialisation directly rather than through the
// Python library, which keeps Python off the worker. Tests load the output
// with the official opentimelineio package to prove it parses and round-trips.

import type { SourceWord } from "./speech.js";
import { formatElapsed, formatSrtTime, type Rational } from "./timecode.js";

export type ReviewStatus = "proposed" | "approved" | "rejected";
export type EvidenceType = "speech" | "visual";

export interface DeliverySelect {
  readonly sceneOrder: number;
  readonly sceneId: string;
  readonly sceneTitle: string;
  readonly selectId: string;
  readonly selectionRevision: string;
  readonly sourceName: string;
  readonly sourceBoxItemId: string;
  readonly sourceVersion: string;
  readonly sourceSha256: string;
  readonly sourceRate: Rational | null;
  readonly embeddedStartTimecode: string | null;
  readonly speaker: string | null;
  readonly evidenceType: EvidenceType;
  readonly inUs: number;
  readonly outUs: number;
  readonly handleInUs: number;
  readonly handleOutUs: number;
  readonly quote: string | null;
  readonly visualNote: string | null;
  readonly rationale: string;
  readonly reviewStatus: ReviewStatus;
  readonly contextWarning: string | null;
  readonly clipRelativePath: string;
  readonly sourceRelativePath: string;
}

export interface SceneGap {
  readonly sceneOrder: number;
  readonly sceneTitle: string;
  readonly reason: string;
  readonly searchedSourceCount: number;
}

const CSV_COLUMNS = [
  "scene_order",
  "scene_id",
  "scene_title",
  "select_id",
  "selection_revision",
  "source_name",
  "source_box_item_id",
  "source_version",
  "source_sha256",
  "speaker",
  "evidence_type",
  "in_us",
  "out_us",
  "in_elapsed",
  "out_elapsed",
  "embedded_start_timecode",
  "source_rate",
  "duration_us",
  "handle_in_us",
  "handle_out_us",
  "quote",
  "visual_note",
  "rationale",
  "review_status",
  "context_warning",
  "clip_relative_path",
  "source_reference",
] as const;

// selectsCsv writes RFC 4180 CSV. Text cells that a spreadsheet would run as a
// formula are prefixed with an apostrophe (OWASP CSV injection guidance); the
// exact text is always available unescaped in manifest.json.
export function selectsCsv(selects: readonly DeliverySelect[]): string {
  const rows = selects.map((select) => [
    select.sceneOrder,
    select.sceneId,
    text(select.sceneTitle),
    select.selectId,
    select.selectionRevision,
    text(select.sourceName),
    select.sourceBoxItemId,
    select.sourceVersion,
    select.sourceSha256,
    text(select.speaker),
    select.evidenceType,
    select.inUs,
    select.outUs,
    formatElapsed(select.inUs),
    formatElapsed(select.outUs),
    text(select.embeddedStartTimecode),
    rateText(select.sourceRate),
    select.outUs - select.inUs,
    select.handleInUs,
    select.handleOutUs,
    text(select.quote),
    text(select.visualNote),
    text(select.rationale),
    select.reviewStatus,
    text(select.contextWarning),
    select.clipRelativePath,
    text(select.sourceRelativePath),
  ]);
  return [CSV_COLUMNS, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

interface TextCell {
  readonly text: string;
}

function text(value: string | null): TextCell {
  return { text: value ?? "" };
}

function csvCell(value: string | number | TextCell): string {
  let cell = typeof value === "object" ? value.text : String(value);
  if (typeof value === "object" && /^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`;
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

function rateText(rate: Rational | null): string {
  return rate ? `${rate.num}/${rate.den}` : "";
}

// paperEdit renders the ordered selects and gaps as Markdown an editor can
// read top to bottom. Every quote is followed by its source and range.
export function paperEdit(
  title: string,
  mode: "draft" | "approved",
  selects: readonly DeliverySelect[],
  gaps: readonly SceneGap[],
): string {
  const lines = [`# ${oneLine(title)} — paper edit (${mode})`, ""];
  const scenes = new Map<number, { title: string; selects: DeliverySelect[] }>();
  for (const select of selects) {
    const scene = scenes.get(select.sceneOrder) ?? { title: select.sceneTitle, selects: [] };
    scene.selects.push(select);
    scenes.set(select.sceneOrder, scene);
  }
  const gapByScene = new Map(gaps.map((gap) => [gap.sceneOrder, gap]));
  const order = [...new Set([...scenes.keys(), ...gapByScene.keys()])].sort((a, b) => a - b);
  for (const sceneOrder of order) {
    const scene = scenes.get(sceneOrder);
    const gap = gapByScene.get(sceneOrder);
    lines.push(`## ${sceneOrder}. ${oneLine(scene?.title ?? gap?.sceneTitle ?? "")}`, "");
    for (const select of scene?.selects ?? []) {
      const body =
        select.evidenceType === "speech" ? select.quote : `[visual] ${select.visualNote}`;
      lines.push(`> ${oneLine(body ?? "")}`, "");
      lines.push(
        `${oneLine(select.sourceName)} · ${formatElapsed(select.inUs)}–${formatElapsed(select.outUs)} · ${formatDuration(select.outUs - select.inUs)} · ${select.reviewStatus}`,
      );
      if (select.speaker) lines.push(`Speaker: ${oneLine(select.speaker)}`);
      lines.push(`Why: ${oneLine(select.rationale)}`);
      if (select.contextWarning) lines.push(`Check context: ${oneLine(select.contextWarning)}`);
      lines.push("");
    }
    if (gap)
      lines.push(`Gap: ${oneLine(gap.reason)} (${gap.searchedSourceCount} sources searched)`, "");
  }
  return lines.join("\n");
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function formatDuration(us: number): string {
  return `${(us / 1_000_000).toFixed(1)} s`;
}

export interface CaptionCue {
  readonly startUs: number;
  readonly endUs: number;
  readonly text: string;
}

const CUE_CHARS_MAX = 84;
const CUE_US_MAX = 6_000_000;
const CUE_GAP_US = 1_000_000;

// cuesFromWords groups words into readable cues: at most two lines of 42
// characters, six seconds, a new cue at each speaker change or pause.
export function cuesFromWords(words: readonly SourceWord[]): CaptionCue[] {
  const cues: CaptionCue[] = [];
  let current: SourceWord[] = [];
  const flush = () => {
    const first = current[0];
    const last = current.at(-1);
    if (first && last) {
      cues.push({
        startUs: first.startUs,
        endUs: last.endUs,
        text: current.map((w) => w.text).join(" "),
      });
    }
    current = [];
  };
  for (const word of words) {
    const first = current[0];
    const last = current.at(-1);
    const length = current.reduce((sum, w) => sum + w.text.length + 1, 0) + word.text.length;
    if (
      first &&
      last &&
      (word.speaker !== last.speaker ||
        word.startUs - last.endUs > CUE_GAP_US ||
        word.endUs - first.startUs > CUE_US_MAX ||
        length > CUE_CHARS_MAX)
    ) {
      flush();
    }
    current.push(word);
  }
  flush();
  return cues;
}

// srt serialises cues. Cue ends are clamped to the next cue's start so cues
// never overlap, and empty input yields an empty file rather than a caption
// that was never spoken.
export function srt(cues: readonly CaptionCue[]): string {
  return cues
    .map((cue, index) => {
      const next = cues[index + 1];
      const endUs = next ? Math.min(cue.endUs, next.startUs) : cue.endUs;
      return `${index + 1}\n${formatSrtTime(cue.startUs)} --> ${formatSrtTime(Math.max(endUs, cue.startUs + 1000))}\n${wrap(cue.text)}\n`;
    })
    .join("\n");
}

function wrap(line: string): string {
  if (line.length <= 42) return line;
  const words = line.split(" ");
  let best = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let split = 1; split < words.length; split += 1) {
    const top = words.slice(0, split).join(" ").length;
    const bottom = line.length - top - 1;
    const score = Math.abs(top - bottom);
    if (score < bestScore) {
      best = split;
      bestScore = score;
    }
  }
  return `${words.slice(0, best).join(" ")}\n${words.slice(best).join(" ")}`;
}

// retimeForStringout maps source words inside each select's core range onto
// the stringout timeline, where selects play back to back in delivery order.
export function retimeForStringout(
  selects: readonly DeliverySelect[],
  wordsBySourceVersion: ReadonlyMap<string, readonly SourceWord[]>,
): CaptionCue[] {
  const cues: CaptionCue[] = [];
  let offsetUs = 0;
  for (const select of selects) {
    const words = (wordsBySourceVersion.get(select.sourceVersion) ?? []).filter(
      (word) => word.startUs >= select.inUs && word.endUs <= select.outUs,
    );
    const shifted = words.map((word) => ({
      ...word,
      startUs: word.startUs - select.inUs + offsetUs,
      endUs: word.endUs - select.inUs + offsetUs,
    }));
    cues.push(...cuesFromWords(shifted));
    offsetUs += select.outUs - select.inUs;
  }
  return cues;
}

// otioTimeline references the original source files, not the rendered clips,
// so an editor relinks to camera originals and keeps full quality. Each clip's
// source_range is the core select; handles are recorded in metadata.
export function otioTimeline(
  name: string,
  projectRate: Rational,
  selects: readonly DeliverySelect[],
): string {
  const rate = projectRate.num / projectRate.den;
  const clips = selects.map((select) => {
    const clipRate = select.sourceRate ? select.sourceRate.num / select.sourceRate.den : rate;
    return {
      OTIO_SCHEMA: "Clip.2",
      name: `${select.sceneOrder}. ${select.sceneTitle} — ${select.sourceName}`,
      source_range: timeRange(select.inUs, select.outUs - select.inUs, clipRate),
      media_references: {
        DEFAULT_MEDIA: {
          OTIO_SCHEMA: "ExternalReference.1",
          name: select.sourceName,
          target_url: select.sourceRelativePath,
          available_range: null,
          available_image_bounds: null,
          metadata: {
            rushes: {
              box_item_id: select.sourceBoxItemId,
              box_version: select.sourceVersion,
              sha256: select.sourceSha256,
            },
          },
        },
      },
      active_media_reference_key: "DEFAULT_MEDIA",
      effects: [],
      markers: [],
      enabled: true,
      color: null,
      metadata: {
        rushes: {
          scene_id: select.sceneId,
          select_id: select.selectId,
          selection_revision: select.selectionRevision,
          review_status: select.reviewStatus,
          handle_in_us: select.handleInUs,
          handle_out_us: select.handleOutUs,
          embedded_start_timecode: select.embeddedStartTimecode,
        },
      },
    };
  });
  const track = (kind: "Video" | "Audio") => ({
    OTIO_SCHEMA: "Track.1",
    name: kind === "Video" ? "V1" : "A1",
    kind,
    source_range: null,
    effects: [],
    markers: [],
    enabled: true,
    color: null,
    metadata: {},
    children: clips,
  });
  return `${JSON.stringify(
    {
      OTIO_SCHEMA: "Timeline.1",
      name,
      global_start_time: null,
      metadata: { rushes: { project_rate: `${projectRate.num}/${projectRate.den}` } },
      tracks: {
        OTIO_SCHEMA: "Stack.1",
        name: "tracks",
        source_range: null,
        effects: [],
        markers: [],
        enabled: true,
        color: null,
        metadata: {},
        children: [track("Video"), track("Audio")],
      },
    },
    null,
    2,
  )}\n`;
}

function timeRange(startUs: number, durationUs: number, rate: number) {
  return {
    OTIO_SCHEMA: "TimeRange.1",
    start_time: { OTIO_SCHEMA: "RationalTime.1", rate, value: (startUs * rate) / 1_000_000 },
    duration: { OTIO_SCHEMA: "RationalTime.1", rate, value: (durationUs * rate) / 1_000_000 },
  };
}
