// Rendering selects and assembling the editor's delivery. Every file is
// rendered from the original source on this Sprite, uploaded under the
// delivery's own versioned folder, and listed with its Box ID and SHA-256 in
// manifest.json. Box accepts at most 50 MiB per upload through the gateway,
// so a clip or stringout that would exceed 45 MiB is split into playable
// consecutive parts; nothing is ever truncated.

import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { UPLOAD_BYTES_MAX } from "@rushes/connectors/box";
import {
  cuesFromWords,
  type DeliverySelect,
  otioTimeline,
  paperEdit,
  retimeForStringout,
  type SceneGap,
  selectsCsv,
  srt,
} from "@rushes/media/deliverables";
import {
  concatList,
  concatSegments,
  deliveryProfile,
  probe,
  renderClip,
  renderStringoutSegment,
  stringoutCanvas,
} from "@rushes/media/ffmpeg";
import type { SourceWord } from "@rushes/media/speech";
import { formatElapsed, type MediaRange, snapToFrames } from "@rushes/media/timecode";
import { BuildDeliveryInput, RenderSelectInput } from "@rushes/pipeline/operations";
import type { UploadedArtifact } from "@rushes/pipeline/outputs";
import type { Task } from "./control.ts";
import { ensurePath, uploadImmutable } from "./deliveryFolders.ts";
import { spoolSource } from "./ingest.ts";
import { type HandlerResult, type Runtime, TaskFailure } from "./runtime.ts";

const PARTS_MAX = 20;

interface SelectView {
  selectionRevisionId: string;
  selectionId: string;
  inUs: number;
  outUs: number;
  handleInUs: number;
  handleOutUs: number;
  quote: string | null;
  visualNote: string | null;
  rationale: string;
  reviewStatus: "proposed" | "approved" | "rejected";
  contextWarning: string | null;
  evidenceType: "speech" | "visual";
  ordinal: number;
  transcriptRevisionId: string | null;
  source: {
    sourceVersionId: string;
    boxItemId: string;
    boxVersionId: string;
    sizeBytes: number;
    sha256: string;
    durationUs: number;
    name: string;
    frameRate: { num: number; den: number } | null;
    embeddedTimecode: string | null;
  };
}

function versionFolder(version: number): string {
  return `v${String(version).padStart(3, "0")}`;
}

function workPath(runtime: Runtime, task: Task, name: string): string {
  return join(runtime.config.WORKER_DATA_DIR, "work", task.taskId, name);
}

// clipRange is the core select widened by its handles, kept inside the
// source, and snapped outward to whole frames when the source is CFR.
function clipRange(select: SelectView): MediaRange {
  const range = {
    inUs: Math.max(0, select.inUs - select.handleInUs),
    outUs: Math.min(select.source.durationUs, select.outUs + select.handleOutUs),
  };
  return select.source.frameRate ? snapToFrames(range, select.source.frameRate) : range;
}

export async function renderSelect(runtime: Runtime, task: Task): Promise<HandlerResult> {
  const input = RenderSelectInput.parse(task.input);
  const context = await runtime.control.context<{
    deliveryVersion: number;
    sceneOrdinal: number;
    select: SelectView;
  }>("render", {
    selectionRevisionId: input.selectionRevisionId,
    deliveryId: input.deliveryId,
  });
  const { select } = context;
  const spooled = await spoolSource(runtime, { ...select.source });
  const source = await probe(runtime.tools, spooled.path);
  const range = clipRange(select);
  const extension = source.video ? "mp4" : "m4a";
  const stem = `${String(context.sceneOrdinal).padStart(2, "0")}_${select.selectionId.slice(-8)}`;
  await mkdir(workPath(runtime, task, ""), { recursive: true });
  try {
    const parts = await renderInParts(range, PARTS_MAX, async (part, index) => {
      const path = workPath(
        runtime,
        task,
        `${stem}_part${String(index + 1).padStart(2, "0")}.${extension}`,
      );
      await renderClip(runtime.tools, spooled.path, source, part, path, deliveryProfile);
      return path;
    });
    const production = await runtime.control.context<{
      productionId: string;
      slug: string;
      outputRootId: string;
    }>("production");
    const folderId = await ensurePath(runtime, production, [
      "runs",
      versionFolder(context.deliveryVersion),
      "clips",
    ]);
    const artifacts: UploadedArtifact[] = [];
    for (const path of parts) {
      const name = path.split("/").pop() ?? path;
      const stored = await uploadImmutable(
        runtime,
        folderId,
        name,
        await readFile(path),
        runtime.control.generation,
      );
      artifacts.push({
        kind: "clip",
        relativePath: `clips/${stored.name}`,
        boxItemId: stored.boxItemId,
        sha256: stored.sha256,
        sizeBytes: stored.sizeBytes,
        mimeType: source.video ? "video/mp4" : "audio/mp4",
      });
    }
    return {
      output: { artifacts, actualInUs: range.inUs, actualOutUs: range.outUs },
      receipt: null,
    };
  } finally {
    await rm(workPath(runtime, task, ""), { recursive: true, force: true });
  }
}

// renderInParts renders a range whole and, if the file is over the upload
// cap, re-renders it as the fewest equal consecutive parts that fit.
async function renderInParts(
  range: MediaRange,
  partsMax: number,
  render: (part: MediaRange, index: number) => Promise<string>,
): Promise<string[]> {
  let count = 1;
  for (;;) {
    const length = Math.ceil((range.outUs - range.inUs) / count);
    const parts: MediaRange[] = Array.from({ length: count }, (_, index) => ({
      inUs: range.inUs + index * length,
      outUs: Math.min(range.outUs, range.inUs + (index + 1) * length),
    }));
    const paths: string[] = [];
    let largest = 0;
    for (const [index, part] of parts.entries()) {
      const path = await render(part, index);
      largest = Math.max(largest, (await stat(path)).size);
      paths.push(path);
    }
    if (largest <= UPLOAD_BYTES_MAX) return paths;
    const next = Math.ceil((count * largest) / UPLOAD_BYTES_MAX) + 1;
    if (next > partsMax)
      throw new TaskFailure(
        "RENDER_TOO_LARGE",
        `a select would need more than ${partsMax} parts to fit the Box upload limit`,
        false,
      );
    for (const path of paths) await rm(path, { force: true });
    count = next;
  }
}

interface DeliveryContext {
  productionId: string;
  title: string;
  slug: string;
  outputRootId: string;
  deliveryId: string;
  deliveryVersion: number;
  mode: "draft" | "approved";
  scenes: { stableSceneId: string; ordinal: number; title: string }[];
  selects: (SelectView & {
    stableSceneId: string;
    clipRelativePath: string;
    clipBoxItemId: string;
  })[];
  gaps: { stableSceneId: string; reason: string; searchedSourceCount: number }[];
  words: {
    transcriptRevisionId: string;
    ordinal: number;
    chunkOrdinal: number;
    text: string;
    startUs: number;
    endUs: number;
    speaker: string | null;
    confidence: number | null;
  }[];
  sources: {
    name: string;
    boxItemId: string;
    boxVersionId: string;
    sha256: string | null;
    sizeBytes: number;
    durationUs: number | null;
    state: string;
    probe: unknown;
  }[];
}

export async function buildDelivery(runtime: Runtime, task: Task): Promise<HandlerResult> {
  const input = BuildDeliveryInput.parse(task.input);
  const context = await runtime.control.context<DeliveryContext>("delivery", {
    deliveryId: input.deliveryId,
  });
  const sceneByStable = new Map(context.scenes.map((scene) => [scene.stableSceneId, scene]));
  const wordsByRevision = groupWords(context.words);
  const firstClipBySelection = new Map<string, (typeof context.selects)[number]>();
  for (const select of context.selects) {
    const existing = firstClipBySelection.get(select.selectionRevisionId);
    if (!existing || select.clipRelativePath < existing.clipRelativePath)
      firstClipBySelection.set(select.selectionRevisionId, select);
  }
  const ordered = [...firstClipBySelection.values()]
    .filter((select) => context.mode === "draft" || select.reviewStatus === "approved")
    .sort(
      (a, b) =>
        (sceneByStable.get(a.stableSceneId)?.ordinal ?? 0) -
          (sceneByStable.get(b.stableSceneId)?.ordinal ?? 0) || a.ordinal - b.ordinal,
    );
  const selects: DeliverySelect[] = ordered.map((select) => {
    const scene = sceneByStable.get(select.stableSceneId);
    const words = select.transcriptRevisionId
      ? (wordsByRevision.get(select.transcriptRevisionId) ?? [])
      : [];
    const speaker = words.find((word) => word.startUs >= select.inUs)?.speaker ?? null;
    return {
      sceneOrder: scene?.ordinal ?? 0,
      sceneId: select.stableSceneId,
      sceneTitle: scene?.title ?? "",
      selectId: select.selectionId,
      selectionRevision: select.selectionRevisionId,
      sourceName: select.source.name,
      sourceBoxItemId: select.source.boxItemId,
      sourceVersion: select.source.boxVersionId,
      sourceSha256: select.source.sha256,
      sourceRate: select.source.frameRate,
      embeddedStartTimecode: select.source.embeddedTimecode,
      speaker,
      evidenceType: select.evidenceType,
      inUs: select.inUs,
      outUs: select.outUs,
      handleInUs: select.handleInUs,
      handleOutUs: select.handleOutUs,
      quote: select.quote,
      visualNote: select.visualNote,
      rationale: select.rationale,
      reviewStatus: select.reviewStatus,
      contextWarning: select.contextWarning,
      clipRelativePath: select.clipRelativePath,
      sourceRelativePath: `sources/${select.source.name}`,
    };
  });
  const gaps: SceneGap[] = context.gaps.map((gap) => ({
    sceneOrder: sceneByStable.get(gap.stableSceneId)?.ordinal ?? 0,
    sceneTitle: sceneByStable.get(gap.stableSceneId)?.title ?? "",
    reason: gap.reason,
    searchedSourceCount: gap.searchedSourceCount,
  }));
  const failedSources = context.sources.filter(
    (source) => source.state === "failed" || source.state === "unsupported",
  );
  const partial = failedSources.length > 0;

  const folderId = await ensurePath(runtime, context, [
    "runs",
    versionFolder(context.deliveryVersion),
  ]);
  const uploaded: UploadedArtifact[] = [];
  const upload = async (
    kind: UploadedArtifact["kind"],
    relativePath: string,
    bytes: Buffer,
    mimeType: string,
    folder = folderId,
  ) => {
    const name = relativePath.split("/").pop() ?? relativePath;
    const stored = await uploadImmutable(runtime, folder, name, bytes, runtime.control.generation);
    const path = relativePath.includes("/")
      ? `${relativePath.slice(0, relativePath.lastIndexOf("/"))}/${stored.name}`
      : stored.name;
    uploaded.push({
      kind,
      relativePath: path,
      boxItemId: stored.boxItemId,
      sha256: stored.sha256,
      sizeBytes: stored.sizeBytes,
      mimeType,
    });
  };

  await mkdir(workPath(runtime, task, ""), { recursive: true });
  try {
    const stringoutParts = selects.length > 0 ? await renderStringout(runtime, task, ordered) : [];
    for (const path of stringoutParts) {
      await upload("stringout", path.split("/").pop() ?? path, await readFile(path), "video/mp4");
    }
    const text = (value: string) => Buffer.from(value, "utf8");
    if (selects.length > 0)
      await upload("selects_csv", "selects.csv", text(selectsCsv(selects)), "text/csv");
    await upload(
      "paper_edit",
      "paper-edit.md",
      text(paperEdit(context.title, context.mode, selects, gaps)),
      "text/markdown",
    );
    if (selects.length > 0) {
      await upload(
        "timeline_otio",
        "timeline.otio",
        text(
          otioTimeline(
            `${context.title} stringout v${context.deliveryVersion}`,
            stringoutCanvas.frameRate,
            selects,
          ),
        ),
        "application/json",
      );
      const byVersion = new Map(
        ordered.map((select) => [
          select.source.boxVersionId,
          select.transcriptRevisionId
            ? (wordsByRevision.get(select.transcriptRevisionId) ?? [])
            : [],
        ]),
      );
      await upload(
        "stringout_srt",
        "stringout.srt",
        text(srt(retimeForStringout(selects, byVersion))),
        "application/x-subrip",
      );
    }
    const captionFolder =
      selects.length > 0
        ? await ensurePath(runtime, context, [
            "runs",
            versionFolder(context.deliveryVersion),
            "transcripts",
          ])
        : folderId;
    for (const [revisionId, words] of wordsByRevision) {
      const source = ordered.find((select) => select.transcriptRevisionId === revisionId)?.source;
      if (!source || words.length === 0) continue;
      const stem = `${source.boxItemId}-${safeName(source.name)}`;
      await upload(
        "transcript_srt",
        `transcripts/${stem}.srt`,
        text(srt(cuesFromWords(words))),
        "application/x-subrip",
        captionFolder,
      );
    }
    await upload("source_log", "source-log.csv", text(sourceLog(context.sources)), "text/csv");
    await upload(
      "gaps",
      "gaps.json",
      text(`${JSON.stringify(gaps, null, 2)}\n`),
      "application/json",
    );
    await upload(
      "readme",
      "README-delivery.md",
      text(readme(context, selects.length, gaps.length, stringoutParts.length, partial)),
      "text/markdown",
    );

    const manifest = {
      schemaVersion: 1,
      deliveryId: context.deliveryId,
      productionId: context.productionId,
      jobId: input.jobId,
      version: context.deliveryVersion,
      mode: context.mode,
      partial,
      createdAt: new Date().toISOString(),
      producedBy: { workerGeneration: runtime.control.generation },
      selectionRevisionIds: selects.map((select) => select.selectionRevision),
      sourceVersions: context.sources.map(({ name, boxItemId, boxVersionId, sha256, state }) => ({
        name,
        boxItemId,
        boxVersionId,
        sha256,
        state,
      })),
      stringoutParts: stringoutParts.map((path) => path.split("/").pop()),
      artifacts: uploaded,
      clips: ordered.map((select) => ({
        selectionRevisionId: select.selectionRevisionId,
        path: select.clipRelativePath,
        boxItemId: select.clipBoxItemId,
      })),
      gaps,
      renderProfile: { clip: deliveryProfile, stringout: stringoutCanvas },
      limitations: [
        "Suggestions can be wrong; review each select against the original source before use.",
        ...(partial
          ? [`${failedSources.length} source(s) could not be processed and are not represented.`]
          : []),
      ],
    };
    await upload(
      "manifest",
      "manifest.json",
      text(`${JSON.stringify(manifest, null, 2)}\n`),
      "application/json",
    );
    return {
      output: { boxFolderId: folderId, partial, artifacts: uploaded, manifest },
      receipt: null,
    };
  } finally {
    await rm(workPath(runtime, task, ""), { recursive: true, force: true });
  }
}

// renderStringout renders each select's core range onto the shared canvas
// and joins consecutive segments into as few parts as fit the upload cap.
async function renderStringout(
  runtime: Runtime,
  task: Task,
  selects: readonly SelectView[],
): Promise<string[]> {
  const segments: { path: string; size: number }[] = [];
  for (const [index, select] of selects.entries()) {
    const spooled = await spoolSource(runtime, { ...select.source });
    const source = await probe(runtime.tools, spooled.path);
    const path = workPath(runtime, task, `segment${String(index).padStart(3, "0")}.mp4`);
    await renderStringoutSegment(
      runtime.tools,
      spooled.path,
      source,
      { inUs: select.inUs, outUs: select.outUs },
      path,
      stringoutCanvas,
    );
    const size = (await stat(path)).size;
    if (size > UPLOAD_BYTES_MAX) {
      throw new TaskFailure(
        "RENDER_TOO_LARGE",
        `the stringout segment for ${select.source.name} at ${formatElapsed(select.inUs)} exceeds the Box upload limit; shorten the select`,
        false,
      );
    }
    segments.push({ path, size });
  }
  const groups: string[][] = [[]];
  let groupBytes = 0;
  for (const segment of segments) {
    const current = groups.at(-1) ?? [];
    // Concatenation adds a little container overhead; 2% keeps the part under the cap.
    if (current.length > 0 && (groupBytes + segment.size) * 1.02 > UPLOAD_BYTES_MAX) {
      groups.push([segment.path]);
      groupBytes = segment.size;
    } else {
      current.push(segment.path);
      groupBytes += segment.size;
    }
  }
  if (groups.length > PARTS_MAX)
    throw new TaskFailure(
      "RENDER_TOO_LARGE",
      `the stringout would need more than ${PARTS_MAX} parts`,
      false,
    );
  const parts: string[] = [];
  for (const [index, group] of groups.entries()) {
    const listPath = workPath(runtime, task, `parts${index}.txt`);
    await writeFile(listPath, concatList(group));
    const partPath = workPath(
      runtime,
      task,
      `stringout_part${String(index + 1).padStart(2, "0")}.mp4`,
    );
    await concatSegments(runtime.tools, listPath, partPath);
    if ((await stat(partPath)).size > UPLOAD_BYTES_MAX)
      throw new Error(`stringout part ${index + 1} exceeded the upload cap after joining`);
    parts.push(partPath);
  }
  return parts;
}

function groupWords(words: DeliveryContext["words"]): Map<string, SourceWord[]> {
  const byRevision = new Map<string, SourceWord[]>();
  for (const word of words) {
    const list = byRevision.get(word.transcriptRevisionId) ?? [];
    list.push({
      ordinal: word.ordinal,
      chunkOrdinal: word.chunkOrdinal,
      text: word.text,
      startUs: word.startUs,
      endUs: word.endUs,
      speaker: word.speaker,
      confidence: word.confidence,
    });
    byRevision.set(word.transcriptRevisionId, list);
  }
  return byRevision;
}

function safeName(name: string): string {
  return name
    .replace(/\.[^.]+$/, "")
    .replace(/[^\w-]+/g, "_")
    .slice(0, 60);
}

function sourceLog(sources: DeliveryContext["sources"]): string {
  const cell = (value: string) =>
    /[",\r\n]/.test(value)
      ? `"${value.replaceAll('"', '""')}"`
      : /^[=+\-@\t\r]/.test(value)
        ? `'${value}`
        : value;
  const rows = sources.map((source) =>
    [
      source.name,
      source.boxItemId,
      source.boxVersionId,
      source.sha256 ?? "",
      String(source.sizeBytes),
      source.durationUs === null ? "" : formatElapsed(source.durationUs),
      source.state,
    ]
      .map(cell)
      .join(","),
  );
  return `${["source_name", "box_item_id", "box_version", "sha256", "size_bytes", "duration", "state"].join(",")}\r\n${rows.map((row) => `${row}\r\n`).join("")}`;
}

function readme(
  context: DeliveryContext,
  selectCount: number,
  gapCount: number,
  partCount: number,
  partial: boolean,
): string {
  return [
    `# ${context.title}: delivery v${context.deliveryVersion} (${context.mode})`,
    "",
    context.mode === "draft"
      ? "This is a draft: it contains every select Rushes proposed that you have not rejected. Review each one before the final edit."
      : "This delivery contains only selects you approved.",
    partial
      ? "Some sources could not be processed; they are listed in source-log.csv and are not represented here."
      : "",
    "",
    `- ${selectCount} select(s), ${gapCount} scene(s) with no suitable passage (see paper-edit.md and gaps.json).`,
    "- selects.csv lists every select with its source item, version, SHA-256 and in/out points in microseconds and HH:MM:SS.mmm.",
    "- clips/ holds each select with 2 s handles either side; the core range is in selects.csv.",
    partCount > 1
      ? `- The stringout is split into ${partCount} parts to fit Box's upload limit. Play them in order, or join them locally with: ffmpeg -f concat -safe 0 -i parts.txt -c copy stringout.mp4 (one "file 'stringout_partNN.mp4'" line per part).`
      : "- stringout_part01.mp4 is every select in scene order, at 720p for reference.",
    "- timeline.otio references the original source files by name under sources/; relink it to your camera originals in your editor.",
    "- manifest.json lists every file in this delivery with its Box ID and SHA-256. Files in this folder that are not in the manifest are not part of the delivery.",
    "",
    "Rushes never modifies or deletes your original recordings.",
    "",
  ]
    .filter((line, index, lines) => line !== "" || lines[index - 1] !== "")
    .join("\n");
}
