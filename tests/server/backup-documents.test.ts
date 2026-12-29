import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import fs, { writeFile } from "node:fs/promises";
import { gzipSync, gunzipSync } from "node:zlib";
import { after, beforeEach, test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { wordTableDocument } from "../helpers/document-fixtures";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const archive = await import("@/lib/backups/archive");
const files = await import("@/lib/backups/files");
const imports = await import("@/lib/backups/imports");
const { restoreAccountBackup } = await import("@/lib/backups/restore");
const { exclusiveDataOperation } = await import("@/lib/server/data-operations");
const { indexDocument } = await import("@/lib/documents/store");
const { ASSISTANT_TOOL_MESSAGE_PREFIX } = await import("@/lib/ai/ui-message");
const { documentDownload, documentExportUrl } = await import("@/lib/document-processor/schema");
const { documentSourceUrl } = await import("@/lib/documents/types");
const { hashDocumentContent } = await import("@/lib/documents/chunks");
const { documentEmbeddingText } = await import("@/lib/documents/lexical");
const { encodeDocumentVector, normalizeVector } = await import("@/lib/documents/vectors");
const { clearDocumentVectorIndex, searchDocumentVectors } = await import("@/lib/documents/vector-index");
const { retrieveDocuments } = await import("@/lib/documents/retrieval");
const { defaultModelPreferences } = await import("@/lib/models/preferences-schema");
after(async () => { await db.$disconnect(); cleanup(); });

const model = { providerId: "openrouter", modelId: "test/embedding" } as const;
beforeEach(async (t: TestContext) => {
  t.mock.method(console, "error", () => {});
  for (const file of await files.listBackupFiles()) await files.removeBackupFile(file.id, file.extension);
  await db.knowledgeDocument.deleteMany({});
  await db.chat.deleteMany({});
  await db.mediaAsset.deleteMany({});
  await db.workspacePreference.deleteMany({});
  clearDocumentVectorIndex();
});

/** Reads an archive's manifest the way the archive reader does: after the 44-byte header. */
async function manifestOf(id: string) {
  const handle = await files.openBackup(id);
  try { return (await archive.readBackupManifest(handle)).manifest; } finally { await handle.close(); }
}

test("format 2 archives carry each document's chunks and vectors in a block, and restore brings back the ones that still fit", async () => {
  const { document } = await indexDocument({ filename: "差旅规程.md", collection: "财务", format: "md", byteSize: 10, pages: [{ pageNumber: null, text: "# 住宿\n\n住宿标准每晚五百元，需要主管审批。\n\n# 交通\n\nSQLITE_MAX_ATTACHED 与出差无关。" }] });
  const chunks = await db.documentChunk.findMany({ where: { documentId: document.id }, orderBy: { ordinal: "asc" } });
  assert.ok(chunks.length >= 2);
  const doc = { filename: "差旅规程.md", collection: "财务" };
  for (const [index, chunk] of chunks.entries()) {
    await db.documentChunk.update({ where: { id: chunk.id }, data: {
      vector: encodeDocumentVector(index === 0 ? [1, 0, 0] : [0, 1, 0]), embeddingModelProvider: model.providerId, embeddingModelId: model.modelId,
      // The last chunk's vector no longer describes it: it must not come back.
      embeddingContextHash: index === chunks.length - 1 ? "stale" : hashDocumentContent(documentEmbeddingText(chunk, doc)),
    } });
  }

  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  const manifest = await manifestOf(backup.id);
  assert.equal(manifest.version, 2);
  const archived = manifest.documents[0] as { content?: { byteSize: number }; chunkCount: number; pages?: unknown };
  assert.ok(archived.content && archived.content.byteSize > 0);
  assert.equal(archived.chunkCount, chunks.length);
  assert.equal(archived.pages, undefined, "pages are in the block, not the manifest");

  await db.knowledgeDocument.deleteMany({});
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const restored = await db.knowledgeDocument.findFirstOrThrow({ include: { chunks: { orderBy: { ordinal: "asc" } } } });
  assert.deepEqual(restored.chunks.map(chunk => chunk.id), chunks.map(chunk => chunk.id), "chunk identities survive, so citations still resolve");
  assert.equal(restored.collection, "财务");
  const withVectors = restored.chunks.filter(chunk => chunk.vector);
  assert.equal(withVectors.length, chunks.length - 1, "the stale vector is not restored");
  assert.equal(restored.chunks.at(-1)!.vector, null);

  const found = await searchDocumentVectors({ model, query: normalizeVector([1, 0, 0])! });
  assert.equal(found.results[0].id, chunks[0].id);
  const keyword = await retrieveDocuments("SQLITE_MAX_ATTACHED");
  assert.ok(keyword.sources.some(source => source.snippet.includes("SQLITE_MAX_ATTACHED")), "the keyword index is rebuilt from the text, terms with underscores included");
});

test("a damaged local vector cannot make a new portable or safety backup unrestorable", async () => {
  const pages = Array.from({ length: 6 }, (_, index) => ({ pageNumber: index + 1, text: `policy${index} original passage` }));
  const { document } = await indexDocument({ filename: "policies.pdf", format: "pdf", byteSize: 80, pages });
  const chunks = await db.documentChunk.findMany({ where: { documentId: document.id }, orderBy: { ordinal: "asc" } });
  assert.equal(chunks.length, pages.length);
  for (const [index, chunk] of chunks.entries()) {
    await db.documentChunk.update({ where: { id: chunk.id }, data: {
      vector: index === 1 ? new Uint8Array([1, 2, 3]) : index === 2 ? new Uint8Array(8) : encodeDocumentVector([index, 1]),
      embeddingModelProvider: index === 3 ? "unrecognized" : model.providerId,
      embeddingModelId: index === 4 ? "x".repeat(201) : model.modelId,
      embeddingContextHash: hashDocumentContent(documentEmbeddingText(chunk, document)),
    } });
  }
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  const bytes = await fs.readFile(await files.backupFile(backup.id));
  const imported = await upload(bytes);
  await exclusiveDataOperation(() => imports.completeBackupImport(imported));
  assert.deepEqual((await db.documentChunk.findUniqueOrThrow({ where: { id: chunks[1].id } })).vector, new Uint8Array([1, 2, 3]));
  const checkRestored = async () => {
    const restored = await db.knowledgeDocument.findFirstOrThrow({ include: { chunks: { orderBy: { ordinal: "asc" } } } });
    assert.deepEqual(restored.pages, pages);
    assert.deepEqual(restored.chunks.map(chunk => chunk.id), chunks.map(chunk => chunk.id));
    assert.deepEqual(restored.chunks.map(chunk => chunk.vector), [
      encodeDocumentVector([0, 1]), null, null, null, null, encodeDocumentVector([5, 1]),
    ]);
    assert.ok((await retrieveDocuments("policy1")).sources.some(source => source.chunkId === chunks[1].id));
  };
  const { safetyBackupId } = await exclusiveDataOperation(() => restoreAccountBackup(imported));
  await checkRestored();
  await db.knowledgeDocument.deleteMany({});
  await exclusiveDataOperation(() => restoreAccountBackup(safetyBackupId));
  await checkRestored();
});

test("an archive written before format 2 still restores its documents, with the keyword index rebuilt from the text", async () => {
  const settings = defaultModelPreferences();
  const date = new Date().toISOString();
  const source = { documentId: "legacy-doc", chunkId: "legacy-chunk", anchorChunkId: "legacy-chunk", filename: "旧手册.txt",
    snippet: "仓库每周四开放。", ordinal: 0, pageNumber: null, contentHash: hashDocumentContent("旧手册") };
  const outdated = { ...source, contentHash: hashDocumentContent("更早的版本") };
  const tools = [source, outdated].map((revision, i) => ({
    toolName: "convertDocument", toolCallId: "legacy-" + i, state: "output-available",
    output: { documentId: revision.documentId, contentHash: revision.contentHash, filename: "copy.html", format: "html", downloadUrl: documentExportUrl(revision, "html") },
  }));
  const content = ASSISTANT_TOOL_MESSAGE_PREFIX + JSON.stringify({ tools, documentSources: [source, outdated],
    text: `[current](${documentSourceUrl(source)}) [older](${documentSourceUrl(outdated)})` });
  const manifest = {
    format: "ria-account-backup", version: 1, createdAt: new Date().toISOString(),
    chats: [{ id: "legacy-chat", title: "引用", pinned: false, archived: false, tags: [], lastMessageAt: date, createdAt: date, updatedAt: date,
      messages: [{ id: "legacy-answer", chatId: "legacy-chat", clientMessageId: null, role: "assistant", content, status: "success", createdAt: date }] }],
    memories: [], tasks: [], assets: [], usage: [], preferences: settings,
    documents: [{
      id: "legacy-doc", filename: "旧手册.txt", collection: null, format: "txt", byteSize: 20, contentHash: hashDocumentContent("旧手册"),
      pages: [{ pageNumber: null, text: "仓库每周四开放。" }], characterCount: 8, indexVersion: 4,
      indexedAt: new Date().toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      chunks: [{ id: "legacy-chunk", documentId: "legacy-doc", chunkKey: "k:0", ordinal: 0, pageNumber: null, text: "仓库每周四开放。", heading: null, tokenCount: 3, terms: [{ chunkId: "legacy-chunk", term: "仓库", frequency: 1 }] }],
    }],
  };
  const inconsistent = structuredClone(manifest);
  inconsistent.documents[0].chunks[0].text = "旧内容";
  const mixed = await upload(archiveBytes(inconsistent));
  try {
    await assert.rejects(exclusiveDataOperation(() => imports.completeBackupImport(mixed)), { code: "VALIDATION_ERROR" });
  } finally { await imports.cancelBackupImport(mixed); }
  const id = await upload(archiveBytes(manifest));
  assert.equal((await exclusiveDataOperation(() => imports.completeBackupImport(id))).counts.documents, 1);

  await exclusiveDataOperation(() => restoreAccountBackup(id));
  const restored = await db.knowledgeDocument.findFirstOrThrow({ include: { chunks: { include: { search: true } } } });
  assert.equal(restored.filename, "旧手册.txt");
  const answer = JSON.parse((await db.message.findFirstOrThrow()).content.slice(ASSISTANT_TOOL_MESSAGE_PREFIX.length));
  const ids = { documentId: restored.id, chunkId: restored.chunks[0].id, anchorChunkId: restored.chunks[0].id };
  const current = { ...source, ...ids, contentHash: restored.contentHash };
  const older = { ...outdated, ...ids };
  assert.equal(answer.text, `[current](${documentSourceUrl(current)}) [older](${documentSourceUrl(older)})`);
  assert.deepEqual(answer.documentSources, [current, older]);
  assert.equal(documentDownload(answer.tools[0].output)?.downloadUrl, documentExportUrl(current, "html"));
  assert.equal(documentDownload(answer.tools[1].output)?.downloadUrl, documentExportUrl(older, "html"));
  assert.ok(restored.chunks[0].search?.terms.includes(Buffer.from("仓库").toString("hex")));
  assert.ok((await retrieveDocuments("仓库开放")).sources.some(source => source.snippet.includes("每周四")));
});

test("restored library and attachment downloads retain the selected labels and reject inconsistent original links", async () => {
  const { createMediaAsset } = await import("@/lib/media/storage");
  const { DOCUMENT_ATTACHMENT_TYPES } = await import("@/lib/media/limits");
  const { saveChatMessage } = await import("@/lib/chat/store");
  const { encodePersistedUserMessage, encodePersistedAssistantToolMessage, decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const libraryExport = await import("@/app/api/documents/[id]/export/route");
  const mediaExport = await import("@/app/api/media/[id]/export/route");
  const { document } = await indexDocument({ filename: "library.md", format: "md", byteSize: 30, pages: [{ pageNumber: null, text: "![图例](chart.png)" }] });
  const asset = await createMediaAsset({ bytes: await wordTableDocument([["原文", "20"]], false), mediaType: DOCUMENT_ATTACHMENT_TYPES[1], kind: "attachment", description: "source.docx" });
  const chat = await db.chat.create({ data: { title: "Download copies" } });
  await saveChatMessage({ chatId: chat.id, role: "user", content: encodePersistedUserMessage({
    type: "user-message", text: "Convert", files: [{ url: "/api/media/" + asset.id, mediaType: asset.mediaType, filename: "source.docx" }],
  }) });
  const base = { toolName: "convertDocument", state: "output-available" };
  const options = { format: "html" as const, targetLocale: "en-US" as const };
  const source = { documentId: document.id, contentHash: document.contentHash };
  const attached = { attachmentId: asset.id };
  const output = { ...source, ...options, filename: "library.html", downloadUrl: documentExportUrl(source, options.format, options.targetLocale) };
  const media = { ...attached, ...options, filename: "source.html", downloadUrl: documentExportUrl(attached, options.format, options.targetLocale) };
  await saveChatMessage({ chatId: chat.id, role: "assistant", content: encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "Done.", tools: [
      { ...base, toolCallId: "library", input: { ...options, documentId: document.id }, output },
      { ...base, toolCallId: "attachment", input: { ...options, ...attached }, output: media },
      { ...base, toolCallId: "invalid", output: { ...output, downloadUrl: documentExportUrl(source, "html", "zh-CN") } },
      { ...base, toolCallId: "other", toolName: "ext_converter", input: attached, output: media },
      { ...base, toolCallId: "failed", state: "output-error", input: { ...options, ...attached }, errorText: "Conversion failed" },
      { ...base, toolCallId: "different", input: { ...options, ...attached }, output },
    ],
  }) });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const restored = await db.knowledgeDocument.findFirstOrThrow();
  const attachment = await db.mediaAsset.findFirstOrThrow();
  assert.notEqual(restored.id, document.id);
  assert.notEqual(attachment.id, asset.id);
  const message = await db.message.findFirstOrThrow({ where: { role: "assistant" } });
  const [library, file, invalid, other, failed, different] = decodePersistedAssistantToolMessage(message.content)!.tools;
  assert.deepEqual(library.input, { ...options, documentId: restored.id });
  assert.deepEqual(file.input, { ...options, attachmentId: attachment.id });
  assert.equal(documentDownload(invalid.output), null);
  assert.deepEqual(other.input, attached);
  assert.deepEqual(other.output, media);
  assert.deepEqual(failed.input, { ...options, attachmentId: attachment.id });
  assert.equal(failed.state, "output-error");
  assert.equal(failed.output, undefined);
  assert.deepEqual(different.input, { ...options, attachmentId: attachment.id });
  assert.equal(documentDownload(different.output)?.documentId, restored.id);
  for (const [tool, route, id, label] of [
    [library, libraryExport, restored.id, "[Image: 图例]"],
    [file, mediaExport, attachment.id, "Column 1"],
  ] as const) {
    const download = documentDownload(tool.output);
    assert.equal(download?.targetLocale, "en-US");
    assert.ok(download.downloadUrl.includes("/" + id + "/export?"));
    const response = await route.GET(new NextRequest("http://localhost" + download.downloadUrl, { headers: { cookie: localAccessCookie() } }), { params: Promise.resolve({ id }) });
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes(label));
  }
});

function archiveBytes(manifest: unknown, blocks: Buffer[] = []) {
  const json = Buffer.from(JSON.stringify(manifest));
  const header = Buffer.alloc(44);
  Buffer.from("RIAB0001").copy(header);
  header.writeUInt32BE(json.length, 8);
  createHash("sha256").update(json).digest().copy(header, 12);
  return Buffer.concat([header, json, ...blocks]);
}

async function upload(bytes: Buffer) {
  const { id } = await imports.beginBackupImport(bytes.length);
  await imports.appendBackupImport(id, 0, new Request("http://localhost/api/backups/import/" + id, {
    method: "PUT", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(bytes),
  }));
  return id;
}

function documentBlock(payload: unknown, vectors: Uint8Array[]) {
  const json = Buffer.from(JSON.stringify(payload));
  const header = Buffer.alloc(12);
  header.write("RIAD"); header.writeUInt32BE(1, 4); header.writeUInt32BE(json.length, 8);
  return gzipSync(Buffer.concat([header, json, ...vectors]));
}

test("older format 2 archives keep the text and usable vectors around invalid slices", async () => {
  const valid = encodeDocumentVector([1, 0])!;
  const vectors = [new Uint8Array([1, 2, 3]), valid, valid, valid, new Uint8Array(8), new Uint8Array(0), valid];
  const pages = vectors.map((_, i) => ({ pageNumber: i + 1, text: `policy${i} original passage` }));
  const { document } = await indexDocument({ filename: "legacy.pdf", format: "pdf", byteSize: 80, pages });
  const chunks = await db.documentChunk.findMany({ where: { documentId: document.id }, orderBy: { id: "asc" },
    select: { id: true, chunkKey: true, ordinal: true, pageNumber: true, text: true, heading: true, tokenCount: true } });
  assert.equal(chunks.length, vectors.length);
  await db.chat.create({ data: { title: "kept conversation" } });
  const manifest = await manifestOf((await archive.createAccountBackup(false)).id);

  // The old writer included the raw bytes and metadata of each local vector in chunk order.
  let offset = 0;
  const archived = chunks.map((chunk, i) => {
    const vector = {
      providerId: i === 2 ? "former-provider" : model.providerId, modelId: i === 3 ? "x".repeat(201) : model.modelId,
      contextHash: hashDocumentContent(documentEmbeddingText(chunk, document)), offset, length: vectors[i].byteLength,
    };
    offset += vector.length;
    return { ...chunk, vector };
  });
  const block = documentBlock({ pages, chunks: archived }, vectors);
  const description = manifest.documents[0];
  assert.ok("content" in description);
  description.content = { byteSize: block.length, sha256: createHash("sha256").update(block).digest("hex") };
  const id = await upload(archiveBytes(manifest, [block]));
  await db.knowledgeDocument.deleteMany({});
  await db.chat.deleteMany({});
  assert.equal((await exclusiveDataOperation(() => imports.completeBackupImport(id))).counts.documents, 1);
  assert.equal(await db.knowledgeDocument.count(), 0);
  await exclusiveDataOperation(() => restoreAccountBackup(id));
  assert.equal((await db.chat.findFirstOrThrow()).title, "kept conversation");
  const restored = await db.knowledgeDocument.findFirstOrThrow({ include: { chunks: { orderBy: { id: "asc" } } } });
  assert.deepEqual(restored.pages, pages);
  assert.deepEqual(restored.chunks.map(chunk => chunk.id), chunks.map(chunk => chunk.id));
  assert.deepEqual(restored.chunks.map(chunk => chunk.vector), [null, valid, null, null, null, null, valid]);
  assert.deepEqual(restored.chunks.map(chunk => chunk.embeddingModelProvider), [null, model.providerId, null, null, null, null, model.providerId]);
  assert.ok((await retrieveDocuments(`policy${chunks[0].ordinal}`)).sources.some(source => source.chunkId === chunks[0].id));
});

for (const damage of ["checksum", "document metadata", "repeated chunk IDs", "misaligned vector", "vector overlap", "vector gap", "vector overflow", "non-string vector provider", "extra vector field"]) {
  test(`import rejects a damaged second document before publishing the archive (${damage})`, async () => {
    const damageVector = damage.includes("vector");
    for (const filename of ["first.txt", "second.txt"]) {
      await indexDocument({ filename, format: "txt", byteSize: 6, pages: damageVector
        ? [{ pageNumber: 1, text: "first" }, { pageNumber: 2, text: "second" }] : [{ pageNumber: null, text: "sample" }] });
    }
    if (damageVector) {
      for (const chunk of await db.documentChunk.findMany({ include: { document: true } })) {
        await db.documentChunk.update({ where: { id: chunk.id }, data: {
          vector: encodeDocumentVector([1, 0]), embeddingModelProvider: model.providerId, embeddingModelId: model.modelId,
          embeddingContextHash: hashDocumentContent(documentEmbeddingText(chunk, chunk.document)),
        } });
      }
    }
    const original = await archive.createAccountBackup(false);
    let bytes: Buffer = await fs.readFile(await files.backupFile(original.id));
    if (damage === "checksum") bytes[bytes.length - 3] ^= 0xff;
    else if (damageVector) {
      const start = 44 + bytes.readUInt32BE(8);
      const manifest = JSON.parse(bytes.subarray(44, start).toString("utf8"));
      const end = start + manifest.documents[0].content.byteSize;
      const frame = gunzipSync(bytes.subarray(end));
      const vectorStart = 12 + frame.readUInt32BE(8);
      const payload = JSON.parse(frame.subarray(12, vectorStart).toString("utf8"));
      const vector = payload.chunks[1].vector;
      assert.deepEqual([vector.offset, vector.length], [8, 8]);
      if (damage === "vector overlap") Object.assign(vector, { offset: 4, length: 12 });
      else if (damage === "vector gap") Object.assign(vector, { offset: 12, length: 4 });
      else if (damage === "vector overflow") vector.length = 12;
      else if (damage === "non-string vector provider") vector.providerId = null;
      else if (damage === "extra vector field") vector.extra = "unknown";
      else vector.length = 3;
      const broken = documentBlock(payload, [frame.subarray(vectorStart)]);
      manifest.documents[1].content = { byteSize: broken.length, sha256: createHash("sha256").update(broken).digest("hex") };
      bytes = archiveBytes(manifest, [bytes.subarray(start, end), broken]);
    } else if (damage === "repeated chunk IDs") {
      const start = 44 + bytes.readUInt32BE(8);
      const manifest = JSON.parse(bytes.subarray(44, start).toString("utf8"));
      const first = manifest.documents[0].content;
      manifest.documents[1].content = first;
      const block = bytes.subarray(start, start + first.byteSize);
      bytes = archiveBytes(manifest, [block, block]);
    } else {
      const json = bytes.subarray(44, 44 + bytes.readUInt32BE(8));
      const at = json.lastIndexOf('"characterCount":6');
      assert.ok(at > json.indexOf('"characterCount":6'));
      json.write('"characterCount":7', at);
      createHash("sha256").update(json).digest().copy(bytes, 12);
    }
    const id = await upload(bytes);
    try {
      await assert.rejects(exclusiveDataOperation(() => imports.completeBackupImport(id)), { code: "VALIDATION_ERROR" });
      assert.deepEqual((await files.listBackupFiles()).filter(file => file.id === id).map(file => file.extension), ["upload"]);
    } finally { await imports.cancelBackupImport(id); }
    assert.deepEqual((await files.listBackupFiles()).map(file => file.id), [original.id]);
  });
}

test("cancelling a document import during verification leaves the upload unpublished and retryable", async t => {
  await indexDocument({ filename: "cancel.txt", format: "txt", byteSize: 4, pages: [{ pageNumber: null, text: "keep" }] });
  const original = await archive.createAccountBackup(false);
  const bytes = await fs.readFile(await files.backupFile(original.id));
  const id = await upload(bytes);
  const controller = new AbortController();
  const open = fs.open;
  const hook = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const read = handle.read.bind(handle);
    t.mock.method(handle, "read", async (...input: Parameters<typeof read>) => {
      const result = await read(...input);
      if (Number(input[3]) > 44) controller.abort();
      return result;
    });
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(exclusiveDataOperation(() => imports.completeBackupImport(id, controller.signal)), { name: "AbortError" });
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual((await files.listBackupFiles()).filter(file => file.id === id).map(file => file.extension), ["upload"]);
  assert.equal((await exclusiveDataOperation(() => imports.completeBackupImport(id))).counts.documents, 1);
  assert.deepEqual(await fs.readFile(await files.backupFile(id)), bytes);
});

test("a damaged document block is refused before the workspace is touched", async () => {
  await indexDocument({ filename: "keep.txt", format: "txt", byteSize: 4, pages: [{ pageNumber: null, text: "保留的资料" }] });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  const path = await files.backupFile(backup.id);
  const { readFile } = await import("node:fs/promises");
  const bytes = await readFile(path);
  bytes[bytes.length - 3] ^= 0xff;
  await writeFile(path, bytes);
  await indexDocument({ filename: "live.txt", format: "txt", byteSize: 4, pages: [{ pageNumber: null, text: "现在的资料" }] });
  await assert.rejects(exclusiveDataOperation(() => restoreAccountBackup(backup.id)));
  assert.deepEqual((await db.knowledgeDocument.findMany({ orderBy: { filename: "asc" } })).map(row => row.filename), ["keep.txt", "live.txt"]);
});

for (const change of ["replace", "remove", "index"] as const) {
  test(`a shared backup refuses document drift before packing a block (${change})`, async t => {
    const source = { filename: "policy.txt", format: "txt" as const, byteSize: 8, pages: [{ pageNumber: null, text: "previous" }] };
    const { document } = await indexDocument(source);
    const previous = await archive.createAccountBackup(false);
    // The archive opens staging space after the manifest read, before the
    // first block. Run a real independent write exactly at that boundary.
    const mkdir = fs.mkdir;
    let changed = false;
    const gate = t.mock.method(fs, "mkdir", async (...args: Parameters<typeof mkdir>) => {
      if (!changed) {
        changed = true;
        if (change === "remove") await db.knowledgeDocument.delete({ where: { id: document.id } });
        else if (change === "replace") await indexDocument({ ...source, pages: [{ pageNumber: null, text: "different version of the same policy" }] });
        else await db.documentChunk.updateMany({ where: { documentId: document.id }, data: { vector: encodeDocumentVector([1, 0]) } });
      }
      return mkdir(...args);
    });
    syncBuiltinESMExports();
    try {
      const { runBackgroundDataOperation } = await import("@/lib/server/data-operations");
      await assert.rejects(runBackgroundDataOperation(() => archive.createAccountBackup()), { code: "CONFLICT" });
      assert.ok(changed);
    } finally { gate.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual((await files.listBackupFiles()).map(file => file.id), [previous.id]);
    await exclusiveDataOperation(() => restoreAccountBackup(previous.id));
    const row = await db.knowledgeDocument.findFirstOrThrow({ include: { chunks: true } });
    assert.deepEqual(row.pages, source.pages);
    assert.equal(row.characterCount, 8);
    assert.equal(row.contentHash, hashDocumentContent(JSON.stringify(source.pages)));
    assert.equal(row.chunks[0].text, "previous");
  });
}

test("a valid archive checksum cannot conceal mixed document metadata", async () => {
  await indexDocument({ filename: "wrong.txt", format: "txt", byteSize: 6, pages: [{ pageNumber: null, text: "before" }] });
  const backup = await archive.createAccountBackup(false);
  const path = await files.backupFile(backup.id);
  const bytes = await fs.readFile(path);
  const json = bytes.subarray(44, 44 + bytes.readUInt32BE(8));
  const wrong = Buffer.from(json.toString().replace('"characterCount":6', '"characterCount":7'));
  assert.ok(!json.equals(wrong));
  wrong.copy(json);
  createHash("sha256").update(json).digest().copy(bytes, 12);
  await writeFile(path, bytes);
  const before = await db.knowledgeDocument.findFirstOrThrow();
  const { workspaceVersion } = await import("@/lib/server/workspace-version");
  const version = await workspaceVersion();
  await assert.rejects(exclusiveDataOperation(() => restoreAccountBackup(backup.id)), /文档正文/);
  assert.deepEqual(await db.knowledgeDocument.findFirstOrThrow(), before);
  assert.equal(await workspaceVersion(), version);
});

test("the second chunk page and its citations survive a portable restore", async () => {
  const pages = Array.from({ length: 720 }, (_, i) => ({ pageNumber: i + 1, text: ("PAGE_" + i + " " + "a".repeat(2700)) }));
  const { document } = await indexDocument({ filename: "many.pdf", format: "pdf", pages, byteSize: 500 });
  const last = await db.documentChunk.findFirstOrThrow({ where: { documentId: document.id }, orderBy: { ordinal: "desc" } });
  assert.ok(last.ordinal >= 2000);
  const backup = await archive.createAccountBackup(false);
  await db.knowledgeDocument.deleteMany();
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const restored = await db.documentChunk.findUniqueOrThrow({ where: { id: last.id }, include: { document: true } });
  assert.equal(restored.text, last.text);
  assert.deepEqual(restored.document.pages, pages);
  assert.equal(restored.document.contentHash, document.contentHash);
});

test("abort during document replacement rolls back all rows and the workspace version", async t => {
  const { workspaceVersion } = await import("@/lib/server/workspace-version");
  const source = { filename: "cancel.txt", format: "txt" as const, byteSize: 5, pages: [{ pageNumber: null, text: "first" }] };
  await indexDocument(source);
  const backup = await archive.createAccountBackup(false);
  await indexDocument({ ...source, pages: [{ pageNumber: null, text: "second" }] });
  const snapshot = () => db.knowledgeDocument.findFirstOrThrow({ include: { chunks: true } });
  const before = await snapshot();
  const version = await workspaceVersion();
  const controller = new AbortController();
  // The second read of the same block is the unpack inside the transaction,
  // after deletion of the live rows. Never interrupt the safety backup.
  const original = fs.open;
  const file = await files.backupFile(backup.id);
  const hook = t.mock.method(fs, "open", async (...args: Parameters<typeof original>) => {
    const handle = await original(...args);
    if (args[0] === file) {
      const read = handle.read.bind(handle);
      let blocks = 0;
      t.mock.method(handle, "read", async (...input: Parameters<typeof read>) => {
        const result = await read(...input);
        if (Number(input[3]) > 44 && ++blocks === 2) controller.abort();
        return result;
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(exclusiveDataOperation(() => restoreAccountBackup(backup.id, controller.signal)), { name: "AbortError" });
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(await workspaceVersion(), version);
  assert.deepEqual(await snapshot(), before);
  const result = await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  assert.equal(await workspaceVersion(), result.safetyBackupId);
  assert.deepEqual((await snapshot()).pages, source.pages);
});

test("the same chunk count cannot disguise a stale search index", async () => {
  const { document } = await indexDocument({ filename: "stale.txt", format: "txt", byteSize: 6, pages: [{ pageNumber: null, text: "before" }] });
  await db.documentChunk.updateMany({ where: { documentId: document.id }, data: { text: "different content" } });
  await assert.rejects(archive.createAccountBackup(false), /文档正文/);
  assert.deepEqual(await files.listBackupFiles(), []);
});
