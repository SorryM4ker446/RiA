import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { t } from "@/lib/locale";
import { MEDIA_LIMITS } from "@/lib/media/limits-constants";
import { ApiError } from "@/lib/server/api-error";
import { DOCUMENT_OCR_WORKER } from "./ocr/worker";
import { OCR_LANGUAGES, OCR_MAX_PIXELS, OCR_PAGE_TIMEOUT_MS, OCR_RENDER_SCALE, cleanOcrText, ocrLanguageDirectory } from "./ocr/resources";
import { DOCUMENT_LIMITS } from "./types";

const runtimeRequire = process.getBuiltinModule("module").createRequire(join(/* turbopackIgnore: true */ process.cwd(), "package.json"));
const state = globalThis as typeof globalThis & { __pdfPageWorkers?: number };
const maxSide = 2048;

type RenderedPage = { bytes: Buffer; width: number; height: number; mediaType: "image/png"; frame: "still"; totalPages: number };
const invalidRange = () => new ApiError({ code: "VALIDATION_ERROR", message: t("server.localContent.invalidRange") });
const renderFailed = () => new ApiError({ code: "VALIDATION_ERROR", message: t("lib.documents.parseFailed") });

type PageMessage = { totalPages: number; image?: unknown; width?: unknown; height?: unknown; text?: unknown; confidence?: unknown; page?: unknown };

export function renderPdfPageImage(bytes: Uint8Array, pageNumber: number, signal?: AbortSignal): Promise<RenderedPage> {
  return readPdfPage(bytes, pageNumber, "image", ({ image, width, height, totalPages }) => {
    if (!(image instanceof Uint8Array) || !image.byteLength || typeof width !== "number" || !Number.isInteger(width) || width < 1 || width > maxSide ||
      typeof height !== "number" || !Number.isInteger(height) || height < 1 || height > maxSide) throw renderFailed();
    if (image.byteLength > MEDIA_LIMITS.attachmentBytes) throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.localContent.imageTooLarge") });
    return { bytes: Buffer.from(image), width, height, totalPages, mediaType: "image/png", frame: "still" };
  }, signal);
}

export function recognizePdfPage(bytes: Uint8Array, pageNumber: number, signal?: AbortSignal) {
  return readPdfPage(bytes, pageNumber, "ocr", ({ text, page, confidence, totalPages }) => {
    if (typeof text !== "string" || page !== pageNumber || typeof confidence !== "number" || !Number.isFinite(confidence)) throw renderFailed();
    return { text: cleanOcrText(text), confidence, totalPages };
  }, signal);
}

async function readPdfPage<T>(bytes: Uint8Array, pageNumber: number, mode: "image" | "ocr", parse: (message: PageMessage) => T, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > DOCUMENT_LIMITS.pages) throw invalidRange();
  if (bytes.length > DOCUMENT_LIMITS.fileBytes) throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("lib.documents.invalidSize") });
  if (Buffer.from(bytes.subarray(0, 5)).toString() !== "%PDF-") throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.documents.magicMismatch") });
  if ((state.__pdfPageWorkers ?? 0) >= 2) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("lib.documents.parserBusy") });
  state.__pdfPageWorkers = (state.__pdfPageWorkers ?? 0) + 1;
  const release = () => { state.__pdfPageWorkers = (state.__pdfPageWorkers ?? 1) - 1; };
  let worker: Worker | undefined;
  const ocr = mode === "ocr";
  try {
    const langPath = ocr ? await ocrLanguageDirectory() : undefined;
    signal?.throwIfAborted();
    const active = worker = new Worker(DOCUMENT_OCR_WORKER, {
      eval: true, execArgv: [], env: { DISABLE_SYSTEM_FONTS_LOAD: "1" }, stdout: true, stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
      workerData: {
        bytes, singlePage: { number: pageNumber, maxPages: DOCUMENT_LIMITS.pages, maxSide: ocr ? 4096 : maxSide, mode },
        scale: ocr ? OCR_RENDER_SCALE : 2.5, maxPixels: ocr ? OCR_MAX_PIXELS : maxSide ** 2,
        pdfPath: runtimeRequire.resolve("pdfjs-dist/legacy/build/pdf.mjs"), pdfWorkerPath: runtimeRequire.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs"),
        canvasPath: runtimeRequire.resolve("@napi-rs/canvas"),
        ...(ocr ? { langPath, languages: OCR_LANGUAGES, tesseractPath: runtimeRequire.resolve("tesseract.js") } : {}),
      },
    });
    active.once("exit", release);
    active.stdout?.resume();
    active.stderr?.resume();
    return await new Promise<T>((resolve, reject) => {
      const timeout = ocr ? OCR_PAGE_TIMEOUT_MS : DOCUMENT_LIMITS.parseTimeoutMs;
      const timer = setTimeout(() => finish(new ApiError({ code: "TIMEOUT", message: t(ocr ? "server.documents.ocrPageTimeout" : "lib.documents.parseTimeout") })), timeout);
      const abort = () => finish(signal!.reason);
      function finish(error: unknown, page?: T) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (page !== undefined) resolve(page);
        else reject(error);
      }
      signal?.addEventListener("abort", abort, { once: true });
      active.once("error", () => finish(renderFailed()));
      active.once("exit", () => finish(renderFailed()));
      active.once("message", message => {
        if (message?.invalidPage) return finish(invalidRange());
        const totalPages = message?.totalPages;
        if (!Number.isInteger(totalPages) || totalPages < pageNumber || totalPages > DOCUMENT_LIMITS.pages) return finish(renderFailed());
        try { finish(undefined, parse(message)); }
        catch (error) { finish(error); }
      });
      if (signal?.aborted) abort();
    });
  } finally {
    if (!worker) release();
    else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([worker.terminate().catch(() => undefined),
          new Promise<void>(resolve => { timer = setTimeout(resolve, DOCUMENT_LIMITS.terminateGraceMs); })]);
      } finally { if (timer) clearTimeout(timer); }
    }
  }
}
