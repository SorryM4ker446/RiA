import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { textPdf, wordDocument } from "../helpers/document-fixtures";
import type { DocumentPage } from "@/lib/documents/types";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { RATE_LIMIT_POLICIES } = await import("@/lib/server/rate-limit");

const collection = await import("@/app/api/documents/route");
const detail = await import("@/app/api/documents/[id]/route");
const search = await import("@/app/api/documents/search/route");
const { parseDocument, validateDocumentFile } = await import("@/lib/documents/parser");
const { DOCUMENT_LIMITS } = await import("@/lib/documents/types");
const { indexDocument } = await import("@/lib/documents/store");
const { searchDocuments } = await import("@/lib/documents/retrieval");
let cookie;
const context = id => ({ params: Promise.resolve({ id }) });
const request = (method = "GET", session = cookie, body = undefined) => new NextRequest("http://localhost/api/documents", { method, headers: { cookie: session, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
async function upload(name, content, session = cookie) {
  const form = new FormData();
  form.append("file", new File([content], name));
  const encoded = new Response(form);
  return collection.POST(new NextRequest("http://localhost/api/documents", { method: "POST", headers: { cookie: session, "content-type": encoded.headers.get("content-type") }, body: await encoded.arrayBuffer() }));
}
async function data(response, status = 200) { assert.equal(response.status, status, await response.clone().text()); return (await response.json()).data; }
beforeEach(async () => {
  cookie = localAccessCookie();
  // Quotas belong to this instance, so a previous test must not consume them.
  globalThis.__riaRateLimitStore?.clear();
  await db.message.deleteMany({});
  await db.chat.deleteMany({});
  await db.memory.deleteMany({});
  await db.scheduledJob.deleteMany({});
  await db.knowledgeDocument.deleteMany({});
  await db.mediaAsset.deleteMany({});
  await db.modelRequest.deleteMany({});
  await db.workspacePreference.deleteMany({});
});
after(async () => { await db.$disconnect(); cleanup(); });

test("PDF, DOCX, Markdown and text import actual extracted content with page references", async () => {
  for (const [filename, bytes, expected, page] of ([
    ["support.pdf", textPdf(), "Aurora support hours", 1],
    ["发布.docx", await wordDocument(), "回滚窗口", null],
    ["手册.md", "# 部署\n\n北极星部署需要双人审批。", "双人审批", null],
    ["notes.txt", "Backup recovery requires the database and media directory.", "Backup recovery", null],
  ] satisfies Array<[string, string | Buffer, string, number | null]>)) {
    const result = await data(await upload(filename, bytes), 201);
    const stored = await data(await detail.GET(request(), context(result.document.id)));
    assert.equal(stored.filename, filename);
    assert.match(stored.chunks.map(chunk => chunk.text).join("\n"), new RegExp(expected));
    assert.equal(stored.chunks[0].pageNumber, page);
    assert.ok(await db.documentChunkSearch.count({ where: { chunk: { documentId: stored.id } } }));
  }
  assert.equal((await data(await collection.GET(request()))).length, 4);
});

test("incremental updates retain unchanged chunk IDs, retries deduplicate, reindex repairs terms and deletion cascades", async () => {
  const original = await data(await upload("runbook.txt", "蓝鲸发布需要审批。\n\n# 备份\n\n蓝鲸备份保留七天。"), 201);
  const old = await data(await detail.GET(request(), context(original.document.id)));
  const retry = await data(await upload("runbook.txt", "蓝鲸发布需要审批。\n\n# 备份\n\n蓝鲸备份保留七天。"));
  assert.equal(retry.change, "unchanged");
  assert.equal(retry.document.id, old.id);
  const updated = await data(await upload("runbook.txt", "蓝鲸发布需要审批。\n\n# 备份\n\n蓝鲸备份保留三十天。"));
  assert.deepEqual([updated.added, updated.retained, updated.removed], [1, 2, 1], "the other section and its heading keep their chunks");
  const next = await data(await detail.GET(request(), context(old.id)));
  assert.equal(next.chunks[0].id, old.chunks[0].id);
  assert.equal(next.chunks[1].id, old.chunks[1].id);
  assert.notEqual(next.chunks[2].id, old.chunks[2].id);
  await db.documentChunkSearch.deleteMany({ where: { chunk: { documentId: old.id } } });
  assert.deepEqual(await searchDocuments("蓝鲸备份"), []);
  const reindexed = await data(await detail.POST(request("POST"), context(old.id)));
  assert.equal(reindexed.change, "reindexed");
  const results = await data(await search.POST(request("POST", cookie, { query: "蓝鲸备份" })));
  assert.ok(results.some(result => result.snippet.includes("三十天")));
  await data(await detail.DELETE(request("DELETE"), context(old.id)));
  assert.equal(await db.documentChunk.count({ where: { documentId: old.id } }), 0);
  assert.equal(await db.documentChunkSearch.count({ where: { chunkId: { in: next.chunks.map(chunk => chunk.id) } } }), 0);
  assert.deepEqual(await searchDocuments("蓝鲸"), []);
});

test("editing saved text preserves document identity, page numbers and unaffected chunks", async () => {
  const { document } = await indexDocument({ filename: "travel.pdf", collection: "Operations", format: "pdf", byteSize: 123,
    pages: [{ pageNumber: 1, text: "Travel manager approves expenses." }, { pageNumber: 2, text: "Keep receipts for one year." }] });
  const params = context(document.id);
  const original = await data(await detail.GET(request(), params));
  const patch = (pages: string[], contentHash = original.contentHash) => detail.PATCH(request("PATCH", cookie, { contentHash, pages }), params);
  for (const invalid of [["one page"], ["", " "], [original.chunks[0].text, "This contains a null\u0000"]]) await data(await patch(invalid), 400);
  assert.equal((await data(await detail.GET(request(), params))).contentHash, original.contentHash);

  const updated = await data(await patch([original.chunks[0].text, "Archive receipts under Magnolia."]));
  assert.equal(updated.id, document.id);
  assert.equal(updated.filename, "travel.pdf");
  assert.equal(updated.collection, "Operations");
  assert.equal(updated.format, "pdf");
  assert.equal(updated.byteSize, 123);
  assert.notEqual(updated.contentHash, original.contentHash);
  assert.deepEqual(updated.chunks.map(chunk => chunk.pageNumber), [1, 2]);
  assert.equal(updated.chunks[0].id, original.chunks[0].id);
  assert.ok((await searchDocuments("Magnolia")).some(source => source.contentHash === updated.contentHash && source.pageNumber === 2));
  assert.deepEqual(await searchDocuments("year"), []);
  await data(await patch([original.chunks[0].text, "An obsolete draft."]), 409);
  assert.equal((await data(await detail.GET(request(), params))).contentHash, updated.contentHash);
});

test("the save endpoint respects synced folders and unfinished scans", async () => {
  const { document } = await indexDocument({ filename: "Handbook/manual.pdf", format: "pdf", byteSize: 10,
    pages: [{ pageNumber: 1, text: "Text already available." }] });
  const params = context(document.id);
  const save = () => detail.PATCH(request("PATCH", cookie, { contentHash: document.contentHash, pages: ["A manual edit."] }), params);
  const job = await db.documentOcr.create({ data: { documentId: document.id, sourceHash: "a".repeat(64), contentHash: document.contentHash, status: "failed", pages: [1], results: {} } });
  assert.equal((await data(await detail.GET(request(), params))).editRestriction, "ocr");
  await data(await save(), 409);
  await db.documentOcr.update({ where: { id: job.id }, data: { status: "done" } });
  assert.equal((await data(await detail.GET(request(), params))).editRestriction, null);
  const folder = await db.knowledgeFolder.create({ data: { label: "Handbook", path: "Handbook", realPath: "Handbook", status: "synced" } });
  try {
    await db.knowledgeFolderFile.create({ data: { folderId: folder.id, documentId: document.id, relativePath: "manual.pdf", byteSize: 10, modifiedAt: 0, status: "synced" } });
    assert.equal((await data(await detail.GET(request(), params))).editRestriction, "folder");
    await data(await save(), 409);
    assert.equal((await data(await detail.GET(request(), params))).contentHash, document.contentHash);
  } finally { await db.knowledgeFolder.delete({ where: { id: folder.id } }); }
  await data(await save());
});

test("document APIs require the local access credential for list, text, search, reindex and delete", async () => {
  assert.equal((await upload("a.txt", "private", "")).status, 401);
  assert.equal((await collection.GET(request("GET", ""))).status, 401);
  assert.equal((await search.POST(request("POST", "", { query: "private" }))).status, 401);
  const { document } = await data(await upload("private.txt", "猎户座内部发行口令使用测试占位符。"), 201);
  assert.equal((await collection.GET(request("GET", ""))).status, 401);
  for (const method of ["GET", "POST", "PATCH", "DELETE"]) {
    assert.equal((await detail[method](request(method, ""), context(document.id))).status, 401);
  }
  assert.equal((await search.POST(request("POST", "", { query: "猎户座" }))).status, 401);
  // The workspace sees its own document; another installation cannot.
  assert.equal((await detail.GET(request("GET", cookie), context(document.id))).status, 200);
});

test("invalid content, size, compressed expansion and unexpected requests cannot replace a working index", async () => {
  const { document } = await data(await upload("guide.pdf", textPdf("Preserve the working index.")), 201);
  assert.equal((await upload("guide.pdf", "%PDF-broken")).status, 400);
  assert.equal((await upload("old.doc", "old word")).status, 415);
  assert.equal((await upload("binary.txt", Buffer.from([255, 0]))).status, 400);
  assert.equal((await upload("large.txt", Buffer.alloc(DOCUMENT_LIMITS.fileBytes + 1))).status, 413);
  const bomb = await wordDocument("hello", { "word/extra.xml": "a".repeat(DOCUMENT_LIMITS.expandedBytes + 1024 * 1024) });
  assert.equal((await upload("expanded.docx", bomb)).status, 413);
  assert.match((await data(await detail.GET(request(), context(document.id)))).chunks[0].text, /Preserve/);
  const freshCookie = cookie;
  // Document uploads are quota-limited per instance, so this test clears the bucket.
  globalThis.__riaRateLimitStore?.clear();
  assert.equal((await collection.POST(request("POST", freshCookie, { file: "x" }))).status, 415);
  assert.equal((await search.POST(request("POST", freshCookie, { query: "x", extra: true }))).status, 400);
  assert.equal((await detail.POST(request("POST", freshCookie, { unexpected: true }), context(document.id))).status, 400);
  const form = new FormData(); form.append("file", new File(["hello"], "notes.txt")); form.append("extra", "x");
  const encoded = new Response(form);
  assert.equal((await collection.POST(new NextRequest("http://localhost/api/documents", { method: "POST", headers: { cookie: freshCookie, "content-type": encoded.headers.get("content-type") }, body: await encoded.arrayBuffer() }))).status, 400);
});

test("ingestion rate limits return Retry-After without modifying documents", async () => {
  // A folder of documents fits well inside the quota; only a runaway loop meets it.
  assert.ok(RATE_LIMIT_POLICIES.documents.limit >= 50);
  for (let i = 0; i < RATE_LIMIT_POLICIES.documents.limit; i++) await data(await upload("same.txt", "Limited import"), i ? 200 : 201);
  const response = await upload("new.txt", "Not stored");
  assert.equal(response.status, 429);
  assert.ok(Number(response.headers.get("retry-after")) > 0);
  assert.equal(await db.knowledgeDocument.count({ where: {} }), 1);
});

test("parser timeout and cancellation release concurrency capacity", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = parseDocument(textPdf(), "pdf");
  t.mock.timers.tick(DOCUMENT_LIMITS.parseTimeoutMs + 1);
  await assert.rejects(pending, (error: any) => error.code === "TIMEOUT");
  t.mock.timers.reset();
  await assert.rejects(parseDocument(Buffer.from("hello"), "txt", AbortSignal.abort()), /取消/);
  assert.equal((await parseDocument(Buffer.from("recovered"), "txt"))[0].text, "recovered");
});

test("failed indexing and stale reindex keep previous document and its index atomic", async () => {
  const { document } = await data(await upload("atomic.txt", "月球基地补给每周二抵达。"), 201);
  const original = await db.knowledgeDocument.findUnique({ where: { id: document.id } });
  await assert.rejects(indexDocument({ ...original, pages: [{ pageNumber: null, text: "# a\n\n".repeat(DOCUMENT_LIMITS.chunks + 1) }] }), (error: any) => error.code === "PAYLOAD_TOO_LARGE");
  await assert.rejects(indexDocument({ ...original, pages: original.pages as DocumentPage[] }, { id: original.id, contentHash: "stale" }), (error: any) => error.code === "CONFLICT");
  assert.equal((await db.knowledgeDocument.findUnique({ where: { id: document.id } })).contentHash, original.contentHash);
  assert.ok((await searchDocuments("月球基地补给")).length);
});

test("a database failure during term insertion rolls back the text, chunks and previous search index", async t => {
  t.mock.method(console, "error", () => {});
  const { document } = await data(await upload("rollback.txt", "火星仓库每周四开放。"), 201);
  const original = await db.knowledgeDocument.findUnique({ where: { id: document.id } });
  const chunks = await db.documentChunk.findMany({ where: { documentId: document.id } });
  // The term "tripwire" as the keyword index stores it (hexadecimal UTF-8).
  await db.$executeRawUnsafe(`CREATE TRIGGER document_test_failure BEFORE INSERT ON document_chunk_search WHEN NEW.terms LIKE '%${Buffer.from("tripwire").toString("hex")}%' BEGIN SELECT RAISE(ABORT, 'Synthetic index failure'); END`);
  try {
    await assert.rejects(indexDocument({ ...original, pages: [{ pageNumber: null, text: "tripwire" }] }));
  } finally { await db.$executeRawUnsafe("DROP TRIGGER document_test_failure"); }
  assert.equal((await db.knowledgeDocument.findUnique({ where: { id: document.id } })).contentHash, original.contentHash);
  assert.deepEqual(await db.documentChunk.findMany({ where: { documentId: document.id } }), chunks);
  assert.match((await searchDocuments("火星仓库"))[0].snippet, /每周四/);
});

test("parser concurrency rejects excess work and all workers settle before capacity is reused", async () => {
  const operations = [parseDocument(textPdf(), "pdf"), parseDocument(textPdf(), "pdf"), parseDocument(Buffer.from("excess"), "txt")];
  const settled = await Promise.allSettled(operations);
  assert.equal(settled[0].status, "fulfilled");
  assert.equal(settled[1].status, "fulfilled");
  assert.equal(settled[2].status, "rejected");
  assert.equal(settled[2].reason.code, "SERVICE_UNAVAILABLE");
  assert.equal((await parseDocument(Buffer.from("after"), "txt"))[0].text, "after");
});

test("document count cap is enforced transactionally while updates remain available", async () => {
  await db.knowledgeDocument.createMany({ data: Array.from({ length: DOCUMENT_LIMITS.documentsPerUser - 1 }, (_, index) => ({ filename: `quota-${index}.txt`, format: "txt", byteSize: 4, contentHash: "old", pages: [{ pageNumber: null, text: "seed" }], characterCount: 4, indexVersion: 1 })) });
  const settled = await Promise.allSettled(["last-a.txt", "last-b.txt"].map(filename => indexDocument({ filename, format: "txt", byteSize: 4, pages: [{ pageNumber: null, text: "last" }] })));
  assert.equal(settled.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(settled.find(result => result.status === "rejected").reason.code, "CONFLICT");
  assert.equal(await db.knowledgeDocument.count({ where: {} }), DOCUMENT_LIMITS.documentsPerUser);
  assert.equal((await upload("overflow.txt", "rejected")).status, 409);
  assert.equal((await upload("quota-0.txt", "updated in place")).status, 200);
  assert.equal((await upload("quota-1.txt", "updated in place too")).status, 200);
});

test("empty, image-only and binary documents fail clearly, and path-like filenames are rejected", async () => {
  assert.throws(() => validateDocumentFile(new File(["hello"], "../notes.txt")), (error: any) => error.code === "VALIDATION_ERROR");
  assert.throws(() => validateDocumentFile(new File([], "empty.txt")), (error: any) => error.code === "VALIDATION_ERROR");
  await assert.rejects(parseDocument(textPdf(""), "pdf"), /没有可检索的文本/);
  await assert.rejects(parseDocument(Buffer.from([0, 1, 2]), "txt"), /二进制内容/);
  await assert.rejects(parseDocument(Buffer.from("x".repeat(DOCUMENT_LIMITS.characters + 1)), "txt"), (error: any) => error.code === "PAYLOAD_TOO_LARGE");
});

test("a document far past the old 256-chunk cap imports in one transaction, and the library's chunk total is capped", async () => {
  const sections = Array.from({ length: 1500 }, (_, index) => `# 第${index}节\n\n第${index}节规定报销上限为${index}元，超出需要主管审批。`).join("\n\n");
  const { document, added } = await indexDocument({ filename: "large.md", format: "md", byteSize: sections.length, pages: [{ pageNumber: null, text: sections }] });
  assert.ok(added > 256, `added ${added}`);
  assert.equal(await db.documentChunkSearch.count({ where: { chunk: { documentId: document.id } } }), added);
  assert.ok((await searchDocuments("第1234节 报销上限")).some(source => source.snippet.includes("1234元")));

  const limits = DOCUMENT_LIMITS as { libraryChunks: number };
  const previous = limits.libraryChunks;
  limits.libraryChunks = added + 1;
  try {
    await assert.rejects(indexDocument({ filename: "one-more.md", format: "md", byteSize: 20, pages: [{ pageNumber: null, text: "第一段。\n\n# 二\n\n第二段。" }] }), /10 万|100,000/);
    // Updating the document already in the library counts its own chunks once, not twice.
    const updated = await indexDocument({ filename: "large.md", format: "md", byteSize: sections.length, pages: [{ pageNumber: null, text: `${sections}\n\n结尾。` }] });
    assert.equal(updated.change, "updated");
  } finally { limits.libraryChunks = previous; }
});
