import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { fixtureLibraryItem } from "../helpers/model-fixture";
import { providerState, resetProviderState } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
process.env.APP_RUNTIME = "test";
const { db } = await import("@/db");
const { defaultModelPreferences, } = await import("@/lib/models/preferences-schema");
const { getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { indexDocument } = await import("@/lib/documents/store");
const { indexDocumentEmbeddings, semanticCoverage } = await import("@/lib/documents/semantic");
const { clearDocumentVectorIndex, documentVectorIndexBytes } = await import("@/lib/documents/vector-index");
const { retrieveDocuments } = await import("@/lib/documents/retrieval");
const { documentIndexingSettled, documentIndexingStatus, resumeDocumentIndexing, scheduleDocumentIndexing } = await import("@/lib/documents/auto-index");
const { searchKnowledge } = await import("@/tools/definitions/search-knowledge");
const { getRelevantEntries, saveKnowledgeEntry } = await import("@/lib/knowledge/entries");
const { reindexStaleEmbeddings, staleEmbeddingSummary } = await import("@/lib/knowledge/entry-reindex");
const { DOCUMENT_INDEX_VERSION } = await import("@/lib/documents/chunks");
const documentsRoute = await import("@/app/api/documents/route");

const modelRef = { providerId: "openrouter", modelId: "openai/text-embedding-3-small" } as const;
async function selectEmbeddingModel(modelId: string | null = modelRef.modelId) {
  const settings = defaultModelPreferences();
  settings.embedding = modelId ? { ...modelRef, modelId } : null;
  settings.library = modelId ? [{ ...fixtureLibraryItem(modelId, ["embedding"]), providerId: "openrouter" }] as never : [];
  await db.workspacePreference.upsert({ where: { id: "local" }, update: { settings: settings as never }, create: { id: "local", settings: settings as never } });
}
const add = (filename: string, text: string) => indexDocument({ filename, collection: null, format: "txt", byteSize: Buffer.byteLength(text), pages: [{ pageNumber: null, text }] } as never);
const passages = (word: string, count: number) => Array.from({ length: count }, (_, index) => `# ${word}${index}\n\n${word}规定第${index}条。`).join("\n\n");

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "error", () => {}); t.mock.method(console, "warn", () => {});
  await documentIndexingSettled();
  resetProviderState(); globalThis.__riaRateLimitStore?.clear();
  await db.knowledgeDocument.deleteMany({}); await db.memory.deleteMany({});
  await selectEmbeddingModel(null);
});
after(async () => { await documentIndexingSettled(); await db.$disconnect(); cleanup(); });

test("a matching entry keeps a place when documents would fill the results", async () => {
  await add("手册.txt", passages("试用期", 12));
  await saveKnowledgeEntry({ key: "试用期政策", value: "本公司试用期统一为六周。" });
  const found = await searchKnowledge({ query: "试用期", topK: 4 });
  assert.equal(found.results.length, 4);
  assert.equal(found.results.filter(item => item.source === "entry").length, 1);
  assert.equal(found.results.filter(item => item.source === "document").length, 3);
  assert.equal(found.results.find(item => item.source === "entry")?.snippet, "本公司试用期统一为六周。");

  const larger = await searchKnowledge({ query: "试用期", topK: 8 });
  assert.equal(larger.results.filter(item => item.source === "document").length, 7);
  const scoped = await searchKnowledge({ query: "试用期", topK: 4 }, { collections: ["财务"] });
  assert.equal(scoped.results.some(item => item.source === "entry"), false, "a search kept to topics still leaves entries out");
});

test("an entry that does not match takes no place from a document", async () => {
  await add("手册.txt", passages("试用期", 12));
  await saveKnowledgeEntry({ key: "午餐", value: "周五吃面。" });
  const found = await searchKnowledge({ query: "试用期", topK: 4 });
  assert.deepEqual(found.results.map(item => item.source), ["document", "document", "document", "document"]);
});

test("one search makes one embedding request, and a document's text goes to the model once", async () => {
  await selectEmbeddingModel();
  const saved = await add("手册.txt", "# 试用期\n\n试用期不得超过二个月。");
  void saved;
  scheduleDocumentIndexing(); await documentIndexingSettled();
  await saveKnowledgeEntry({ key: "试用期政策", value: "本公司试用期统一为六周。" });
  providerState.embeddingCalls.length = 0;
  const found = await searchKnowledge({ query: "试用期多久", topK: 4 });
  assert.equal(providerState.embeddingCalls.length, 1);
  const document = found.results.find(item => item.source === "document")!;
  assert.equal(document.snippet, undefined, "its text is in the reference");
  assert.match(document.reference!.snippet, /二个月/);
  assert.equal(JSON.stringify(document).split("二个月").length - 1, 1);
  assert.ok(document.url);
});

test("empty, unconfirmed, unusable and differently indexed entries never require a query embedding", async () => {
  await selectEmbeddingModel();
  const query = "ferry";
  const input = { query, topK: 8 };
  const same = { embeddingModelId: modelRef.modelId, embeddingModelProvider: modelRef.providerId };
  const beforeSubmit = async () => assert.fail("No query should leave this workspace");
  assert.deepEqual((await searchKnowledge(input, { beforeSubmit })).results, []);
  assert.deepEqual(await getRelevantEntries({ query }), []);
  await db.memory.createMany({ data: [
    { key: "local", value: query },
    { key: "unconfirmed", value: query, ...same, embedding: [1, 0, 0], confirmed: false },
    { key: "missing", value: "none", ...same },
    { key: "empty", value: "none", ...same, embedding: [] },
    { key: "zero", value: "none", ...same, embedding: [0, 0, 0] },
    { key: "other", value: "none", ...same, embedding: [1, 0, 0], embeddingModelId: "old" },
    { key: "foreign", value: "none", ...same, embedding: [1, 0, 0], embeddingModelProvider: "another" },
  ] });
  assert.deepEqual((await searchKnowledge(input, { beforeSubmit })).results.map(row => row.title), ["local"]);
  assert.deepEqual((await getRelevantEntries({ query })).map(row => row.key), ["local"]);
  await db.memory.create({ data: { key: "tool:ticket", value: "departure", ...same, embedding: [1, 0, 0] } });
  assert.deepEqual((await searchKnowledge(input, { beforeSubmit })).results.map(row => row.title), ["local"]);
  assert.deepEqual((await searchKnowledge(input, { beforeSubmit, collections: ["routes"] })).results, []);
  assert.deepEqual(providerState.embeddingCalls, []);
  assert.ok((await getRelevantEntries({ query })).some(row => row.key === "tool:ticket"));
  assert.deepEqual(providerState.embeddingCalls, [[query]]);
});

test("a query never pays for stale or malformed document vectors", async () => {
  await selectEmbeddingModel();
  const { document } = await add("guide.txt", "Ferry timetable");
  await indexDocumentEmbeddings(document.id, document.contentHash, modelRef);
  const chunk = await db.documentChunk.findFirstOrThrow({ where: { documentId: document.id } });
  providerState.embeddingCalls.length = 0;
  for (const damage of [{ embeddingContextHash: "stale" }, { embeddingContextHash: chunk.embeddingContextHash, vector: new Uint8Array([0]) }]) {
    await db.documentChunk.update({ where: { id: chunk.id }, data: damage });
    const result = await searchKnowledge({ query: "ferry", topK: 4 });
    assert.equal(result.results[0]?.reference?.retrieval, "local-keyword");
    assert.equal(result.diagnostics.compatibleVectors, 0);
    assert.equal(result.diagnostics.staleVectors + result.diagnostics.invalidVectors, 1);
    assert.deepEqual(providerState.embeddingCalls, []);
  }
});

test("an unindexed collection does not load unrelated vectors on a cold search", async () => {
  await selectEmbeddingModel();
  const { document } = await add("other.txt", "Travel rules");
  await indexDocumentEmbeddings(document.id, document.contentHash, modelRef);
  await indexDocument({ filename: "routes.txt", collection: "routes", format: "txt", byteSize: 5, pages: [{ pageNumber: null, text: "ferry" }] });
  clearDocumentVectorIndex();
  providerState.embeddingCalls.length = 0;
  const result = await searchKnowledge({ query: "ferry", topK: 4 }, { collections: ["routes"] });
  assert.deepEqual(result.results.map(row => row.title), ["routes.txt"]);
  assert.equal(documentVectorIndexBytes(), 0);
  assert.deepEqual(providerState.embeddingCalls, []);
});

async function disableEmbedding() {
  // Leave the model in the library. A lease on it must not keep it selected.
  await saveModelPreferences({ ...await getModelPreferences(), embedding: null });
}

test("the query still needs a selected model and usable evidence at submission", async () => {
  await saveKnowledgeEntry({ key: "local", value: "ferry" });
  await selectEmbeddingModel();
  const entry = await saveKnowledgeEntry({ key: "departure", value: "schedule" });
  providerState.embeddingCalls.length = 0;
  const input = { query: "ferry", topK: 4 };
  const disabled = await searchKnowledge(input, { beforeSubmit: disableEmbedding });
  assert.deepEqual(disabled.results.map(item => item.title), ["local"]);
  await selectEmbeddingModel();
  const withdrawn = await searchKnowledge(input, { beforeSubmit: async () => {
    await db.memory.delete({ where: { id: entry.id } });
  } });
  assert.deepEqual(withdrawn.results.map(item => item.title), ["local"]);
  assert.deepEqual(providerState.embeddingCalls, []);

  const { document } = await add("other.txt", "departure");
  await indexDocumentEmbeddings(document.id, document.contentHash, modelRef);
  providerState.embeddingCalls.length = 0;
  const removed = await searchKnowledge(input, { beforeSubmit: async () => {
    await db.knowledgeDocument.delete({ where: { id: document.id } });
  } });
  assert.deepEqual(removed.results.map(item => item.title), ["local"]);
  assert.deepEqual(providerState.embeddingCalls, []);
});

test("switching models during a late entry read invalidates both halves of a shared query", async () => {
  await selectEmbeddingModel();
  await saveKnowledgeEntry({ key: "departure", value: "schedule" });
  await saveKnowledgeEntry({ key: "ferry", value: "timetable" });
  const { document } = await add("guide.txt", "departure");
  await indexDocumentEmbeddings(document.id, document.contentHash, modelRef);
  providerState.embeddingCalls.length = 0;
  const read = db.memory.findMany;
  db.memory.findMany = (async (args: Parameters<typeof read>[0]) => {
    const rows = await read(args);
    if (!args?.select) await disableEmbedding();
    return rows;
  }) as typeof read;
  try {
    const result = await searchKnowledge({ query: "ferry", topK: 4 });
    assert.deepEqual(result.results.map(item => item.title), ["ferry"]);
    assert.equal(result.diagnostics.semantic, "not-configured");
    await selectEmbeddingModel();
    assert.deepEqual((await getRelevantEntries({ query: "ferry" })).map(row => row.key), ["ferry"]);
    assert.deepEqual(providerState.embeddingCalls, [["ferry"], ["ferry"]]);
  } finally { db.memory.findMany = read; }
});

test("document-only retrieval checks cancellation and selection after reading the matching chunks", async t => {
  await selectEmbeddingModel();
  const { document } = await add("guide.txt", "departure");
  await indexDocumentEmbeddings(document.id, document.contentHash, modelRef);
  providerState.embeddingCalls.length = 0;
  const stop = new AbortController();
  const read = db.documentChunk.findMany;
  t.after(() => { db.documentChunk.findMany = read; });
  db.documentChunk.findMany = (async args => {
    const rows = await read(args);
    if (args?.include?.document) {
      if (providerState.embeddingCalls.length === 1) await disableEmbedding();
      else stop.abort();
    }
    return rows;
  }) as typeof read;
  const stale = await retrieveDocuments("ferry");
  assert.deepEqual(stale.sources, []);
  assert.equal(stale.diagnostics.semantic, "not-configured");
  await selectEmbeddingModel();
  await assert.rejects(retrieveDocuments("ferry", 4, [], stop.signal), { name: "AbortError" });
  assert.deepEqual(providerState.embeddingCalls, [["ferry"], ["ferry"]]);
});

test("a remaining indexed document can still use the shared query if the last entry was withdrawn", async () => {
  await selectEmbeddingModel();
  const entry = await saveKnowledgeEntry({ key: "departure", value: "schedule" });
  const { document } = await add("guide.txt", "departure");
  await indexDocumentEmbeddings(document.id, document.contentHash, modelRef);
  providerState.embeddingCalls.length = 0;
  const result = await searchKnowledge({ query: "ferry", topK: 4 }, { beforeSubmit: async () => {
    await db.memory.delete({ where: { id: entry.id } });
  } });
  assert.deepEqual(result.results.map(row => row.title), ["guide.txt"]);
  assert.deepEqual(providerState.embeddingCalls, [["ferry"]]);
});

test("query cancellation and submission refusal do not return a lexical result or record a hit", async () => {
  await selectEmbeddingModel();
  await saveKnowledgeEntry({ key: "rule", value: "ferry" });
  providerState.embeddingCalls.length = 0;
  const input = { query: "ferry", topK: 4 };
  await assert.rejects(searchKnowledge(input, { signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual(await getRelevantEntries({ query: input.query, signal: AbortSignal.abort() }), []);
  const refusal = new Error("No permission");
  await assert.rejects(searchKnowledge(input, { beforeSubmit: async () => { throw refusal; } }), error => error === refusal);
  assert.deepEqual(providerState.embeddingCalls, []);
  const stop = new AbortController();
  await assert.rejects(duringEmbedding(() => getRelevantEntries({ query: input.query, signal: stop.signal }), async () => stop.abort()), { name: "AbortError" });
  assert.equal((await db.memory.findFirstOrThrow()).lastUsedAt, null);
});

test("entry results use current evidence after the shared query and fall back once on an outage", async () => {
  const stale = await saveKnowledgeEntry({ key: "withdrawn", value: "ferry" });
  await selectEmbeddingModel();
  const { document } = await add("guide.txt", "Ferry timetable");
  await indexDocumentEmbeddings(document.id, document.contentHash, modelRef);
  providerState.embeddingCalls.length = 0;
  const input = { query: "ferry", topK: 4 };
  const result = await duringEmbedding(() => searchKnowledge(input), async () => {
    await db.memory.delete({ where: { id: stale.id } });
  });
  assert.deepEqual(result.results.map(item => item.source), ["document"]);
  assert.deepEqual(providerState.embeddingCalls, [[input.query]]);
  await saveKnowledgeEntry({ key: "local", value: input.query });
  providerState.embeddingCalls.length = 0;
  providerState.embeddingError = true;
  const fallback = await searchKnowledge(input);
  assert.equal(fallback.diagnostics.semantic, "failed");
  assert.deepEqual(fallback.results.map(item => item.source).sort(), ["document", "entry"]);
  assert.deepEqual(providerState.embeddingCalls, [[input.query]]);
});

test("a model switch during a query leaves only keyword evidence and does not resubmit", async () => {
  await selectEmbeddingModel();
  await saveKnowledgeEntry({ key: "departure", value: "timetable" });
  await saveKnowledgeEntry({ key: "ferry", value: "operating hours" });
  providerState.embeddingCalls.length = 0;
  const result = await duringEmbedding(() => searchKnowledge({ query: "ferry", topK: 4 }), () => selectEmbeddingModel("other"));
  assert.deepEqual(result.results.map(item => item.title), ["ferry"]);
  assert.deepEqual(providerState.embeddingCalls, [["ferry"]]);
});

test("the model is told when a result rests on keywords alone, or on nothing", async () => {
  assert.match((await searchKnowledge({ query: "试用期", topK: 4 })).note ?? "", /No documents/);
  await add("手册.txt", "# 试用期\n\n试用期不得超过二个月。");
  assert.match((await searchKnowledge({ query: "试用期", topK: 4 })).note ?? "", /keyword matching only/);

  await selectEmbeddingModel();
  assert.match((await searchKnowledge({ query: "试用期", topK: 4 })).note ?? "", /keyword matching only/, "chosen but not built yet");
  scheduleDocumentIndexing(); await documentIndexingSettled();
  assert.equal((await searchKnowledge({ query: "试用期", topK: 4 })).note, undefined);
  await add("另一份.txt", "# 报销\n\n报销需要发票。");
  assert.match((await searchKnowledge({ query: "试用期", topK: 4 })).note ?? "", /keyword matching only|only part/);
});

test("importing with a model chosen builds the index on its own, and without one sends nothing", async () => {
  const cookie = localAccessCookie();
  const upload = (name: string, text: string) => {
    const form = new FormData();
    form.set("file", new File([text], name, { type: "text/plain" }));
    return documentsRoute.POST(new NextRequest("http://localhost/api/documents", { method: "POST", headers: { cookie }, body: form }));
  };
  assert.equal((await upload("甲.txt", "# 甲\n\n甲的内容。")).status, 201);
  await documentIndexingSettled();
  assert.equal(providerState.embeddingCalls.length, 0, "no model, nothing sent");

  await selectEmbeddingModel();
  assert.equal((await upload("乙.txt", "# 乙\n\n乙的内容。")).status, 201);
  await documentIndexingSettled();
  const documents = await db.knowledgeDocument.findMany({ include: { _count: { select: { chunks: true } } } });
  const { counts } = await semanticCoverage(documents.map(item => item.id));
  for (const document of documents) assert.equal(counts.get(document.id), document._count.chunks, `${document.filename} is built, including what was there before`);

  // Everything current: nothing more is sent.
  providerState.embeddingCalls.length = 0;
  scheduleDocumentIndexing(); await documentIndexingSettled();
  assert.equal(providerState.embeddingCalls.length, 0);
});

test("a long document is built batch by batch, and changing the model rebuilds", async () => {
  await selectEmbeddingModel();
  const doc = await add("长.txt", Array.from({ length: 70 }, (_, index) => `条目${index}。${"内容".repeat(420)}`).join("\n\n"));
  void doc;
  scheduleDocumentIndexing(); await documentIndexingSettled();
  assert.equal(providerState.embeddingCalls.flat().length, 70);
  const row = await db.knowledgeDocument.findFirstOrThrow();
  assert.equal((await semanticCoverage([row.id])).counts.get(row.id), 70);

  await selectEmbeddingModel("openai/another-embedding");
  scheduleDocumentIndexing(); await documentIndexingSettled();
  const rebuilt = await semanticCoverage([row.id]);
  assert.equal(rebuilt.counts.get(row.id), 70);
  assert.equal(rebuilt.modelRef?.modelId, "openai/another-embedding");
});

test("a failure stops the run, keeps what was saved, and is not retried until something asks", async () => {
  await selectEmbeddingModel();
  await add("甲.txt", Array.from({ length: 40 }, (_, index) => `条目${index}。${"内容".repeat(420)}`).join("\n\n"));
  await add("乙.txt", "# 乙\n\n乙的内容。");
  const row = await db.knowledgeDocument.findUniqueOrThrow({ where: { filename: "甲.txt" } });
  await indexDocumentEmbeddings(row.id, row.contentHash, modelRef);
  assert.equal((await semanticCoverage([row.id])).counts.get(row.id), 32);

  providerState.embeddingError = true;
  providerState.embeddingCalls.length = 0;
  scheduleDocumentIndexing(); await documentIndexingSettled();
  assert.equal(providerState.embeddingCalls.length, 1, "it stops at the first failure rather than trying every document");
  assert.equal((await semanticCoverage([row.id])).counts.get(row.id), 32, "the finished batch stays");
  assert.ok(documentIndexingStatus().failed);

  resumeDocumentIndexing(true); await documentIndexingSettled();
  assert.equal(providerState.embeddingCalls.length, 1, "opening the library does not retry a failure");

  providerState.embeddingError = false;
  providerState.embeddingCalls.length = 0;
  scheduleDocumentIndexing(); await documentIndexingSettled();
  assert.equal(documentIndexingStatus().failed, null);
  assert.equal((await semanticCoverage([row.id])).counts.get(row.id), 40, "asking again finishes it");
  assert.equal(providerState.embeddingCalls.flat().length, 10, "only what was missing: 8 of the first document and 2 of the second");
});

test("a document from an older index version is rebuilt without any model, then gets its vectors", async () => {
  await add("旧.txt", "# 旧\n\n旧的内容。");
  await db.knowledgeDocument.updateMany({ data: { indexVersion: DOCUMENT_INDEX_VERSION - 1 } });
  await selectEmbeddingModel();
  scheduleDocumentIndexing(); await documentIndexingSettled();
  const row = await db.knowledgeDocument.findFirstOrThrow();
  assert.equal(row.indexVersion, DOCUMENT_INDEX_VERSION);
  assert.ok((await semanticCoverage([row.id])).counts.get(row.id));
});

async function duringEmbedding<T>(start: () => Promise<T>, change: () => Promise<void>) {
  let release!: () => void;
  providerState.embeddingGate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { providerState.embeddingEntered = resolve; });
  const pending = start();
  try {
    await Promise.race([entered, pending.then(() => assert.fail("Expected an embedding request"))]);
    providerState.embeddingGate = undefined;
    providerState.embeddingEntered = undefined;
    await change();
  } finally { release(); }
  return pending;
}

test("an old batch skips edits and deletions but commits unchanged siblings and preserves search order", async () => {
  const edited = await saveKnowledgeEntry({ key: "policy", value: "obsolete" });
  const removed = await saveKnowledgeEntry({ key: "archive", value: "remove" });
  await saveKnowledgeEntry({ key: "guide", value: "unchanged" });
  await selectEmbeddingModel();
  providerState.embeddingFunction = text => text.includes("obsolete") ? [0, 1] : text.includes("unchanged") ? [0.8, 0.6] : [1, 0];
  const result = await duringEmbedding(reindexStaleEmbeddings, async () => {
    assert.equal((await saveKnowledgeEntry({ key: "policy", value: "replacement" })).id, edited.id);
    await db.memory.delete({ where: { id: removed.id } });
  });
  assert.equal(result.reindexed, 1);
  assert.equal(result.remaining, 0);
  assert.deepEqual((await db.memory.findUniqueOrThrow({ where: { id: edited.id } })).embedding, [1, 0]);
  assert.equal(await db.memory.count(), 2);
  const search = await searchKnowledge({ query: "reimbursement", topK: 2 });
  assert.deepEqual(search.results.map(item => item.snippet), ["replacement", "unchanged"]);
});

test("a failed old batch clears only still-stale entries, which remain searchable by keyword until rebuilt", async () => {
  await saveKnowledgeEntry({ key: "policy", value: "obsolete" });
  await db.memory.create({ data: { key: "guide", value: "fallback", embedding: [1, 0], embeddingModelProvider: "openrouter", embeddingModelId: "previous" } });
  await selectEmbeddingModel();
  const result = await duringEmbedding(reindexStaleEmbeddings, async () => {
    await saveKnowledgeEntry({ key: "policy", value: "replacement" });
    providerState.embeddingError = true;
  });
  assert.ok(result.error);
  assert.equal(result.reindexed, 0);
  assert.equal(result.remaining, 1);
  assert.deepEqual((await db.memory.findUniqueOrThrow({ where: { key: "policy" } })).embedding, [1, 0, 0]);
  assert.equal((await db.memory.findUniqueOrThrow({ where: { key: "guide" } })).embedding, null);
  assert.equal((await searchKnowledge({ query: "fallback", topK: 1 })).results[0]?.title, "guide");
  providerState.embeddingError = false;
  providerState.embeddingCalls.length = 0;
  assert.equal((await reindexStaleEmbeddings()).reindexed, 1);
  assert.deepEqual(providerState.embeddingCalls, [["guide fallback"]]);
  assert.equal((await staleEmbeddingSummary()).stale, 0);
});

test("an edited entry missing its own vector cannot inherit the original text's delayed result", async () => {
  await saveKnowledgeEntry({ key: "policy", value: "old" });
  await selectEmbeddingModel();
  const result = await duringEmbedding(reindexStaleEmbeddings, async () => {
    providerState.embeddingError = true;
    await saveKnowledgeEntry({ key: "policy", value: "new" });
    providerState.embeddingError = false;
  });
  assert.deepEqual(result, { reindexed: 0, remaining: 1, embedding: "openrouter:" + modelRef.modelId });
  assert.equal((await db.memory.findFirstOrThrow()).embedding, null);
  assert.equal((await searchKnowledge({ query: "unrelated", topK: 1 })).results.length, 0);
  resumeDocumentIndexing(true);
  await documentIndexingSettled();
  assert.deepEqual(providerState.embeddingCalls.at(-1), ["policy new"]);
  assert.equal((await staleEmbeddingSummary()).stale, 0);
});

for (const path of ["save", "patch"]) test(`a delayed ${path} of unchanged text preserves the replacement model's vector`, async () => {
  const entry = await import("@/app/api/knowledge/[id]/route");
  const input = { key: "policy", value: "unchanged" };
  const { id } = await saveKnowledgeEntry(input);
  for (const failure of [false, true]) {
    await selectEmbeddingModel();
    await db.memory.update({ where: { id }, data: { embeddingModelId: "older" } });
    const start = async () => {
      if (path === "save") {
        await saveKnowledgeEntry(input);
      } else {
        const req = new NextRequest(`http://localhost/api/knowledge/${id}`, {
          method: "PATCH", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
          body: JSON.stringify({ value: input.value }),
        });
        assert.equal((await entry.PATCH(req, { params: Promise.resolve({ id }) })).status, 200);
      }
    };
    await duringEmbedding(start, async () => {
      await selectEmbeddingModel("replacement");
      providerState.embeddingFunction = () => [0, 1];
      assert.equal((await reindexStaleEmbeddings()).reindexed, 1);
      providerState.embeddingFunction = () => [1, 0];
      providerState.embeddingError = failure;
    });
    const stored = await db.memory.findUniqueOrThrow({ where: { id } });
    assert.equal(stored.embeddingModelId, "replacement");
    assert.deepEqual(stored.embedding, [0, 1]);
    assert.equal((await staleEmbeddingSummary()).stale, 0);
  }
});

test("a slower rebuild cannot count or clear a vector already published for the same text", async () => {
  await saveKnowledgeEntry({ key: "key", value: "same" });
  await selectEmbeddingModel();
  for (const failure of [false, true]) {
    await db.memory.updateMany({ data: { embeddingModelId: "older" } });
    providerState.embeddingFunction = () => [0, 1];
    const result = await duringEmbedding(reindexStaleEmbeddings, async () => {
      assert.equal((await reindexStaleEmbeddings()).reindexed, 1);
      providerState.embeddingFunction = () => [1, 0];
      providerState.embeddingError = failure;
    });
    assert.equal(result.reindexed, 0);
    assert.equal(result.remaining, 0);
    assert.equal(result.error, undefined);
    assert.deepEqual((await db.memory.findFirstOrThrow()).embedding, [0, 1]);
  }
});

test("an old document refusal cannot block the replacement model's documents and entries", async () => {
  await add("guide.txt", "A short document.");
  await saveKnowledgeEntry({ key: "policy", value: "A short entry." });
  await selectEmbeddingModel();
  const run = () => { scheduleDocumentIndexing(); return documentIndexingSettled(); };
  await duringEmbedding(run, async () => {
    assert.match(providerState.embeddingCalls[0][0], /A short document/);
    await selectEmbeddingModel("replacement");
    scheduleDocumentIndexing();
    providerState.embeddingFunction = () => {
      if (providerState.embeddingCalls.length === 1) throw new Error("Previous model unavailable");
      return [0, 1];
    };
  });
  assert.equal(documentIndexingStatus().failed, null);
  const doc = await db.knowledgeDocument.findFirstOrThrow();
  assert.equal((await semanticCoverage([doc.id])).counts.get(doc.id), 1);
  assert.deepEqual(await staleEmbeddingSummary(), { total: 1, stale: 0, embedding: "openrouter:replacement" });
  assert.deepEqual(providerState.embeddingCalls.flat().slice(1), [providerState.embeddingCalls[0][0], "policy A short entry."]);
});

test("a queued refresh of the same model cannot retry a refused document batch", async () => {
  await add("guide.txt", "A short document.");
  await selectEmbeddingModel();
  await duringEmbedding(() => { scheduleDocumentIndexing(); return documentIndexingSettled(); }, async () => {
    scheduleDocumentIndexing();
    providerState.embeddingError = true;
  });
  assert.ok(documentIndexingStatus().failed);
  assert.equal(providerState.embeddingCalls.length, 1);
});

test("a queued model change supersedes an old refusal and disabling embeddings discards pending results", async () => {
  await saveKnowledgeEntry({ key: "key", value: "initial" });
  await selectEmbeddingModel();
  const run = () => { scheduleDocumentIndexing(); return documentIndexingSettled(); };
  await duringEmbedding(run, async () => {
    await selectEmbeddingModel("second");
    scheduleDocumentIndexing();
    providerState.embeddingFunction = () => {
      if (providerState.embeddingCalls.length === 1) throw new Error("Previous model unavailable");
      return [0, 1];
    };
  });
  assert.equal(documentIndexingStatus().failed, null);
  assert.equal(providerState.embeddingCalls.length, 2);
  const stored = await db.memory.findFirstOrThrow();
  assert.equal(stored.embeddingModelId, "second");
  assert.deepEqual(stored.embedding, [0, 1]);
  await selectEmbeddingModel();
  await duringEmbedding(run, () => selectEmbeddingModel(null));
  assert.equal(documentIndexingStatus().failed, null);
  assert.equal(providerState.embeddingCalls.length, 3);
  assert.deepEqual(await db.memory.findFirstOrThrow(), stored);
  assert.deepEqual(await staleEmbeddingSummary(), { total: 1, stale: 1, embedding: null });
});

test("a refused entry batch stops before subsequent batches and resumes only on request", async () => {
  await db.memory.createMany({ data: Array.from({ length: 51 }, (_, index) => ({ key: String(index), value: "entry" })) });
  await selectEmbeddingModel();
  providerState.embeddingError = true;
  scheduleDocumentIndexing(); await documentIndexingSettled();
  assert.equal(providerState.embeddingCalls.length, 1);
  assert.ok(documentIndexingStatus().failed);
  assert.equal((await staleEmbeddingSummary()).stale, 51);
  providerState.embeddingError = false;
  scheduleDocumentIndexing(); await documentIndexingSettled();
  assert.equal((await staleEmbeddingSummary()).stale, 0);
  assert.equal(documentIndexingStatus().failed, null);
});

test("manual writes leave unusable vectors eligible for a future rebuild", async () => {
  await selectEmbeddingModel();
  for (const vector of [[], [0, 0], Array(16_385).fill(1)]) {
    providerState.embeddingFunction = () => vector;
    const entry = await saveKnowledgeEntry({ key: "pending", value: "changed" });
    assert.equal(entry.embedding, null);
    assert.equal(entry.embeddingModelId, null);
    assert.equal((await staleEmbeddingSummary()).stale, 1);
  }
  providerState.embeddingFunction = () => [1, 0];
  assert.equal((await reindexStaleEmbeddings()).reindexed, 1);
  assert.equal((await staleEmbeddingSummary()).stale, 0);
});

test("portable restore keeps usable entry vectors and rebuilds only the unusable ones", async () => {
  const { createAccountBackup } = await import("@/lib/backups/archive");
  const { restoreAccountBackup } = await import("@/lib/backups/restore");
  const { exclusiveDataOperation } = await import("@/lib/server/data-operations");
  await selectEmbeddingModel();
  await db.memory.createMany({ data: [[], [0, 0], [1, 0]].map((embedding, index) => ({
    key: `policy${index}`, value: "travel allowance", embedding,
    embeddingModelId: modelRef.modelId, embeddingModelProvider: modelRef.providerId,
  })) });
  const backup = await exclusiveDataOperation(() => createAccountBackup(false));
  await exclusiveDataOperation(() => restoreAccountBackup(backup.id));
  const stored = await db.memory.findMany({ orderBy: { key: "asc" } });
  assert.deepEqual(stored.map(row => row.embedding), [null, null, [1, 0]]);
  assert.deepEqual(stored.map(row => row.embeddingModelId), [null, null, modelRef.modelId]);
  assert.deepEqual(stored.map(row => row.embeddingModelProvider), [null, null, modelRef.providerId]);
  assert.equal((await staleEmbeddingSummary()).stale, 2);
  assert.equal(providerState.embeddingCalls.length, 0);
  providerState.embeddingFunction = () => [1, 0];
  const rebuilt = await reindexStaleEmbeddings();
  assert.equal(rebuilt.reindexed, 2);
  assert.equal(rebuilt.remaining, 0);
  assert.deepEqual(providerState.embeddingCalls.flat().sort(), ["policy0 travel allowance", "policy1 travel allowance"]);
  const found = await searchKnowledge({ query: "reimbursement", topK: 3 });
  assert.deepEqual(found.results.map(item => item.title).sort(), ["policy0", "policy1", "policy2"]);
});

test("an unusable vector cannot count as indexed or start another automatic request", async () => {
  await selectEmbeddingModel();
  await db.memory.create({ data: { key: "missing", value: "content", embeddingModelId: modelRef.modelId, embeddingModelProvider: modelRef.providerId } });
  await saveKnowledgeEntry({ key: "other", value: "fresh" });
  await db.memory.create({ data: { key: "valid", value: "partial" } });
  assert.equal((await staleEmbeddingSummary()).stale, 2);
  providerState.embeddingCalls.length = 0;
  providerState.embeddingFunction = text => text.includes("missing") ? [] : [0, 1];
  scheduleDocumentIndexing(); await documentIndexingSettled();
  assert.deepEqual(providerState.embeddingCalls.flat().sort(), ["missing content", "valid partial"]);
  assert.ok(documentIndexingStatus().failed);
  assert.equal((await staleEmbeddingSummary()).stale, 1);
  assert.deepEqual((await db.memory.findUniqueOrThrow({ where: { key: "valid" } })).embedding, [0, 1]);
  providerState.embeddingCalls.length = 0;
  providerState.embeddingFunction = () => [0, 1];
  scheduleDocumentIndexing(); await documentIndexingSettled();
  assert.deepEqual(providerState.embeddingCalls, [["missing content"]]);
  assert.equal(documentIndexingStatus().failed, null);
});

test("knowledge entries get their vectors in the same run, and a refusal stops it", async () => {
  await saveKnowledgeEntry({ key: "试用期政策", value: "本公司试用期统一为六周。" });
  assert.equal((await staleEmbeddingSummary()).stale, 1, "saved before any model was chosen");

  await selectEmbeddingModel();
  providerState.embeddingError = true;
  scheduleDocumentIndexing(); await documentIndexingSettled();
  assert.ok(documentIndexingStatus().failed, "a provider that refuses stops the run");
  assert.equal((await staleEmbeddingSummary()).stale, 1);

  providerState.embeddingError = false;
  scheduleDocumentIndexing(); await documentIndexingSettled();
  assert.equal(documentIndexingStatus().failed, null);
  assert.equal((await staleEmbeddingSummary()).stale, 0, "choosing the model is enough; nothing to press");

  await selectEmbeddingModel("openai/another-embedding");
  scheduleDocumentIndexing(); await documentIndexingSettled();
  assert.equal((await staleEmbeddingSummary()).stale, 0, "a model change rebuilds them too");
});

test("indexing stopped by a rejected key says so and where to fix it, and a plain outage stays general", async () => {
  const { APICallError } = await import("ai");
  await saveKnowledgeEntry({ key: "报销时限", value: "十个工作日内提交。" });
  await selectEmbeddingModel();
  providerState.embeddingFunction = () => { throw new APICallError({ message: "No auth credentials found", url: "https://openrouter.ai/api/v1/embeddings", requestBodyValues: {}, statusCode: 401, isRetryable: false }); };
  scheduleDocumentIndexing(); await documentIndexingSettled();
  const rejected = documentIndexingStatus();
  assert.equal(rejected.failed, "CONFIGURATION_ERROR");
  assert.equal(rejected.failure?.fix, "apiKeys");
  assert.match(rejected.failure?.message ?? "", /OpenRouter 拒绝了 API 密钥/);
  providerState.embeddingFunction = undefined;
  providerState.embeddingError = true;
  scheduleDocumentIndexing(); await documentIndexingSettled();
  const outage = documentIndexingStatus();
  assert.ok(outage.failed);
  assert.equal(outage.failure?.fix, undefined, "nothing in the settings fixes an outage");
  providerState.embeddingError = false;
  scheduleDocumentIndexing(); await documentIndexingSettled();
  assert.deepEqual(documentIndexingStatus(), { running: false, failed: null }, "a later success clears it");
});

test("an entry holds a place by meaning only when it is as close as the documents that made the list", async () => {
  await selectEmbeddingModel();
  // On this model's scale passages about rules sit at 0.8. An unrelated entry at 0.5 would
  // have passed a fixed bar (0.5 × 0.85 ≥ 0.3); a close one at 0.9 belongs.
  providerState.embeddingFunction = text => text.includes("午餐") ? [0.5, 0, Math.sqrt(0.75)] : text.includes("六周") ? [0.9, Math.sqrt(0.19), 0] : text.includes("规定") ? [0.8, 0.6, 0] : [1, 0, 0];
  await add("手册.txt", passages("条款", 12));
  await saveKnowledgeEntry({ key: "午餐", value: "周五吃面。" });
  scheduleDocumentIndexing(); await documentIndexingSettled();
  const unrelated = await searchKnowledge({ query: "入职多久转正", topK: 4 });
  assert.equal(unrelated.results.length, 4);
  assert.equal(unrelated.results.some(item => item.source === "entry"), false, "less close than every passage listed");

  await saveKnowledgeEntry({ key: "试用安排", value: "本公司试用期统一为六周。" });
  scheduleDocumentIndexing(); await documentIndexingSettled();
  const related = await searchKnowledge({ query: "入职多久转正", topK: 4 });
  assert.deepEqual(related.results.filter(item => item.source === "entry").map(item => item.title), ["试用安排"]);
});
