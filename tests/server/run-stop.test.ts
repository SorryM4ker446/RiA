import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, providerState, resetProviderState } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { startRun, reserveRunStep, finishRun } = await import("@/lib/agent/runs");
const { onTurnEvent } = await import("@/lib/chat/live-turns");
const chat = await import("@/app/api/chat/route");
const records = await import("@/app/api/conversations/[id]/runs/route");
const { observeLanguageModel } = await import("@/lib/models/observe-language");
const { acquireSlot, activeAttemptIds, setSlotCapacity, slotUsage } = await import("@/lib/models/call-slots");

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  resetProviderState();
  globalThis.__riaRateLimitStore?.clear();
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

const post = (path: string, body: unknown) => new NextRequest(`http://localhost/api/${path}`, {
  method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body),
});
const stop = (id: string, runId?: string) => records.POST(post(`conversations/${id}/runs`, { action: "stop", runId }), { params: Promise.resolve({ id }) });

for (const reason of ["cost-budget", "deadline-exceeded"] as const) {
  test(`a chat waiting for model capacity respects ${reason} before its first submission`, async t => {
    const { id: chatId } = await db.chat.create({ data: { title: "Waiting" } });
    const outcomes: string[] = [];
    let waiting!: () => void;
    const queued = new Promise<void>(resolve => { waiting = resolve; });
    t.after(onTurnEvent(event => {
      if (event.chatId !== chatId) return;
      if (event.type === "turn-queued") waiting();
      if (event.type === "turn-finished") outcomes.push(event.outcome);
    }));
    let sent = 0;
    const original = languageModel.doStream.bind(languageModel);
    t.mock.method(languageModel, "doStream", (options: Parameters<typeof original>[0]) => { sent++; return original(options); });
    providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
    setSlotCapacity(async () => 1);
    const release = await acquireSlot({ priority: "foreground" });
    t.after(() => { release(); setSlotCapacity(async () => (await (await import("@/lib/models/preferences")).getModelPreferences()).callLimits.maxConcurrent); });
    const response = await chat.POST(post("chat", { chatId, model: CHAT_MODEL_REF,
      messages: [{ id: "message", role: "user", parts: [{ type: "text", text: "Answer" }] }] }));
    const runId = response.headers.get("x-chat-run-id")!;
    assert.ok(runId);
    const reading = response.text();
    await Promise.race([queued, reading.then(() => { throw new Error("Turn ended before queuing"); })]);
    await db.agentRun.update({ where: { id: runId }, data: reason === "cost-budget"
      ? { maxCostUsd: 1, spentCostUsd: 1 } : { deadlineMs: 1, startedAt: new Date(0) } });
    release();
    await reading;
    assert.equal(sent, 0);
    assert.deepEqual(outcomes, ["failed"]);
    const run = await db.agentRun.findUniqueOrThrow({ where: { id: runId } });
    assert.deepEqual([run.status, run.stopReason], ["failed", reason]);
    assert.equal(await db.modelRequest.count({ where: { usageId: runId, status: "pending" } }), 0);
    assert.equal(await db.message.count({ where: { chatId, role: "assistant", status: "success" } }), 0);
    assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
  });
}

test("the execution panel must name its own run and cannot cancel a different or newer one", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Records" } });
  const other = await db.chat.create({ data: { title: "Another chat" } });
  const first = await startRun({ chatId, goal: "First" });
  await finishRun(first.id, "succeeded");
  const current = await startRun({ chatId, goal: "Second" });
  await reserveRunStep({ runId: current.id, toolName: "check" });
  assert.equal((await stop(chatId)).status, 400);
  assert.equal((await stop(other.id, current.id)).status, 404);
  assert.equal((await stop(chatId, first.id)).status, 404);
  const read = () => db.agentRun.findUniqueOrThrow({ where: { id: current.id }, include: { steps: true } });
  assert.equal((await read()).status, "running");
  const response = await stop(chatId, current.id);
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.deepEqual([data.id, data.status], [current.id, "cancelled"]);
  assert.equal((await read()).steps[0].state, "cancelled");
  const newer = await startRun({ chatId, goal: "Third" });
  assert.equal((await stop(chatId, current.id)).status, 404);
  assert.equal((await db.agentRun.findUniqueOrThrow({ where: { id: newer.id } })).status, "running");
});

test("stopping from execution records also stops the bound live response and publishes one stopped outcome", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Live response" } });
  const previous = await startRun({ chatId, goal: "Old record" });
  const outcomes: string[] = [];
  t.after(onTurnEvent(event => { if (event.type === "turn-finished" && event.chatId === chatId) outcomes.push(event.outcome); }));
  let release!: () => void;
  providerState.streamGate = new Promise<void>(resolve => { release = resolve; });
  const response = await chat.POST(post("chat", { chatId, model: CHAT_MODEL_REF,
    messages: [{ id: "message", role: "user", parts: [{ type: "text", text: "Answer" }] }] }));
  const runId = response.headers.get("x-chat-run-id");
  const reading = response.text();
  try {
    assert.ok(runId);
    assert.equal((await stop(chatId, previous.id)).status, 409);
    assert.equal((await stop(chatId, runId)).status, 200);
  } finally {
    release();
    await reading;
  }
  assert.deepEqual(outcomes, ["stopped"]);
  assert.equal((await db.agentRun.findUniqueOrThrow({ where: { id: runId } })).status, "cancelled");
});

async function stopStalledResponse(t: TestContext, rejectsCancel: boolean) {
  const { removeModel } = await import("@/lib/models/preferences");
  const { id: chatId } = await db.chat.create({ data: { title: "Partial response" } });
  const diagnostics: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => diagnostics.push(args));
  const outcomes: string[] = [];
  t.after(onTurnEvent(event => { if (event.type === "turn-finished" && event.chatId === chatId) outcomes.push(event.outcome); }));
  let source!: ReadableStreamDefaultController<LanguageModelV3StreamPart>, waiting!: () => void;
  const stalled = new Promise<void>(resolve => { waiting = resolve; });
  const cancelled: unknown[] = [];
  const transport = new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      source = controller;
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "t" });
      controller.enqueue({ type: "text-delta", id: "t", delta: "Delivered text " });
    },
    pull() { waiting(); },
    async cancel(reason) {
      cancelled.push(reason);
      if (rejectsCancel) throw new Error("Private provider detail");
    },
  }, { highWaterMark: 0 });
  let signal: AbortSignal | undefined;
  const provider = t.mock.method(languageModel, "doStream", async (options: Parameters<typeof languageModel.doStream>[0]) => {
    signal = options.abortSignal;
    return { stream: transport };
  });
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);

  const response = await chat.POST(post("chat", { chatId, model: CHAT_MODEL_REF,
    messages: [{ id: "message", role: "user", parts: [{ type: "text", text: "Answer" }] }] }));
  const runId = response.headers.get("x-chat-run-id");
  assert.ok(runId);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let output = "";
  while (!output.includes("Delivered")) {
    const item = await reader.read();
    assert.equal(item.done, false);
    output += item.value;
  }
  await stalled;
  assert.equal(transport.locked, true);
  assert.deepEqual(slotUsage(), { inUse: 1, waiting: 0 });
  const stopped = await stop(chatId, runId);
  // Unstick a broken implementation so the test can still close the database.
  const forced = !cancelled.length;
  if (forced) source.close();
  while (!(await reader.read()).done) { /* drain the turn */ }
  reader.releaseLock();
  await removeModel(CHAT_MODEL_REF);
  assert.equal(stopped.status, 200);
  assert.equal(forced, false);
  assert.equal(signal?.aborted, true);
  assert.deepEqual(cancelled, [signal?.reason]);
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(transport.locked, false);
  assert.deepEqual(outcomes, ["stopped"]);
  assert.equal((await db.agentRun.findUniqueOrThrow({ where: { id: runId } })).status, "cancelled");
  assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
  assert.equal(activeAttemptIds().size, 0);
  assert.deepEqual(await db.modelRequest.findMany({ where: { usageId: runId }, select: { status: true } }), [{ status: "aborted" }]);
  assert.deepEqual(diagnostics, rejectsCancel ? [["model.stream.cancel_failed"]] : []);
}

test("stopping a delivered answer closes a provider that ignores the signal", t => stopStalledResponse(t, false));
test("stopping a delivered answer settles once even if the provider rejects cancellation", t => stopStalledResponse(t, true));
