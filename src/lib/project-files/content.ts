import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parseDocument } from "@/lib/documents/parser";
import { recognizePdfPage, renderPdfPageImage } from "@/lib/documents/pdf-page-image";
import { DOCUMENT_LIMITS } from "@/lib/documents/types";
import { t } from "@/lib/locale";
import { MEDIA_LIMITS } from "@/lib/media/limits-constants";
import { validateMediaBytes } from "@/lib/media/storage";
import { ApiError } from "@/lib/server/api-error";
import { renderWorkspaceSvg } from "./svg-image";

const formats = { ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".webp": "webp", ".gif": "gif", ".pdf": "pdf", ".docx": "docx" } as const;
type Format = (typeof formats)[keyof typeof formats];
export const localContentFormats = z.enum(["png", "jpeg", "webp", "gif", "pdf", "docx"]);
type ImageFormat = Exclude<Format, "pdf" | "docx">;
export const localFileContentKind = (filename: string) => {
  const extension = path.extname(filename).toLowerCase();
  if (!Object.hasOwn(formats, extension)) return null;
  return formats[extension as keyof typeof formats];
};
export const isLocalImage = (format: Format | null): format is ImageFormat => format !== null && format !== "pdf" && format !== "docx";

export const documentReadFields = {
  startPage: z.number().int().min(1).max(DOCUMENT_LIMITS.pages).optional().describe("First PDF page (1-based). Omit for DOCX."),
  startOffset: z.number().int().min(0).max(DOCUMENT_LIMITS.characters).optional().describe("Character offset returned by the previous excerpt, within the selected page or the DOCX text."),
};
type DocumentReadInput = { startPage?: number; startOffset?: number; pdfView?: "image" | "ocr"; svgView?: "image" };

export function checkDocumentRead(format: Format | "svg" | null, input: DocumentReadInput) {
  if ((input.startPage !== undefined && format !== "pdf") || (input.startOffset !== undefined && format !== "pdf" && format !== "docx") ||
    (input.pdfView !== undefined && format !== "pdf") || (input.pdfView === "image" && input.startOffset !== undefined) || (input.svgView && format !== "svg")) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.localContent.invalidRange") });
  }
}

type LocalImage = { bytes: Buffer; mediaType: "image/png" | "image/jpeg"; verify: () => Promise<void> };

/** Pixels live with the current stream. The recorded tool result only holds the source and dimensions. */
export function createLocalFileImages(supportsImages: () => boolean) {
  let bytes = 0;
  const images = new Map<string, LocalImage>();
  return {
    supportsImages,
    get: (id: string) => images.get(id),
    put(image: LocalImage, id: string = randomUUID()) {
      if (images.size >= MEDIA_LIMITS.historyAttachmentCount || bytes + image.bytes.length > MEDIA_LIMITS.historyAttachmentBytes) return null;
      images.set(id, image);
      bytes += image.bytes.length;
      return id;
    },
  };
}
export type LocalFileImages = ReturnType<typeof createLocalFileImages>;

const imagePixels = 25_000_000;
const excerptCharacters = 12_000;
const excerptPages = 4;

export async function decodeLocalImage(format: ImageFormat, original: Buffer) {
  const invalid = () => new ApiError({ code: "UNSUPPORTED_MEDIA_TYPE", message: t("server.localContent.invalidImage") });
  const tooLarge = () => new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.localContent.imageTooLarge") });
  try { validateMediaBytes(original, `image/${format}`, MEDIA_LIMITS.attachmentBytes); }
  catch (error) { if (error instanceof ApiError && error.code === "PAYLOAD_TOO_LARGE") throw tooLarge(); throw invalid(); }
  const { default: sharp } = await import("sharp");
  const image = sharp(original, { failOn: "warning", limitInputPixels: imagePixels, pages: 1 });
  const info = await image.metadata().catch(() => { throw invalid(); });
  if (info.format !== format || !info.width || !info.height) throw invalid();
  const height = info.pageHeight ?? info.height;
  if (info.width * height > imagePixels) throw tooLarge();
  const frame = (info.pages ?? 1) > 1 ? "first" as const : "still" as const;
  if (format === "webp" || format === "gif") {
    // PNG works with the same providers as existing path-based PNG reads.
    const bytes = await image.png().toBuffer().catch(() => { throw invalid(); });
    if (bytes.length > MEDIA_LIMITS.historyAttachmentBytes) throw tooLarge();
    return { bytes, mediaType: "image/png" as const, width: info.width, height, frame };
  }
  await image.stats().catch(() => { throw invalid(); });
  return { bytes: original, mediaType: `image/${format}` as const, width: info.width, height, frame };
}

export async function readLocalFileContent(format: Format | "svg", source: { path: string; version: string; imageId?: string; read: () => Promise<Buffer>; verify: () => Promise<void> },
  input: DocumentReadInput, images?: LocalFileImages, signal?: AbortSignal) {
  checkDocumentRead(format, input);
  if (input.pdfView === "ocr") {
    const page = input.startPage ?? 1;
    const result = await recognizePdfPage(await source.read(), page, signal);
    await source.verify();
    signal?.throwIfAborted();
    const offset = input.startOffset ?? 0;
    if (offset > result.text.length) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.localContent.invalidRange") });
    let end = Math.min(result.text.length, offset + excerptCharacters);
    if (/[\uDC00-\uDFFF]/.test(result.text.charAt(end))) end--;
    return { kind: "local-file-document" as const, path: source.path, format: "pdf" as const, extraction: "ocr" as const,
      totalPages: result.totalPages, confidence: result.confidence, excerpts: [{ page, offset, text: result.text.slice(offset, end) }],
      next: end < result.text.length ? { pdfView: "ocr" as const, startPage: page, startOffset: end } : null };
  }
  if (format === "svg" || isLocalImage(format) || (format === "pdf" && input.pdfView === "image")) {
    if (!images?.supportsImages()) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.localContent.visionRequired") });
    const bytes = await source.read();
    const pageNumber = input.startPage ?? 1;
    const image = format === "pdf" ? await renderPdfPageImage(bytes, pageNumber, signal)
      : format === "svg" ? await renderWorkspaceSvg(bytes, signal) : await decodeLocalImage(format, bytes);
    signal?.throwIfAborted();
    await source.verify();
    signal?.throwIfAborted();
    const imageId = images.put({ ...image, verify: source.verify }, source.imageId);
    if (!imageId) {
      throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.localContent.imageBudget") });
    }
    return { kind: "local-file-image" as const, path: source.path, imageId, format, version: source.version,
      width: image.width, height: image.height, frame: image.frame, byteSize: image.bytes.byteLength,
      ...("totalPages" in image ? { pageNumber, totalPages: image.totalPages } : {}),
      note: image.frame === "first" ? "Only the first frame of this animated image is included." : "Describe the picture only if its pixels accompany this receipt." };
  }

  const pages = await parseDocument(await source.read(), format, signal);
  const first = (input.startPage ?? 1) - 1;
  const startOffset = input.startOffset ?? 0;
  if (!pages[first] || startOffset > pages[first].text.length) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.localContent.invalidRange") });
  const excerpts: { page: number | null; offset: number; text: string }[] = [];
  let remaining = excerptCharacters;
  let next: DocumentReadInput | null = null;
  for (let index = first; index < pages.length; index++) {
    const { text, pageNumber } = pages[index];
    const offset = index === first ? startOffset : 0;
    if (excerpts.length === excerptPages || remaining === 0) { next = { startPage: index + 1 }; break; }
    let end = Math.min(text.length, offset + remaining);
    // Keep a UTF-16 surrogate pair together when it meets the excerpt boundary.
    if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--;
    excerpts.push({ page: pageNumber, offset, text: text.slice(offset, end) });
    remaining -= end - offset;
    if (end < text.length) { next = { ...(pageNumber === null ? {} : { startPage: pageNumber }), startOffset: end }; break; }
  }
  await source.verify();
  signal?.throwIfAborted();
  return { kind: "local-file-document" as const, path: source.path, format, totalPages: format === "pdf" ? pages.length : null, excerpts, next };
}
