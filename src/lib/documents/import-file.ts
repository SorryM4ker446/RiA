import { importPreviewHash, readImportedPages } from "@/lib/documents/import-pages";
import { scheduleDocumentOcr } from "@/lib/documents/ocr/runner";
import { withStagedOcr } from "@/lib/documents/ocr/sources";
import { indexDocument } from "@/lib/documents/store";
import type { DocumentFormat } from "@/lib/documents/types";
import type { DocumentRevision } from "@/lib/documents/upload";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";

/**
 * Saves a file's text as a document, the one way both an upload and a synced
 * folder do it: the text is read, saved under the filename (a new document, or
 * the next version of the one with that name), and scanned pages are queued for
 * OCR, or any earlier reading dropped when the file now has all its text.
 * `previewHash` and `base` hold an upload to the preview it was confirmed from.
 */
export async function saveImportedDocument(input: {
  filename: string; collection?: string | null; format: DocumentFormat; bytes: Uint8Array;
  signal?: AbortSignal; previewHash?: string; base?: DocumentRevision | null;
}) {
  const imported = await readImportedPages(input.bytes, input.format, input.signal);
  const { pages, pending, sourceHash } = imported;
  if (input.signal?.aborted) throw new ApiError({ code: "VALIDATION_ERROR", message: t("api.documents.importCancelled") });
  if (input.previewHash && input.previewHash !== importPreviewHash(imported)) throw new ApiError({ code: "CONFLICT", message: t("errors.fileDiffersFromThePreviewPreviewAgain") });
  const document = { filename: input.filename, collection: input.collection, format: input.format, byteSize: input.bytes.length, pages };
  if (!pending.length || !sourceHash) return indexDocument(document, undefined, input.base, { importOcr: null });
  const data = await withStagedOcr(input.bytes, sourceHash, pending, job => {
    if (input.signal?.aborted) throw new ApiError({ code: "VALIDATION_ERROR", message: t("api.documents.importCancelled") });
    return indexDocument(document, undefined, input.base, { importOcr: job });
  });
  scheduleDocumentOcr();
  return data;
}
