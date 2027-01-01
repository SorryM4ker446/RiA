import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import { createTestDatabase } from "../helpers/database";
import { seedTestModelPreferences, CHAT_MODEL_REF } from "../helpers/model-library";
import { modelRefKey } from "@/lib/models/preferences-schema";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { startRun } = await import("@/lib/agent/runs");
const { executeRegisteredTool, getToolDescriptor } = await import("@/tools/catalog");
const { runInTurn } = await import("@/lib/agent/turn-context");
const { acquireSlot, activeAttemptIds, setSlotCapacity, slotUsage } = await import("@/lib/models/call-slots");
const { withUsageStage } = await import("@/lib/models/call-context");
const { indexDocument, deleteDocument } = await import("@/lib/documents/store");
const { documentEmbeddingText } = await import("@/lib/documents/lexical");
const { hashDocumentContent } = await import("@/lib/documents/chunks");
const { encodeDocumentVector } = await import("@/lib/documents/vectors");
const embeddingRef = { providerId: "openrouter", modelId: "openai/text-embedding-3-small" } as const;

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "info", () => {});
  process.env.OPENROUTER_API_KEY = "offline-provider-key";
  const prefs = await seedTestModelPreferences(db);
  prefs.embedding = embeddingRef;
  prefs.library = [...prefs.library, { ...prefs.library[0], ...embeddingRef, modes: ["embedding"], supportsTools: false, supportsImageInput: false }];
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
  setSlotCapacity(async () => 1);
});
after(async () => { await db.$disconnect(); cleanup(); });

// Only a query with a comparable vector needs a provider slot. Seed the
// index locally so setup never consumes a request or writes a memory.
async function seedIndexedDocument(t: TestContext) {
  const text = "An entry for reference";
  const { document } = await indexDocument({ filename: "reference.txt", format: "txt", byteSize: Buffer.byteLength(text), pages: [{ pageNumber: null, text }] });
  t.after(async () => { await deleteDocument(document.id); });
  const chunk = await db.documentChunk.findFirstOrThrow({ where: { documentId: document.id } });
  await db.documentChunk.update({ where: { id: chunk.id }, data: {
    embeddingModelProvider: embeddingRef.providerId, embeddingModelId: embeddingRef.modelId, vector: encodeDocumentVector([1, 2]),
    embeddingContextHash: hashDocumentContent(documentEmbeddingText(chunk, document)),
  } });
}

for (const [label, name, input] of [
  ["search plan", "webSearch", { query: "Check the news" }],
  ["search", "webSearch", { query: "Check the news", maxResults: 1 }],
  ["picture", "generateImage", { operation: "create", prompt: "A small house" }],
  ["knowledge query", "searchKnowledge", { query: "An entry" }],
  ["knowledge write", "saveKnowledgeEntry", { key: "Reference", value: "A value", binding: { replaces: null } }],
] as const) {
  test(`an admitted ${label} checks the reserved step again after waiting for a provider slot`, async t => {
    if (name === "searchKnowledge") await seedIndexedDocument(t);
    const { id: chatId } = await db.chat.create({ data: { title: label, approvalRule: "full" } });
    const { id: runId } = await startRun({ chatId, goal: label, budget: { maxSteps: 1, maxCostUsd: 1 } });
    let sent = 0;
    t.mock.method(globalThis, "fetch", async () => {
      sent++;
      return Response.json({ error: { message: "No request expected" } }, { status: 400 });
    });
    const release = await acquireSlot({ priority: "foreground" });
    t.after(release);
    let queued!: () => void;
    const waiting = new Promise<void>(resolve => { queued = resolve; });
    const work = runInTurn({ ended: false, notify(notice) {
      if (notice.state === "queued") queued();
    } }, () => executeRegisteredTool(getToolDescriptor(name)!, input, {
      chatId, runId, trigger: "auto", modelRef: CHAT_MODEL_REF, automaticApproval: "allow",
    }));
    await Promise.race([waiting, work.then(() => assert.fail("the tool ended before reaching admission"))]);
    assert.equal(await db.agentStep.count({ where: { runId, state: "running" } }), 1);
    await db.agentRun.update({ where: { id: runId }, data: { spentCostUsd: 1 } });
    release();
    const result = await work.catch(error => ({ error }));
    assert.equal(sent, 0);
    assert.ok("output" in result);
    assert.equal(result.output.skipped, "budget");
    const steps = await db.agentStep.findMany({ where: { runId } });
    assert.deepEqual(steps.map(step => [step.state, step.errorCode]), [["skipped", "cost-budget"]]);
    assert.equal(await db.memory.count(), 0);
    assert.equal(await db.modelRequest.count({ where: { status: "pending" } }), 0);
    assert.equal(activeAttemptIds().size, 0);
    assert.deepEqual(slotUsage(), { waiting: 0, inUse: 0 });
  });
}

test("automatic web searches apply spending limits to the planner and the actual lookup", async t => {
  const { getModelPreferences } = await import("@/lib/models/preferences");
  const prefs = await getModelPreferences();
  prefs.callLimits.backgroundDailyEstimatedUsd = 0;
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
  await db.modelRequest.deleteMany({});
  let sent = 0;
  t.mock.method(globalThis, "fetch", async () => {
    sent++;
    return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
  });
  for (const input of [{ query: "Check the news" }, { query: "Read the news", maxResults: 1 }]) {
    const run = await startRun({ chatId: null, goal: "Automatic search" });
    await assert.rejects(executeRegisteredTool(getToolDescriptor("webSearch")!, input,
      { runId: run.id, trigger: "auto", modelRef: CHAT_MODEL_REF, scheduled: true }),
    { code: "BACKGROUND_LIMIT" });
    const step = await db.agentStep.findFirstOrThrow({ where: { runId: run.id } });
    assert.equal(step.state, "failed");
    assert.equal(step.errorCode, "BACKGROUND_LIMIT");
  }
  assert.equal(sent, 0);
  assert.equal(await db.modelRequest.count(), 0);
  assert.deepEqual(slotUsage(), { waiting: 0, inUse: 0 });
});

for (const ref of [CHAT_MODEL_REF, { providerId: "deepseek", modelId: "deepseek-v4-pro" }] as const) {
  test(`automatic ${ref.providerId} search accounts for the prompt and tools before submission`, async t => {
    const { getModelPreferences } = await import("@/lib/models/preferences");
    const { estimatedCallCost } = await import("@/lib/models/call-controls");
    process.env.DEEPSEEK_API_KEY = "offline-provider-key";
    const prefs = await getModelPreferences();
    if (ref.providerId === "deepseek") prefs.library = [...prefs.library, { ...prefs.library[0], ...ref, modes: ["chat"] }];
    const input = { query: "Check the news", maxResults: 2 };
    const rate = { inputPerMillion: 1, outputPerMillion: 10, perRequest: null };
    prefs.rates[modelRefKey(ref)] = rate;
    // The bare query fits, but the actual provider prompt and search tool do not.
    prefs.callLimits.backgroundMaxEstimatedUsd = estimatedCallCost(input.query, 2048, rate);
    await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
    await db.modelRequest.deleteMany({});
    const transport = t.mock.method(globalThis, "fetch", async () => Response.json({ output: [], choices: [{ message: { content: "" } }] }));
    const { id: runId } = await startRun({ chatId: null, goal: "Automatic search" });
    await assert.rejects(executeRegisteredTool(getToolDescriptor("webSearch")!, input,
      { runId, trigger: "auto", modelRef: ref, scheduled: true }), { code: "BACKGROUND_LIMIT" });
    assert.equal(transport.mock.callCount(), 0);
    assert.equal(await db.modelRequest.count(), 0);
    assert.equal(activeAttemptIds().size, 0);
    assert.deepEqual(slotUsage(), { waiting: 0, inUse: 0 });
  });
}

test("one reserved final step can both plan and perform a search", async t => {
  const { id: runId } = await startRun({ chatId: null, goal: "Search", budget: { maxSteps: 1 } });
  let plans = 0, searches = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.tools) {
      searches++;
      return Response.json({ choices: [{ message: { content: "Done", annotations: [] } }], usage: { server_tool_use: { web_search_requests: 1 } } });
    }
    plans++;
    return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: '{"maxResults":2}' }, finish_reason: "stop" }] });
  });
  const result = await executeRegisteredTool(getToolDescriptor("webSearch")!, { query: "Check the news" },
    { runId, trigger: "auto", modelRef: CHAT_MODEL_REF });
  assert.equal(result.output.skipped, undefined);
  assert.deepEqual([plans, searches], [1, 1]);
  assert.equal(await db.agentStep.count({ where: { runId, state: "done" } }), 1);
});

test("a scheduled chat limits nested embeddings without changing their usage source or the next chat", async t => {
  await seedIndexedDocument(t);
  const { runUnattendedTurn } = await import("@/lib/chat/unattended");
  const { compactionsSettled } = await import("@/lib/chat/compaction");
  t.after(compactionsSettled);
  const { getModelPreferences } = await import("@/lib/models/preferences");
  const prefs = await getModelPreferences();
  const embedding = prefs.embedding!;
  prefs.rates[modelRefKey(CHAT_MODEL_REF)] = { inputPerMillion: 0, outputPerMillion: 0, perRequest: null };
  prefs.rates[modelRefKey(embedding)] = { inputPerMillion: 2, outputPerMillion: null, perRequest: null };
  prefs.callLimits.backgroundMaxEstimatedUsd = 0;
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
  let sent = 0, chatRequests = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.model === embedding.modelId) {
      sent++;
      return Response.json({ object: "list", model: embedding.modelId,
        data: [{ object: "embedding", index: 0, embedding: [1, 2] }], usage: { prompt_tokens: 5, total_tokens: 5 } });
    }
    const first = body.messages.at(-1)?.role !== "tool";
    chatRequests++;
    const delta = first ? { role: "assistant", tool_calls: [{ index: 0, id: "lookup", type: "function",
      function: { name: "searchKnowledge", arguments: JSON.stringify({ query: "Reference" }) } }] }
      : { role: "assistant", content: "Finished the search." };
    const chunk = { id: "turn-" + chatRequests, model: CHAT_MODEL_REF.modelId, created: 1,
      choices: [{ index: 0, delta, finish_reason: first ? "tool_calls" : "stop" }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  for (const callSource of ["scheduled", "chat"] as const) {
    const { id: chatId } = await db.chat.create({ data: { title: "Read a reference" } });
    const result = await runUnattendedTurn({ chatId, text: "Search my knowledge for Reference", callSource, signal: new AbortController().signal });
    assert.equal(result.status, "succeeded");
    const step = await db.agentStep.findFirstOrThrow({ where: { run: { chatId }, toolName: "searchKnowledge" } });
    assert.equal(step.state, "done");
    const requests = await db.modelRequest.findMany({ where: { usageId: step.runId } });
    assert.equal(requests.filter(row => row.source === callSource).length, 2);
    assert.equal(requests.filter(row => row.source === "embedding").length, callSource === "scheduled" ? 0 : 1);
    assert.equal(sent, callSource === "scheduled" ? 0 : 1);
  }
  assert.equal(chatRequests, 4);
});

test("automatic knowledge writes and queries keep keyword access when embedding costs exceed the turn allowance", async t => {
  const { getModelPreferences } = await import("@/lib/models/preferences");
  const prefs = await getModelPreferences();
  const ref = prefs.embedding!;
  prefs.rates[modelRefKey(ref)] = { inputPerMillion: 2, outputPerMillion: null, perRequest: null };
  prefs.callLimits.backgroundDailyEstimatedUsd = 0;
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
  const transport = t.mock.method(globalThis, "fetch", async () => Response.json({
    object: "list", model: ref.modelId, data: [{ object: "embedding", index: 0, embedding: [1, 2] }],
    usage: { prompt_tokens: 5, total_tokens: 5 },
  }));
  async function writeAndSearch(key: string, scheduled: boolean) {
    const { id: chatId } = await db.chat.create({ data: { title: key, approvalRule: "full" } });
    const { id: runId } = await startRun({ chatId, goal: key });
    const options = { chatId, runId, automaticApproval: "allow", trigger: "auto", modelRef: CHAT_MODEL_REF } as const;
    await withUsageStage({ id: runId, chatId, scheduled }, async () => {
      await executeRegisteredTool(getToolDescriptor("saveKnowledgeEntry")!, { key, value: "Saved reference", binding: { replaces: null } }, options);
      const { output } = await executeRegisteredTool(getToolDescriptor("searchKnowledge")!, { query: key }, options);
      assert.ok(output.results.some(entry => entry.title === key));
    });
    const entry = await db.memory.findUniqueOrThrow({ where: { key } });
    const requests = await db.modelRequest.findMany({ where: { usageId: runId } });
    return { entry, requests };
  }
  const blocked = await writeAndSearch("restricted", true);
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(blocked.entry.embedding, null);
  assert.equal(blocked.requests.length, 0);
  const manual = await writeAndSearch("interactive", false);
  assert.equal(transport.mock.callCount(), 2);
  assert.deepEqual(manual.entry.embedding, [1, 2]);
  assert.equal(manual.requests.length, 2);
  assert.equal(await db.modelCallDay.count({ where: { estimatedUsd: { gt: 0 } } }), 0);
  prefs.callLimits.backgroundDailyEstimatedUsd = 1;
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
  const admitted = await writeAndSearch("admitted", true);
  assert.equal(transport.mock.callCount(), 4);
  assert.deepEqual(admitted.entry.embedding, [1, 2]);
  assert.equal(admitted.requests.length, 2);
  for (const row of [...manual.requests, ...admitted.requests]) {
    assert.deepEqual([row.source, row.mode, row.status, row.costSource, row.costUsd], ["embedding", "embedding", "success", "configured", 0.00001]);
  }
  const reserved = await db.modelCallDay.aggregate({ _sum: { estimatedUsd: true } });
  assert.ok(reserved._sum.estimatedUsd! > 0);
  assert.equal(reserved._sum.estimatedUsd, admitted.requests.reduce((sum, row) => sum + row.estimatedUsd!, 0));
  assert.equal(activeAttemptIds().size, 0);
  assert.deepEqual(slotUsage(), { waiting: 0, inUse: 0 });
});

test("a local authorization lookup failure cannot switch a paid image request to the fallback", async t => {
  const { getModelPreferences } = await import("@/lib/models/preferences");
  const { generateStoredImage } = await import("@/lib/media/generation");
  const prefs = await getModelPreferences();
  prefs.image.fallback = { providerId: "openrouter", modelId: "google/gemini-3.1-flash-image-preview" };
  assert.ok(prefs.library.some(item => item.modelId === prefs.image.fallback?.modelId && item.modes.includes("image")));
  assert.notEqual(prefs.image.model?.modelId, prefs.image.fallback.modelId);
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
  await db.modelRequest.deleteMany({});
  let sent = 0, checks = 0;
  const failure = new Error("Cannot read the approval rule");
  t.mock.method(globalThis, "fetch", async () => {
    sent++;
    return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
  });
  const result = await generateStoredImage({ prompt: "Draw a tree" }, new AbortController().signal, {
    async beforeSubmit() { if (++checks === 1) throw failure; },
  }).catch(error => error);
  assert.equal(sent, 0);
  assert.equal(checks, 1);
  assert.equal(result, failure);
  assert.deepEqual((await db.modelRequest.findMany()).map(row => [row.fallback, row.status]), [[false, "error"]]);
  assert.equal(activeAttemptIds().size, 0);
  assert.deepEqual(slotUsage(), { waiting: 0, inUse: 0 });
});
