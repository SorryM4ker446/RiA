import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { db } from "@/db";
import { scheduleDocumentIndexing } from "@/lib/documents/auto-index";
import { indexDocument } from "@/lib/documents/store";
import { documentPagesSchema, type DocumentPage } from "@/lib/documents/types";
import { ApiError, normalizeApiError } from "@/lib/server/api-error";
import { t, tf } from "@/lib/locale";
import { deferMaintenance, runBackgroundDataOperation } from "@/lib/server/data-operations";
import { DOCUMENT_OCR_WORKER } from "./worker";
import { ocrSourcePath, releaseOcrSource, removeOrphanedSources, sourceDigest, sources } from "./sources";
import { OCR_LANGUAGES, OCR_MAX_PIXELS, OCR_PAGE_TIMEOUT_MS, OCR_RENDER_SCALE, cleanOcrText, ocrLanguageDirectory } from "./resources";
export { OCR_LANGUAGES, cleanOcrText } from "./resources";
export { ocrSourcePath, sourceDigest } from "./sources";

/*
 * Reads the scanned pages of imported PDFs in the background.
 *
 * An import keeps what the PDF already had as text and records the pages that
 * still need reading, with the PDF itself kept in the cache folder. Pages are
 * read one at a time and each page's text is saved as soon as it is read, so a
 * restart carries on where it stopped. Once every page is read, the text goes
 * into the document in one update, the keyword index follows, and the vectors
 * are built as for any other change; the kept PDF is then removed.
 *
 * A job belongs to one version of its document: if the document is deleted or
 * imported again meanwhile, the job is dropped rather than writing old text over
 * the new version. One job runs at a time.
 */

export type OcrStatus = "pending" | "running" | "failed" | "done";
type Results = Record<string, string>;

const runtimeRequire = process.getBuiltinModule("module").createRequire(join(/* turbopackIgnore: true */ process.cwd(), "package.json"));
const state = globalThis as typeof globalThis & { documentOcr?: { running: Promise<void> | null; again: boolean } };
const work = state.documentOcr ??= { running: null, again: false };

/**
 * The pages as they read once the recognized text replaces the scanned ones. A page
 * where nothing was recognized keeps the little text it had.
 */
export function withOcrText(pages: DocumentPage[], results: Results): DocumentPage[] {
  return pages.map(page => {
    const key = String(page.pageNumber);
    return page.pageNumber !== null && Object.hasOwn(results, key) && results[key].trim() ? { ...page, text: results[key] } : page;
  });
}

/** Text an earlier import of the very same PDF already read, so it is not read twice. */
export async function reusableOcrText(sourceHash: string): Promise<Results | null> {
  const job = await db.documentOcr.findFirst({ where: { sourceHash, status: "done" }, orderBy: { updatedAt: "desc" } });
  return job ? job.results as Results : null;
}

/** Tries a failed job again, retaining progress unless every page yielded no text. */
export async function retryDocumentOcr(documentId: string) {
  const { count } = await db.documentOcr.updateMany({ where: { documentId, status: "failed" }, data: { status: "pending", error: null } });
  if (!count) throw new ApiError({ code: "CONFLICT", message: t("server.documents.ocrNothingToRetry") });
  scheduleDocumentOcr();
}

export type DocumentOcrProgress = { status: OcrStatus; done: number; total: number; error: string | null };
/** How far each listed document's reading has got; documents read in full are left out. */
export async function documentOcrProgress(documentIds: string[]): Promise<Map<string, DocumentOcrProgress>> {
  const jobs = await db.documentOcr.findMany({ where: { documentId: { in: documentIds }, NOT: { status: "done" } } });
  return new Map(jobs.map(job => {
    const pages = job.pages as number[], results = job.results as Results;
    return [job.documentId, { status: job.status as OcrStatus, done: pages.filter(page => Object.hasOwn(results, String(page))).length, total: pages.length, error: job.error }];
  }));
}

/** Starts the reading if it is not running; a request during a run gets one more pass. */
export function scheduleDocumentOcr() {
  if (deferMaintenance(scheduleDocumentOcr)) return;
  if (work.running) { work.again = true; return; }
  work.running = (async () => {
    try {
      do { work.again = false; await runBackgroundDataOperation(runPending, { kind: "ocr" }); } while (work.again);
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "SERVICE_UNAVAILABLE")) console.error("documents.ocr.failed", normalizeApiError(error).code);
    } finally { work.running = null; }
  })();
}
export const documentOcrSettled = () => work.running ?? Promise.resolve();
export const documentOcrRunning = () => Boolean(work.running);

/**
 * Picks up pages a restart left unread, and clears kept PDFs a restore or a crash
 * left without a job; a failed job waits for a retry instead.
 */
export async function resumeDocumentOcr() {
  if (!work.running) scheduleDocumentOcr();
}

async function runPending() {
  await removeOrphanedSources();
  for (;;) {
    const job = await db.documentOcr.findFirst({ where: { status: { in: ["pending", "running"] } }, orderBy: { createdAt: "asc" } });
    if (!job) return;
    try { await runJob(job); }
    catch (error) {
      // Keep the source and any saved pages even if initialization or the
      // final indexing transaction fails. Only the owning job may be failed.
      const { message } = normalizeApiError(error, t("server.documents.ocrReaderStopped"));
      await db.documentOcr.updateMany({ where: { id: job.id, status: { in: ["running", "pending"] } }, data: { status: "failed", error: message.slice(0, 300) } });
    }
  }
}

type Job = NonNullable<Awaited<ReturnType<typeof db.documentOcr.findFirst>>>;
async function runJob(job: Job) {
  // Only while the row is still this job: an import of the document meanwhile replaces it,
  // with a new version and a new PDF that must not be dropped along with the old run.
  const mine = { id: job.id, contentHash: job.contentHash, sourceHash: job.sourceHash };
  const drop = async () => {
    const { count } = await db.documentOcr.deleteMany({ where: mine });
    if (count) await releaseOcrSource(job);
  };
  const fail = (error: string) => db.documentOcr.updateMany({ where: mine, data: { status: "failed", error: error.slice(0, 300) } });
  const document = await db.knowledgeDocument.findUnique({ where: { id: job.documentId } });
  if (!document || document.contentHash !== job.contentHash) { await drop(); return; }
  const pages = job.pages as number[];
  const original = documentPagesSchema.parse(document.pages);
  const saved = job.results as Results;
  // An explicit retry or a fresh import queues a pending job. A crash leaves
  // it running, so resuming a finished blank scan must not start a new pass.
  const retryBlank = job.status === "pending" && !original.some(page => page.text.trim()) &&
    pages.every(page => saved[String(page)]?.trim() === "");
  const results: Results = retryBlank ? {} : { ...saved };
  const remaining = pages.filter(page => !Object.hasOwn(results, String(page)));

  if (remaining.length) {
    let bytes: Buffer;
    try { bytes = await readFile(ocrSourcePath(job)); }
    catch { await fail(t("server.documents.ocrSourceMissing")); return; }
    if (sourceDigest(bytes) !== job.sourceHash) { await fail(t("server.documents.ocrSourceChanged")); return; }
    const langPath = await ocrLanguageDirectory();
    const claimed = await db.documentOcr.updateMany({ where: mine, data: { status: "running", error: null, ...(retryBlank ? { results } : {}) } });
    if (!claimed.count) return;
    const outcome = await readPages(job, bytes, remaining, langPath, async (page, text) => {
      results[String(page)] = cleanOcrText(text);
      // Saved page by page; a job dropped meanwhile (document deleted or imported again) stops the reading.
      const saved = await db.documentOcr.updateMany({ where: mine, data: { results } });
      return saved.count === 1;
    });
    if (outcome === "dropped") { await drop(); return; }
    if (outcome !== "done") { await fail(outcome); return; }
  }

  const pagesRead = withOcrText(original, results);
  if (!pagesRead.some(page => page.text.trim())) { await fail(t("server.documents.ocrNoText")); return; }
  await indexDocument(
    { filename: document.filename, collection: document.collection, format: document.format, byteSize: document.byteSize, pages: pagesRead },
    { id: document.id, contentHash: job.contentHash, ocr: { id: job.id, action: "complete" } },
  );
  scheduleDocumentIndexing();
}

/** Reads the given pages in a worker; "done", "dropped" when the job went away, or why it failed. */
async function readPages(job: Job, bytes: Buffer, pages: number[], langPath: string, onPage: (page: number, text: string) => Promise<boolean>): Promise<string> {
  const worker = new Worker(DOCUMENT_OCR_WORKER, {
    eval: true, execArgv: [], env: { DISABLE_SYSTEM_FONTS_LOAD: "1" }, stdout: true, stderr: true,
    workerData: {
      bytes, pages, languages: OCR_LANGUAGES, scale: OCR_RENDER_SCALE, maxPixels: OCR_MAX_PIXELS, langPath,
      pdfPath: runtimeRequire.resolve("pdfjs-dist/legacy/build/pdf.mjs"), pdfWorkerPath: runtimeRequire.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs"),
      canvasPath: runtimeRequire.resolve("@napi-rs/canvas"), tesseractPath: runtimeRequire.resolve("tesseract.js"),
    },
  });
  worker.stdout?.resume();
  worker.stderr?.resume();
  sources.reader = { id: job.id, worker };
  let chain = Promise.resolve();
  try {
    return await new Promise<string>(resolve => {
      let settled = false;
      const finish = (outcome: string) => { if (!settled) { settled = true; clearTimeout(timer); resolve(outcome); } };
      let timer = setTimeout(() => finish(t("server.documents.ocrPageTimeout")), OCR_PAGE_TIMEOUT_MS);
      worker.on("message", message => {
        chain = chain.then(async () => {
          if (settled) return;
          if (message?.error) { finish(tf("server.documents.ocrReadFailed", { reason: String(message.error) })); return; }
          if (message?.done) { finish("done"); return; }
          if (typeof message?.page !== "number" || typeof message.text !== "string") return;
          clearTimeout(timer);
          timer = setTimeout(() => finish(t("server.documents.ocrPageTimeout")), OCR_PAGE_TIMEOUT_MS);
          if (!(await onPage(message.page, message.text))) finish("dropped");
        }).catch(error => finish(error instanceof Error ? error.message : String(error)));
      });
      worker.once("error", (error: Error) => finish(tf("server.documents.ocrReadFailed", { reason: error.message })));
      worker.once("exit", () => { void chain.then(() => finish(t("server.documents.ocrReaderStopped"))); });
    });
  } finally {
    delete sources.reader;
    await worker.terminate().catch(() => {});
    await chain;
  }
}
