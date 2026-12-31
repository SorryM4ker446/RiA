import { NextRequest } from "next/server";
import { localAccessCookie } from "../helpers/local-access";
import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { ModelRef } from "@/lib/models/preferences-schema";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
delete process.env.RIA_TEST_PROVIDER;
delete process.env.DESKTOP_SMOKE_TEST;
const small = { providerId: "openai", modelId: "text-embedding-3-small" } as const;
const large = { ...small, modelId: "text-embedding-3-large" };
const ada = { ...small, modelId: "text-embedding-ada-002" };
const gateway = { providerId: "gateway-12345678-1234-1234-1234-123456789012", modelId: small.modelId } as const;
const baseURL = "https://offline.example/v1";
process.env.RIA_MODEL_GATEWAYS = JSON.stringify([{
  id: gateway.providerId, name: "Offline", revision: "v1", baseURL, protocol: "responses",
  embeddingModelId: gateway.modelId, apiKey: "offline-gateway",
}]);
process.env.OPENAI_BASE_URL = "https://must-not-use.example/v1";
const { GET: documents } = await import("@/app/api/documents/route");
const { POST: rebuild } = await import("@/app/api/documents/embeddings/rebuild/route");
const { pendingEmbeddingChange } = await import("@/lib/models/embedding-space");
const { db } = await import("@/db");
const { getCatalog } = await import("@/lib/models/catalog");
const { addModel, getModelPreferences, removeModel, saveModelPreferences } = await import("@/lib/models/preferences");
const { embedTextsWithModel } = await import("@/lib/ai/embedding");
const { getEmbeddingModel } = await import("@/lib/ai/client");
const { saveKnowledgeEntry } = await import("@/lib/knowledge/entries");
const { embedEntry, entryEmbeddingFields } = await import("@/lib/knowledge/entry-embedding");
const { reindexStaleEmbeddings, staleEmbeddingSummary } = await import("@/lib/knowledge/entry-reindex");
const { indexDocument } = await import("@/lib/documents/store");
const { indexDocumentEmbeddings, semanticCoverage } = await import("@/lib/documents/semantic");
const { documentIndexingSettled, documentIndexingStatus, scheduleDocumentIndexing } = await import("@/lib/documents/auto-index");
const { documentOcrSettled } = await import("@/lib/documents/ocr/runner");
const { decodeDocumentVector } = await import("@/lib/documents/vectors");
const { searchKnowledge } = await import("@/tools/definitions/search-knowledge");

type RequestBody = { model: string; input: string[]; encoding_format: string; dimensions?: number };
type RequestRecord = RequestBody & { url: string; auth: string | null; redirect?: RequestRedirect };
const official = "https://api.openai.com/v1/embeddings";
const requests: RequestRecord[] = [];
const vector = (width: number, position = 0) => Array.from({ length: width }, (_, i) => i === position ? 1 : 0);
function response(model: string, data: unknown[]) {
  return Response.json({ object: "list", model, data, usage: { prompt_tokens: 7, total_tokens: 7 } });
}
function success({ url, model, input }: RequestRecord) {
  // Distinct values in the opposite wire order exercise the SDK's raw index mapping.
  const width = url !== official ? 3 : model === large.modelId ? 3072 : 1536;
  return response(model, input.map((text, index) => ({
    object: "embedding", index, embedding: vector(width, text.includes("orchard") ? 1 : 0),
  })).reverse());
}
let reply: (request: RequestRecord) => Response | Promise<Response>;
async function select(embedding: ModelRef | null) {
  await saveModelPreferences({ ...await getModelPreferences(), embedding });
}

beforeEach(async (t: TestContext) => {
  process.env.OPENAI_API_KEY = "offline-openai";
  process.env.OPENROUTER_API_KEY = "";
  await documentIndexingSettled();
  await db.modelRequest.deleteMany();
  await db.knowledgeDocument.deleteMany();
  await db.memory.deleteMany();
  requests.length = 0;
  reply = success;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = String(input);
    if (url === "https://api.openai.com/v1/models") return Response.json({
      data: [small, large, ada, { modelId: "text-embedding-not-a-model" }, { modelId: "gpt-5.4" }]
        .map(({ modelId }) => ({ object: "model", id: modelId })),
    });
    const request = { ...JSON.parse(String(init?.body)) as RequestBody, url,
      auth: new Headers(init?.headers).get("authorization"), redirect: init?.redirect };
    requests.push(request);
    return reply(request);
  });
  const catalog = await getCatalog("openai", "embedding", true);
  assert.equal(catalog.source, "live");
  assert.deepEqual(catalog.models.map(row => row.modelId).sort(), [small, large, ada].map(ref => ref.modelId).sort());
  for (const ref of [small, large, ada, gateway]) await addModel(ref);
  await select(small);
});
after(async () => { await documentOcrSettled(); await documentIndexingSettled(); await db.$disconnect(); cleanup(); });

test("direct embeddings use the selected key, restore input order and record actual token usage without OpenRouter", async () => {
  for (const ref of [small, large, ada]) {
    await select(ref);
    const result = await embedTextsWithModel(["  orchard\n  gate ", "harbor"]);
    assert.deepEqual(result.modelRef, ref);
    const width = ref === large ? 3072 : 1536;
    assert.deepEqual(result.embeddings, [vector(width, 1), vector(width)]);
    assert.deepEqual(requests.at(-1), { model: ref.modelId, input: ["orchard gate", "harbor"], encoding_format: "float",
      url: official, auth: "Bearer offline-openai", redirect: "error" });
  }
  assert.equal(requests.length, 3);
  const usage = await db.modelRequest.findMany({ where: { mode: "embedding" }, orderBy: { modelId: "asc" },
    select: { modelProvider: true, modelId: true, source: true, status: true, inputTokens: true } });
  assert.deepEqual(usage, [large, small, ada].map(ref => ({
    modelProvider: "openai", modelId: ref.modelId, source: "embedding", status: "success", inputTokens: 7,
  })));
});

test("an explicit SDK dimension override is honored only at the requested width", async () => {
  const params = { values: ["reduced"], providerOptions: { openai: { dimensions: 256 } } };
  reply = request => response(request.model, [{ index: 0, embedding: vector(256) }]);
  const model = getEmbeddingModel(small);
  assert.deepEqual((await model.doEmbed(params)).embeddings, [vector(256)]);
  assert.equal(requests[0].dimensions, 256);
  reply = success;
  await assert.rejects(async () => model.doEmbed(params), /Invalid embedding batch/);
  assert.equal(requests.length, 2);
});

test("ambiguous rows and incompatible widths cannot publish a direct embedding batch", async () => {
  const row = { object: "embedding", index: 0, embedding: vector(1536) };
  for (const invalid of [
    [row], [row, row], [row, { ...row, index: 2 }], [row, { ...row, index: -1 }], [row, { ...row, index: 0.5 }],
    [row, { embedding: row.embedding }], [row, { ...row, index: 1, embedding: vector(3072) }],
    [row, { ...row, index: 1, embedding: vector(1536, -1) }],
    [row, { ...row, index: 1, embedding: [1e100, ...vector(1535)] }],
    [row, { ...row, index: 1 }].map(item => ({ ...item, embedding: vector(512) })),
  ]) {
    reply = () => response(small.modelId, invalid);
    const result = await embedTextsWithModel(["first", "second"]);
    assert.equal(result.modelRef, null);
    assert.deepEqual(result.embeddings, [null, null]);
    assert.ok(result.error);
  }
  assert.equal(requests.length, 10);
  assert.equal(await db.modelRequest.count({ where: { mode: "embedding", status: "error" } }), requests.length);
});

async function document() {
  const pages = [{ pageNumber: 1, text: "harbor rules" }, { pageNumber: 2, text: "orchard rules" }];
  return (await indexDocument({ filename: "guide.pdf", format: "pdf", collection: null, byteSize: 1024, pages })).document;
}
async function index() {
  scheduleDocumentIndexing();
  await documentIndexingSettled();
  assert.equal(documentIndexingStatus().failed, null);
}

test("an identically named gateway starts with keyword-only evidence, then rebuilds both indexes in its own space", async () => {
  const doc = await document();
  await db.memory.createMany({ data: [{ key: "east", value: "orchard hours" }, { key: "west", value: "harbor hours" }] });
  for (const ref of [small, gateway]) {
    await select(ref);
    requests.length = 0;
    assert.equal((await staleEmbeddingSummary()).stale, 2);
    const before = await semanticCoverage([doc.id]);
    assert.equal(before.counts.size, 0);
    if (ref === gateway) assert.equal(before.details.get(doc.id)?.differentModel, 2);
    assert.equal((await searchKnowledge({ query: "dock", topK: 4 })).results.length, 0);
    assert.equal(requests.length, 0);
    await index();
    assert.equal(requests.length, 2);
    assert.equal((await semanticCoverage([doc.id])).counts.get(doc.id), 2);
    assert.equal((await staleEmbeddingSummary()).stale, 0);
    const width = ref === gateway ? 3 : 1536;
    const chunks = await db.documentChunk.findMany({ where: { documentId: doc.id } });
    assert.equal(chunks.length, 2);
    for (const row of chunks) {
      assert.equal(row.embeddingModelProvider, ref.providerId);
      assert.equal(row.embeddingModelId, ref.modelId);
      assert.deepEqual(Array.from(decodeDocumentVector(row.vector)!), vector(width, row.text.includes("orchard") ? 1 : 0));
    }
    for (const entry of await db.memory.findMany()) {
      assert.equal(entry.embeddingModelProvider, ref.providerId);
      assert.equal(entry.embeddingModelId, ref.modelId);
      assert.deepEqual(entry.embedding, vector(width, entry.key === "east" ? 1 : 0));
    }
    const found = await searchKnowledge({ query: "dock", topK: 4 });
    assert.equal(found.diagnostics.compatibleVectors, 2);
    assert.equal(found.diagnostics.semanticCandidates, 1);
    assert.deepEqual(found.results.filter(row => row.source === "entry").map(row => row.title), ["west"]);
    assert.equal(found.results.find(row => row.source === "document")?.reference?.snippet, "harbor rules");
    await index();
    assert.equal(requests.length, 3, "one shared query, no second rebuild");
    for (const req of requests) {
      assert.equal(req.url, ref === gateway ? baseURL + "/embeddings" : official);
      assert.equal(req.auth, ref === gateway ? "Bearer offline-gateway" : "Bearer offline-openai");
    }
  }
});

const plan = () => documents(new NextRequest("http://localhost/api/documents", {
  headers: { cookie: localAccessCookie() },
})).then(response => response.json());
const confirmRebuild = (change: ModelRef & { dimensions: number; revision: string }) =>
  rebuild(new NextRequest("http://localhost/api/documents/embeddings/rebuild", {
    method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
    body: JSON.stringify({ providerId: change.providerId, modelId: change.modelId, dimensions: change.dimensions, revision: change.revision }),
  }));
const widthReply = (width: number) => (request: RequestRecord) =>
  response(request.model, request.input.map((_, index) => ({ index, embedding: vector(width) })));

test("a gateway returning a new width cannot score old entries or report document search as ready", async () => {
  await select(gateway);
  await document();
  await saveKnowledgeEntry({ key: "west", value: "harbor hours" });
  await index();
  requests.length = 0;
  reply = request => response(request.model, [{ index: 0, embedding: vector(4) }]);
  const found = await searchKnowledge({ query: "dock", topK: 4 });
  assert.deepEqual(found.results, []);
  assert.equal(found.diagnostics.invalidVectors, 2);
  assert.equal(found.diagnostics.compatibleVectors, 0);
  assert.equal(found.diagnostics.semantic, "failed");
  assert.match(found.note ?? "", /keyword matching only/);
  assert.equal(requests.length, 1);
  const { embeddingChange: change, data } = await plan();
  assert.deepEqual(change, { ...gateway, dimensions: 4, revision: change.revision, providerName: "Offline", documents: 1, entries: 1 });
  assert.equal(data[0].semantic.indexed, 0);
  assert.equal(data[0].semantic.dimensionMismatch, 2);
  await index();
  assert.equal(requests.length, 1, "detection alone may not submit a paid rebuild");
  assert.equal(await db.documentChunk.count({ where: { vector: { not: null } } }), 2);
  await select(small);
  assert.equal((await confirmRebuild(change)).status, 409);
  await select(gateway);
  const reselected = (await plan()).embeddingChange;
  assert.notEqual(reselected.revision, change.revision);
  assert.equal((await confirmRebuild(change)).status, 409);
  assert.equal((await confirmRebuild({ ...reselected, dimensions: 3 })).status, 409);
  assert.equal(await db.documentChunk.count({ where: { vector: { not: null } } }), 2);
  reply = widthReply(4);
  const before = (await db.knowledgeDocument.findFirstOrThrow()).vectorRevision;
  const result = await confirmRebuild((await plan()).embeddingChange);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { scheduled: true });
  await documentIndexingSettled();
  assert.equal(documentIndexingStatus().failed, null);
  assert.equal((await confirmRebuild(change)).status, 409);
  assert.equal(requests.length, 3);
  assert.equal((await db.knowledgeDocument.findFirstOrThrow()).vectorRevision, before + 2);
  const rebuilt = await plan();
  assert.equal(rebuilt.embeddingChange, undefined);
  assert.equal(rebuilt.data[0].semantic.indexed, 2);
  assert.deepEqual((await db.memory.findFirstOrThrow()).embedding, vector(4));
  const resumed = await searchKnowledge({ query: "dock", topK: 4 });
  assert.equal(resumed.diagnostics.compatibleVectors, 2);
  assert.equal(resumed.diagnostics.semantic, "ready");
});

test("a locked gateway hides the rebuild action and preserves the pending review until its key returns", async () => {
  await select(gateway);
  await document();
  await saveKnowledgeEntry({ key: "west", value: "harbor hours" });
  await index();
  reply = widthReply(4);
  await embedTextsWithModel(["measure"]);
  const { embeddingChange: change } = await plan();
  assert.equal(change.documents, 1);
  assert.equal(change.entries, 1);
  const configured = process.env.RIA_MODEL_GATEWAYS!;
  const [connection] = JSON.parse(configured);
  delete connection.apiKey;
  requests.length = 0;
  try {
    process.env.RIA_MODEL_GATEWAYS = JSON.stringify([connection]);
    const locked = await plan();
    assert.equal(locked.data[0].semantic.modelRef, null);
    assert.equal(locked.embeddingChange, undefined);
    assert.equal((await confirmRebuild(change)).status, 409);
    assert.equal(await db.documentChunk.count({ where: { vector: { not: null } } }), 2);
    assert.deepEqual((await db.memory.findFirstOrThrow()).embedding, vector(3));
  } finally { process.env.RIA_MODEL_GATEWAYS = configured; }
  const restored = await plan();
  assert.deepEqual(restored.embeddingChange, change);
  assert.equal(requests.length, 0);
  assert.equal((await confirmRebuild(restored.embeddingChange)).status, 200);
  await documentIndexingSettled();
  assert.equal(documentIndexingStatus().failed, null);
  assert.equal(requests.length, 2);
  assert.deepEqual((await db.memory.findFirstOrThrow()).embedding, vector(4));
  assert.equal((await plan()).embeddingChange, undefined);
});

test("failed calls and late old dimensions cannot supersede the current entry-only rebuild", async () => {
  await select(gateway);
  await saveKnowledgeEntry({ key: "first", value: "harbor" });
  reply = () => Response.json({ error: { message: "busy" } }, { status: 503 });
  await searchKnowledge({ query: "dock", topK: 4 });
  assert.equal(await pendingEmbeddingChange(), undefined);
  let start!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const finish = new Promise<void>(resolve => { release = resolve; });
  reply = async request => { start(); await finish; return success(request); };
  const delayed = saveKnowledgeEntry({ key: "delayed", value: "old shape" });
  await started;
  reply = widthReply(4);
  try { await saveKnowledgeEntry({ key: "second", value: "new shape" }); }
  finally { release(); }
  assert.equal((await delayed).embedding, null);
  const { embeddingChange: change } = await plan();
  assert.equal(change.documents, 0);
  assert.equal(change.entries, 1);
  assert.equal(change.dimensions, 4);
  const keep = await db.memory.findUniqueOrThrow({ where: { key: "second" } });
  reply = widthReply(5);
  await searchKnowledge({ query: "dock", topK: 4 });
  const newer = (await plan()).embeddingChange;
  assert.notEqual(newer.revision, change.revision);
  assert.equal((await confirmRebuild(change)).status, 409);
  reply = widthReply(4);
  await searchKnowledge({ query: "dock", topK: 4 });
  const current = (await plan()).embeddingChange;
  assert.notEqual(current.revision, change.revision);
  assert.equal((await confirmRebuild(change)).status, 409);
  assert.equal((await confirmRebuild(current)).status, 200);
  await documentIndexingSettled();
  assert.deepEqual((await db.memory.findMany()).map(row => row.embedding), [vector(4), vector(4), vector(4)]);
  assert.equal((await db.memory.findUniqueOrThrow({ where: { key: "second" } })).updatedAt.getTime(), keep.updatedAt.getTime());
  assert.equal((await plan()).embeddingChange, undefined);
});

test("an in-flight embedding cannot replace results after reselecting the same provider and width", async () => {
  await select(gateway);
  assert.deepEqual((await embedTextsWithModel(["old"])).embeddings, [vector(3)]);
  reply = async request => {
    await select(small);
    await select(gateway);
    return success(request);
  };
  const old = await embedTextsWithModel(["obsolete"]);
  assert.equal(old.modelRef, null);
  assert.deepEqual(old.embeddings, [null]);
  assert.equal(requests.length, 2);
  assert.equal(await db.modelRequest.count({ where: { mode: "embedding", status: "success" } }), 2);
});

async function reselectGateway() {
  await select(small);
  await select(gateway);
}

test("reselecting a model before its first measurement invalidates both queued and submitted requests", async () => {
  await removeModel(gateway);
  await addModel(gateway);
  await select(gateway);
  const queued = await embedTextsWithModel(["queued"], undefined, gateway, reselectGateway);
  assert.equal(queued.modelRef, null);
  assert.equal(requests.length, 0);
  reply = async request => { await reselectGateway(); return success(request); };
  const old = await saveKnowledgeEntry({ key: "early", value: "old shape" });
  assert.equal(old.embedding, null);
  assert.equal(requests.length, 1);
  const current = (await getModelPreferences()).library.find(item => item.providerId === gateway.providerId);
  assert.ok(!current?.embeddingSpace?.dimensions);
  reply = widthReply(4);
  assert.deepEqual((await embedTextsWithModel(["current"])).embeddings, [vector(4)]);
  assert.equal(await pendingEmbeddingChange(), undefined);
});

test("concurrent first measurements in an older library must agree on the width", async () => {
  await select(gateway);
  for (const lateWidth of [3, 4]) {
    const settings = await getModelPreferences();
    const item = settings.library.find(row => row.providerId === gateway.providerId)!;
    delete item.embeddingSpace;
    await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
    reply = async request => {
      reply = widthReply(3);
      await saveKnowledgeEntry({ key: "first", value: "current" });
      return widthReply(lateWidth)(request);
    };
    const delayed = await saveKnowledgeEntry({ key: "later-" + lateWidth, value: "delayed" });
    assert.deepEqual(delayed.embedding, lateWidth === 3 ? vector(3) : null);
    assert.equal((await getModelPreferences()).library.find(row => row.providerId === gateway.providerId)?.embeddingSpace?.dimensions, 3);
    assert.equal(await pendingEmbeddingChange(), undefined);
  }
  assert.equal(requests.length, 4);
});

test("an entry save checks the selection again when publishing an already prepared vector", async () => {
  await select(gateway);
  const prepared = await embedEntry("harbor", "hours");
  assert.ok(prepared.embedding);
  await reselectGateway();
  const fields = await db.$transaction(tx => entryEmbeddingFields(tx, null, "hours", prepared));
  assert.equal(fields.embeddingModelProvider, null);
  assert.equal(fields.embeddingModelId, null);
});

test("reselecting a model during a stale-entry scan retires that batch before submission", async t => {
  await select(gateway);
  await db.memory.create({ data: { key: "older", value: "text", embedding: vector(1536),
    embeddingModelProvider: small.providerId, embeddingModelId: small.modelId } });
  const read = db.memory.findMany;
  t.after(() => { db.memory.findMany = read; });
  db.memory.findMany = (async (args: Parameters<typeof read>[0]) => {
    const rows = await read(args);
    await reselectGateway();
    return rows;
  }) as typeof read;
  const result = await reindexStaleEmbeddings();
  assert.equal(requests.length, 0);
  assert.equal(result.error, undefined);
  assert.equal(result.remaining, 1);
  assert.equal((await db.memory.findFirstOrThrow()).embeddingModelProvider, small.providerId);
});

test("reselecting a model while loading a document retires the old batch before submission", async t => {
  await select(gateway);
  const doc = await document();
  const read = db.documentChunk.findMany;
  t.after(() => { db.documentChunk.findMany = read; });
  db.documentChunk.findMany = (async (args: Parameters<typeof read>[0]) => {
    const rows = await read(args);
    if (args?.select?.ordinal) await reselectGateway();
    return rows;
  }) as typeof read;
  await assert.rejects(indexDocumentEmbeddings(doc.id, doc.contentHash, gateway), { code: "CONFLICT" });
  assert.equal(requests.length, 0);
  assert.equal(await db.documentChunk.count({ where: { vector: { not: null } } }), 0);
});

test("reselecting the same model while ranking a shared query discards both sets of semantic hits", async t => {
  await select(gateway);
  await document();
  await saveKnowledgeEntry({ key: "harbor", value: "rules" });
  await index();
  requests.length = 0;
  const read = db.memory.findMany;
  t.after(() => { db.memory.findMany = read; });
  db.memory.findMany = (async (args: Parameters<typeof read>[0]) => {
    const rows = await read(args);
    if (!args?.select) await reselectGateway();
    return rows;
  }) as typeof read;
  const found = await searchKnowledge({ query: "dock", topK: 4 });
  assert.deepEqual(found.results, []);
  assert.equal(requests.length, 1);
});

test("a query cannot outlive its selection while checking stored vectors", async t => {
  await select(gateway);
  await saveKnowledgeEntry({ key: "harbor", value: "rules" });
  requests.length = 0;
  const readEntries = db.memory.findMany;
  const readDocuments = db.knowledgeDocument.findMany;
  let entryProbe = true, documentProbe = true;
  t.after(() => { db.memory.findMany = readEntries; db.knowledgeDocument.findMany = readDocuments; });
  db.memory.findMany = (async (args: Parameters<typeof readEntries>[0]) => {
    const rows = await readEntries(args);
    if (args?.select?.embedding && entryProbe) { entryProbe = false; await reselectGateway(); }
    return rows;
  }) as typeof readEntries;
  assert.deepEqual((await searchKnowledge({ query: "dock", topK: 4 })).results, []);
  assert.equal(requests.length, 0);
  await db.memory.deleteMany();
  await document();
  await index();
  requests.length = 0;
  db.knowledgeDocument.findMany = (async (args: Parameters<typeof readDocuments>[0]) => {
    const rows = await readDocuments(args);
    if (args?.select?.vectorRevision && documentProbe) { documentProbe = false; await reselectGateway(); }
    return rows;
  }) as typeof readDocuments;
  assert.deepEqual((await searchKnowledge({ query: "dock", topK: 4 })).results, []);
  assert.equal(requests.length, 0);
});

for (const source of ["document", "entry"]) for (const refused of [false, true]) {
  test(`a superseded ${source} ${refused ? "refusal" : "result"} does not block a queued pass for the same model`, async () => {
    await select(gateway);
    await embedTextsWithModel(["measure"]);
    if (source === "document") await document();
    else await db.memory.create({ data: { key: "local", value: "text", embedding: vector(1536),
      embeddingModelProvider: small.providerId, embeddingModelId: small.modelId } });
    requests.length = 0;
    let preserved: string | null | undefined;
    reply = async request => {
      if (requests.length === 1) {
        await reselectGateway();
        scheduleDocumentIndexing();
        return refused ? Response.json({ error: { message: "busy" } }, { status: 503 }) : success(request);
      }
      preserved = (await db.memory.findFirst())?.embeddingModelProvider;
      return widthReply(4)(request);
    };
    await index();
    assert.equal(requests.length, 2);
    assert.equal(await db.modelRequest.count({ where: { mode: "embedding", status: "error" } }), refused ? 1 : 0);
    if (source === "document") {
      const chunks = await db.documentChunk.findMany();
      assert.deepEqual(chunks.map(row => row.vector?.byteLength), [16, 16]);
    } else {
      assert.equal(preserved, small.providerId);
      assert.deepEqual((await db.memory.findFirstOrThrow()).embedding, vector(4));
    }
  });
}

test("a changed provider between SDK batches stops submission and discards the partial result", async () => {
  await select(gateway);
  reply = async request => { await select(small); return success(request); };
  const values = Array.from({ length: 2049 }, (_, i) => "item " + i);
  const result = await embedTextsWithModel(values);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].input.length, 2048);
  assert.equal(result.modelRef, null);
  assert.deepEqual(result.embeddings, values.map(() => null));
});

test("a queued write does not send text to a deselected model or substitute another provider", async () => {
  const entry = await saveKnowledgeEntry({ key: "draft", value: "private" }, { beforeSubmit: () => select(gateway) });
  assert.equal(requests.length, 0);
  assert.equal(entry.embedding, null);
  assert.equal(entry.embeddingModelProvider, null);
  await select(small);
  process.env.OPENAI_API_KEY = "";
  process.env.OPENROUTER_API_KEY = "offline-other";
  assert.equal((await embedTextsWithModel(["still private"])).modelRef, null);
  assert.equal(requests.length, 0);
});

test("late writes, document batches and queries cannot publish evidence from a previous selection", async () => {
  const doc = await document();
  reply = async request => { await select(gateway); return success(request); };
  const saved = await saveKnowledgeEntry({ key: "dock", value: "private" });
  assert.equal(saved.embeddingModelProvider, null);
  assert.equal(saved.embedding, null);
  await select(small);
  await assert.rejects(indexDocumentEmbeddings(doc.id, doc.contentHash, small), { code: "CONFLICT" });
  assert.equal(await db.documentChunk.count({ where: { vector: { not: null } } }), 0);
  await select(small);
  const rebuilt = await reindexStaleEmbeddings();
  assert.equal(rebuilt.reindexed, 0);
  assert.equal(rebuilt.remaining, 1);
  assert.equal(requests.length, 3);
  await select(small);
  reply = success;
  await index();
  requests.length = 0;
  reply = async request => { await select(gateway); return success(request); };
  const found = await searchKnowledge({ query: "dock", topK: 4 });
  assert.deepEqual(found.results.map(row => row.title), ["dock"]);
  assert.equal(requests.length, 1);
});

test("a provider switch during a stale-entry scan cannot redirect that batch to a new host", async t => {
  await db.memory.create({ data: { key: "sensitive", value: "private" } });
  const read = db.memory.findMany;
  t.after(() => { db.memory.findMany = read; });
  db.memory.findMany = (async (args: Parameters<typeof read>[0]) => {
    const rows = await read(args);
    await select(gateway);
    return rows;
  }) as typeof read;
  assert.equal((await reindexStaleEmbeddings()).reindexed, 0);
  assert.equal(requests.length, 0);
});

test("OpenRouter uses indexed vectors in input order, including on the billed error path", async t => {
  process.env.OPENROUTER_API_KEY = "offline-router";
  const ref = { providerId: "openrouter", modelId: "studio/embedding" } as const;
  let order: (number | undefined)[] = [1, 0];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (String(input).endsWith("/embeddings/models")) {
      return Response.json({ data: [{ id: ref.modelId, architecture: { output_modalities: ["embeddings"] } }] });
    }
    assert.equal(String(input), "https://openrouter.ai/api/v1/embeddings");
    assert.deepEqual(JSON.parse(init.body).input, ["orchard", "harbor"]);
    return Response.json({ object: "list", model: ref.modelId, usage: { prompt_tokens: 8, total_tokens: 8, cost: 0.003 },
      data: order.map((index, i) => ({ object: "embedding", index, embedding: vector(3, index ?? i) })) });
  });
  await getCatalog("openrouter", "embedding", true);
  await addModel(ref);
  await select(ref);
  const batch = () => embedTextsWithModel(["orchard", "harbor"]);
  const expected = [vector(3), vector(3, 1)];
  assert.deepEqual((await batch()).embeddings, expected);
  order = [undefined, undefined];
  assert.deepEqual((await batch()).embeddings, expected);
  for (order of [[1, 1], [0, 2], [0, undefined], [0]]) {
    const invalid = await batch();
    assert.ok(invalid.error);
    assert.deepEqual(invalid.embeddings, [null, null]);
  }
  assert.equal(await db.modelRequest.count({ where: { status: "error", modelProvider: ref.providerId,
    mode: "embedding", inputTokens: 8, costUsd: 0.003, costSource: "provider" } }), 4);
});
