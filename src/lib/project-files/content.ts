import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parseDocument } from "@/lib/documents/parser";
import { DOCUMENT_LIMITS } from "@/lib/documents/types";
import { t } from "@/lib/locale";
import { MEDIA_LIMITS } from "@/lib/media/limits-constants";
import { imageDimensions } from "@/lib/models/context-budget";
import { ApiError } from "@/lib/server/api-error";

const formats = { ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".pdf": "pdf", ".docx": "docx" } as const;
type Format = (typeof formats)[keyof typeof formats];
export const localFileContentKind = (filename: string) => {
  const extension = path.extname(filename).toLowerCase();
  if (!Object.hasOwn(formats, extension)) return null;
  return formats[extension as keyof typeof formats];
};
export const isLocalImage = (format: Format | null): format is "png" | "jpeg" => format === "png" || format === "jpeg";

export const documentReadFields = {
  startPage: z.number().int().min(1).max(DOCUMENT_LIMITS.pages).optional().describe("First PDF page (1-based). Omit for DOCX."),
  startOffset: z.number().int().min(0).max(DOCUMENT_LIMITS.characters).optional().describe("Character offset returned by the previous excerpt, within the selected page or the DOCX text."),
};
type DocumentReadInput = { startPage?: number; startOffset?: number };

export function checkDocumentRead(format: Format | null, input: DocumentReadInput) {
  if ((input.startPage !== undefined && format !== "pdf") || (input.startOffset !== undefined && format !== "pdf" && format !== "docx")) {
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
    put(image: LocalImage) {
      if (images.size >= MEDIA_LIMITS.historyAttachmentCount || bytes + image.bytes.length > MEDIA_LIMITS.historyAttachmentBytes) return null;
      const id = randomUUID();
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

export async function readLocalFileContent(format: Format, source: { path: string; read: () => Promise<Buffer>; verify: () => Promise<void> },
  input: DocumentReadInput, images?: LocalFileImages, signal?: AbortSignal) {
  checkDocumentRead(format, input);
  if (isLocalImage(format)) {
    if (!images?.supportsImages()) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.localContent.visionRequired") });
    const bytes = await source.read();
    signal?.throwIfAborted();
    const invalid = () => new ApiError({ code: "UNSUPPORTED_MEDIA_TYPE", message: t("server.localContent.invalidImage") });
    // Restrict the decoder to the expected raster formats before it sees arbitrary input.
    const signature = format === "png" ? bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) : bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    if (!signature) throw invalid();
    const size = imageDimensions(bytes);
    if (size && size.width * size.height > imagePixels) throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.localContent.imageTooLarge") });
    const { default: sharp } = await import("sharp");
    // Metadata does not decode pixels. Cap the decode before validating the full image.
    const image = sharp(bytes, { failOn: "warning", limitInputPixels: imagePixels });
    const info = await image.metadata().catch(() => { throw invalid(); });
    if (info.format !== format) throw invalid();
    await image.stats().catch(() => { throw invalid(); });
    signal?.throwIfAborted();
    await source.verify();
    signal?.throwIfAborted();
    const imageId = images.put({ bytes, mediaType: format === "png" ? "image/png" : "image/jpeg", verify: source.verify });
    if (!imageId) {
      throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.localContent.imageBudget") });
    }
    return { kind: "local-file-image" as const, path: source.path, imageId, width: info.width, height: info.height,
      note: "This receipt alone does not contain the image. Describe the picture only if its pixels accompany this result." };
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
