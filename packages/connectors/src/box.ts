// Box through the Sprites gateway. The gateway forwards reads, downloads,
// folder creation and uploads; it never forwards deletion or sharing, and
// limits each download response to 64 MiB and each upload to 50 MiB with no
// chunked upload. So large sources are read in validated byte ranges and
// every delivery file is kept under a 45 MiB application cap.
//
// Identity is Box's item ID plus file version ID, never a path: a renamed
// file is the same source, and a new upload under the same name is a new
// version.

import { z } from "zod";
import { ConnectorError, gatewayRequest, joinUrl } from "./gateway.js";

export interface BoxGateway {
  readonly apiBase: string; // gateway URL that maps to https://api.box.com
  readonly uploadBase: string; // gateway URL that maps to https://upload.box.com/api
}

export const RANGE_BYTES = 16 * 1024 * 1024;
export const UPLOAD_BYTES_MAX = 45 * 1024 * 1024;
const PAGE_LIMIT = 1000;
const READ_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 5 * 60_000;

const fileVersion = z.object({ id: z.string(), sha1: z.string().optional() });

const entry = z.discriminatedUnion("type", [
  z.object({ type: z.literal("folder"), id: z.string(), name: z.string() }),
  z.object({
    type: z.literal("file"),
    id: z.string(),
    name: z.string(),
    size: z.number().int().nonnegative(),
    sha1: z.string().optional(),
    file_version: fileVersion,
    modified_at: z.string().optional(),
  }),
  z.object({ type: z.literal("web_link"), id: z.string(), name: z.string() }),
]);

const page = z.object({ entries: z.array(entry), next_marker: z.string().nullish() });

export type BoxEntry = z.infer<typeof entry>;
export type BoxFile = Extract<BoxEntry, { type: "file" }>;

const ITEM_FIELDS = "type,id,name,size,sha1,file_version,modified_at";

// listFolder returns one page of a folder's children. Pass the returned
// marker back for the next page; null means the listing is complete.
export async function listFolder(
  box: BoxGateway,
  folderId: string,
  marker: string | null,
): Promise<{ entries: BoxEntry[]; nextMarker: string | null }> {
  const query = new URLSearchParams({
    fields: ITEM_FIELDS,
    limit: String(PAGE_LIMIT),
    usemarker: "true",
  });
  if (marker) query.set("marker", marker);
  const response = await gatewayRequest({
    provider: "box",
    operation: "list folder",
    url: joinUrl(box.apiBase, `2.0/folders/${encodeURIComponent(folderId)}/items?${query}`),
    timeoutMs: READ_TIMEOUT_MS,
  });
  const parsed = page.parse(await response.json());
  return { entries: parsed.entries, nextMarker: parsed.next_marker || null };
}

export async function getFile(box: BoxGateway, fileId: string): Promise<BoxFile> {
  const response = await gatewayRequest({
    provider: "box",
    operation: "get file",
    url: joinUrl(box.apiBase, `2.0/files/${encodeURIComponent(fileId)}?fields=${ITEM_FIELDS}`),
    timeoutMs: READ_TIMEOUT_MS,
  });
  const parsed = entry.parse(await response.json());
  if (parsed.type !== "file") throw new Error(`box item ${fileId} is a ${parsed.type}, not a file`);
  return parsed;
}

// downloadRange reads bytes [start, endInclusive] of the current version and
// proves the response is exactly that range: a 206 whose Content-Range
// matches, with the expected byte count. A server that ignores Range is
// accepted only when the request covered the whole file.
export async function downloadRange(
  box: BoxGateway,
  file: Pick<BoxFile, "id" | "size">,
  start: number,
  endInclusive: number,
): Promise<Buffer> {
  if (start < 0 || endInclusive < start || endInclusive >= file.size) {
    throw new Error(
      `range ${start}-${endInclusive} is outside box file ${file.id} of ${file.size} bytes`,
    );
  }
  if (endInclusive - start + 1 > RANGE_BYTES)
    throw new Error(`range of ${endInclusive - start + 1} bytes exceeds ${RANGE_BYTES}`);
  const response = await gatewayRequest({
    provider: "box",
    operation: "download range",
    url: joinUrl(box.apiBase, `2.0/files/${encodeURIComponent(file.id)}/content`),
    headers: { Range: `bytes=${start}-${endInclusive}` },
    timeoutMs: TRANSFER_TIMEOUT_MS,
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const expected = endInclusive - start + 1;
  if (response.status === 200) {
    if (start === 0 && bytes.length === file.size && expected === file.size) return bytes;
    throw new ConnectorError(
      "box",
      "download range",
      200,
      "REJECTED",
      null,
      "server ignored the Range header",
    );
  }
  const contentRange = response.headers.get("content-range") ?? "";
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
  if (
    response.status !== 206 ||
    !match ||
    Number(match[1]) !== start ||
    Number(match[2]) !== endInclusive ||
    Number(match[3]) !== file.size ||
    bytes.length !== expected
  ) {
    throw new ConnectorError(
      "box",
      "download range",
      response.status,
      "UNAVAILABLE",
      null,
      `expected bytes ${start}-${endInclusive}/${file.size}, got "${contentRange}" with ${bytes.length} bytes`,
    );
  }
  return bytes;
}

const createdFolder = z.object({ id: z.string(), type: z.literal("folder") });
const conflict = z.object({
  context_info: z.object({
    conflicts: z.array(z.object({ id: z.string(), type: z.string() })).min(1),
  }),
});

// ensureFolder creates a child folder, or returns the existing one with that
// name. Rushes only ever creates folders inside its own delivery root.
export async function ensureFolder(
  box: BoxGateway,
  parentId: string,
  name: string,
): Promise<string> {
  const response = await gatewayRequest({
    provider: "box",
    operation: "create folder",
    method: "POST",
    url: joinUrl(box.apiBase, "2.0/folders?fields=id,type"),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, parent: { id: parentId } }),
    timeoutMs: READ_TIMEOUT_MS,
    acceptStatus: [409],
  });
  const body = await response.json();
  if (response.status === 409) {
    const existing = conflict.parse(body).context_info.conflicts[0];
    if (existing?.type !== "folder")
      throw new ConnectorError(
        "box",
        "create folder",
        409,
        "CONFLICT",
        null,
        `a file named ${name} already exists`,
      );
    return existing.id;
  }
  return createdFolder.parse(body).id;
}

const uploaded = z.object({ entries: z.array(entry).length(1) });

// uploadNew uploads a new file. Box checks the Content-MD5 header (which, in
// Box's API, carries a SHA-1) and rejects a corrupted body. Rushes never
// uploads a new version over an existing file: delivery paths are immutable,
// so a name conflict means this exact object may already be there and the
// caller must compare it rather than overwrite.
export async function uploadNew(
  box: BoxGateway,
  parentId: string,
  name: string,
  bytes: Buffer,
  sha1Hex: string,
): Promise<BoxFile | { conflictFileId: string }> {
  if (bytes.length > UPLOAD_BYTES_MAX)
    throw new Error(`upload ${name} is ${bytes.length} bytes; split it below ${UPLOAD_BYTES_MAX}`);
  const form = new FormData();
  form.append("attributes", JSON.stringify({ name, parent: { id: parentId } }));
  form.append("file", new Blob([new Uint8Array(bytes)]), name);
  const response = await gatewayRequest({
    provider: "box",
    operation: "upload",
    method: "POST",
    url: joinUrl(box.uploadBase, `2.0/files/content?fields=${ITEM_FIELDS}`),
    headers: { "Content-MD5": sha1Hex },
    body: form,
    timeoutMs: TRANSFER_TIMEOUT_MS,
    acceptStatus: [409],
  });
  const body = await response.json();
  if (response.status === 409) {
    const existing = conflict.parse(body).context_info.conflicts[0];
    if (!existing)
      throw new ConnectorError("box", "upload", 409, "CONFLICT", null, "conflict without an item");
    return { conflictFileId: existing.id };
  }
  const file = uploaded.parse(body).entries[0];
  if (file?.type !== "file") throw new Error("box upload returned no file entry");
  return file;
}
