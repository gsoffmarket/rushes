// Where Rushes writes in Box, and how it writes there. Everything goes under
// <delivery root>/Rushes/<production>/, never next to the originals. Files are
// immutable: an existing name is adopted only when its SHA-1 matches the
// bytes we hold, otherwise the new bytes go under a name that includes this
// worker's generation. Nothing is ever overwritten, and the canonical list of
// delivered files is the manifest the control plane commits.

import { createHash } from "node:crypto";
import { ensureFolder, getFile, uploadNew } from "@rushes/connectors/box";
import type { Runtime } from "./runtime.ts";

export interface ProductionFolders {
  readonly productionId: string;
  readonly slug: string;
  readonly outputRootId: string;
}

export function productionFolderName(production: ProductionFolders): string {
  return `${production.slug}-${production.productionId.slice(-8)}`;
}

// ensurePath creates (or finds) each folder in turn below the delivery root.
export async function ensurePath(
  runtime: Runtime,
  production: ProductionFolders,
  segments: readonly string[],
): Promise<string> {
  let folderId = production.outputRootId;
  for (const name of ["Rushes", productionFolderName(production), ...segments]) {
    folderId = await ensureFolder(runtime.box, folderId, name);
  }
  return folderId;
}

export interface StoredFile {
  readonly boxItemId: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly name: string;
}

export async function uploadImmutable(
  runtime: Runtime,
  folderId: string,
  name: string,
  bytes: Buffer,
  generation: number,
): Promise<StoredFile> {
  const sha1 = createHash("sha1").update(bytes).digest("hex");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const first = await uploadNew(runtime.box, folderId, name, bytes, sha1);
  if (!("conflictFileId" in first))
    return { boxItemId: first.id, sha256, sizeBytes: bytes.length, name };
  const existing = await getFile(runtime.box, first.conflictFileId);
  if (existing.sha1 === sha1 && existing.size === bytes.length) {
    return { boxItemId: existing.id, sha256, sizeBytes: bytes.length, name };
  }
  const dot = name.lastIndexOf(".");
  const alternate =
    dot > 0 ? `${name.slice(0, dot)}.g${generation}${name.slice(dot)}` : `${name}.g${generation}`;
  const second = await uploadNew(runtime.box, folderId, alternate, bytes, sha1);
  if ("conflictFileId" in second) {
    const again = await getFile(runtime.box, second.conflictFileId);
    if (again.sha1 === sha1)
      return { boxItemId: again.id, sha256, sizeBytes: bytes.length, name: alternate };
    throw new Error(`box already holds different files named ${name} and ${alternate}`);
  }
  return { boxItemId: second.id, sha256, sizeBytes: bytes.length, name: alternate };
}
