import { db } from "@/db";
import { parseDocumentForImport } from "@/lib/documents/parser";
import { hashDocumentContent } from "@/lib/documents/chunks";
import { documentPagesSchema, type DocumentFormat, type DocumentPage } from "@/lib/documents/types";
import { DOCUMENT_ATTACHMENT_TYPES, isDocumentAttachment } from "@/lib/media/limits";
import { getMediaAsset, readMediaAsset } from "@/lib/media/storage";
import { ApiError } from "@/lib/server/api-error";
import { htmlDocument, parseContent, plainText, exportCsp } from "./ast";
import { wordDocument } from "./docx";
import { conversionNotes, contentTypes, exportFilename, exportRequestSchema, processorTextSchema, type ProcessedDocument } from "./schema";

import { t, type Locale } from "@/lib/locale";
function processed(filename: string, format: string, pages: DocumentPage[], forEditing = false): ProcessedDocument {
  const text = pages.map(page => page.text).join("\n\n");
  const content = forEditing ? text : processorTextSchema.parse(text);
  return { filename, format, pages, content, syntax: ["md", "docx"].includes(format) ? "markdown" : "plain", characterCount: content.length, contentHash: hashDocumentContent(JSON.stringify(pages)), notes: conversionNotes() };
}
export async function processUpload(input: { filename: string; format: DocumentFormat; file: File; targetLocale?: Locale }, signal?: AbortSignal) {
  const { pages, targetLocale } = await parseDocumentForImport(new Uint8Array(await input.file.arrayBuffer()), input.format, signal, { escapeMarkdown: true, targetLocale: input.targetLocale });
  signal?.throwIfAborted(); return { ...processed(input.filename, input.format, pages), ...(targetLocale ? { targetLocale } : {}) };
}
export async function loadProcessorDocument(id: string, options: { collections?: string[]; version?: string; forEditing?: boolean } = {}) {
  const row = await db.knowledgeDocument.findUnique({ where: { id }, select: { id: true, filename: true, format: true, pages: true, contentHash: true, collection: true } });
  if (!row || (options.collections?.length && !options.collections.includes(row.collection ?? ""))) throw new ApiError({ code: "NOT_FOUND", message: t("errors.documentIsMissingOrOutsideTheCurrentAssistant") });
  if (options.version && row.contentHash !== options.version) throw new ApiError({ code: "CONFLICT", message: t("errors.documentUpdatedConvertItAgainBeforeDownloading") });
  return { ...processed(row.filename, row.format, documentPagesSchema.parse(row.pages), options.forEditing), source: { id: row.id, contentHash: row.contentHash } };
}
/** A document attached to a conversation, read the way an uploaded document is. */
export async function loadAttachmentDocument(id: string, signal?: AbortSignal, targetLocale?: Locale) {
  const asset = await getMediaAsset(id);
  if (asset.kind !== "attachment" || !isDocumentAttachment(asset.mediaType)) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.documentProcessor.pdfOrWordOnly") });
  const format: DocumentFormat = asset.mediaType === DOCUMENT_ATTACHMENT_TYPES[0] ? "pdf" : "docx";
  const parsed = await parseDocumentForImport(new Uint8Array(await readMediaAsset(asset)), format, signal, { escapeMarkdown: true, targetLocale });
  signal?.throwIfAborted();
  return { ...processed(asset.description || `document.${format}`, format, parsed.pages), ...(parsed.targetLocale ? { targetLocale: parsed.targetLocale } : {}) };
}
export async function exportDocument(raw: unknown, signal?: AbortSignal) {
  const input = exportRequestSchema.parse(raw);
  signal?.throwIfAborted();
  const tree = parseContent(input.content, input.syntax, input.targetLocale);
  const text = input.format === "md" ? input.syntax === "markdown" ? input.content : input.content.replace(/([\\`*_{}\[\]<>()#+\-.!|~])/g, "\\$1")
    : input.format === "txt" ? input.syntax === "plain" ? input.content : plainText(tree.root, tree).trimEnd()
    : input.format === "html" ? htmlDocument(tree, input.filename, input.syntax) : null;
  const bytes = text === null ? await wordDocument(tree, signal) : new TextEncoder().encode(text);
  signal?.throwIfAborted();
  if (bytes.byteLength > 8 * 1024 * 1024) throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("errors.exportExceeds8MiBSplitTheDocument") });
  return { bytes, filename: exportFilename(input.filename, input.format), contentType: contentTypes[input.format], format: input.format };
}
export function exportResponse(result: Awaited<ReturnType<typeof exportDocument>>) {
  return new Response(new Uint8Array(result.bytes), { headers: { "Content-Type": result.contentType, "Content-Length": String(result.bytes.byteLength), "Content-Disposition": `attachment; filename="document.${result.format}"; filename*=UTF-8''${encodeURIComponent(result.filename).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16)}`)}`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", ...(result.format === "html" ? { "Content-Security-Policy": exportCsp } : {}) } });
}
