import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { after, beforeEach, test, type TestContext } from "node:test";
import { MockLanguageModelV3 } from "ai/test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { generateText, readUIMessageStream, streamText, type UIMessage } from "ai";
import { phonePhoto } from "../helpers/photo-fixture";
import { createTestDatabase } from "../helpers/database";
import { skipRetryWaits } from "../helpers/retry-waits";
import { seedTestModelPreferences, CHAT_MODEL_REF } from "../helpers/model-library";
const cleanup = createTestDatabase();
process.env.OPENROUTER_API_KEY = "offline-primary";
process.env.DEEPSEEK_API_KEY = "offline-fallback";
const { db } = await import("@/db");
const { admitBackgroundRun, beginModelAttempt, budgetDay, recoverModelAttempts } = await import("@/lib/models/call-controls");
const { recordModelAttempt, usageSummary, usageCost } = await import("@/lib/models/usage");
const { getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { withModelCallSource } = await import("@/lib/models/call-context");
const { observeLanguageModel } = await import("@/lib/models/observe-language");
beforeEach(async () => { await db.modelRequest.deleteMany({}); await db.modelCallDay.deleteMany({}); await db.workspacePreference.deleteMany({}); await seedTestModelPreferences(db); });
after(async () => { await db.$disconnect(); cleanup(); });
const request = { mode: "chat" as const, ref: CHAT_MODEL_REF, prompt: "hello", maxOutputTokens: 512 };
test("sub-agents inherit scheduled spending limits and keep their own usage source", async t => {
  const { getModelProvider } = await import("@/lib/models/providers");
  const { runTaskAgent } = await import("@/lib/agents/task");
  const chat = await db.chat.create({ data: { title: "Agent admission" } });
  const provider = new MockLanguageModelV3({ doGenerate: async () => ({
    content: [{ type: "text", text: "Done" }], finishReason: { unified: "stop", raw: "stop" }, warnings: [],
    usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
  }) });
  t.mock.method(getModelProvider("openrouter"), "createChatModel", () => provider);
  const prefs = await getModelPreferences();
  const rates = { ["openrouter:" + CHAT_MODEL_REF.modelId]: { inputPerMillion: 1, outputPerMillion: 1, perRequest: null } };
  await saveModelPreferences({ ...prefs, rates });
  const task = { task: "Report.", chatId: chat.id, modelRef: CHAT_MODEL_REF, parentToolCallId: "parent", userText: ["Report."] };
  await limits({ backgroundMaxEstimatedUsd: 0.000001 });
  assert.equal((await runTaskAgent({ ...task, unattended: true })).status, "failed");
  assert.equal((await runTaskAgent({ ...task, unattended: false, scheduled: true })).status, "failed");
  assert.equal(provider.doGenerateCalls.length, 0);
  assert.equal((await runTaskAgent({ ...task, unattended: false })).status, "done");
  await limits({ backgroundMaxEstimatedUsd: 10 });
  assert.equal((await runTaskAgent({ ...task, unattended: true })).status, "done");
  assert.equal(provider.doGenerateCalls.length, 2);
  const summary = await usageSummary("agent");
  assert.equal(summary.totals.requests, 2);
  assert.ok(summary.controls.estimatedUsd > 0);
  assert.equal(summary.controls.calls, 0);
});

test("a delegated summary uses automatic spending limits while a manually started task still runs", async t => {
  const { getModelProvider } = await import("@/lib/models/providers");
  const { runTaskAgent } = await import("@/lib/agents/task");
  const { captureParentContext } = await import("@/lib/agents/parent-context");
  const provider = new MockLanguageModelV3({ doGenerate: async () => ({
    content: [{ type: "text", text: "Review only." }], finishReason: { unified: "stop", raw: "stop" }, warnings: [],
    usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
  }) });
  t.mock.method(getModelProvider("openrouter"), "createChatModel", () => provider);
  const { id: chatId } = await db.chat.create({ data: { title: "Summary admission" } });
  const text = "Do not edit the document.";
  const parentContext = captureParentContext({
    chatId, runId: null, updates: [], textOnlySummary: false,
    original: [
      { id: "request", role: "user", parts: [{ type: "text", text }] },
      { id: "reply", role: "assistant", parts: [{ type: "text", text: "Understood." }] },
      { id: "review", role: "user", parts: [{ type: "text", text: "Review the proposal." }] },
    ],
    fitted: { messages: [{ role: "user", content: text }, { role: "assistant", content: "Understood." },
      { role: "user", content: "Review the proposal." }], summary: "", requests: [] },
  });
  const task = { chatId, modelRef: CHAT_MODEL_REF, task: "Review the proposal.", parentToolCallId: "review",
    context: "summary" as const, parentContext, tools: [], unattended: true, userText: [text] };
  const prefs = await getModelPreferences();
  const rates = { ["openrouter:" + CHAT_MODEL_REF.modelId]: { inputPerMillion: 1, outputPerMillion: 1, perRequest: null } };
  await saveModelPreferences({ ...prefs, rates, callLimits: { ...prefs.callLimits, backgroundDailyEstimatedUsd: 0 } });
  assert.equal((await runTaskAgent({ ...task, scheduled: true })).status, "failed");
  assert.equal(provider.doGenerateCalls.length, 0);
  assert.equal((await runTaskAgent({ ...task, scheduled: false })).status, "done");
  assert.equal(provider.doGenerateCalls.length, 2);
  const manual = await usageSummary("summary");
  assert.equal(manual.totals.requests, 1);
  assert.equal(manual.controls.estimatedUsd, 0);
  assert.equal((await usageSummary("agent")).totals.requests, 1);
  await limits({ backgroundDailyEstimatedUsd: 1 });
  assert.equal((await runTaskAgent({ ...task, scheduled: true })).status, "done");
  const summary = await usageSummary("summary");
  assert.equal(summary.totals.requests, 2);
  assert.equal((await usageSummary("agent")).totals.requests, 2);
  assert.ok(summary.controls.estimatedUsd > 0);
});

test("scheduled estimates count visual input once and include tool definitions on both call paths", async () => {
  const prefs = await getModelPreferences();
  await saveModelPreferences({ ...prefs, rates: { [CHAT_MODEL_REF.providerId + ":" + CHAT_MODEL_REF.modelId]: { inputPerMillion: 1, outputPerMillion: 1, perRequest: null } } });
  await limits({ backgroundMaxEstimatedUsd: 0.01 });
  const bytes = await phonePhoto();
  for (const data of [bytes, new Uint8Array(bytes), bytes.toString("base64")]) {
    const prompt = [{ role: "user", content: [{ type: "file", mediaType: "image/jpeg", data }] }];
    const { id } = await beginModelAttempt({ ...request, prompt, source: "scheduled" });
    await settle(id);
    const row = await db.modelRequest.findUniqueOrThrow({ where: { id } });
    assert.ok(row.estimatedUsd! > 0.004 && row.estimatedUsd! < 0.006);
  }
  const provider = new MockLanguageModelV3({});
  const model = withModelCallSource("scheduled", () => observeLanguageModel(provider, CHAT_MODEL_REF, () => provider));
  const args = { prompt: [], maxOutputTokens: 512, tools: [{ type: "function" as const, name: "lookup", inputSchema: { type: "object" as const, description: "a".repeat(12_000) } }] };
  await assert.rejects(async () => model.doGenerate(args), /单次上限/);
  await assert.rejects(async () => model.doStream(args), /单次上限/);
  assert.equal(await db.modelRequest.count(), 3);
});
async function limits(patch: Partial<Awaited<ReturnType<typeof getModelPreferences>>["callLimits"]>) {
  const preferences = await getModelPreferences();
  await saveModelPreferences({ ...preferences, callLimits: { ...preferences.callLimits, ...patch } });
}
async function settle(id: string, error?: Error) { await recordModelAttempt({ attemptId: id, mode: "chat", modelId: CHAT_MODEL_REF.modelId, started: Date.now(), ...(error ? { error } : {}) }); }

test("interactive requests keep priority and arrival order while the concurrency setting is being read", async t => {
  const { acquireSlot, setSlotCapacity, slotUsage } = await import("@/lib/models/call-slots");
  let finish!: (capacity: number) => void;
  const delayed = new Promise<number>(resolve => { finish = resolve; });
  let reads = 0;
  setSlotCapacity(() => ++reads === 2 ? delayed : Promise.resolve(1));
  t.after(() => setSlotCapacity(async () => (await getModelPreferences()).callLimits.maxConcurrent));
  const release = await acquireSlot({ priority: "foreground" });
  const order: string[] = [];
  const request = async (name: string, priority: "foreground" | "background") => {
    const done = await acquireSlot({ priority });
    order.push(name);
    done();
  };
  const requests = [request("scheduled", "background"), request("first", "foreground"), request("second", "foreground")];
  release();
  finish(1);
  await Promise.all(requests);
  assert.deepEqual(order, ["first", "second", "scheduled"]);
  assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
});

test("a cancelled settings read cannot admit work from a later queue", async t => {
  const { acquireSlot, setSlotCapacity, slotUsage } = await import("@/lib/models/call-slots");
  let finishOld!: (capacity: number) => void;
  const old = new Promise<number>(resolve => { finishOld = resolve; });
  let reads = 0;
  setSlotCapacity(() => ++reads === 1 ? old : Promise.resolve(1));
  t.after(() => setSlotCapacity(async () => (await getModelPreferences()).callLimits.maxConcurrent));
  const release = await acquireSlot({ priority: "foreground" });
  const cancelled = new AbortController();
  const obsolete = acquireSlot({ priority: "background", signal: cancelled.signal });
  cancelled.abort();
  assert.deepEqual(slotUsage(), { inUse: 1, waiting: 0 });
  let queued!: () => void;
  const waiting = new Promise<void>(resolve => { queued = resolve; });
  finishOld(8);
  const current = acquireSlot({ priority: "foreground", onWait: queued });
  const first = await Promise.race([waiting.then(() => "queued"), current.then(() => "admitted")]);
  release();
  (await current)();
  await assert.rejects(obsolete, { name: "AbortError" });
  assert.equal(first, "queued");
  assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
});

for (const outcome of ["granted", "cancelled"]) {
  test(`failing queue observers preserve a ${outcome} call and the position of the next waiter`, async t => {
    const { runInTurn } = await import("@/lib/agent/turn-context");
    const { acquireSlot, setSlotCapacity, slotForCall, slotUsage } = await import("@/lib/models/call-slots");
    setSlotCapacity(async () => 1);
    t.after(() => setSlotCapacity(async () => (await getModelPreferences()).callLimits.maxConcurrent));
    const diagnostics: unknown[][] = [];
    t.mock.method(console, "error", (...args: unknown[]) => diagnostics.push(args));
    const occupied = await acquireSlot({ priority: "foreground" });
    let queued!: () => void;
    const waiting = new Promise<void>(resolve => { queued = resolve; });
    const stop = new AbortController();
    const call = runInTurn({
      ended: false, notify(notice) {
        if (notice.state === "queued") {
          queued();
          return Promise.reject(new Error("queue observer details"));
        }
        throw new Error("resume observer details");
      },
    }, () => slotForCall("foreground", stop.signal));
    const positions: number[] = [];
    const next = acquireSlot({ priority: "foreground", onWait: ahead => positions.push(ahead) });
    await waiting;
    if (outcome === "cancelled") {
      stop.abort();
      await assert.rejects(call, stop.signal.reason);
      occupied();
    } else {
      occupied();
      (await call).release();
    }
    (await next)();
    assert.deepEqual(positions, [1, 0]);
    assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
    assert.deepEqual(diagnostics, [["model.slot.notify_failed"], ["model.slot.notify_failed"]]);
  });
}

test("admission past the limit waits for a place instead of being refused, and an attempt that ends frees its place", async () => {
  const { slotUsage } = await import("@/lib/models/call-slots");
  await limits({ maxConcurrent: 1 });
  const first = await beginModelAttempt({ ...request, source: "scheduled" });
  let admitted = false;
  const second = beginModelAttempt({ ...request, source: "scheduled" }).then(value => { admitted = true; return value; });
  assert.deepEqual(slotUsage(), { inUse: 1, waiting: 1 });
  assert.equal(admitted, false, "the second waits rather than being refused");
  assert.equal(await db.modelRequest.count({ where: { status: "pending" } }), 1);
  await settle(first.id, new DOMException("cancelled", "AbortError"));
  assert.equal((await db.modelRequest.findUniqueOrThrow({ where: { id: first.id } })).status, "aborted");
  const next = await second;
  assert.equal(await db.modelRequest.count({ where: { status: "pending" } }), 1);
  // What the user asked for goes before background work waiting for the same place.
  const order: string[] = [];
  const background = beginModelAttempt({ ...request, source: "scheduled" }).then(value => { order.push("background"); return value; });
  const foreground = beginModelAttempt({ ...request, source: "chat" }).then(value => { order.push("foreground"); return value; });
  assert.deepEqual(slotUsage(), { inUse: 1, waiting: 2 });
  await settle(next.id);
  // Settle whichever attempt actually won so a priority regression fails
  // the order assertion instead of leaving both calls blocked indefinitely.
  const winner = await Promise.race([foreground, background]);
  await settle(winner.id);
  const both = await Promise.all([foreground, background]);
  await settle(both.find(attempt => attempt !== winner)!.id);
  assert.deepEqual(order, ["foreground", "background"]);
  // A wait can be given up, and leaves the queue at once.
  const holder = await beginModelAttempt({ ...request, source: "chat" });
  const controller = new AbortController();
  const given = beginModelAttempt({ ...request, source: "chat", signal: controller.signal });
  controller.abort();
  await assert.rejects(given);
  await settle(holder.id);
  const after = await beginModelAttempt({ ...request, source: "chat" });
  await settle(after.id);
  assert.equal((await usageSummary("scheduled")).totals.requests, 3);
});

test("the daily background allowance counts runs, however many calls each makes", async () => {
  await limits({ backgroundDailyCalls: 2 });
  const admitted = await Promise.all([admitBackgroundRun(), admitBackgroundRun(), admitBackgroundRun()]);
  assert.deepEqual(admitted.map(result => result.admitted).sort(), [false, true, true], "two runs racing for the last place cannot both take it");
  // Calls inside admitted runs take no further places.
  for (let call = 0; call < 3; call += 1) await settle((await beginModelAttempt({ ...request, source: "scheduled" })).id);
  assert.equal((await db.modelCallDay.findMany({ where: { day: { not: "lock" } } }))[0].calls, 2);
  assert.equal((await admitBackgroundRun()).admitted, false);
  await limits({ backgroundDailyCalls: 0 });
  assert.deepEqual(await admitBackgroundRun(), { admitted: false, limit: 0 });
});

test("chat-driven summaries are attributed but never consume or wait on the background allowance", async () => {
  await limits({ backgroundDailyCalls: 0, backgroundMaxEstimatedUsd: 0.000001, backgroundDailyEstimatedUsd: 0 });
  await assert.rejects(beginModelAttempt({ ...request, source: "scheduled" }), /配置模型|本地日期/);
  const summary = await beginModelAttempt({ ...request, source: "summary" });
  await settle(summary.id);
  assert.equal((await usageSummary("summary")).totals.requests, 1);
  assert.equal(await db.modelCallDay.count({ where: { day: { not: "lock" } } }), 0);
  await limits({ maxConcurrent: 1 });
  const held = await beginModelAttempt({ ...request, source: "chat" });
  // Past the limit a summary waits for the place, like any other call.
  let admitted = false;
  const waiting = beginModelAttempt({ ...request, source: "summary" }).then(value => { admitted = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(admitted, false);
  await settle(held.id);
  await settle((await waiting).id);
});

test("an unsent attempt releases only its own daily estimate, once and in the original time zone", async () => {
  const { beforeModelSubmission } = await import("@/lib/models/access");
  const preferences = await getModelPreferences();
  await saveModelPreferences({ ...preferences, callLimits: { ...preferences.callLimits, timeZone: "Asia/Shanghai" },
    rates: { ["openrouter:" + CHAT_MODEL_REF.modelId]: { inputPerMillion: 1, outputPerMillion: 10, perRequest: null } } });
  const held = await beginModelAttempt({ ...request, source: "scheduled" });
  const settleAttempt = (attempt: typeof held) => recordModelAttempt({ attemptId: attempt.id, access: attempt.access,
    mode: "chat", modelProvider: request.ref.providerId, modelId: request.ref.modelId, started: Date.now(), error: new Error("Stopped") });
  const booked = async (zone: string) => (await db.modelCallDay.findFirstOrThrow({ where: { day: { endsWith: zone } } })).estimatedUsd;
  const original = await booked("Asia/Shanghai");
  assert.ok(original > 0);
  const submitted = await beginModelAttempt({ ...request, source: "scheduled" });
  await beforeModelSubmission(submitted.access);
  await settleAttempt(submitted);
  assert.equal(await booked("Asia/Shanghai"), 2 * original);
  await limits({ timeZone: "America/New_York" });
  const elsewhere = await beginModelAttempt({ ...request, source: "scheduled" });
  await beforeModelSubmission(elsewhere.access);
  await settleAttempt(elsewhere);
  await Promise.all([settleAttempt(held), settleAttempt(held)]);
  assert.equal(await booked("Asia/Shanghai"), original);
  assert.equal(await booked("America/New_York"), original);
});

test("unknown pricing and per-call or daily estimates reject before admission; failures cannot reset budgets", async () => {
  await limits({ backgroundMaxEstimatedUsd: 1, backgroundDailyEstimatedUsd: 0.006 });
  await assert.rejects(beginModelAttempt({ ...request, source: "scheduled" }), /配置模型/);
  assert.equal(await db.modelRequest.count(), 0);
  const preferences = await getModelPreferences();
  await saveModelPreferences({ ...preferences, rates: { ["openrouter:" + CHAT_MODEL_REF.modelId]: { inputPerMillion: 1, outputPerMillion: 10, perRequest: null } } });
  await limits({ backgroundMaxEstimatedUsd: 0.001 });
  await assert.rejects(beginModelAttempt({ ...request, source: "scheduled" }), /单次上限/);
  await limits({ backgroundMaxEstimatedUsd: 1 });
  const first = await beginModelAttempt({ ...request, source: "scheduled" });
  await settle(first.id, new Error("failed"));
  await assert.rejects(beginModelAttempt({ ...request, source: "scheduled" }), /本地日期/);
  assert.equal((await db.modelRequest.findUniqueOrThrow({ where: { id: first.id } })).costUsd, null);
});

test("a scheduled turn reserves only input costs for embeddings and leaves independent indexing outside its allowance", async () => {
  const { withUsageStage } = await import("@/lib/models/call-context");
  const { estimateAdmissionInput } = await import("@/lib/models/context-budget");
  const { modelRefKey } = await import("@/lib/models/preferences-schema");
  const { id: chatId } = await db.chat.create({ data: { title: "Embedding admission" } });
  const ref = { providerId: "openrouter", modelId: "openai/text-embedding-3-small" } as const;
  const prompt = ["First entry", "第二条记录"];
  const rate = { inputPerMillion: 2, outputPerMillion: null, perRequest: null };
  const estimated = estimateAdmissionInput(prompt) * rate.inputPerMillion / 1_000_000;
  const embed = async () => {
    const attempt = await beginModelAttempt({ mode: "embedding", ref, prompt, source: "embedding" });
    await recordModelAttempt({ attemptId: attempt.id, mode: "embedding", modelId: ref.modelId, started: Date.now(), usage: { tokens: 5 }, rate: attempt.rate });
    return db.modelRequest.findUniqueOrThrow({ where: { id: attempt.id } });
  };
  const stage = { id: "automatic-embeddings", chatId, scheduled: true };
  const automatic = () => withUsageStage(stage, embed);
  await limits({ backgroundDailyEstimatedUsd: estimated });
  await assert.rejects(automatic(), { code: "BACKGROUND_LIMIT" });
  const prefs = await getModelPreferences();
  await saveModelPreferences({ ...prefs, rates: { [modelRefKey(ref)]: rate } });
  await limits({ backgroundMaxEstimatedUsd: estimated / 2 });
  await assert.rejects(automatic(), { code: "BACKGROUND_LIMIT" });
  assert.equal(await db.modelRequest.count(), 0);
  await limits({ backgroundMaxEstimatedUsd: estimated });
  const admitted = await automatic();
  assert.deepEqual([admitted.usageId, admitted.source, admitted.estimatedUsd], [stage.id, "embedding", estimated]);
  await assert.rejects(automatic(), { code: "BACKGROUND_LIMIT" });
  const index = await embed();
  assert.deepEqual([index.usageId, index.source, index.estimatedUsd], [null, "embedding", estimated]);
  const summary = await usageSummary("embedding");
  assert.equal(summary.controls.estimatedUsd, estimated);
  assert.equal(summary.totals.requests, 2);
  assert.equal(summary.controls.active, 0);
});

test("two scheduled agent calls cannot both reserve the last daily allowance", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 5, 10, 12) });
  const { slotUsage } = await import("@/lib/models/call-slots");
  const prefs = await getModelPreferences();
  const rate = { inputPerMillion: 1, outputPerMillion: 10, perRequest: null };
  await saveModelPreferences({ ...prefs, rates: { [CHAT_MODEL_REF.providerId + ":" + CHAT_MODEL_REF.modelId]: rate } });
  await limits({ maxConcurrent: 2, backgroundDailyEstimatedUsd: 0.006 });
  const admit = () => beginModelAttempt({ ...request, source: "agent", background: true });
  const results = await Promise.allSettled([admit(), admit()]);
  try {
    assert.deepEqual(results.map(result => result.status).sort(), ["fulfilled", "rejected"]);
    const denied = results.find(result => result.status === "rejected");
    assert.equal(denied?.reason.code, "BACKGROUND_LIMIT");
    assert.deepEqual(slotUsage(), { inUse: 1, waiting: 0 });
    assert.equal(await db.modelRequest.count({ where: { source: "agent", status: "pending" } }), 1);
  } finally {
    for (const result of results) if (result.status === "fulfilled") await settle(result.value.id, new DOMException("cancelled", "AbortError"));
  }
  await assert.rejects(admit(), { code: "BACKGROUND_LIMIT" });
  assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
});

test("restart interrupts pending records without replay or a late settlement overwriting them", async () => {
  const first = await beginModelAttempt({ ...request, source: "scheduled" });
  await db.$disconnect();
  assert.equal((await recoverModelAttempts()).count, 1);
  await settle(first.id);
  const row = await db.modelRequest.findUniqueOrThrow({ where: { id: first.id } });
  assert.equal(row.status, "interrupted"); assert.equal(row.costSource, "unknown");
  assert.equal((await recoverModelAttempts()).count, 0);
  // The call is on the day's books; no run place was taken by it.
  assert.equal((await db.modelCallDay.findMany({ where: { day: { not: "lock" } } }))[0].calls, 0);
});

test("pre-cancelled calls consume no allowance and dates use the configured zone across DST", async () => {
  await assert.rejects(beginModelAttempt({ ...request, source: "scheduled", signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(await db.modelRequest.count(), 0);
  assert.equal(await db.modelCallDay.count(), 0);
  assert.equal(budgetDay(new Date("2026-10-04T16:01:00Z"), "Asia/Shanghai"), "2026-10-05:Asia/Shanghai");
  assert.equal(budgetDay(new Date("2026-11-01T05:30:00Z"), "America/New_York"), budgetDay(new Date("2026-11-01T06:30:00Z"), "America/New_York"));
});

test("the real observer records source and unknown cancellation exactly once", async () => {
  let submitted = 0;
  const provider = new MockLanguageModelV3({ doStream: async () => {
    submitted++;
    return { stream: new ReadableStream({ start(controller) { controller.enqueue({ type: "text-delta", id: "t", delta: "partial" }); } }) };
  } });
  const model = withModelCallSource("chat", () => observeLanguageModel(provider, CHAT_MODEL_REF, () => provider));
  const result = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }] });
  assert.equal((await usageSummary("chat")).recent[0].status, "pending");
  const reader = result.stream.getReader(); await reader.read(); await reader.cancel();
  assert.equal(submitted, 1);
  const rows = (await usageSummary("chat")).recent;
  assert.equal(rows.length, 1); assert.equal(rows[0].status, "aborted"); assert.equal(rows[0].costUsd, null);
});

test("configured cache writes are subtracted from fresh input when the provider omits the split", () => {
  const cost = usageCost("chat", { inputTokens: { total: 100, cacheRead: 20, cacheWrite: 30 }, outputTokens: 0 }, {}, { inputPerMillion: 1, outputPerMillion: 1, perRequest: null, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2 });
  assert.equal(cost.costUsd, 112 / 1_000_000);
});


test("a fallback resolves the selected provider adapter and accounts for both attempts", async (t) => {
  skipRetryWaits(t);
  const { QUICK_RETRIES } = await import("@/lib/models/model-retry");
  const { getModelProvider } = await import("@/lib/models/providers");
  const { getChatModel } = await import("@/lib/ai/client");
  const preferences = await getModelPreferences();
  const fallback = { providerId: "deepseek" as const, modelId: "deepseek-v4-pro" };
  preferences.library.push({ ...preferences.library[0], ...fallback, modes: ["chat"] });
  preferences.chat.fallback = fallback;
  preferences.rates["deepseek:" + fallback.modelId] = { inputPerMillion: 2, outputPerMillion: 4, perRequest: null };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const adapters: string[] = [];
  t.mock.method(getModelProvider("openrouter"), "createChatModel", modelId => {
    adapters.push(`openrouter:${modelId}`);
    return new MockLanguageModelV3({ doStream: async () => { throw Object.assign(new Error("unavailable"), { statusCode: 503 }); } });
  });
  t.mock.method(getModelProvider("deepseek"), "createChatModel", modelId => {
    adapters.push(`deepseek:${modelId}`);
    return new MockLanguageModelV3({ doStream: async () => ({ stream: new ReadableStream({ start(controller) {
      controller.enqueue({ type: "text-delta", id: "t", delta: "fallback" });
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      controller.close();
    } }) }) });
  });
  const { withUsageStage } = await import("@/lib/models/call-context");
  const chat = await db.chat.create({ data: { title: "Fallback" } });
  const stage = { id: "fallback-stage", chatId: chat.id };
  const response = await withUsageStage(stage, () => getChatModel(CHAT_MODEL_REF).doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }],
  }));
  for await (const _part of response.stream) { /* Consume the real observer lifecycle. */ }
  assert.deepEqual(adapters, [`openrouter:${CHAT_MODEL_REF.modelId}`, `deepseek:${fallback.modelId}`]);
  const rows = await db.modelRequest.findMany({ orderBy: { createdAt: "asc" } });
  // The transient failure is retried on the primary before the fallback is tried.
  const primaryAttempts = 1 + QUICK_RETRIES;
  assert.equal(rows.length, primaryAttempts + 1); assert.deepEqual(rows.slice(0, primaryAttempts).map(row => [row.status, row.fallback]), Array.from({ length: primaryAttempts }, () => ["error", false]));
  const total = await db.turnUsage.findUniqueOrThrow({ where: { id: stage.id } });
  assert.deepEqual([total.calls, total.configuredCalls, total.configuredUsd, total.knownInput], [primaryAttempts + 1, 1, 0.000006, 1]);
  assert.equal(rows[primaryAttempts].status, "success"); assert.equal(rows[primaryAttempts].modelProvider, "deepseek"); assert.equal(rows[primaryAttempts].fallback, true);
});

test("a smaller fallback rejects oversized context before submission and releases its model lease", { timeout: 5000 }, async (t) => {
  skipRetryWaits(t);
  const { QUICK_RETRIES } = await import("@/lib/models/model-retry");
  const settings = await getModelPreferences();
  const fallback = { providerId: "deepseek" as const, modelId: "deepseek-small-context" };
  settings.library.push({ ...settings.library[0], ...fallback, modes: ["chat"], contextLength: 4096 });
  settings.chat.fallback = fallback;
  // Library membership is authoritative and is not overwritten by preference updates.
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  let primaryCalls = 0, fallbackCalls = 0;
  const primary = new MockLanguageModelV3({ doStream: async () => { primaryCalls++; throw Object.assign(new Error("unavailable"), { statusCode: 503 }); } });
  const backup = new MockLanguageModelV3({ doStream: async () => { fallbackCalls++; throw new Error("must not submit"); } });
  const observed = observeLanguageModel(primary, CHAT_MODEL_REF, () => backup);
  await assert.rejects(async () => observed.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "0".repeat(12_000) }] }] }), { code: "CONTEXT_LIMIT" });
  assert.equal(primaryCalls, 1 + QUICK_RETRIES, "the quick retries of the transient failure"); assert.equal(fallbackCalls, 0);
  assert.equal(await db.modelRequest.count({ where: { status: "pending" } }), 0);
  assert.equal(await db.modelRequest.count(), 1 + QUICK_RETRIES);
  const { removeModel } = await import("@/lib/models/preferences");
  await removeModel(fallback);
});

test("a phone-sized JPEG survives SDK conversion and the final context check without changing its bytes", async () => {
  const photo = await phonePhoto();
  assert.ok(photo.length > 1_800_000 && photo.length < 2_500_000);
  const settings = await getModelPreferences();
  settings.library = settings.library.map(row => row.modelId === CHAT_MODEL_REF.modelId
    ? { ...row, contextLength: 131_072, supportsImageInput: true } : row);
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  const provider = new MockLanguageModelV3({ doGenerate: async ({ prompt }) => {
    const user = prompt.find(message => message.role === "user");
    const file = user?.content.find(part => part.type === "file");
    assert.ok(file && typeof file.data === "string" && file.data === photo.toString("base64"));
    return { content: [{ type: "text", text: "ok" }], finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 4200, noCache: 4200, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] };
  } });
  const model = withModelCallSource("chat", () => observeLanguageModel(provider, CHAT_MODEL_REF, () => provider));
  const result = await generateText({ model, maxRetries: 0, messages: [{ role: "user", content: [
    { type: "text", text: "Read this page." },
    { type: "file", mediaType: "image/jpeg", data: "data:image/jpeg;base64," + photo.toString("base64") },
  ] }] });
  assert.equal(result.text, "ok");
});

test("every chat call is capped by the known output limit that its input leaves room for, and sends none when it is unknown", async () => {
  const sent: Array<number | undefined> = [];
  const finish = { type: "finish" as const, finishReason: { unified: "stop" as const, raw: "stop" }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } };
  const provider = new MockLanguageModelV3({
    doStream: async options => { sent.push(options.maxOutputTokens); return { stream: new ReadableStream({ start(controller) { controller.enqueue(finish); controller.close(); } }) }; },
    doGenerate: async options => { sent.push(options.maxOutputTokens); return { content: [{ type: "text", text: "ok" }], finishReason: finish.finishReason, usage: finish.usage, warnings: [] }; },
  });
  const model = withModelCallSource("chat", () => observeLanguageModel(provider, CHAT_MODEL_REF, () => provider));
  const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "Write the full solution" }] }];
  const drain = async () => { for await (const _part of (await model.doStream({ prompt })).stream) { /* consume */ } };

  // A large window, so the cap reflects the output limit rather than the room left.
  const seeded = await getModelPreferences();
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: { ...seeded, library: seeded.library.map(row => row.modelId === CHAT_MODEL_REF.modelId ? { ...row, contextLength: 1_000_000 } : row) } } });
  await drain(); await model.doGenerate({ prompt });
  assert.deepEqual(sent.splice(0), [undefined, undefined], "an unknown limit sends no cap, so the provider's own default applies");
  await model.doGenerate({ prompt, maxOutputTokens: 512 });
  assert.deepEqual(sent.splice(0), [512], "an explicit smaller cap is kept");

  const preferences = await getModelPreferences();
  // The library is catalog-owned, so the catalog values are seeded directly.
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: { ...preferences, library: preferences.library.map(row => row.modelId === CHAT_MODEL_REF.modelId ? { ...row, contextLength: 1_000_000, maxOutputTokens: 100_000 } : row) } } });
  await drain();
  assert.deepEqual(sent.splice(0), [100_000], "the catalog limit is used in full, above the 8,192-token planning reservation");

  const catalog = await getModelPreferences();
  await saveModelPreferences({ ...catalog, contextLimits: { [`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`]: { contextLength: null, maxOutputTokens: 2048 } } });
  await drain();
  assert.deepEqual(sent.splice(0), [2048], "a configured limit lowers the cap");
});

test("a background call with no known limit is bounded by the planning reservation only when a monetary ceiling must price it", async () => {
  const sent: Array<number | undefined> = [];
  const provider = new MockLanguageModelV3({ doGenerate: async options => { sent.push(options.maxOutputTokens); return { content: [{ type: "text", text: "ok" }], finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] }; } });
  const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "Summarize the counts" }] }];
  const scheduled = withModelCallSource("scheduled", () => observeLanguageModel(provider, CHAT_MODEL_REF, () => provider));
  const seeded = await getModelPreferences();
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: { ...seeded, library: seeded.library.map(row => row.modelId === CHAT_MODEL_REF.modelId ? { ...row, contextLength: 1_000_000 } : row) } } });
  await scheduled.doGenerate({ prompt });
  assert.deepEqual(sent.splice(0), [undefined], "without a monetary ceiling a background call sends no cap either");
  const preferences = await getModelPreferences();
  await saveModelPreferences({ ...preferences, rates: { ...preferences.rates, [`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`]: { inputPerMillion: 1, outputPerMillion: 1, perRequest: null } }, callLimits: { ...preferences.callLimits, backgroundMaxEstimatedUsd: 10 } });
  await scheduled.doGenerate({ prompt });
  assert.deepEqual(sent.splice(0), [8192]);
  const row = await db.modelRequest.findFirstOrThrow({ where: { source: "scheduled", estimatedUsd: { not: null } } });
  assert.ok(row.estimatedUsd! > 0, "the bounded call is priced rather than refused as unknown");
  const chat = withModelCallSource("chat", () => observeLanguageModel(provider, CHAT_MODEL_REF, () => provider));
  await chat.doGenerate({ prompt });
  assert.deepEqual(sent.splice(0), [undefined], "foreground calls send no cap");
});

const usage = (input: number, output: number) => ({ inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: output, text: output, reasoning: 0 } });
function streamOf(parts: unknown[]) { return { stream: new ReadableStream({ start(controller) { for (const part of parts) controller.enqueue(part); controller.close(); } }) }; }
const userPrompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "Write the whole solution" }] }];
type SeenPart = { type: string; id?: string; delta?: string; finishReason?: { unified: string }; usage?: ReturnType<typeof usage> };

test("provider setup frames are internal and cannot suppress failover when the SDK changes its name", async t => {
  const { clearChatDegradations } = await import("@/lib/models/observe-language");
  t.after(clearChatDegradations);
  const settings = await getModelPreferences();
  settings.chat.fallback = { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" };
  await saveModelPreferences(settings);
  for (const provider of ["compatible.chat", "renamed"]) {
    clearChatDegradations();
    const setup = { type: "raw", rawValue: { choices: [{ index: 0, delta: { role: "assistant" } }] } };
    const primary = new MockLanguageModelV3({ provider, doStream: async () => streamOf([setup,
      { type: "error", error: Object.assign(new Error("Unavailable"), { statusCode: 404 }) }]) });
    const backup = new MockLanguageModelV3({ provider, doStream: async () => streamOf([
      { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Answer" }, { type: "text-end", id: "t" },
      { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage(8, 2) },
    ]) });
    const model = observeLanguageModel(primary, CHAT_MODEL_REF, () => backup);
    const seen: LanguageModelV3StreamPart[] = [];
    for await (const part of (await model.doStream({ prompt: userPrompt })).stream) seen.push(part);
    assert.deepEqual(seen.map(part => part.type), ["text-start", "text-delta", "text-end", "finish"], provider);
  }
});

for (const method of ["doGenerate", "doStream"] as const) {
  test(method + " never reroutes a fallback's tool result after the fallback selection changes", async t => {
    const { clearChatDegradations } = await import("@/lib/models/observe-language");
    clearChatDegradations();
    t.after(clearChatDegradations);
    const settings = await getModelPreferences();
    const fallback = { providerId: "deepseek" as const, modelId: "deepseek-v4-pro" };
    settings.library.push({ ...settings.library[0], ...fallback, modes: ["chat"] });
    settings.chat.fallback = fallback;
    await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
    const recipients: string[] = [];
    const unavailable = async () => {
      recipients.push("primary");
      throw Object.assign(new Error("Unavailable"), { statusCode: 404 });
    };
    const primary = new MockLanguageModelV3({ doGenerate: unavailable, doStream: unavailable });
    const call = { type: "tool-call" as const, toolCallId: "step", toolName: "inspect", input: "{}" };
    const finish = { finishReason: { unified: "tool-calls" as const, raw: "tool_calls" }, usage: usage(10, 5) };
    const model = observeLanguageModel(primary, CHAT_MODEL_REF, ref => {
      recipients.push(ref.modelId);
      return new MockLanguageModelV3({
        doGenerate: async () => ({ content: [call], ...finish, warnings: [] }),
        doStream: async () => streamOf([call, { type: "finish", ...finish }]),
      });
    });
    const next = async (withResult: boolean) => {
      const params = { prompt: withResult ? [
        ...userPrompt, { role: "assistant" as const, content: [{ ...call, input: {} }] },
        { role: "tool" as const, content: [{ type: "tool-result" as const, toolCallId: "step", toolName: "inspect",
          output: { type: "text" as const, value: "local result" } }] },
      ] : userPrompt };
      if (method === "doGenerate") return (await model.doGenerate(params)).content;
      const parts: LanguageModelV3StreamPart[] = [];
      for await (const part of (await model.doStream(params)).stream) parts.push(part);
      return parts;
    };
    assert.ok((await next(false)).some(part => part.type === "tool-call"));
    settings.chat.fallback = method === "doStream" ? null : { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" };
    await saveModelPreferences(settings);
    await assert.rejects(next(true), { code: "CONFLICT" });
    assert.deepEqual(recipients, ["primary", fallback.modelId]);
    assert.equal(await db.modelRequest.count(), 2);
  });
}

test("a failed retry notification cannot prevent a fresh, accounted attempt", async t => {
  const { runInTurn } = await import("@/lib/agent/turn-context");
  skipRetryWaits(t);
  const diagnostics: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { diagnostics.push(args); });
  for (const rejected of [false, true]) {
    let attempts = 0;
    const provider = new MockLanguageModelV3({ doGenerate: async () => {
      if (++attempts === 1) throw Object.assign(new Error("Rate limited"), { statusCode: 429 });
      return { content: [{ type: "text", text: "Ready" }], usage: usage(10, 1), finishReason: { unified: "stop", raw: "stop" }, warnings: [] };
    } });
    await runInTurn({ ended: false, notify(notice) {
      if (notice.state !== "retrying") return;
      const error = new Error("private observer failure");
      if (rejected) return Promise.reject(error);
      throw error;
    } }, async () => {
      const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
      assert.equal((await model.doGenerate({ prompt: userPrompt })).finishReason.unified, "stop");
    });
    assert.equal(attempts, 2);
  }
  assert.deepEqual(diagnostics, [["model.retry.notify_failed"], ["model.retry.notify_failed"]]);
  assert.equal(await db.modelRequest.count({ where: { status: "success" } }), 2);
  assert.equal(await db.modelRequest.count({ where: { status: "error" } }), 2);
});

test("streamed and generated calls keep distinct identities when the provider reuses or omits a valid id", async () => {
  const ids = ["known", "same", "same", "provider:0"];
  const content = ids.flatMap(toolCallId => [
    { type: "tool-call" as const, toolCallId, toolName: "lookup", input: "{}", providerExecuted: true },
    { type: "tool-result" as const, toolCallId, toolName: "lookup", result: "done" },
  ]);
  const finish = { finishReason: { unified: "tool-calls" as const, raw: undefined }, usage: usage(12, 20) };
  const provider = new MockLanguageModelV3({
    doGenerate: async () => ({ content, ...finish, warnings: [] }),
    doStream: async () => streamOf([...content.flatMap<LanguageModelV3StreamPart>(part => part.type === "tool-call" ? [
      { type: "tool-input-start", toolName: part.toolName, id: part.toolCallId },
      { type: "tool-input-end", id: part.toolCallId }, part,
    ] : [part]), { type: "finish", ...finish }]),
  });
  const prompt = [...userPrompt, { role: "assistant" as const,
    content: [{ type: "tool-call" as const, toolName: "lookup", toolCallId: "known", input: {} }] }];
  const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
  const generated = (await model.doGenerate({ prompt })).content;
  const streamed: LanguageModelV3StreamPart[] = [];
  for await (const part of (await model.doStream({ prompt })).stream) streamed.push(part);
  const seen = new Set(["known"]);
  for (const parts of [generated, streamed]) {
    const calls = parts.flatMap(part => part.type === "tool-call" ? [part.toolCallId] : []);
    assert.equal(calls.length, ids.length);
    assert.deepEqual(parts.flatMap(part => part.type === "tool-result" ? [part.toolCallId] : []), calls);
    if (parts === streamed) assert.deepEqual(streamed.flatMap(part => part.type === "tool-input-start" ? [part.id] : []), calls);
    for (const id of calls) {
      assert.match(id, /^[a-zA-Z0-9_-]{1,200}$/);
      assert.ok(!seen.has(id), id);
      seen.add(id);
    }
  }
});

test("batched inputs and asynchronous provider results retain their own call identities", async () => {
  const calls = ["lookup", "read", "lookup"].map(toolName => ({
    type: "tool-call" as const, toolCallId: "reused", toolName, input: "{}", providerExecuted: true,
  }));
  const results = [1, 0, 0, 2].map((index, i) => ({
    type: "tool-result" as const, toolCallId: "reused", toolName: calls[index].toolName,
    result: "done", preliminary: i === 1,
  }));
  const finish = { finishReason: { unified: "tool-calls" as const, raw: undefined }, usage: usage(12, 20) };
  const provider = new MockLanguageModelV3({
    doGenerate: async () => ({ content: [...calls, ...results], ...finish, warnings: [] }),
    doStream: async () => streamOf([
      ...calls.map(call => ({ type: "tool-input-start", toolName: call.toolName.slice(0, 2), id: call.toolCallId })),
      ...calls.map(call => ({ type: "tool-input-end", id: call.toolCallId })),
      ...calls, ...results, { type: "finish", ...finish },
    ]),
  });
  const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
  const generated = (await model.doGenerate({ prompt: userPrompt })).content;
  const streamed: LanguageModelV3StreamPart[] = [];
  for await (const part of (await model.doStream({ prompt: userPrompt })).stream) streamed.push(part);
  for (const parts of [generated, streamed]) {
    const ids = parts.flatMap(part => part.type === "tool-call" ? [part.toolCallId] : []);
    assert.equal(new Set(ids).size, calls.length);
    assert.deepEqual(parts.flatMap(part => part.type === "tool-result" ? [part.toolCallId] : []), [ids[1], ids[0], ids[0], ids[2]]);
    if (parts === streamed) {
      assert.deepEqual(streamed.flatMap(part => part.type === "tool-input-start" ? [part.id] : []), ids);
      assert.deepEqual(streamed.flatMap(part => part.type === "tool-input-end" ? [part.id] : []), ids);
    }
  }
});

test("reasoning before continued text closes the earlier text part and keeps the answer intact", async () => {
  const { CONTINUE_INSTRUCTION } = await import("@/lib/models/continuation");
  const prompts: unknown[] = [];
  const provider = new MockLanguageModelV3({ doStream: async options => {
    prompts.push(options.prompt);
    return (prompts.length === 1
      ? streamOf([{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "int main() {" }, { type: "text-end", id: "t" }, { type: "finish", finishReason: { unified: "length", raw: "length" }, usage: usage(100, 50) }])
      : streamOf([{ type: "stream-start", warnings: [] }, { type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", delta: "resume" }, { type: "reasoning-end", id: "r" },
        { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: " return 0; }" }, { type: "text-end", id: "t" }, { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage(160, 20) }])) as never;
  } });
  const model = withModelCallSource("chat", () => observeLanguageModel(provider, CHAT_MODEL_REF, () => provider));
  const parts: SeenPart[] = [];
  for await (const part of (await model.doStream({ prompt: userPrompt })).stream) parts.push(part as never);
  assert.equal(prompts.length, 2);
  const second = JSON.stringify(prompts[1]);
  assert.ok(second.includes("int main() {") && second.includes(CONTINUE_INSTRUCTION), "the continuation sees what was written");
  const content = parts.filter(part => part.type.startsWith("text-") || part.type.startsWith("reasoning-"));
  assert.deepEqual(content.map(part => part.type), [
    "text-start", "text-delta", "text-end", "reasoning-start", "reasoning-delta", "reasoning-end", "text-start", "text-delta", "text-end",
  ]);
  assert.deepEqual(content.filter(part => part.delta).map(part => part.delta), ["int main() {", "resume", " return 0; }"]);
  assert.ok(content.slice(0, 3).every(part => part.id === "t"));
  assert.notEqual(content[6].id, "t");
  assert.ok(content.slice(6).every(part => part.id === content[6].id));
  const finish = parts.filter(part => part.type === "finish");
  assert.equal(finish.length, 1); assert.equal(finish[0].finishReason!.unified, "stop");
  assert.equal(finish[0].usage!.inputTokens.total, 100, "input stays the step's own prompt");
  assert.equal(finish[0].usage!.outputTokens.total, 70);
  assert.equal(await db.modelRequest.count(), 2, "each request is admitted and recorded");
});

for (const reasoning of [false, true]) test("continued Responses phases survive UI conversion and reload, reasoning=" + reasoning, async () => {
  const { continueTruncated } = await import("@/lib/models/continuation");
  const { reasoningOrigin, textPhaseMetadata, reasoningReplayMetadata } = await import("@/lib/models/reasoning-replay");
  const { stepsOfMessage, getTextFromUIMessage } = await import("@/lib/ai/ui-message");
  const { withSteps } = await import("@/lib/chat/context");
  const { replyPresentation } = await import("@/features/chat/reply-presentation");
  const ref = { providerId: "openai", modelId: "gpt-5.4" } as const;
  const origin = () => reasoningOrigin(ref, ref.modelId, crypto.randomUUID())!;
  const first = origin(), second = origin();
  const phase = textPhaseMetadata({ origin: first, phase: "commentary" });
  const resumed = textPhaseMetadata({ origin: second, phase: "final_answer" });
  const block = (type: string, text: string, providerMetadata: typeof phase) => [
    { type: type + "-start", id: type, providerMetadata },
    { type: type + "-delta", id: type, delta: text },
    { type: type + "-end", id: type, providerMetadata },
  ];
  const initial = streamOf([...block("text", "Before.", phase),
    { type: "finish", finishReason: { unified: "length" }, usage: usage(10, 3) }]);
  const pending: unknown[] = [];
  const model = new MockLanguageModelV3({ doStream: async params => ({
    stream: continueTruncated(initial.stream, params, async next => {
      pending.push(next.prompt.at(-2));
      return streamOf([
        ...reasoning ? block("reasoning", "Check.", reasoningReplayMetadata({ origin: second,
          openai: { itemId: "rs-1", reasoningEncryptedContent: "opaque" } })) : [],
        ...block("text", " After.", resumed), { type: "finish", finishReason: { unified: "stop" }, usage: usage(15, 6) },
      ]);
    }),
  }) });
  const stream = streamText({ model, prompt: "Please answer.", maxRetries: 0 }).toUIMessageStream({ sendReasoning: true });
  let reply: UIMessage | undefined;
  for await (const item of readUIMessageStream({ stream })) reply = item;
  assert.ok(reply);
  assert.equal(getTextFromUIMessage(reply), "Before. After.");
  assert.equal(replyPresentation(reply, "streaming").answering, true);
  const restored = withSteps({ ...reply, parts: [] }, stepsOfMessage(reply.parts));
  assert.deepEqual(restored.parts.flatMap(part => part.type === "text" || part.type === "reasoning"
    ? [[part.type, part.text, part.providerMetadata?.openai?.phase, part.providerMetadata?.riaReasoning?.responseId]] : []), [
    ["text", "Before.", "commentary", first.responseId],
    ...reasoning ? [["reasoning", "Check.", undefined, second.responseId]] : [],
    ["text", " After.", "final_answer", second.responseId],
  ]);
  assert.deepEqual(pending, [{ role: "assistant", content: [{ type: "text", text: "Before.", providerOptions: phase }] }]);
});

test("only the first continued text joins the cut-off block before further reasoning", async () => {
  const block = (type: "text" | "reasoning", id: string, delta: string) => [
    { type: type + "-start", id }, { type: type + "-delta", id, delta }, { type: type + "-end", id },
  ];
  let attempts = 0;
  const provider = new MockLanguageModelV3({ doStream: async () => {
    const first = ++attempts === 1;
    return streamOf([
      ...first ? block("text", "t", "abc") : [
        ...block("text", "t", "de"), ...block("reasoning", "r", "check"), ...block("text", "u", "f"),
      ],
      { type: "finish", finishReason: { unified: first ? "length" : "stop" }, usage: usage(7, 4) },
    ]) as never;
  } });
  const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
  const parts: SeenPart[] = [];
  for await (const part of (await model.doStream({ prompt: userPrompt })).stream) parts.push(part as SeenPart);
  assert.equal(attempts, 2);
  assert.deepEqual(parts.filter(part => part.type !== "finish").map(part => part.type), [
    "text-start", "text-delta", "text-delta", "text-end", "reasoning-start", "reasoning-delta", "reasoning-end",
    "text-start", "text-delta", "text-end",
  ]);
  const text = parts.filter(part => part.type.startsWith("text-"));
  assert.ok(text.slice(0, 4).every(part => part.id === "t"));
  assert.notEqual(text[4].id, "t");
  assert.ok(text.slice(4).every(part => part.id === text[4].id));
  assert.deepEqual(text.map(part => part.delta).filter(Boolean), ["abc", "de", "f"]);
});

for (const timing of ["before the stream returns", "while waiting after headers", "during the first data read"]) {
  test(`a stop ${timing} closes the provider before a stream is handed to the caller`, async t => {
    const { activeAttemptIds, slotUsage } = await import("@/lib/models/call-slots");
    const { removeModel } = await import("@/lib/models/preferences");
    const diagnostics: unknown[][] = [];
    t.mock.method(console, "error", (...args: unknown[]) => diagnostics.push(args));
    const stop = new AbortController(), reason = new DOMException("Stopped", "AbortError");
    const pending = timing === "while waiting after headers";
    let reading!: () => void, source!: ReadableStreamDefaultController<LanguageModelV3StreamPart>;
    const waiting = new Promise<void>(resolve => { reading = resolve; });
    const delta = { type: "text-delta" as const, id: "t", delta: "Late" };
    let pulls = 0;
    const cancellations: unknown[] = [];
    const transport = new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) { source = controller; controller.enqueue({ type: "stream-start", warnings: [] }); },
      pull(controller) {
        if (++pulls > 1) return;
        if (pending) { reading(); return; }
        controller.enqueue(delta);
        if (timing === "during the first data read") stop.abort(reason);
      },
      cancel(value) {
        cancellations.push(value);
        if (pending) throw new Error("Transport cancellation failed");
      },
    }, { highWaterMark: 0 });
    const provider = new MockLanguageModelV3({ doStream: async () => {
      if (timing === "before the stream returns") stop.abort(reason);
      return { stream: transport };
    } });
    const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
    const opening = Promise.resolve(model.doStream({ prompt: userPrompt, abortSignal: stop.signal })).then(async result => {
      await result.stream.cancel().catch(() => undefined);
      return undefined;
    }, error => error);
    let unblocked = false;
    if (pending) {
      await waiting;
      stop.abort(reason);
      await db.modelRequest.findFirstOrThrow();
      // Unblock a broken reader so the regression fails without leaving a lease.
      if (!cancellations.length) { unblocked = true; source.enqueue(delta); }
    }
    const error = await opening;
    await removeModel(CHAT_MODEL_REF);
    assert.equal(error, reason);
    assert.equal(unblocked, false);
    assert.deepEqual(cancellations, [reason]);
    assert.equal(pulls, timing === "before the stream returns" ? 0 : 1);
    assert.equal(transport.locked, false);
    assert.equal(getEventListeners(stop.signal, "abort").length, 0);
    assert.equal(provider.doStreamCalls.length, 1);
    assert.equal((await db.modelRequest.findFirstOrThrow()).status, "aborted");
    assert.equal(activeAttemptIds().size, 0);
    assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
    assert.deepEqual(diagnostics, pending ? [["model.stream.cancel_failed"]] : []);
  });
}

test("a provider cancellation error reaches the reader after the attempt and lease are released", async () => {
  const { activeAttemptIds, slotUsage } = await import("@/lib/models/call-slots");
  const { removeModel } = await import("@/lib/models/preferences");
  const failure = new Error("Transport cancellation failed");
  const transport = new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) { controller.enqueue({ type: "text-delta", id: "t", delta: "First" }); },
    cancel() { throw failure; },
  });
  const provider = new MockLanguageModelV3({ doStream: async () => ({ stream: transport }) });
  const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
  const stop = new AbortController();
  const reader = (await model.doStream({ prompt: userPrompt, abortSignal: stop.signal })).stream.getReader();
  assert.equal(getEventListeners(stop.signal, "abort").length, 1, "the stream owns one listener until it settles");
  await reader.read();
  await assert.rejects(reader.cancel(), failure);
  assert.equal(getEventListeners(stop.signal, "abort").length, 0);
  assert.equal(transport.locked, false);
  assert.equal(activeAttemptIds().size, 0);
  assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
  assert.equal((await db.modelRequest.findFirstOrThrow()).status, "aborted");
  await removeModel(CHAT_MODEL_REF);
});

for (const outcome of ["success", "error"]) {
  test(`reader cancellation joins a stream's pending ${outcome} settlement`, async () => {
    const { activeAttemptIds, slotUsage } = await import("@/lib/models/call-slots");
    const { removeModel } = await import("@/lib/models/preferences");
    let source!: ReadableStreamDefaultController<LanguageModelV3StreamPart>;
    const transport = new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) { source = controller; controller.enqueue({ type: "text-delta", id: "t", delta: "First" }); },
    });
    const provider = new MockLanguageModelV3({ doStream: async () => ({ stream: transport }) });
    const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
    const stop = new AbortController();
    const reader = (await model.doStream({ prompt: userPrompt, abortSignal: stop.signal })).stream.getReader();
    assert.equal(getEventListeners(stop.signal, "abort").length, 1);
    await reader.read();

    let started!: () => void, resume!: () => void;
    const recording = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    let writes = 0;
    const original = db.$transaction;
    db.$transaction = (async (...args) => {
      writes++;
      started();
      await gate;
      return original.apply(db, args);
    }) as typeof db.$transaction;
    try {
      if (outcome === "success") {
        source.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage(11, 3) });
        source.close();
        await reader.read();
      } else source.error(new Error("Transport lost"));
      const reading = reader.read();
      await recording;
      assert.equal(getEventListeners(stop.signal, "abort").length, 0, "a late stop cannot replace a settled transport outcome");
      stop.abort();
      let settled = false;
      const cancelling = reader.cancel().finally(() => { settled = true; }).catch(error => error);
      const row = await db.modelRequest.findFirstOrThrow();
      const during = [settled, row.status, activeAttemptIds().size, slotUsage(), transport.locked];
      resume();
      const error = await cancelling;
      db.$transaction = original;
      await removeModel(CHAT_MODEL_REF);
      assert.equal(error, undefined);
      assert.deepEqual(during, [false, "pending", 1, { inUse: 0, waiting: 0 }, false]);
      assert.equal((await reading).done, true);
      assert.equal(writes, 1);
      assert.equal((await db.modelRequest.findFirstOrThrow()).status, outcome);
      assert.equal(activeAttemptIds().size, 0);
      assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
    } finally { resume(); db.$transaction = original; }
  });
}

const cutOffText: LanguageModelV3StreamPart[] = [
  { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "First" }, { type: "text-end", id: "t" },
  { type: "finish", finishReason: { unified: "length", raw: "length" }, usage: usage(11, 3) },
];

test("a continuation must add answer text before a normal stop can clear the output limit", async () => {
  const { continueTruncated } = await import("@/lib/models/continuation");
  const { reasoningOrigin, textPhaseMetadata } = await import("@/lib/models/reasoning-replay");
  const origin = reasoningOrigin({ providerId: "openai", modelId: "sample" }, "sample", crypto.randomUUID())!;
  const commentary = textPhaseMetadata({ origin, phase: "commentary" });
  const late = { riaDisplay: { phase: "commentary" } };
  const [start, delta, end] = [
    { type: "text-start", id: "note" }, { type: "text-delta", id: "note", delta: "Checking." }, { type: "text-end", id: "note" },
  ] as const;
  const interleaved = (answer: string) => [
    start, { type: "text-start", id: "answer" }, { type: "text-delta", id: "answer", delta: answer }, delta,
    { ...end, providerMetadata: late }, { type: "text-end", id: "answer" },
  ];
  for (const [parts, reason, expected] of [
    [[], "stop", "length"],
    [[{ ...start, providerMetadata: commentary }, delta, end], "stop", "length"],
    [[start, { ...delta, providerMetadata: commentary }, end], "stop", "length"],
    [interleaved(" \t\n"), "stop", "length"],
    [interleaved(" last"), "stop", "stop"],
    [[start, delta, { ...end, providerMetadata: { riaDisplay: { phase: "final_answer" } } }], "stop", "stop"],
    [[{ type: "tool-call", toolName: "inspect", toolCallId: "go", input: "{}" }], "tool-calls", "tool-calls"],
    [[], "content-filter", "content-filter"],
    [[], "error", "error"],
  ] as const) {
    let calls = 0;
    const stream = continueTruncated(streamOf(cutOffText).stream, { prompt: userPrompt }, async () => {
      calls++;
      return streamOf([...parts, { type: "finish", finishReason: { unified: reason, raw: reason }, usage: usage(17, 2) }]);
    }, undefined, { preventsContinuation: false, phaseAtTextEnd: true });
    const seen: LanguageModelV3StreamPart[] = [];
    for await (const part of stream) seen.push(part);
    assert.equal(calls, 1);
    assert.deepEqual(seen.flatMap(part => part.type === "finish" ? [part.finishReason] : []), [{ unified: expected, raw: expected }]);
    assert.deepEqual(seen.map(part => part.type), ["text-start", "text-delta", "text-end", ...parts.map(part => part.type), "finish"]);
  }
});

test("an empty last continuation keeps all earlier fragments and charges each attempt once", async () => {
  const streams = [
    streamOf(cutOffText),
    streamOf([{ type: "text-start", id: "b" }, { type: "text-delta", id: "b", delta: " second" }, { type: "text-end", id: "b" },
      { type: "finish", finishReason: { unified: "length", raw: "length" }, usage: usage(21, 5) }]),
    streamOf([{ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage(32, 1) }]),
  ];
  const provider = new MockLanguageModelV3({ doStream: async () => streams.shift() ?? assert.fail("Unexpected extra request") });
  const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
  const result = streamText({ model, prompt: "Continue.", maxRetries: 0 });
  await result.consumeStream();
  assert.equal(await result.text, "First second");
  assert.equal(await result.finishReason, "length");
  assert.equal((await result.usage).inputTokens, 11);
  assert.equal((await result.usage).outputTokens, 9);
  assert.equal(provider.doStreamCalls.length, 3);
  assert.deepEqual(await db.modelRequest.findMany({ orderBy: { inputTokens: "asc" }, select: { inputTokens: true, outputTokens: true } }),
    [{ inputTokens: 11, outputTokens: 3 }, { inputTokens: 21, outputTokens: 5 }, { inputTokens: 32, outputTokens: 1 }]);
});

test("a continuation drains the previous transport and settles its usage before reusing a single slot", async () => {
  const { runInTurn } = await import("@/lib/agent/turn-context");
  const { activeAttemptIds, slotUsage } = await import("@/lib/models/call-slots");
  await limits({ maxConcurrent: 1 });
  let calls = 0;
  let prior: string[] = [];
  const provider = new MockLanguageModelV3({ doStream: async () => {
    if (++calls === 1) return streamOf([...cutOffText, { type: "raw", rawValue: "trailer" }]);
    prior = (await db.modelRequest.findMany({ select: { status: true } })).map(row => row.status).sort();
    return streamOf([{ type: "text-start", id: "s" }, { type: "text-delta", id: "s", delta: " last" },
      { type: "text-end", id: "s" }, { type: "finish", finishReason: { unified: "stop" }, usage: usage(27, 2) }]);
  } });
  const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
  const stop = new AbortController();
  const parts: LanguageModelV3StreamPart[] = [];
  await runInTurn({ ended: false, notify(notice) {
    if (notice.state === "queued") stop.abort(new Error("Continuation waited for its own previous call"));
  } }, async () => {
    const result = await model.doStream({ prompt: userPrompt, abortSignal: stop.signal, includeRawChunks: true });
    for await (const part of result.stream) parts.push(part);
  });
  assert.deepEqual(prior, ["pending", "success"]);
  assert.deepEqual(parts.flatMap(part => part.type === "text-delta" ? [[part.id, part.delta]] : []), [["t", "First"], ["t", " last"]]);
  assert.deepEqual(parts.flatMap(part => part.type === "raw" ? [part.rawValue] : []), ["trailer"]);
  assert.equal(await db.modelRequest.count({ where: { status: "success" } }), 2);
  assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
  assert.equal(activeAttemptIds().size, 0);
});

for (const owner of ["reader", "turn"]) {
  test(`stopping the ${owner} while opening a continuation retires the late stream and its model lease`, async () => {
    const { activeAttemptIds, slotUsage } = await import("@/lib/models/call-slots");
    const { removeModel } = await import("@/lib/models/preferences");
    await limits({ maxConcurrent: 1 });
    let started!: () => void, resume!: () => void;
    const submitted = new Promise<void>(resolve => { started = resolve; });
    const pending = new Promise<void>(resolve => { resume = resolve; });
    let calls = 0, cancellations = 0, signal: AbortSignal | undefined;
    const provider = new MockLanguageModelV3({ doStream: async options => {
      if (++calls === 1) return streamOf(cutOffText);
      signal = options.abortSignal;
      started();
      await pending;
      // A transport can return a stream even after receiving the stop.
      return { stream: new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) { controller.enqueue({ type: "text-delta", id: "late", delta: "Late" }); },
        cancel() { cancellations++; },
      }) };
    } });
    const turn = new AbortController();
    const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
    const reader = (await model.doStream({ prompt: userPrompt, abortSignal: turn.signal })).stream.getReader();
    await reader.read();
    await reader.read();
    const reading = reader.read();
    await submitted;
    const reason = new DOMException("Stopped", "AbortError");
    if (owner === "reader") await reader.cancel(reason);
    else turn.abort(reason);
    resume();
    assert.equal(signal?.reason, reason);
    if (owner === "reader") assert.equal((await reading).done, true);
    else await assert.rejects(reading, reason);
    // Removal waits for the late stream's cancellation and settlement.
    await removeModel(CHAT_MODEL_REF);
    assert.equal(calls, 2);
    assert.equal(cancellations, 1);
    assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
    assert.equal(activeAttemptIds().size, 0);
    assert.equal(await db.modelRequest.count({ where: { status: "success" } }), 1);
    assert.equal(await db.modelRequest.count({ where: { status: "aborted" } }), 1);
  });
}

test("a transport error after a length chunk prevents a follow-up call", async () => {
  const { continueTruncated } = await import("@/lib/models/continuation");
  const error = new Error("Connection lost");
  const source = new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) { for (const part of cutOffText) controller.enqueue(part); },
    pull(controller) { controller.error(error); },
  }, { highWaterMark: 0 });
  let calls = 0;
  const result = continueTruncated(source, { prompt: userPrompt }, async () => { calls++; return streamOf([]); });
  await assert.rejects(async () => { for await (const _part of result) { /* Read through the terminal error. */ } }, error);
  assert.equal(calls, 0);
  assert.equal(source.locked, false);
});

test("a failed continuation cannot restart the answer on the fallback", async t => {
  const { clearChatDegradations } = await import("@/lib/models/observe-language");
  clearChatDegradations();
  t.after(clearChatDegradations);
  const settings = await getModelPreferences();
  settings.chat.fallback = { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" };
  await saveModelPreferences(settings);
  const cut = streamOf([{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Part one." },
    { type: "text-end", id: "t" }, { type: "finish", finishReason: { unified: "length" }, usage: usage(100, 5) }]);
  const unavailable = Object.assign(new Error("Continuation unavailable"), { statusCode: 404 });
  let calls = 0, switches = 0;
  const primary = new MockLanguageModelV3({ doStream: async () => {
    if (calls++) throw unavailable;
    return cut as never;
  } });
  const backup = new MockLanguageModelV3({ doStream: async () => streamOf([
    { type: "finish", finishReason: { unified: "stop" }, usage: usage(30, 1) },
  ]) as never });
  const model = observeLanguageModel(primary, CHAT_MODEL_REF, () => backup, { onSwitch: async () => { switches++; return userPrompt; } });
  let text = "";
  await assert.rejects(async () => {
    for await (const part of (await model.doStream({ prompt: userPrompt })).stream) if (part.type === "text-delta") text += part.delta;
  }, unavailable);
  assert.equal(text, "Part one.");
  assert.equal(calls, 2);
  assert.equal(switches, 0);
  assert.equal(backup.doStreamCalls.length, 0);
  assert.equal(await db.modelRequest.count({ where: { modelId: CHAT_MODEL_REF.modelId, status: "error" } }), 1);
  assert.equal(await db.modelRequest.count(), 2);
});

test("a fallback that started the answer keeps its continuation and retries when settings change", async t => {
  const { clearChatDegradations } = await import("@/lib/models/observe-language");
  const { CONTINUE_INSTRUCTION } = await import("@/lib/models/continuation");
  clearChatDegradations();
  t.after(clearChatDegradations);
  const settings = await getModelPreferences();
  const fallback = { providerId: "openrouter" as const, modelId: "google/gemini-3-flash-preview" };
  settings.chat.fallback = fallback;
  await saveModelPreferences(settings);
  const primary = new MockLanguageModelV3({ doStream: async () => { throw Object.assign(new Error("Unavailable"), { statusCode: 404 }); } });
  const prompts: string[] = [];
  const backup = new MockLanguageModelV3({ doStream: async ({ prompt }) => {
    prompts.push(JSON.stringify(prompt));
    const first = prompts.length === 1;
    if (first) {
      settings.chat.fallback = null;
      await saveModelPreferences(settings);
    }
    if (prompts.length === 2) throw Object.assign(new Error("Throttled"), { statusCode: 429, responseHeaders: { "Retry-After": "0" } });
    return streamOf([{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: first ? "First" : " last" },
      { type: "text-end", id: "t" }, { type: "finish", finishReason: { unified: first ? "length" : "stop" }, usage: usage(first ? 100 : 160, 5) }]) as never;
  } });
  const switches: string[] = [];
  const model = observeLanguageModel(primary, CHAT_MODEL_REF, () => backup, { onSwitch: async ref => { switches.push(ref.modelId); return userPrompt; } });
  const parts: SeenPart[] = [];
  for await (const part of (await model.doStream({ prompt: userPrompt })).stream) parts.push(part as never);
  assert.deepEqual(switches, [fallback.modelId]);
  assert.equal(parts.map(part => part.delta).join(""), "First last");
  assert.equal(parts.at(-1)?.usage?.inputTokens.total, 100);
  assert.equal(prompts.length, 3);
  assert.ok(prompts[1].includes("First") && prompts[1].includes(CONTINUE_INSTRUCTION));
  assert.equal(prompts[2], prompts[1]);
  assert.equal(await db.modelRequest.count({ where: { modelId: fallback.modelId, fallback: true } }), 3);
  assert.equal(await db.modelRequest.count(), 4);
});

test("a cut-off tool call is never continued and continuations are bounded", async () => {
  const { MAX_CONTINUATIONS } = await import("@/lib/models/continuation");
  let calls = 0;
  const truncatedTool = new MockLanguageModelV3({ doStream: async () => { calls++; return streamOf([{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Editing" }, { type: "text-end", id: "t" },
    { type: "tool-input-start", id: "c", toolName: "editFile" }, { type: "tool-input-delta", id: "c", delta: "{\"path\":" }, { type: "finish", finishReason: { unified: "length", raw: "length" }, usage: usage(10, 10) }]) as never; } });
  const tool = withModelCallSource("chat", () => observeLanguageModel(truncatedTool, CHAT_MODEL_REF, () => truncatedTool));
  const toolParts: SeenPart[] = [];
  for await (const part of (await tool.doStream({ prompt: userPrompt })).stream) toolParts.push(part as never);
  assert.equal(calls, 1); assert.equal(toolParts.at(-1)!.finishReason!.unified, "length");

  calls = 0;
  const endless = new MockLanguageModelV3({ doStream: async () => { calls++; return streamOf([{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "more " }, { type: "text-end", id: "t" }, { type: "finish", finishReason: { unified: "length", raw: "length" }, usage: usage(10, 10) }]) as never; } });
  const model = withModelCallSource("chat", () => observeLanguageModel(endless, CHAT_MODEL_REF, () => endless));
  const parts: SeenPart[] = [];
  for await (const part of (await model.doStream({ prompt: userPrompt })).stream) parts.push(part as never);
  assert.equal(calls, 1 + MAX_CONTINUATIONS);
  assert.equal(parts.at(-1)!.finishReason!.unified, "length", "a still-incomplete answer keeps its length finish");
});

test("a one-attempt summary spends one admission even with a retryable error and a configured fallback", async () => {
  const settings = await getModelPreferences();
  settings.chat.fallback = { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" };
  await saveModelPreferences(settings);
  const slowDown = Object.assign(new Error("rate limited"), { statusCode: 429, responseHeaders: { "Retry-After": "0" } });
  let submissions = 0;
  const provider = new MockLanguageModelV3({ doGenerate: async () => {
    submissions++;
    throw slowDown;
  } });
  const model = withModelCallSource("summary", () => observeLanguageModel(provider, CHAT_MODEL_REF, () => {
    throw new Error("The fallback adapter must not be resolved");
  }, { singleAttempt: true }));
  await assert.rejects(async () => model.doGenerate({ prompt: userPrompt }), { message: slowDown.message });
  assert.equal(submissions, 1);
  const rows = await db.modelRequest.findMany({ select: { modelId: true, source: true, status: true, fallback: true } });
  assert.deepEqual(rows, [{ modelId: CHAT_MODEL_REF.modelId, source: "summary", status: "error", fallback: false }]);
});

for (const method of ["doGenerate", "doStream"] as const) {
  test(`a local admission write failure cannot dispatch ${method} to a backup model`, async t => {
    const { clearChatDegradations } = await import("@/lib/models/observe-language");
    clearChatDegradations();
    t.after(clearChatDegradations);
    const settings = await getModelPreferences();
    settings.chat.fallback = { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" };
    await saveModelPreferences(settings);
    await db.$executeRawUnsafe(`CREATE TRIGGER refuse_primary BEFORE INSERT ON model_requests
      WHEN NEW.fallback = 0 BEGIN SELECT RAISE(ABORT, 'cannot record admission'); END`);
    t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER refuse_primary"); });
    const fail = async () => { throw Object.assign(new Error("unexpected submission"), { statusCode: 400 }); };
    const provider = new MockLanguageModelV3({ doStream: fail, doGenerate: fail });
    let switches = 0;
    const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider, {
      onSwitch: async () => { switches++; return undefined; },
    });
    await assert.rejects(async () => model[method]({ prompt: userPrompt }));
    assert.equal(switches, 0);
    assert.equal(provider.doStreamCalls.length + provider.doGenerateCalls.length, 0);
    assert.equal(await db.modelRequest.count(), 0);
  });

  test(`cancellation after admission blocks ${method} without a separate access callback`, async t => {
    const stop = new AbortController();
    const transaction = db.$transaction;
    t.after(() => { db.$transaction = transaction; });
    db.$transaction = (async (...args) => {
      const result = await transaction.apply(db, args);
      if (await db.modelRequest.count({ where: { status: "pending" } })) stop.abort();
      return result;
    }) as typeof db.$transaction;
    const fail = async () => { throw stop.signal.reason; };
    const provider = new MockLanguageModelV3({ doStream: fail, doGenerate: fail });
    const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
    await assert.rejects(async () => model[method]({ prompt: userPrompt, abortSignal: stop.signal }), { name: "AbortError" });
    assert.equal(provider.doStreamCalls.length + provider.doGenerateCalls.length, 0);
    assert.deepEqual((await db.modelRequest.findMany()).map(row => row.status), ["aborted"]);
  });

  test(`a local access check failure never retries or switches the provider for ${method}`, async t => {
    skipRetryWaits(t);
    const settings = await getModelPreferences();
    settings.chat.fallback = { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" };
    await saveModelPreferences(settings);
    const stopped = new Error("Sub-agent execution stopped");
    let checks = 0;
    const provider = new MockLanguageModelV3();
    const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider, {
      beforeSubmit: async () => { checks++; throw stopped; },
    });
    await assert.rejects(async () => model[method]({ prompt: userPrompt }), stopped);
    assert.equal(checks, 1);
    assert.equal(provider.doStreamCalls.length + provider.doGenerateCalls.length, 0);
    assert.equal(await db.modelRequest.count(), 1);
  });
}

test("a retry checks access again before sending the prepared chat prompt", async () => {
  const { ApiError } = await import("@/lib/server/api-error");
  let authorized = true;
  let submissions = 0;
  const offline = new MockLanguageModelV3({ doStream: async () => {
    submissions++;
    authorized = false;
    throw Object.assign(new Error("rate limited"), { statusCode: 429, responseHeaders: { "Retry-After": "0" } });
  } });
  const model = observeLanguageModel(offline, CHAT_MODEL_REF, () => offline, {
    beforeSubmit: async () => { if (!authorized) throw new ApiError({ code: "FORBIDDEN", message: "Workspace changed." }); },
  });
  await assert.rejects(async () => model.doStream({ prompt: userPrompt }), { code: "FORBIDDEN" });
  assert.equal(submissions, 1);
});

test("transient failures are retried after Retry-After, other failures are not, and background calls only without a money ceiling", async t => {
  // The waits between attempts are what Retry-After decides, so those are what is
  // checked: the call's total time also covers recording each attempt, which a
  // busy machine can stretch past any fixed budget.
  const waits: number[] = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((handler: () => void, ms?: number, ...args: unknown[]) => {
    if (new Error().stack?.includes("waitForRetry")) waits.push(ms ?? 0);
    return schedule(handler, ms, ...args);
  }) as typeof setTimeout);
  let calls = 0;
  const rateLimited = new MockLanguageModelV3({ doGenerate: async () => {
    if (calls++ < 2) throw Object.assign(new Error("rate limited"), { statusCode: 429, responseHeaders: { "Retry-After": "0" } });
    return { content: [{ type: "text", text: "ok" }], finishReason: { unified: "stop", raw: "stop" }, usage: usage(1, 1), warnings: [] };
  } });
  const chat = withModelCallSource("chat", () => observeLanguageModel(rateLimited, CHAT_MODEL_REF, () => rateLimited));
  await chat.doGenerate({ prompt: userPrompt });
  assert.equal(calls, 3); assert.deepEqual(waits, [0, 0], "Retry-After: 0 is honoured instead of the backoff");
  assert.deepEqual((await db.modelRequest.findMany({ orderBy: { createdAt: "asc" } })).map(row => row.status), ["error", "error", "success"]);

  calls = 0;
  const invalid = new MockLanguageModelV3({ doGenerate: async () => { calls++; throw Object.assign(new Error("bad request"), { statusCode: 400 }); } });
  await assert.rejects(async () => withModelCallSource("chat", () => observeLanguageModel(invalid, CHAT_MODEL_REF, () => invalid)).doGenerate({ prompt: userPrompt }));
  assert.equal(calls, 1);

  // An unattended call is retried like any other, unless a money ceiling is set:
  // then every attempt spends the allowance, and it is not.
  calls = 0;
  const busy = new MockLanguageModelV3({ doGenerate: async () => {
    if (calls++ < 2) throw Object.assign(new Error("rate limited"), { statusCode: 429, responseHeaders: { "Retry-After": "0" } });
    return { content: [{ type: "text", text: "ok" }], finishReason: { unified: "stop", raw: "stop" }, usage: usage(1, 1), warnings: [] };
  } });
  await withModelCallSource("scheduled", () => observeLanguageModel(busy, CHAT_MODEL_REF, () => busy)).doGenerate({ prompt: userPrompt });
  assert.equal(calls, 3, "without a ceiling a background call is retried");
  const preferences = await getModelPreferences();
  await saveModelPreferences({ ...preferences, rates: { ["openrouter:" + CHAT_MODEL_REF.modelId]: { inputPerMillion: 1, outputPerMillion: 10, perRequest: null } } });
  await limits({ backgroundMaxEstimatedUsd: 1 });
  calls = 0;
  const unavailable = new MockLanguageModelV3({ doGenerate: async () => { calls++; throw Object.assign(new Error("unavailable"), { statusCode: 503 }); } });
  await assert.rejects(async () => withModelCallSource("scheduled", () => observeLanguageModel(unavailable, CHAT_MODEL_REF, () => unavailable)).doGenerate({ prompt: userPrompt }));
  assert.equal(calls, 1, "under a money ceiling each background attempt spends the allowance, so it is not retried");

  const { retryDelay, MAX_RETRY_DELAY_MS, MAX_BACKOFF_MS, MODEL_RETRIES, QUICK_RETRIES } = await import("@/lib/models/model-retry");
  assert.equal(MODEL_RETRIES, 10);
  assert.equal(QUICK_RETRIES, 3);
  const noJitter = () => 0, fullJitter = () => 1;
  const slowDown = Object.assign(new Error("slow down"), { statusCode: 429 });
  assert.deepEqual([0, 1, 2].map(retries => retryDelay(slowDown, retries, undefined, MODEL_RETRIES, noJitter)), [500, 1000, 2000], "without Retry-After the backoff doubles from half a second");
  assert.equal(retryDelay(slowDown, 9, undefined, MODEL_RETRIES, noJitter), MAX_BACKOFF_MS, "and stops growing at 32 seconds");
  assert.equal(retryDelay(slowDown, 0, undefined, MODEL_RETRIES, fullJitter), 625, "with up to a quarter more at random");
  for (const status of [408, 409, 500, 529]) assert.notEqual(retryDelay(Object.assign(new Error("transient"), { statusCode: status }), 0), null, `${status} is retried`);
  for (const status of [400, 401, 403, 422]) assert.equal(retryDelay(Object.assign(new Error("refused"), { statusCode: status }), 0), null, `${status} is not`);
  assert.equal(retryDelay(Object.assign(new Error("transient"), { statusCode: 503 }), 0, AbortSignal.abort()), null, "a stopped call is not retried");
  assert.equal(retryDelay(Object.assign(new Error("slow down"), { statusCode: 429, responseHeaders: { "retry-after": String(MAX_RETRY_DELAY_MS / 1000 + 1) } }), 0), null, "a longer requested wait is not held");
  assert.equal(retryDelay(Object.assign(new Error("missing"), { statusCode: 404 }), 0), null);
  assert.equal(retryDelay(Object.assign(new Error("down"), { statusCode: 503 }), MODEL_RETRIES), null, "retries are bounded");
  assert.notEqual(retryDelay(Object.assign(new Error("down"), { statusCode: 503 }), QUICK_RETRIES), null, "the last model is waited for longer");
  assert.equal(retryDelay(Object.assign(new Error("down"), { statusCode: 503 }), QUICK_RETRIES, undefined, QUICK_RETRIES), null, "while a fallback could answer, the retries are quick");
});

test("a streamed call ends when the provider goes quiet, not after a fixed total", async () => {
  const { streamDeadline } = await import("@/lib/models/call-deadlines");
  const deadline = streamDeadline(undefined, 50, 10_000);
  for (let i = 0; i < 4; i++) { await new Promise(resolve => setTimeout(resolve, 30)); deadline.touch(); }
  assert.equal(deadline.signal.aborted, false, "steady chunks keep a call alive past the idle window");
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(deadline.signal.aborted, true);
  assert.equal((deadline.signal.reason as DOMException).name, "TimeoutError");
  deadline.dispose();
  const cancelled = new AbortController(), linked = streamDeadline(cancelled.signal, 1000, 10_000);
  cancelled.abort(); assert.equal(linked.signal.aborted, true); linked.dispose();
});

for (const partial of [true, false]) test("a transient failure only retries an unstarted completion, partial=" + partial, async t => {
  skipRetryWaits(t);
  const { getChatModel } = await import("@/lib/ai/client");
  const header = { id: "first", model: CHAT_MODEL_REF.modelId, created: 123, object: "chat.completion" };
  const choice = (content: string) => ({ index: 0, message: { role: "assistant", content }, finish_reason: "stop" });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => Response.json(++calls === 1
    ? { ...header, error: { code: 503, message: "Unavailable" }, choices: partial ? [choice("Partial")] : [] }
    : { ...header, id: "next", choices: [choice("Recovered")] }));
  const result = getChatModel(CHAT_MODEL_REF).doGenerate({ prompt: userPrompt });
  if (partial) await assert.rejects(async () => result, { statusCode: 503 });
  else assert.equal((await result).finishReason.unified, "stop");
  assert.equal(calls, partial ? 1 : 2);
  assert.equal(await db.modelRequest.count(), calls);
});

for (const [phase, delta, together] of [
  ["setup", { role: "assistant" }],
  ["encrypted reasoning", { reasoning_details: [{ type: "reasoning.encrypted", data: "opaque" }] }],
  ["a partial tool", { tool_calls: [{ index: 0, id: "first", type: "function", function: { name: "rea", arguments: "{" } }] }],
  ["text beside the error", { content: "partial" }, true],
  ["a refusal beside the error", { refusal: "declined" }, true],
  ["encrypted reasoning beside the error", { reasoning_details: [{ type: "reasoning.encrypted", data: "opaque" }] }, true],
] as const) {
  test("runtime overflow recovery after " + phase + " respects whether model output started", async t => {
    const { createModelRuntime } = await import("@/lib/agent/model-runtime");
    const { getChatModel } = await import("@/lib/ai/client");
    const { isContextOverflow } = await import("@/lib/models/context-overflow");
    const { providerStatusOf } = await import("@/lib/models/provider-errors");
    const runtime = createModelRuntime({});
    const outputTokens = phase === "setup" ? 0 : 3;
    let requests = 0, refits = 0;
    t.mock.method(globalThis, "fetch", async () => {
      const header = { id: "response-" + ++requests, model: CHAT_MODEL_REF.modelId, object: "chat.completion.chunk", created: 123 };
      const output = { choices: [{ index: 0, delta }] };
      const failure = { error: { code: "context_length_exceeded" }, usage: { prompt_tokens: 21, completion_tokens: outputTokens, cost: 0.02 } };
      const events = requests === 1 ? (together ? [{ ...output, ...failure }] : [output, failure])
        : [{ choices: [{ index: 0, delta: { content: "Recovered" }, finish_reason: "stop" }] }];
      return new Response(events.map(event => "data: " + JSON.stringify({ ...header, ...event }) + "\n\n").join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    });
    const model = getChatModel(CHAT_MODEL_REF, { beforeSubmit: runtime.requirePermission });
    const submit = (prompt: typeof userPrompt) => model.doStream({ prompt,
      tools: [{ type: "function", name: "read", inputSchema: { type: "object" } }] });
    const read = async () => {
      const { stream } = await runtime.recover(() => submit(userPrompt), async () => {
        refits++;
        return [{ role: "user" as const, content: [{ type: "text" as const, text: "Shorter" }] }];
      }, submit);
      let text = "";
      for await (const part of stream) if (part.type === "text-delta") text += part.delta;
      return text;
    };
    if (phase === "setup") assert.equal(await read(), "Recovered");
    else await assert.rejects(read, error => !isContextOverflow(error) && providerStatusOf(error) === 400);
    assert.equal(refits, phase === "setup" ? 1 : 0);
    assert.equal(requests, 1 + refits);
    assert.equal(await db.modelRequest.count(), requests);
    assert.equal(await db.modelRequest.count({ where: { status: "error", inputTokens: 21, outputTokens, costUsd: 0.02 } }), 1);
    assert.equal(await db.modelRequest.count({ where: { status: "success" } }), refits);
  });
}
