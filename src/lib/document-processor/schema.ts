import { z } from "zod";
import { DOCUMENT_LIMITS, documentIdSchema, type DocumentPage } from "@/lib/documents/types";

import { t, type Locale } from "@/lib/locale";
export const exportFormats = ["md", "txt", "html", "docx"] as const;
export type ExportFormat = typeof exportFormats[number];
export type ContentSyntax = "markdown" | "plain";
const formatLabels = { md: "Markdown", html: "HTML", docx: "Word" };
export function formatLabel(format: ExportFormat, locale?: Locale) {
  return format === "txt" ? t("ui.knowledge.document-viewer.plainText", locale) : formatLabels[format];
}
export const contentTypes: Record<ExportFormat, string> = { md: "text/markdown; charset=utf-8", txt: "text/plain; charset=utf-8", html: "text/html; charset=utf-8", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
export const exportFormatSchema = z.enum(exportFormats);
export const targetLocaleSchema = z.enum(["zh-CN", "en-US"]);
export const processorTextSchema = z.string().min(1).max(DOCUMENT_LIMITS.characters).refine(value => !!value.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff\ud800-\udfff]/u.test(value), { error: () => t("server.processor.invalidText") });
export const processorFilenameSchema = z.string().trim().min(1).max(180).refine(value => !/[/\\\x00-\x1f\x7f\ud800-\udfff]/u.test(value) && value !== "." && value !== "..", { error: () => t("server.processor.invalidFilename") });
export const exportRequestSchema = z.strictObject({ filename: processorFilenameSchema, content: processorTextSchema, syntax: z.enum(["markdown", "plain"]), format: exportFormatSchema, targetLocale: targetLocaleSchema.optional() });
export const documentReadSchema = z.strictObject({ documentId: documentIdSchema, offset: z.number().int().min(0).max(DOCUMENT_LIMITS.characters).default(0), limit: z.number().int().min(1).max(12_000).default(6000) });
export const documentConvertSchema = z.strictObject({ documentId: documentIdSchema.optional(), attachmentId: documentIdSchema.optional(), format: exportFormatSchema, targetLocale: targetLocaleSchema.optional() })
  .refine(value => Boolean(value.documentId) !== Boolean(value.attachmentId), "Pass exactly one of documentId and attachmentId");
type DownloadSource = { attachmentId: string } | { documentId: string; contentHash: string };
export function documentExportUrl(source: DownloadSource, format: ExportFormat, targetLocale?: Locale) {
  const url = "attachmentId" in source ? `/api/media/${encodeURIComponent(source.attachmentId)}/export?format=${format}`
    : `/api/documents/${encodeURIComponent(source.documentId)}/export?format=${format}&version=${source.contentHash}`;
  return targetLocale ? `${url}&targetLocale=${targetLocale}` : url;
}
export function documentDownload(value: unknown) {
  const parsed = z.object({ documentId: documentIdSchema.optional(), attachmentId: documentIdSchema.optional(), contentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(), filename: processorFilenameSchema, format: exportFormatSchema, targetLocale: targetLocaleSchema.optional(), downloadUrl: z.string() }).safeParse(value);
  if (!parsed.success) return null;
  const output = parsed.data;
  const source = output.attachmentId && !output.documentId ? { attachmentId: output.attachmentId }
    : output.documentId && output.contentHash && !output.attachmentId ? { documentId: output.documentId, contentHash: output.contentHash } : null;
  return source && output.downloadUrl === documentExportUrl(source, output.format, output.targetLocale) ? output : null;
}

export function exportFilename(filename: string, format: ExportFormat) {
  const clipped = filename.replace(/\.(pdf|docx|md|txt|html)$/i, "").replace(/[<>:"|?*]/g, "_").replace(/[. ]+$/, "").slice(0, 170);
  const stem = clipped.replace(/[\ud800-\udbff]$/, "") || "document";
  return `${/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem) ? `_${stem}` : stem}.${format}`;
}
/** Read when a conversion is reported, so the notes follow the interface language. */
export const conversionNotes = () => [t("server.processor.noteLayout"), t("server.processor.noteOcr")];
export type ProcessedDocument = { filename: string; format: string; syntax: ContentSyntax; pages: DocumentPage[]; content: string; characterCount: number; contentHash: string; notes: string[]; targetLocale?: Locale; source?: { id: string; contentHash: string } };
