import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { after, beforeEach, test, type TestContext } from "node:test";
import { createTestDatabase } from "../helpers/database";
import { CHAT_MODEL_REF, SEARCH_MODEL_REF, seedSearchModelPreferences, seedTestModelPreferences } from "../helpers/model-library";
import { modelRefKey } from "@/lib/models/preferences-schema";

const cleanup = createTestDatabase();
delete process.env.RIA_TEST_PROVIDER;
process.env.OPENROUTER_API_KEY = "offline-fixture";
const { db } = await import("@/db");
const { getChatModel } = await import("@/lib/ai/client");
const { askInternalAgent } = await import("@/lib/agents/internal");
const { getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { startSubagent } = await import("@/lib/agents/subagents");
const { runTaskAgent } = await import("@/lib/agents/task");
const { compactForRequest, compactOnRequest } = await import("@/lib/chat/compaction");
const { createCompactionAllowance, summarizeWithInternalAgent } = await import("@/lib/chat/task-summary");
const { describeProviderError, modelAccessError, providerAccessFailure } = await import("@/lib/models/provider-errors");
const { ApiError } = await import("@/lib/server/api-error");

beforeEach(async () => {
  await db.workspacePreference.deleteMany({});
  await db.modelRequest.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

for (const stream of [false, true]) for (const change of ["mode", "tools"] as const) {
  test("a chat capability withdrawn before provider submission stops a " + (stream ? "stream" : "generation") + " (" + change + ")", async t => {
    const { syncChatCatalog } = await import("@/lib/models/preferences");
    const ref = CHAT_MODEL_REF;
    const sent = t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 403 }));
    const model = getChatModel(ref, { beforeSubmit: async () => {
      const current = (await getModelPreferences()).library.find(row => modelRefKey(row) === modelRefKey(ref))!;
      assert.equal(current.supportsTools, true);
      await db.$transaction(tx => syncChatCatalog(tx, ref.providerId,
        change === "tools" ? [{ ...ref, name: current.name, modes: current.modes, description: "", supportsTools: false,
          supportsImageInput: current.supportsImageInput, endpointImageInput: null, providerSearch: false,
          contextLength: current.contextLength ?? null, pricing: current.pricing }] : [],
        change === "mode" ? [{ modelId: ref.modelId, outputs: ["image"] }] : []));
    } });
    const params = { prompt: [], tools: [{ type: "function" as const, name: "inspect", inputSchema: { type: "object" as const } }] };
    await assert.rejects(async () => stream ? model.doStream(params) : model.doGenerate(params),
      { code: change === "mode" ? "CONFIGURATION_ERROR" : "VALIDATION_ERROR" });
    assert.equal(sent.mock.callCount(), 0);
    assert.equal(await db.modelRequest.count({ where: { status: "pending" } }), 0);
  });
}

function rejectModel(t: TestContext, reason: "key" | "model") {
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    assert.equal(String(url), "https://openrouter.ai/api/v1/chat/completions");
    sent.push(JSON.parse(String(init?.body)).model);
    return Response.json({ error: { message: "private upstream diagnostic",
      code: reason === "key" ? "invalid_api_key" : "model_access_denied" } }, { status: reason === "key" ? 401 : 403 });
  });
  return sent;
}

for (const change of ["key refusal", "model refusal", "auxiliary selection", "auxiliary key", "main key", "unrelated setting"] as const) {
  test(`an internal agent rechecks a handoff to its main model (${change})`, async t => {
    for (const key of ["OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL"]) {
      const previous = process.env[key];
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
    const settings = await seedSearchModelPreferences(db, "https://auxiliary.invalid");
    const auxiliary = SEARCH_MODEL_REF;
    await saveModelPreferences({ ...settings, auxiliary });
    const sent: string[] = [];
    const refusal = change === "key refusal" ? "key" : change === "model refusal" ? "model" : undefined;

    // Start a separate call outside the internal agent's context, but let
    // its refusal settle while the original request or its handoff is pending.
    const competing = AsyncLocalStorage.bind(async () => {
      await assert.rejects(async () => getChatModel(auxiliary).doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "Another request" }] }],
      }), error => providerAccessFailure(error) === refusal);
    });
    t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
      const model = JSON.parse(String(init?.body)).model;
      sent.push(model);
      if (sent.length === 1) {
        if (change === "key refusal") await competing();
        if (change === "main key") process.env.OPENROUTER_API_KEY = "replacement-main";
        return Response.json({ error: { message: "Insufficient balance" } }, { status: 402 });
      }
      if (model === auxiliary.modelId) return Response.json({ error: {
        code: refusal === "key" ? "invalid_api_key" : "model_access_denied", message: "Access denied",
      } }, { status: refusal === "key" ? 401 : 403 });
      return Response.json({ id: "retry", model, created: 123,
        choices: [{ index: 0, message: { role: "assistant", content: "Retained work." }, finish_reason: "stop" }] });
    });
    let checks = 0;
    const result = askInternalAgent(CHAT_MODEL_REF, { system: "Summarize", prompt: "Private record", read: text => text },
      { beforeSubmit: async () => {
        if (++checks !== 2) return;
        if (change === "model refusal") await competing();
        if (change === "auxiliary selection") await saveModelPreferences({ ...await getModelPreferences(), auxiliary: null });
        if (change === "auxiliary key") process.env.DEEPSEEK_API_KEY = "replacement-auxiliary";
        if (change === "unrelated setting") await saveModelPreferences({ ...await getModelPreferences(), backupRetentionDays: 5 });
      } });
    if (change === "unrelated setting") {
      assert.equal(await result, "Retained work.");
      assert.deepEqual(sent, [auxiliary.modelId, CHAT_MODEL_REF.modelId]);
      assert.equal(await db.modelRequest.count({ where: { modelProvider: CHAT_MODEL_REF.providerId, status: "success" } }), 1);
    } else {
      await assert.rejects(result, error => refusal ? providerAccessFailure(error) === refusal
        : error instanceof ApiError && error.code === "CONFLICT");
      assert.deepEqual(sent, refusal ? [auxiliary.modelId, auxiliary.modelId] : [auxiliary.modelId]);
      if (refusal) assert.equal((await getModelPreferences()).library.find(item => item.providerId === auxiliary.providerId)?.accessDenied?.chat, refusal);
      assert.equal(await db.modelRequest.count({ where: { modelProvider: auxiliary.providerId, status: "error" } }), sent.length);
    }
    assert.equal(await db.modelRequest.count({ where: { status: "pending" } }), 0);
  });
}

for (const reason of ["key", "model"] as const) {
  test("a delegated " + reason + " refusal is actionable, sanitized and reused before another submission", async t => {
    const sent = rejectModel(t, reason);
    const { id: chatId } = await db.chat.create({ data: { title: "Delegation" } });
    const params = { chatId, title: "Review", task: "Review", background: false,
      modelRef: CHAT_MODEL_REF, parentToolCallId: "delegate", userText: ["Review"], tools: [] };
    const child = await startSubagent(params);
    const outcome = await child.outcome;
    assert.equal(outcome.status, "failed");
    assert.ok(outcome.error);
    assert.equal(outcome.error, describeProviderError({ code: reason === "key" ? "invalid_api_key" : "model_access_denied" }).message);
    assert.doesNotMatch(outcome.error, /private upstream diagnostic/);
    const saved = await db.subagentRun.findUniqueOrThrow({ where: { id: child.id } });
    assert.equal(saved.error, outcome.error);
    const blocked = await runTaskAgent({ ...params, parentToolCallId: "next", scheduled: true });
    assert.equal(blocked.status, "failed");
    assert.equal(blocked.error, modelAccessError(reason, CHAT_MODEL_REF).message);
    assert.deepEqual(sent, [CHAT_MODEL_REF.modelId]);
    assert.equal(await db.modelRequest.count(), 1);
  });
}

test("an access refusal summarizing a cached conversation stops before a record retry", async t => {
  const sent = rejectModel(t, "key");
  const allowance = createCompactionAllowance(3);
  await assert.rejects(summarizeWithInternalAgent({ main: CHAT_MODEL_REF, records: ["record"], allowance,
    conversation: { system: "system", messages: [{ role: "user", content: "conversation" }] },
  }), error => providerAccessFailure(error) === "key");
  assert.deepEqual(sent, [CHAT_MODEL_REF.modelId]);
  assert.equal(allowance.remaining, 2);
});

test("a conversation request shape rejection still permits a summary from records", async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    requests.push(String(init?.body));
    if (requests.length === 1) return Response.json({ error: { code: "unsupported_parameter", message: "Parameter unsupported" } }, { status: 400 });
    return Response.json({ id: "summary", model: CHAT_MODEL_REF.modelId, created: 123,
      choices: [{ index: 0, message: { role: "assistant", content: "Retained work." }, finish_reason: "stop" }] });
  });
  const allowance = createCompactionAllowance(2);
  const result = await summarizeWithInternalAgent({ main: CHAT_MODEL_REF, records: ["record evidence"], allowance,
    conversation: { system: "system", messages: [{ role: "user", content: "conversation evidence" }] },
  });
  assert.match(result.state, /Retained work/);
  assert.equal(requests.length, 2);
  assert.match(requests[0], /conversation evidence/);
  assert.match(requests[1], /record evidence/);
});

async function configureDownshift() {
  const settings = await seedTestModelPreferences(db);
  const previousModel = { providerId: "openrouter" as const, modelId: "google/gemini-3-flash-preview" };
  settings.contextLimits = {
    [modelRefKey(CHAT_MODEL_REF)]: { contextLength: 14_000, maxOutputTokens: 2048 },
    [modelRefKey(previousModel)]: { contextLength: 100_000, maxOutputTokens: 4096 },
  };
  settings.library = settings.library.map(item => {
    const limit = settings.contextLimits[modelRefKey(item)];
    return limit ? { ...item, contextLength: limit.contextLength, reasoning: null, pricing: { prompt: "0.000001", completion: "0.000003" } } : item;
  });
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  return previousModel;
}

test("a change of auxiliary model during a downshift cannot redirect the final record attempt", async t => {
  const previousModel = await configureDownshift();
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    sent.push(JSON.parse(init.body).model);
    if (sent.length === 1) return Response.json({ error: { message: "Insufficient balance" } }, { status: 402 });
    if (sent.length === 2) await saveModelPreferences({ ...await getModelPreferences(), auxiliary: previousModel });
    return Response.json({ error: { code: "unsupported_parameter", message: "Parameter unsupported" } }, { status: 400 });
  });
  await assert.rejects(summarizeWithInternalAgent({ main: CHAT_MODEL_REF, previousModel, allowance: createCompactionAllowance(3),
    conversation: { system: "system", messages: [{ role: "user", content: "conversation evidence" }] },
    records: ["evidence from previous turns ".repeat(6700)] }), { code: "CONFLICT" });
  assert.deepEqual(sent, [previousModel.modelId, CHAT_MODEL_REF.modelId]);
});

for (const concurrent of [false, true]) test("a " + (concurrent ? "concurrent " : "") + "model refusal during a context downshift never submits records to the receiving model", async t => {
  const previousModel = await configureDownshift();
  const sent: string[] = [];
  const competing = AsyncLocalStorage.bind(() => getChatModel(previousModel).doGenerate({
    prompt: [{ role: "user", content: [{ type: "text", text: "A concurrent request" }] }],
  }));
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    sent.push(JSON.parse(init.body).model);
    if (concurrent && sent.length === 1) {
      await assert.rejects(async () => competing(), error => providerAccessFailure(error) === "model");
      return Response.json({ error: { message: "Insufficient balance" } }, { status: 402 });
    }
    return Response.json({ error: { code: "model_access_denied", message: "Permission denied" } }, { status: 403 });
  });
  const allowance = createCompactionAllowance(2);
  await assert.rejects(summarizeWithInternalAgent({ main: CHAT_MODEL_REF, previousModel, allowance,
    records: ["evidence from previous turns ".repeat(4000)] }), error => providerAccessFailure(error) === "model");
  assert.deepEqual(sent, concurrent ? [previousModel.modelId, previousModel.modelId] : [previousModel.modelId]);
  assert.equal(allowance.remaining, 1);
});

async function compactionHistory() {
  const { id: chatId } = await db.chat.create({ data: { title: "Compaction" } });
  const messages = (["user", "assistant", "user", "assistant"] as const).map((role, index) => ({
    id: "msg-" + index, role, parts: [{ type: "text" as const, text: role + " turn " + index }],
  }));
  await db.message.createMany({ data: messages.map(({ id, role, parts }, index) => ({
    chatId, clientMessageId: id, role, content: parts[0].text, createdAt: new Date(2026, 0, 1, 0, 0, index),
  })) });
  return { chatId, messages };
}

for (const reason of ["key", "model"] as const) {
  test("manual compaction reports a " + reason + " refusal and blocks a repeat submission", async t => {
    const sent = rejectModel(t, reason);
    const { chatId } = await compactionHistory();
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(compactOnRequest({ chatId }), error => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.code, "CONFIGURATION_ERROR");
        assert.equal(providerAccessFailure(error), reason);
        assert.deepEqual(error.details, { fix: reason === "key" ? "apiKeys" : "models" });
        assert.doesNotMatch(error.message, /private upstream diagnostic/);
        return true;
      });
    }
    assert.deepEqual(sent, [CHAT_MODEL_REF.modelId]);
    assert.equal(await db.modelRequest.count(), 1);
    assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chatId } })).summary, null);
  });
}

test("automatic compaction tolerates an auxiliary refusal and a manual request shows the remedy without fallback", async t => {
  const sent = rejectModel(t, "model");
  const { chatId, messages } = await compactionHistory();
  const settings = await seedTestModelPreferences(db);
  const auxiliary = { providerId: "openrouter" as const, modelId: "google/gemini-3-flash-preview" };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: { ...settings, auxiliary } } });
  const result = await compactForRequest({ chatId, messages, keepRecent: 2, modelRef: CHAT_MODEL_REF, allowance: createCompactionAllowance(2) });
  assert.equal(result, null);
  await assert.rejects(compactOnRequest({ chatId }), error => error instanceof ApiError
    && providerAccessFailure(error) === "model" && error.message === modelAccessError("model", auxiliary).message);
  assert.deepEqual(sent, [auxiliary.modelId]);
});

test("a request waiting on manual compaction can keep its excerpts after a refusal", async t => {
  const { chatId, messages } = await compactionHistory();
  const allowance = createCompactionAllowance(1);
  let waiting: ReturnType<typeof compactForRequest> | undefined;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    waiting ??= compactForRequest({ chatId, messages, keepRecent: 2, modelRef: CHAT_MODEL_REF, allowance });
    return Response.json({ error: { code: "invalid_api_key", message: "Rejected" } }, { status: 401 });
  });
  await assert.rejects(compactOnRequest({ chatId }), error => providerAccessFailure(error) === "key");
  assert.equal(await waiting, null);
  assert.equal(allowance.remaining, 1);
  assert.equal(calls, 1);
});

test("manual compaction keeps a generic failure for an unrelated provider error", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    error: { message: "private upstream diagnostic", code: "unsupported_parameter" },
  }, { status: 400 }));
  const { chatId } = await compactionHistory();
  await assert.rejects(compactOnRequest({ chatId }), error => error instanceof ApiError
    && error.code === "UPSTREAM_FAILED" && providerAccessFailure(error) === undefined && !error.message.includes("private upstream diagnostic"));
});
