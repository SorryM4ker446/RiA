import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { DOCUMENT_LIMITS, documentPagesSchema, type DocumentFormat, type DocumentPage } from "@/lib/documents/types";
import { DOCUMENT_PARSER_WORKER, documentParserMessages } from "@/lib/documents/parser-worker";
import { t, type Locale } from "@/lib/locale";
import { ApiError, failComponentLoad } from "@/lib/server/api-error";

// Workers run outside Turbopack; resolve with native Node, not bundled module IDs.
const runtimeRequire = process.getBuiltinModule("module").createRequire(join(/* turbopackIgnore: true */ process.cwd(), "package.json"));
const state = globalThis as typeof globalThis & { __documentParsers?: number };
const formats = new Set(["pdf", "docx", "md", "txt"]);

function readerPaths(format: DocumentFormat) {
  try {
    if (format === "pdf") return {
      pdfPath: runtimeRequire.resolve("pdfjs-dist/legacy/build/pdf.mjs"),
      pdfWorkerPath: runtimeRequire.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs"),
    };
    if (format === "docx") return {
      mammothPath: runtimeRequire.resolve("mammoth"),
      xmlPath: runtimeRequire.resolve("@xmldom/xmldom"),
      zipPath: runtimeRequire.resolve("jszip"),
    };
    return {};
  } catch {
    failComponentLoad();
  }
}

export function validateDocumentFile(file: File): { filename: string; format: DocumentFormat } {
  const filename = file.name.normalize("NFC").trim();
  if (!filename || filename.length > 180 || /[/\\\x00-\x1f\x7f]/u.test(filename) || filename === "." || filename === "..") {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.documents.invalidFilename") });
  }
  const format = filename.split(".").at(-1)?.toLowerCase() ?? "";
  if (!formats.has(format)) throw new ApiError({ code: "UNSUPPORTED_MEDIA_TYPE", message: t("lib.documents.unsupportedFormat") });
  if (file.size > DOCUMENT_LIMITS.fileBytes) throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("lib.documents.fileTooLarge") });
  if (!file.size) throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.documents.emptyFile") });
  return { filename, format: format as DocumentFormat };
}

type ParseOptions = { escapeMarkdown?: boolean; targetLocale?: Locale };
type ParsedDocument = { pages: DocumentPage[]; ocrPages: number[]; targetLocale?: Locale };

export async function parseDocument(bytes: Uint8Array, format: DocumentFormat, signal?: AbortSignal, options?: ParseOptions): Promise<DocumentPage[]> {
  return (await parseDocumentForImport(bytes, format, signal, options)).pages;
}

/**
 * Parses a file for the knowledge base. A PDF's pages that hold almost no text
 * are listed in `ocrPages`, to be read by OCR after the import; with
 * `allowTextless`, a PDF with no text at all imports with no text yet instead of
 * being refused.
 */
export async function parseDocumentForImport(bytes: Uint8Array, format: DocumentFormat, signal?: AbortSignal, options?: ParseOptions & { allowTextless?: boolean }): Promise<ParsedDocument> {
  if (!bytes.length || bytes.length > DOCUMENT_LIMITS.fileBytes) throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("lib.documents.invalidSize") });
  if ((format === "pdf" && Buffer.from(bytes.subarray(0, 5)).toString() !== "%PDF-") || (format === "docx" && (bytes[0] !== 0x50 || bytes[1] !== 0x4b))) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.documents.magicMismatch") });
  }
  if (signal?.aborted) throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.documents.importCancelled") });
  if ((state.__documentParsers ?? 0) >= 2) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("lib.documents.parserBusy"), headers: { "Retry-After": "2" } });
  state.__documentParsers = (state.__documentParsers ?? 0) + 1;
  let worker: Worker | undefined;
  let phase = "starting";
  const phases = new Set(["ready", "pdf-import", "pdf-document", "pdf-text", "pdf-cleanup"]);
  try {
    worker = new Worker(DOCUMENT_PARSER_WORKER, {
      // PDF.js imports canvas even for text extraction. Its native font scan
      // runs at module load, before useSystemFonts: false can take effect.
      eval: true, execArgv: [], env: { DISABLE_SYSTEM_FONTS_LOAD: "1" }, stdout: true, stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
      workerData: { bytes, format, targetLocale: options?.targetLocale, escapeMarkdown: options?.escapeMarkdown ?? false, allowTextless: options?.allowTextless ?? false, limits: DOCUMENT_LIMITS, messages: documentParserMessages(),
        ...readerPaths(format),
      },
    });
    worker.stdout?.resume();
    worker.stderr?.resume();
    const activeWorker = worker;
    return await new Promise<ParsedDocument>((resolve, reject) => {
      const timeout = setTimeout(() => {
        // Fixed phase names locate a stalled worker without retaining document
        // names, contents or dependency error strings in diagnostics.
        console.warn("document.parser.timeout", { format, phase });
        finish(new ApiError({ code: "TIMEOUT", message: t("lib.documents.parseTimeout") }));
      }, DOCUMENT_LIMITS.parseTimeoutMs);
      const abort = () => finish(new ApiError({ code: "VALIDATION_ERROR", message: t("lib.documents.importCancelled") }));
      function finish(error?: Error, result?: ParsedDocument) {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error); else resolve(result!);
      }
      signal?.addEventListener("abort", abort, { once: true });
      activeWorker.once("error", () => finish(new ApiError({ code: "VALIDATION_ERROR", message: t("lib.documents.parseFailed") })));
      activeWorker.once("exit", () => finish(new ApiError({ code: "VALIDATION_ERROR", message: t("lib.documents.workerEnded") })));
      activeWorker.on("message", (result) => {
        if (phases.has(result?.phase)) { phase = result.phase; return; }
        if (result.code) finish(new ApiError({ code: result.code, message: result.message }));
        else {
          const parsed = documentPagesSchema.safeParse(result.pages);
          const ocrPages = Array.isArray(result.ocrPages) && result.ocrPages.every((page: unknown) => Number.isInteger(page) && (page as number) >= 1 && (page as number) <= DOCUMENT_LIMITS.pages) ? result.ocrPages as number[] : null;
          const locale = result.targetLocale;
          if (parsed.success && ocrPages && (!locale || locale === "en-US" || locale === "zh-CN")) finish(undefined, { pages: parsed.data, ocrPages, ...(locale ? { targetLocale: locale } : {}) });
          else finish(new ApiError({ code: "VALIDATION_ERROR", message: t("lib.documents.invalidText") }));
        }
      });
      if (signal?.aborted) abort();
    });
  } finally {
    // A worker that never finished booting can leave terminate() pending, and
    // awaiting it here would keep the HTTP request open forever: the caller sees
    // a hang instead of the parse timeout that was already reported. Cleanup is
    // best-effort by definition, so it is raced against a short deadline.
    if (worker) {
      await Promise.race([
        worker.terminate().catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, DOCUMENT_LIMITS.terminateGraceMs)),
      ]);
    }
    state.__documentParsers = Math.max(0, (state.__documentParsers ?? 1) - 1);
  }
}
