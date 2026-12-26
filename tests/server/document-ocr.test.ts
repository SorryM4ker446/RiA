import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { after, beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { scannedPdf, textPdf } from "../helpers/document-fixtures";

const cleanup = createTestDatabase();
delete process.env.RIA_CACHE_DIRECTORY;
const { db } = await import("@/db");
const collection = await import("@/app/api/documents/route");
const detail = await import("@/app/api/documents/[id]/route");
const retry = await import("@/app/api/documents/[id]/ocr/route");
const preview = await import("@/app/api/documents/preview/route");
const { parseDocumentForImport, parseDocument } = await import("@/lib/documents/parser");
const { cleanOcrText, documentOcrSettled, ocrSourcePath, resumeDocumentOcr, scheduleDocumentOcr, sourceDigest, withOcrText } = await import("@/lib/documents/ocr/runner");
const { indexDocument, reindexDocument } = await import("@/lib/documents/store");
const { exclusiveDataOperation } = await import("@/lib/server/data-operations");
const { withStagedOcr, removeOrphanedSources } = await import("@/lib/documents/ocr/sources");
const { documentIndexingSettled } = await import("@/lib/documents/auto-index");
const { readImportedPages } = await import("@/lib/documents/import-pages");
const { searchDocuments } = await import("@/lib/documents/retrieval");
after(async () => { await db.$disconnect(); cleanup(); });

let cookie: string;
const context = (id: string) => ({ params: Promise.resolve({ id }) });
async function send(route: { POST: (request: NextRequest) => Promise<Response> }, name: string, content: Buffer, confirmation?: { previewHash: string; base: unknown }) {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(content)], name));
  if (confirmation) {
    form.append("previewHash", confirmation.previewHash);
    form.append("base", JSON.stringify(confirmation.base));
  }
  const encoded = new Response(form);
  return route.POST(new NextRequest("http://localhost/api/documents", { method: "POST", headers: { cookie, "content-type": encoded.headers.get("content-type")! }, body: await encoded.arrayBuffer() }));
}
async function data(response: Response, status = 200) { assert.equal(response.status, status, await response.clone().text()); return (await response.json()).data; }
const list = async () => (await (await collection.GET(new NextRequest("http://localhost/api/documents", { headers: { cookie } }))).json()).data as Array<{ id: string; ocr?: { status: string; done: number; total: number; error: string | null } }>;

beforeEach(async t => {
  if ("mock" in t) t.mock.method(console, "error", () => {});
  cookie = localAccessCookie();
  (globalThis as { __riaRateLimitStore?: Map<string, unknown> }).__riaRateLimitStore?.clear();
  await documentOcrSettled();
  await documentIndexingSettled();
  await db.knowledgeDocument.deleteMany({});
  await db.documentOcr.deleteMany({});
  await removeOrphanedSources();
});

const scanLines = ["Aurora warehouse opens on Thursdays.", "Deliveries need a signed approval form."];

const snapshot = (filename: string) => db.knowledgeDocument.findUniqueOrThrow({
  where: { filename }, include: { chunks: { include: { search: true } }, ocr: true },
});

test("an unavailable scan cache cannot publish a new document or replace a searchable index", async () => {
  const filename = "handbook.pdf";
  await data(await send(collection, filename, textPdf()), 201);
  const before = await snapshot(filename);
  const bytes = await scannedPdf([scanLines]);
  const blocked = join(dirname(dirname(ocrSourcePath("unused"))), "unwritable-cache");
  writeFileSync(blocked, "file in place of cache directory");
  process.env.RIA_CACHE_DIRECTORY = blocked;
  try {
    assert.equal((await send(collection, "first.pdf", bytes)).status, 500);
    assert.equal((await send(collection, filename, bytes)).status, 500);
  } finally { delete process.env.RIA_CACHE_DIRECTORY; }
  assert.equal(await db.knowledgeDocument.count(), 1);
  assert.deepEqual(await snapshot(filename), before);
  assert.ok((await searchDocuments("Aurora support hours")).some(row => row.documentId === before.id));
});

test("a failed OCR insert rolls back changes to the document, chunks, prior job and PDF", async () => {
  const filename = "warehouse.pdf";
  const original = await scannedPdf([{ text: "Existing warehouse handbook." }, scanLines]);
  const { pages, pending, sourceHash } = await readImportedPages(original, "pdf");
  await withStagedOcr(original, sourceHash!, pending, async job => {
    await removeOrphanedSources();
    assert.deepEqual(readFileSync(ocrSourcePath(job.id)), original, "a concurrent sweep leaves the staged file alone");
    await indexDocument({ filename, format: "pdf", byteSize: original.length, pages }, undefined, undefined, { importOcr: job });
  });
  const before = await snapshot(filename);
  const path = ocrSourcePath(before.ocr!);
  const replacement = await scannedPdf([scanLines]);
  await db.$executeRawUnsafe("CREATE TRIGGER reject_job BEFORE INSERT ON document_ocr BEGIN SELECT RAISE(ABORT, 'test insert failure'); END");
  try {
    assert.equal((await send(collection, filename, replacement)).status, 500);
    assert.equal((await send(collection, "new.pdf", replacement)).status, 500);
  } finally { await db.$executeRawUnsafe("DROP TRIGGER reject_job"); }
  assert.equal(await db.knowledgeDocument.count(), 1);
  assert.deepEqual(await snapshot(filename), before);
  assert.deepEqual(readFileSync(path), original);
  assert.equal(readdirSync(dirname(path)).filter(name => name.endsWith(".pdf")).length, 1);
  assert.ok((await searchDocuments("Existing warehouse handbook")).some(row => row.documentId === before.id));
});

test("different scans with the same empty text cannot share a preview or accept each other's OCR results", async () => {
  const filename = "images.pdf";
  const first = await scannedPdf([scanLines]), second = await scannedPdf([["Replacement warehouse handbook."]]);
  const confirmation = await data(await send(preview, filename, first));
  assert.equal((await send(collection, filename, second, confirmation)).status, 409);
  const pages = [{ pageNumber: 1, text: "" }];
  const stage = (bytes: Buffer) => withStagedOcr(bytes, sourceDigest(bytes), [1], job =>
    indexDocument({ filename, format: "pdf", byteSize: bytes.length, pages }, undefined, undefined, { importOcr: job }));
  const { document } = await stage(first);
  const old = (await snapshot(filename)).ocr!;
  const prior = await data(await send(preview, filename, textPdf()));
  assert.equal(prior.base.sourceHash, sourceDigest(first));
  assert.equal((await stage(second)).change, "updated");
  const current = await snapshot(filename);
  assert.equal(current.byteSize, second.length);
  assert.equal(current.contentHash, document.contentHash);
  assert.equal(existsSync(ocrSourcePath(old)), false);
  assert.equal((await send(collection, filename, textPdf(), prior)).status, 409);
  await assert.rejects(indexDocument(
    { filename, format: "pdf", byteSize: first.length, pages: [{ pageNumber: 1, text: "Stale result" }] },
    { id: document.id, contentHash: document.contentHash, ocr: { id: old.id, action: "complete" } },
  ), { code: "CONFLICT" });
  await assert.rejects(indexDocument({ filename, format: "pdf", byteSize: first.length, pages },
    { id: document.id, contentHash: document.contentHash, ocr: { id: old.id, action: "preserve" } }), { code: "CONFLICT" });
  assert.deepEqual(await snapshot(filename), current);
  await reindexDocument(document.id);
  assert.deepEqual((await snapshot(filename)).ocr, current.ocr);
  assert.deepEqual(readFileSync(ocrSourcePath(current.ocr!)), second);
  await data(await send(collection, filename, textPdf()));
  assert.equal((await snapshot(filename)).ocr, null);
  assert.equal(existsSync(ocrSourcePath(current.ocr!)), false);
});

test("a process exit before or after publishing a scan preserves the old index or resumes the new one", async () => {
  const filename = "interrupted.pdf";
  await data(await send(collection, filename, textPdf()), 201);
  await documentIndexingSettled();
  const before = await snapshot(filename);
  const bytes = await scannedPdf([scanLines]);
  const interrupt = (when: "before" | "after") => {
    const child = spawnSync(process.execPath, ["--import", "./tests/helpers/register-typescript.ts", "--input-type=module", "-e", `
      import { readFileSync } from "node:fs";
      import { withStagedOcr, sourceDigest } from "@/lib/documents/ocr/sources";
      import { indexDocument } from "@/lib/documents/store";
      const bytes = readFileSync(0);
      await withStagedOcr(bytes, sourceDigest(bytes), [1], async job => {
        if (process.argv[1] === "before") process.exit(0);
        await indexDocument({ filename: "interrupted.pdf", format: "pdf", byteSize: bytes.length,
          pages: [{ pageNumber: 1, text: "" }] }, undefined, undefined, { importOcr: job });
        process.exit(0);
      });
    `, when], { input: bytes, windowsHide: true });
    assert.equal(child.status, 0, child.stderr.toString());
  };
  interrupt("before");
  const kept = () => readdirSync(dirname(ocrSourcePath("unused"))).filter(name => name.endsWith(".pdf"));
  assert.equal(kept().length, 1);
  await resumeDocumentOcr();
  await documentOcrSettled();
  assert.deepEqual(await snapshot(filename), before);
  assert.deepEqual(kept(), []);

  interrupt("after");
  const published = await snapshot(filename);
  assert.equal(published.ocr?.status, "pending");
  assert.deepEqual(readFileSync(ocrSourcePath(published.ocr!)), bytes);
  await exclusiveDataOperation(async () => {
    await resumeDocumentOcr();
    await documentOcrSettled();
    assert.deepEqual(await snapshot(filename), published);
  });
  // Exclusive access ending resumes the pending scan without a second startup event.
  await documentOcrSettled();
  assert.equal((await snapshot(filename)).ocr?.status, "done");
  assert.ok((await searchDocuments("Aurora warehouse Thursdays")).some(row => row.documentId === before.id));
  assert.deepEqual(kept(), []);
});

test("a failure marking OCR complete rolls back the index and keeps already recognized text for retry", async () => {
  const filename = "finish.pdf";
  const bytes = await scannedPdf([scanLines]);
  await db.$executeRawUnsafe("CREATE TRIGGER reject_done BEFORE UPDATE ON document_ocr WHEN NEW.status = 'done' BEGIN SELECT RAISE(ABORT, 'test finish failure'); END");
  try {
    await data(await send(collection, filename, bytes), 201);
    await documentOcrSettled();
  } finally { await db.$executeRawUnsafe("DROP TRIGGER reject_done"); }
  const failed = await snapshot(filename);
  assert.equal(failed.ocr?.status, "failed");
  assert.match(JSON.stringify(failed.ocr?.results), /Thursdays/);
  assert.equal(failed.characterCount, 0);
  assert.equal(failed.chunks.length, 0);
  assert.deepEqual(readFileSync(ocrSourcePath(failed.ocr!)), bytes);
  await data(await retry.POST(new NextRequest("http://localhost/api/documents", { method: "POST", headers: { cookie } }), context(failed.id)));
  await documentOcrSettled();
  assert.equal((await snapshot(filename)).ocr?.status, "done");
  assert.ok((await searchDocuments("Aurora warehouse Thursdays")).some(row => row.documentId === failed.id));
  assert.equal(existsSync(ocrSourcePath(failed.ocr!)), false);
});

test("scanned pages are found while parsing, and an all-scanned PDF imports only when OCR will follow", async () => {
  const mixed = await scannedPdf([{ text: "Policy overview for the warehouse team." }, scanLines]);
  const parsed = await parseDocumentForImport(mixed, "pdf");
  assert.deepEqual(parsed.ocrPages, [2]);
  assert.match(parsed.pages[0].text, /Policy overview/);
  assert.equal(parsed.pages[1].text, "");

  // A page with no text at all is read too, image or not: it may be text drawn as outlines.
  assert.deepEqual((await parseDocumentForImport(await scannedPdf([{ text: "Policy overview for the warehouse team." }, { text: "" }]), "pdf")).ocrPages, [2]);

  const scanned = await scannedPdf([scanLines]);
  await assert.rejects(parseDocument(scanned, "pdf"), /没有可检索的文本|no searchable text/i, "other callers still refuse a PDF with no text");
  assert.deepEqual((await parseDocumentForImport(scanned, "pdf", undefined, { allowTextless: true })).ocrPages, [1]);
});

test("an imported scan is searchable by its text pages at once and by its scanned pages once they are read", async () => {
  const bytes = await scannedPdf([{ text: "Policy overview for the warehouse team." }, scanLines]);
  const previewed = await data(await send(preview, "warehouse.pdf", bytes));
  assert.equal(previewed.ocrPages, 1);
  assert.ok(previewed.notes.some((note: string) => /1/.test(note) && /识别|read/.test(note)));

  const { document } = await data(await send(collection, "warehouse.pdf", bytes), 201);
  const queued = await db.documentOcr.findUniqueOrThrow({ where: { documentId: document.id } });
  assert.deepEqual(readFileSync(ocrSourcePath(queued)), bytes, "the exact PDF waits in the cache until its pages are read");
  await assert.rejects(exclusiveDataOperation(async () => {}), { code: "CONFLICT" });
  assert.ok((await searchDocuments("policy overview warehouse")).length, "the text page is searchable straight away");
  await documentOcrSettled();

  const job = await db.documentOcr.findUniqueOrThrow({ where: { documentId: document.id } });
  assert.equal(job.status, "done", job.error ?? "");
  const saved = await db.knowledgeDocument.findUniqueOrThrow({ where: { id: document.id } });
  assert.notEqual(saved.contentHash, document.contentHash, "the read text is a new version of the document");
  assert.match(JSON.stringify(saved.pages), /Thursdays/);
  assert.ok((await searchDocuments("Thursdays deliveries approval")).some(source => /Thursdays/.test(source.snippet)));
  assert.equal(existsSync(ocrSourcePath(queued)), false, "the kept PDF goes once its pages are in the document");
  assert.equal((await list()).find(row => row.id === document.id)?.ocr, undefined);

  // The same file imported again reuses the text already read: nothing changes and nothing is read twice.
  const again = await data(await send(collection, "warehouse.pdf", bytes));
  assert.equal(again.change, "unchanged");
  assert.equal(await db.documentOcr.count({ where: { NOT: { status: "done" } } }), 0);
});

test("deleting a document while its pages wait stops the reading and removes the kept PDF", async () => {
  const bytes = await scannedPdf([scanLines, scanLines, scanLines]);
  const { document } = await data(await send(collection, "scan.pdf", bytes), 201);
  const job = await db.documentOcr.findUniqueOrThrow({ where: { documentId: document.id } });
  await data(await detail.DELETE(new NextRequest("http://localhost/api/documents", { method: "DELETE", headers: { cookie } }), context(document.id)));
  await documentOcrSettled();
  assert.equal(await db.documentOcr.count(), 0);
  assert.equal(existsSync(ocrSourcePath(job)), false);
});

test("a reading that cannot finish says why, keeps what was read, and can be retried", async () => {
  const bytes = await scannedPdf([scanLines]);
  const document = await db.knowledgeDocument.create({ data: { filename: "lost.pdf", format: "pdf", byteSize: bytes.length, contentHash: "v1", pages: [{ pageNumber: 1, text: "" }], characterCount: 0, indexVersion: 4 } });
  await db.documentOcr.create({ data: { documentId: document.id, sourceHash: sourceDigest(bytes), contentHash: "v1", pages: [1], results: {} } });
  scheduleDocumentOcr();
  await documentOcrSettled();
  const failed = await db.documentOcr.findUniqueOrThrow({ where: { documentId: document.id } });
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /重新导入这个文件|import the file again/);
  assert.equal((await list()).find(row => row.id === document.id)?.ocr?.status, "failed");

  await mkdir(dirname(ocrSourcePath(document.id)), { recursive: true });
  writeFileSync(ocrSourcePath(document.id), bytes);
  await data(await retry.POST(new NextRequest("http://localhost/api/documents", { method: "POST", headers: { cookie } }), context(document.id)));
  await documentOcrSettled();
  assert.equal((await db.documentOcr.findUniqueOrThrow({ where: { documentId: document.id } })).status, "done");
  assert.ok((await searchDocuments("Aurora warehouse Thursdays")).length);
  assert.equal((await retry.POST(new NextRequest("http://localhost/api/documents", { method: "POST", headers: { cookie } }), context(document.id))).status, 409, "nothing left to retry");
});

test("kept PDFs without a job are removed when reading resumes, as after a restore", async () => {
  const stray = ocrSourcePath("stray-document");
  await mkdir(dirname(stray), { recursive: true });
  writeFileSync(stray, "left behind by a restore");
  await resumeDocumentOcr();
  await documentOcrSettled();
  assert.equal(existsSync(stray), false);
  assert.ok(readdirSync(dirname(stray)).every(name => !name.endsWith(".pdf")));
});

test("importing the same file again after a failed reading reads it again", async () => {
  const bytes = await scannedPdf([scanLines]);
  // The document as the first import saved it, and its reading failed with the kept PDF gone.
  const { pages, pending, sourceHash } = await readImportedPages(bytes, "pdf");
  const { document } = await withStagedOcr(bytes, sourceHash!, pending, job =>
    indexDocument({ filename: "again.pdf", format: "pdf", byteSize: bytes.length, pages }, undefined, undefined, { importOcr: job }));
  const job = await db.documentOcr.findUniqueOrThrow({ where: { documentId: document.id } });
  await unlink(ocrSourcePath(job));
  await resumeDocumentOcr();
  await documentOcrSettled();
  const failed = await db.documentOcr.findUniqueOrThrow({ where: { documentId: document.id } });
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /重新导入这个文件|import the file again/);

  const again = await data(await send(collection, "again.pdf", bytes));
  assert.equal(again.change, "unchanged");
  await documentOcrSettled();
  assert.equal((await db.documentOcr.findUniqueOrThrow({ where: { documentId: document.id } })).status, "done");
  assert.ok((await searchDocuments("Aurora warehouse Thursdays")).length);
});

for (const action of ["retry", "reimport"]) test(`a ${action} after an all-empty OCR result reads the scan again`, async () => {
  const bytes = await scannedPdf([scanLines]);
  const filename = "unread.pdf";
  const { pages, pending, sourceHash } = await readImportedPages(bytes, "pdf");
  const { document } = await withStagedOcr(bytes, sourceHash!, pending, job =>
    indexDocument({ filename, format: "pdf", byteSize: bytes.length, pages }, undefined, undefined, { importOcr: job }));
  // A previous reader finished the last page without recognizing any text, then stopped before indexing.
  await db.documentOcr.update({ where: { documentId: document.id }, data: { status: "running", results: { "1": "" } } });
  await resumeDocumentOcr();
  await documentOcrSettled();
  const failed = await snapshot(filename);
  assert.equal(failed.ocr?.status, "failed");
  assert.match(failed.ocr?.error ?? "", /没有识别出文字|No text was found/);
  if (action === "retry") {
    await data(await retry.POST(new NextRequest("http://localhost/api/documents", { method: "POST", headers: { cookie } }), context(document.id)));
  } else {
    await data(await send(collection, filename, bytes));
  }
  await documentOcrSettled();
  assert.equal((await snapshot(filename)).ocr?.status, "done");
  assert.ok((await searchDocuments("Aurora warehouse Thursdays")).some(row => row.documentId === document.id));
});

test("a scan with nothing to read says so, and a page where nothing was read keeps its own text", async () => {
  const { document } = await data(await send(collection, "blank.pdf", await scannedPdf([{ text: "" }])), 201);
  await documentOcrSettled();
  const job = await db.documentOcr.findUniqueOrThrow({ where: { documentId: document.id } });
  assert.equal(job.status, "failed");
  assert.match(job.error ?? "", /没有识别出文字|No text was found/);

  assert.deepEqual(withOcrText([{ pageNumber: 1, text: "Fig. 3" }, { pageNumber: 2, text: "" }], { 1: " \n", 2: "Read text" }), [{ pageNumber: 1, text: "Fig. 3" }, { pageNumber: 2, text: "Read text" }]);
});

test("spaces Tesseract puts between Chinese characters go, and the ones between words stay", () => {
  assert.equal(cleanOcrText("差 旅 住宿 标准 ， 需要 主管 审批 。\nInvoice approval  within 10 days.  \n\n\n\n下 一 页"), "差旅住宿标准，需要主管审批。\nInvoice approval  within 10 days.\n\n下一页");
  assert.equal(cleanOcrText("SQLite 的 WAL 模式"), "SQLite 的 WAL 模式", "a space between Chinese and Latin text stays");
});
