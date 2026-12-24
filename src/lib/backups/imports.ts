import { DOCUMENT_LIMITS } from "@/lib/documents/types";
import { randomUUID } from "node:crypto";
import { open, rename } from "node:fs/promises";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { readLimitedBody } from "@/lib/server/request-body";
import { BACKUP_LIMITS, hasDocumentContent } from "@/lib/backups/schema";
import { unpackDocumentContent } from "@/lib/backups/documents";
import { backupFile, listBackupFiles, openBackup, removeBackupFile } from "@/lib/backups/files";
import { inspectAccountBackup, readBackupAsset, readBackupManifest } from "@/lib/backups/archive";
import { validateMediaBytes } from "@/lib/media/storage";

const shared = globalThis as typeof globalThis & { backupUploads?: Map<string, { id: string; size: number; offset: number; expires: number }> };
const uploads = shared.backupUploads ??= new Map();
// One workspace, so at most one staged import exists at a time.
const UPLOAD_KEY = "local";
export async function beginBackupImport(size: number) {
  for (const [key, upload] of uploads) if (upload.expires < Date.now()) uploads.delete(key);
  if (uploads.size >= 1 && !uploads.has(UPLOAD_KEY)) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("lib.backups.uploadOccupied") });
  const existing = uploads.get(UPLOAD_KEY);
  if (existing && existing.expires > Date.now()) throw new ApiError({ code: "CONFLICT", message: t("lib.backups.uploadInProgress") });
  // Partial uploads cannot resume after restart. Staged files are removed when
  // starting a replacement upload.
  for (const file of await listBackupFiles()) if (file.extension === "upload") await removeBackupFile(file.id, "upload");
  const id = randomUUID(); const file = await open(await backupFile(id, "upload"), "wx", 0o600); await file.close();
  uploads.set(UPLOAD_KEY, { id, size, offset: 0, expires: Date.now() + BACKUP_LIMITS.stagingAgeMs });
  return { id, chunkBytes: BACKUP_LIMITS.chunk };
}
function pending(id: string) {
  const upload = uploads.get(UPLOAD_KEY);
  if (!upload || upload.id !== id || upload.expires < Date.now()) throw new ApiError({ code: "NOT_FOUND", message: t("lib.backups.uploadExpired") });
  return upload;
}
export async function appendBackupImport(id: string, offset: number, request: Request) {
  const upload = pending(id);
  if (request.headers.get("content-type")?.split(";")[0] !== "application/octet-stream") throw new ApiError({ code: "UNSUPPORTED_MEDIA_TYPE", message: t("lib.backups.binaryChunks") });
  if (upload.offset !== offset) throw new ApiError({ code: "CONFLICT", message: t("lib.backups.offsetMismatch") });
  const bytes = await readLimitedBody(request, Math.min(BACKUP_LIMITS.chunk, upload.size - offset));
  if (!bytes.length) throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.backups.emptyChunk") });
  const file = await openBackup(id, "upload", true);
  try {
    if ((await file.stat()).size !== offset) throw new ApiError({ code: "CONFLICT", message: t("lib.backups.sizeMismatch") });
    let written = 0;
    try {
      while (written < bytes.length) { const result = await file.write(bytes, written, bytes.length - written, offset + written); if (!result.bytesWritten) throw new Error("Backup write failed"); written += result.bytesWritten; }
    } catch (error) {
      // A write that lands part of a chunk and then fails — a full disk, a
      // handle revoked mid-write — leaves the staged file longer than the
      // offset the chunk was sent at, and `upload.offset` was never advanced.
      // Every retry is then refused by the size check above until the staging
      // window expires an hour later, so one transient fault costs the user
      // the whole import. Truncating back to `offset` puts the file where the
      // tracked offset says it is, which is exactly the state the retry
      // expects. The file is known to be `offset` long at this point, so this
      // can only shrink it, and a truncation that fails must not replace the
      // write error the caller needs to see.
      await file.truncate(offset).catch(() => undefined);
      throw error;
    }
  }
  finally { await file.close(); }
  upload.offset += bytes.length;
  return { offset: upload.offset };
}
export async function completeBackupImport(id: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const upload = pending(id);
  if (upload.offset !== upload.size) throw new ApiError({ code: "CONFLICT", message: t("lib.backups.incompleteUpload") });
  const file = await openBackup(id, "upload");
  try {
    const { manifest, offset: start } = await readBackupManifest(file); let offset = start;
    for (const asset of manifest.assets) {
      signal?.throwIfAborted();
      validateMediaBytes(await readBackupAsset(file, asset, offset), asset.mediaType, asset.kind === "attachment" ? 8 * 1024 * 1024 : asset.kind === "generated-image" ? 20 * 1024 * 1024 : 100 * 1024 * 1024);
      offset += asset.byteSize;
    }
    // Only publish a completed archive after every document block has been validated.
    const ids = new Set<string>();
    for (const document of manifest.documents) {
      if (!hasDocumentContent(document)) continue;
      signal?.throwIfAborted();
      const { chunks } = await unpackDocumentContent(await readBackupAsset(file, document.content, offset), document, signal);
      // Chunk IDs are preserved for citations and unique across the entire library.
      for (const chunk of chunks) {
        if (ids.size >= DOCUMENT_LIMITS.libraryChunks || ids.has(chunk.id)) {
          throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.backups.inconsistentDocument") });
        }
        ids.add(chunk.id);
      }
      offset += document.content.byteSize;
    }
  } finally { await file.close(); }
  const from = await backupFile(id, "upload"), to = await backupFile(id);
  signal?.throwIfAborted();
  await rename(from, to); uploads.delete(UPLOAD_KEY);
  return inspectAccountBackup(id);
}
export async function cancelBackupImport(id: string) {
  pending(id); await removeBackupFile(id, "upload"); uploads.delete(UPLOAD_KEY);
}

// The former window can no longer finish or cancel an upload. Release
// its slot even if the next import must retry staged file cleanup.
export async function discardStagedImport() {
  const upload = uploads.get(UPLOAD_KEY);
  if (!upload) return;
  uploads.delete(UPLOAD_KEY);
  await removeBackupFile(upload.id, "upload");
}
