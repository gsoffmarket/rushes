// Discovering and reading source footage. Originals are only ever read: a
// source is copied into the worker's spool in validated byte ranges, hashed,
// and probed there. The spool is a cache; losing it (a replacement Sprite
// starts empty) only costs a re-download.

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type BoxEntry,
  downloadRange,
  getFile,
  listFolder,
  RANGE_BYTES,
} from "@rushes/connectors/box";
import { defaultAudioStream, probe } from "@rushes/media/ffmpeg";
import { IngestInput, ScanInput } from "@rushes/pipeline/operations";
import type { Task } from "./control.ts";
import { type HandlerResult, type Runtime, TaskFailure } from "./runtime.ts";

const MEDIA_EXTENSIONS = new Set([
  "mp4",
  "mov",
  "mkv",
  "webm",
  "m4v",
  "wav",
  "mp3",
  "m4a",
  "flac",
  "aac",
]);
const FILES_MAX = 100;
const FOLDERS_MAX = 500;
const FILE_BYTES_MAX = 4 * 1024 ** 3;
const SOURCE_US_MAX = 4 * 3600 * 1_000_000;

export async function scan(runtime: Runtime, task: Task): Promise<HandlerResult> {
  const input = ScanInput.parse(task.input);
  const excluded = new Set([...input.excludedItemIds, input.outputRootId]);
  const files: {
    boxItemId: string;
    boxVersionId: string;
    name: string;
    sizeBytes: number;
    path: string;
  }[] = [];
  const skipped: { name: string; reason: string }[] = [];
  const queue: { id: string; path: string; depth: number }[] = [
    { id: input.sourceRootId, path: "", depth: 0 },
  ];
  let folders = 0;
  let truncated = false;
  while (queue.length > 0) {
    const folder = queue.shift();
    if (!folder) break;
    folders += 1;
    if (folders > FOLDERS_MAX) {
      truncated = true;
      break;
    }
    let marker: string | null = null;
    do {
      const page: { entries: BoxEntry[]; nextMarker: string | null } = await listFolder(
        runtime.box,
        folder.id,
        marker,
      );
      for (const entry of page.entries) {
        if (excluded.has(entry.id)) continue;
        if (entry.type === "folder") {
          if (folder.depth < input.depthMax)
            queue.push({
              id: entry.id,
              path: join(folder.path, entry.name),
              depth: folder.depth + 1,
            });
          else skipped.push({ name: entry.name, reason: `deeper than ${input.depthMax} folders` });
          continue;
        }
        if (entry.type !== "file") {
          skipped.push({ name: entry.name, reason: "links are not followed" });
          continue;
        }
        const extension = entry.name.split(".").pop()?.toLowerCase() ?? "";
        if (!MEDIA_EXTENSIONS.has(extension))
          skipped.push({ name: entry.name, reason: "not a supported audio or video file" });
        else if (entry.size === 0) skipped.push({ name: entry.name, reason: "empty file" });
        else if (entry.size > FILE_BYTES_MAX)
          skipped.push({ name: entry.name, reason: "larger than the 4 GiB limit" });
        else if (files.length >= FILES_MAX) truncated = true;
        else
          files.push({
            boxItemId: entry.id,
            boxVersionId: entry.file_version.id,
            name: entry.name,
            sizeBytes: entry.size,
            path: folder.path,
          });
      }
      marker = page.nextMarker;
    } while (marker);
  }
  return { output: { files, skipped: skipped.slice(0, 1000), truncated }, receipt: null };
}

export async function ingest(runtime: Runtime, task: Task): Promise<HandlerResult> {
  const input = IngestInput.parse(task.input);
  const spooled = await spoolSource(runtime, input);
  let source: Awaited<ReturnType<typeof probe>>;
  try {
    source = await probe(runtime.tools, spooled.path);
  } catch (error) {
    throw new TaskFailure(
      "UNSUPPORTED_MEDIA",
      `${input.name} could not be read as audio or video: ${(error as Error).message.slice(0, 200)}`,
      false,
    );
  }
  if (source.durationUs > SOURCE_US_MAX) {
    throw new TaskFailure(
      "SOURCE_TOO_LONG",
      `${input.name} is longer than the 4-hour processing limit`,
      false,
    );
  }
  if (!source.video && source.audio.length === 0) {
    throw new TaskFailure("UNSUPPORTED_MEDIA", `${input.name} has no audio or video stream`, false);
  }
  const audio = defaultAudioStream(source);
  return {
    output: {
      sha256: spooled.sha256,
      durationUs: source.durationUs,
      probe: {
        formatName: source.formatName,
        sizeBytes: source.sizeBytes,
        startTimeUs: source.startTimeUs,
        embeddedTimecode: source.embeddedTimecode,
        video: source.video
          ? {
              codec: source.video.codec,
              width: source.video.width,
              height: source.video.height,
              rotationDegrees: source.video.rotationDegrees,
              frameRate: source.video.frameRate,
              isVariableFrameRate: source.video.isVariableFrameRate,
            }
          : null,
        audio: source.audio.map((stream) => ({
          index: stream.index,
          codec: stream.codec,
          sampleRate: stream.sampleRate,
          channels: stream.channels,
          language: stream.language,
        })),
      },
      audioStreamIndex: audio?.index ?? null,
    },
    receipt: null,
  };
}

export interface SpooledSource {
  readonly path: string;
  readonly sha256: string;
}

// spoolSource returns a local copy of exactly one Box file version. The
// version is checked before and after the download; if someone uploads a new
// version meanwhile, the copy is discarded and the task fails so the next scan
// picks up the new version instead of mixing bytes from two.
export async function spoolSource(
  runtime: Runtime,
  source: { boxItemId: string; boxVersionId: string; sizeBytes: number; name: string },
): Promise<SpooledSource> {
  const directory = join(runtime.config.WORKER_DATA_DIR, "spool");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stem = `${source.boxItemId}-${source.boxVersionId.replace(/[^\w-]/g, "_")}`;
  const path = join(directory, `${stem}.media`);
  const metaPath = join(directory, `${stem}.sha256`);
  const cached = await readCached(path, metaPath, source.sizeBytes);
  if (cached) return { path, sha256: cached };

  await assertCurrentVersion(runtime, source);
  const partial = `${path}.partial`;
  const hash = createHash("sha256");
  const out = createWriteStream(partial, { mode: 0o600 });
  try {
    for (let start = 0; start < source.sizeBytes; start += RANGE_BYTES) {
      const end = Math.min(source.sizeBytes, start + RANGE_BYTES) - 1;
      const bytes = await downloadRange(
        runtime.box,
        { id: source.boxItemId, size: source.sizeBytes },
        start,
        end,
      );
      hash.update(bytes);
      if (!out.write(bytes))
        await new Promise<void>((resolve) => out.once("drain", () => resolve()));
    }
    await new Promise<void>((resolve, reject) =>
      out.end((error?: Error | null) => (error ? reject(error) : resolve())),
    );
  } catch (error) {
    out.destroy();
    await rm(partial, { force: true });
    throw error;
  }
  await assertCurrentVersion(runtime, source);
  const sha256 = hash.digest("hex");
  await rename(partial, path);
  await writeFile(metaPath, sha256, { mode: 0o600 });
  return { path, sha256 };
}

async function assertCurrentVersion(
  runtime: Runtime,
  source: { boxItemId: string; boxVersionId: string; name: string },
): Promise<void> {
  const file = await getFile(runtime.box, source.boxItemId);
  if (file.file_version.id !== source.boxVersionId) {
    throw new TaskFailure(
      "SOURCE_CHANGED",
      `${source.name} has a new version in Box; it will be read on the next scan`,
      false,
    );
  }
}

async function readCached(
  path: string,
  metaPath: string,
  sizeBytes: number,
): Promise<string | null> {
  try {
    const [info, sha256] = await Promise.all([stat(path), readFile(metaPath, "utf8")]);
    return info.size === sizeBytes && /^[0-9a-f]{64}$/.test(sha256) ? sha256 : null;
  } catch {
    return null;
  }
}
