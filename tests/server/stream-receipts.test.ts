import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, providerState, resetProviderState } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { POST } = await import("@/app/api/chat/route");
const { DELETE } = await import("@/app/api/chat/[id]/stream/route");
const { ToolSchedule } = await import("@/lib/agent/tool-schedule");
const { UNKNOWN_STEP_OUTCOME } = await import("@/lib/agent/run-budget");
const { currentProcessStart, RESTART_INTERRUPTION } = await import("@/lib/agent/run-history");
const { decodePersistedAssistantToolMessage, encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
const { onTurnEvent } = await import("@/lib/chat/live-turns");
const { compactionsSettled } = await import("@/lib/chat/compaction");
const { interruptedActionCheck } = await import("@/lib/chat/restart-evidence");
const { declineToolApprovals } = await import("@/lib/chat/store");
const { observeLanguageModel } = await import("@/lib/models/observe-language");
const { getToolDescriptor } = await import("@/tools/catalog");

beforeEach(async () => {
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  (globalThis as { __riaRateLimitStore?: Map<string, unknown> }).__riaRateLimitStore?.clear();
  resetProviderState();
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  await seedTestModelPreferences(db);
});
after(async () => { await compactionsSettled(); await db.$disconnect(); cleanup(); });

const headers = { cookie: localAccessCookie(), "content-type": "application/json" };
const user = (id: string) => ({ role: "user", id, parts: [{ type: "text", text: "Check the result." }] });
const plan = { toolName: "updatePlan", toolCallId: "update", input: { items: [{ content: "Check result", status: "completed" }] } };
const task = { toolName: "createTask", toolCallId: "schedule", input: {
  title: "Review findings", prompt: "Review the report.", cron: "0 9 * * *", timeZone: "UTC",
} };
const picture = { toolName: "generateImage", toolCallId: "picture", input: { operation: "create", prompt: "An apple" } };
const burst = "test ".repeat(120);
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
type Part = LanguageModelV3StreamPart;
const call = (item: { toolName: string; toolCallId: string; input: unknown }): Part =>
  ({ type: "tool-call", ...item, input: JSON.stringify(item.input) });
const finish = (unified: "stop" | "tool-calls", reasoning = 0): Part => ({ type: "finish", finishReason: { unified, raw: unified === "stop" ? "stop" : "tool_calls" },
  usage: { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 3 + reasoning, text: 3, reasoning } } });
const text = (delta: string): Part[] => [{ type: "text-start", id: "a" }, { type: "text-delta", id: "a", delta }, { type: "text-end", id: "a" }];

async function conversation(t: TestContext, reply: (controller: ReadableStreamDefaultController<Part>, step: number) => void, approvalRule = "ask") {
  t.mock.method(console, "info", () => {});
  const { id: chatId } = await db.chat.create({ data: { title: "Check result", titleSource: "manual", approvalRule } });
  const prompts: LanguageModelV3Prompt[] = [];
  const outcomes: string[] = [];
  const unsubscribe = onTurnEvent(event => {
    if (event.chatId === chatId && event.type === "turn-finished") outcomes.push(event.outcome);
  });
  t.after(unsubscribe);
  t.mock.method(languageModel, "doStream", async (options: Parameters<typeof languageModel.doStream>[0]) => {
    prompts.push(options.prompt);
    return { stream: new ReadableStream<Part>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      reply(controller, prompts.length);
    } }) };
  });
  async function request(messages: unknown[] = [user("question")], options: { trigger?: string; messageId?: string; storedHistory?: boolean } = {}) {
    const response = await POST(new NextRequest("http://localhost/api/chat", {
      method: "POST", headers, body: JSON.stringify({ chatId, model: CHAT_MODEL_REF, storedHistory: true, messages, ...options }),
    }));
    assert.equal(response.status, 200);
    const runId = response.headers.get("x-chat-run-id")!;
    assert.ok(runId);
    const wire = response.text();
    async function interrupt(when: Promise<void>, source: "chat" | "panel" = "chat") {
      await Promise.race([when, wire.then(() => assert.fail("The turn finished before the stop point"))]);
      if (source === "panel") {
        const { POST: stopRun } = await import("@/app/api/conversations/[id]/runs/route");
        const response = await stopRun(new NextRequest(`http://localhost/api/conversations/${chatId}/runs`, {
          method: "POST", headers, body: JSON.stringify({ action: "stop", runId }),
        }), { params: Promise.resolve({ id: chatId }) });
        assert.equal(response.status, 200);
      } else {
        const result = await DELETE(new NextRequest(`http://localhost/api/chat/${chatId}/stream?runId=${runId}`,
          { method: "DELETE", headers }), { params: Promise.resolve({ id: chatId }) });
        assert.equal((await result.json()).data.stopped, true);
      }
      return wire;
    }
    async function stop(when: Promise<void>, source?: "chat" | "panel") {
      const body = await interrupt(when, source);
      assert.deepEqual(body.match(/"type":"(abort|finish|error)"/g), ['"type":"abort"']);
      assert.equal(outcomes.at(-1), "stopped");
      assert.equal((await db.agentRun.findUniqueOrThrow({ where: { id: runId } })).status, "cancelled");
      return body;
    }
    return { runId, wire, interrupt, stop };
  }
  async function saved() {
    const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" }, orderBy: { createdAt: "asc" } });
    const payload = decodePersistedAssistantToolMessage(row.content)!;
    const [reloaded] = mapStoredMessagesToUI([row]).uiMessages;
    const states = reloaded.parts.flatMap(part => "toolCallId" in part ? [[part.toolCallId, part.state]] : []);
    assert.deepEqual(states, payload.tools.map(item => [item.toolCallId, item.state]));
    return { payload, reloaded };
  }
  return { chatId, request, saved, prompts, outcomes };
}

function emit(controller: ReadableStreamDefaultController<Part>, parts: Part[]) {
  for (const part of parts) controller.enqueue(part);
  controller.close();
}
const answer = [...text("Done."), finish("stop")];
const results = (prompt: LanguageModelV3Prompt) =>
  prompt.flatMap(message => message.role === "tool" ? message.content : []).filter(part => part.type === "tool-result");

/** The runtime has already settled the reserved step. Withhold just delivery
 * of the scheduled result to the SDK, including delivery of thrown errors. */
function holdDelivery(t: TestContext) {
  const ready = barrier(), second = barrier(), gate = barrier();
  t.after(() => gate.resolve());
  const run = ToolSchedule.prototype.run;
  let completed = 0;
  t.mock.method(ToolSchedule.prototype, "run", async function (this: InstanceType<typeof ToolSchedule>, ...args: Parameters<typeof run>) {
    try { return await run.apply(this, args); }
    finally { (completed++ ? second : ready).resolve(); await gate.promise; }
  });
  return { ready: ready.promise, second: second.promise, release: gate.resolve };
}

test("one provider burst advances through tools and reasoning without breaking it into presentation ticks", async t => {
  const { request, saved, prompts, outcomes } = await conversation(t, (controller, step) => emit(controller, step === 1 ? [
    { type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", delta: burst }, { type: "reasoning-end", id: "r" },
    ...text(burst), call(plan), finish("tool-calls"),
  ] : answer));
  const { wire } = await request();
  const body = await wire;
  assert.equal(body.split(JSON.stringify(burst)).length - 1, 2);
  assert.deepEqual(outcomes, ["succeeded"]);
  assert.equal(results(prompts[1])[0].toolCallId, plan.toolCallId);
  const { payload } = await saved();
  assert.equal(payload.reasoning, burst.trim());
  assert.ok(payload.thinking);
  assert.equal(payload.tools.length, 1);
});

test("tiny adjacent deltas share wire events while tool validation and saved text keep the originals", async t => {
  const value = "x🙂yz".repeat(70);
  const input = JSON.stringify(plan.input).replace(":", ":" + " ".repeat(5000));
  const { request, saved, prompts, outcomes } = await conversation(t, (controller, step) => emit(controller, step === 1 ? [
    { type: "text-start", id: "a" },
    ...Array.from(value, delta => ({ type: "text-delta" as const, id: "a", delta })),
    { type: "text-end", id: "a" },
    { type: "tool-input-start", id: plan.toolCallId, toolName: plan.toolName },
    ...input.match(/.{1,4}/g)!.map(delta => ({ type: "tool-input-delta" as const, id: plan.toolCallId, delta })),
    { type: "tool-input-end", id: plan.toolCallId },
    { type: "tool-call", ...plan, input }, finish("tool-calls"),
  ] : answer));
  const { wire } = await request();
  const parts = (await wire).split("\n").flatMap(line => line.startsWith("data: {") ? [JSON.parse(line.slice(6))] : []);
  const previews = parts.filter(part => part.type === "tool-input-delta").map(part => part.inputTextDelta);
  const words = parts.filter(part => part.type === "text-delta").map(part => part.delta);
  assert.equal(words[0], "x");
  assert.equal(words.join(""), value + "Done.");
  assert.ok(words.length < Array.from(value).length);
  assert.equal(previews[0], input.slice(0, 4));
  assert.equal(previews.join(""), input);
  assert.ok(previews.length < Math.ceil(input.length / 4) && previews.every(piece => piece.length <= 4096));
  assert.deepEqual(outcomes, ["succeeded"]);
  assert.deepEqual(results(prompts[1]).map(part => part.toolCallId), [plan.toolCallId]);
  const { payload } = await saved();
  assert.equal(payload.text, value + "Done.");
  assert.deepEqual(payload.tools.map(item => item.input), [plan.input]);
});

test("hidden reasoning ends at the call even when review holds the input back until execution finishes", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(getToolDescriptor(picture.toolName)!, "execute", async () => {
    now += 900;
    return { status: "completed" };
  });
  const { request, saved } = await conversation(t, (controller, step) => {
    now += 25;
    emit(controller, step === 1 ? [call(picture), finish("tool-calls", 3)] : answer);
  }, "full");
  await (await request()).wire;
  const { payload } = await saved();
  assert.equal(payload.thinking?.kind, "hidden");
  assert.equal(payload.thinking.durationMs, 25);
});

for (const failed of [false, true]) test(`stop after a ${failed ? "failed" : "completed"} step, before SDK delivery`, async t => {
  const gate = holdDelivery(t);
  const descriptor = getToolDescriptor(plan.toolName)!;
  const execute = t.mock.method(descriptor, "execute", failed ? async () => { throw new Error("private failure"); } : descriptor.execute);
  const { request, saved, prompts, outcomes } = await conversation(t, (controller, step) =>
    emit(controller, step === 1 ? [...text(burst), call(plan), finish("tool-calls")] : answer));
  const { stop, runId } = await request();
  const body = await stop(gate.ready);
  gate.release();
  assert.equal(prompts.length, 1);
  assert.deepEqual(outcomes, ["stopped"]);
  assert.equal(execute.mock.callCount(), 1);
  assert.equal(body.match(/"type":"tool-output-/g)?.length, 1);
  assert.doesNotMatch(body, /private failure|OUTCOME_UNKNOWN/);
  const step = await db.agentStep.findFirstOrThrow({ where: { runId, toolCallId: plan.toolCallId } });
  assert.equal(step.state, failed ? "failed" : "done");
  assert.ok(step.finishedAt);
  const { payload } = await saved();
  assert.equal(payload.completion?.delivery, "stopped");
  assert.equal(payload.text, burst.trim());
  assert.deepEqual(payload.tools.map(item => item.state), [failed ? "output-error" : "output-available"]);
  assert.deepEqual(payload.tools[0].input, plan.input);
  assert.doesNotMatch(JSON.stringify(payload), /private failure|OUTCOME_UNKNOWN/);
  await (await request([user("follow-up")])).wire;
  assert.deepEqual(results(prompts[1]).map(part => part.toolCallId), [plan.toolCallId]);
  assert.doesNotMatch(JSON.stringify(prompts[1]), /private failure/);
  assert.deepEqual(outcomes, ["stopped", "succeeded"]);
});

test("stop after SDK delivery preserves the result once and never accepts trailing text", async t => {
  const next = barrier();
  let late!: ReadableStreamDefaultController<Part>;
  const { request, saved, prompts } = await conversation(t, (controller, step) => {
    if (step === 1) emit(controller, [...text(burst), call(plan), finish("tool-calls")]);
    else if (step === 2) { late = controller; next.resolve(); }
    else emit(controller, answer);
  });
  const { stop } = await request();
  const wire = await stop(next.promise);
  if (late.desiredSize) emit(late, answer);
  assert.equal(wire.match(/"type":"tool-output-available"/g)?.length, 1);
  const { payload } = await saved();
  assert.equal(payload.tools.length, 1);
  assert.equal(payload.text, burst.trim());
  await (await request([user("follow-up")])).wire;
  assert.deepEqual(results(prompts[2]).map(part => part.toolCallId), [plan.toolCallId]);
});

test("stopping before dispatch never turns a preview or pending approval into a receipt", async t => {
  const descriptor = getToolDescriptor(task.toolName)!;
  const entered = barrier(), gate = barrier();
  t.after(() => gate.resolve());
  const check = descriptor.requiresApproval;
  assert.ok(typeof check === "function");
  t.mock.method(descriptor as { requiresApproval: typeof check }, "requiresApproval", async () => {
    entered.resolve(); await gate.promise;
    return true;
  });
  const execute = t.mock.method(descriptor, "execute", async () => ({}));
  const { request, saved, prompts } = await conversation(t, (controller, step) => emit(controller, step === 1 ? [
    ...text("Checking."), { type: "tool-input-start", id: task.toolCallId, toolName: task.toolName },
    { type: "tool-input-delta", id: task.toolCallId, delta: JSON.stringify(task.input) },
    { type: "tool-input-end", id: task.toolCallId }, call(task), finish("tool-calls"),
  ] : answer));
  const { stop, runId } = await request();
  const wire = await stop(entered.promise);
  gate.resolve();
  assert.doesNotMatch(wire, /tool-output-|tool-approval-request/);
  assert.equal(await db.agentStep.count({ where: { runId, toolName: task.toolName } }), 0);
  assert.equal((await saved()).payload.text, "Checking.");
  await (await request([user("follow-up")])).wire;
  assert.equal(results(prompts[1]).length, 0);
  assert.equal(execute.mock.callCount(), 0);
});

for (const stage of ["chat stop before dispatch", "panel stop before dispatch", "panel stop during execution"] as const) {
  test(`only a dispatched action can leave an unknown outcome (${stage})`, async t => {
    const dispatched = stage === "panel stop during execution";
    const entered = barrier(), gate = barrier();
    const delivery = holdDelivery(t);
    const transaction = db.$transaction;
    t.after(() => { gate.resolve(); db.$transaction = transaction; });
    if (!dispatched) db.$transaction = (async (...args: Parameters<typeof transaction>) => {
      const result = await transaction.apply(db, args);
      // The budget position is visible to the panel, but its caller is
      // still waiting for the reservation to return.
      if ((result as { step?: { toolCallId: string } } | null)?.step?.toolCallId === task.toolCallId) {
        entered.resolve();
        await gate.promise;
      }
      return result;
    }) as typeof db.$transaction;
    const execute = t.mock.method(getToolDescriptor(task.toolName)!, "execute", async () => {
      if (dispatched) { entered.resolve(); await gate.promise; }
      return { id: "saved-task" };
    });
    const { request, outcomes } = await conversation(t, (controller, step) =>
      emit(controller, step < 3 ? [call(step === 1 ? task : { ...task, toolCallId: "retry" }), finish("tool-calls")] : answer), "full");
    const active = await request();
    const body = await active.stop(entered.promise, stage === "chat stop before dispatch" ? "chat" : "panel");
    if (dispatched) assert.match(body, /OUTCOME_UNKNOWN/);
    else assert.doesNotMatch(body, /tool-output-|tool-approval-request/);
    const state = () => db.agentStep.findMany({ where: { runId: active.runId, toolName: task.toolName }, select: { state: true, errorCode: true } });
    const expected = [{ state: "cancelled", errorCode: dispatched ? UNKNOWN_STEP_OUTCOME : "INTERRUPTED" }];
    assert.deepEqual(await state(), expected);
    assert.equal(execute.mock.callCount(), Number(dispatched));
    gate.resolve();
    delivery.release();
    await delivery.ready;
    assert.deepEqual(await state(), expected);
    const next = await (await request([user("follow-up")])).wire;
    assert.equal(next.includes("tool-approval-request"), dispatched);
    assert.deepEqual(outcomes, ["stopped", dispatched ? "waiting_approval" : "succeeded"]);
    assert.equal(execute.mock.callCount(), 1);
  });
}

for (const [path, submitted, end] of [
  ["chat", false, "late success"], ["chat", false, "late error"], ["chat", false, "abort"],
  ["chat", true, "late success"], ["chat", true, "late error"], ["chat", true, "abort"],
  ["panel", false, "late error"], ["panel", true, "late success"],
  ["approval", false, "late success"], ["approval", true, "late error"],
] as const) {
  test(`stopping during tool preparation settles once without dispatch (${path}, ${submitted ? "request admitted" : "local"}, ${end})`, async t => {
    const target = path === "approval" ? task : { toolName: "webSearch", toolCallId: "search", input: { query: "example", maxResults: 2 } };
    const descriptor = getToolDescriptor(target.toolName)!;
    const entered = barrier(), gate = barrier();
    const prepare = descriptor.prepareInput;
    t.after(() => { gate.resolve(); descriptor.prepareInput = prepare; });
    descriptor.prepareInput = async context => {
      // Modern searches supply the count. Simulate a preparatory provider
      // request separately, without submitting anything to a real provider.
      const input = prepare ? await prepare(context) : context.input;
      if (submitted) await context.beforeSubmit!();
      if (end === "abort") context.signal!.addEventListener("abort", gate.resolve, { once: true });
      entered.resolve();
      await gate.promise;
      if (end === "abort") context.signal!.throwIfAborted();
      if (end === "late error") throw new Error("Late preparation failure");
      return input;
    };
    const execute = t.mock.method(descriptor, "execute", async () => ({}));
    const { request, saved } = await conversation(t, (controller, step) =>
      emit(controller, step === 1 ? [call(target), finish("tool-calls")] : answer));
    const messages: unknown[] = [user("question")];
    if (path === "approval") {
      assert.match(await (await request()).wire, /tool-approval-request/);
      const { reloaded } = await saved();
      const item = reloaded.parts.find(part => part.type === "tool-createTask");
      assert.ok(item && "state" in item && item.state === "approval-requested");
      Object.assign(item, { state: "approval-responded", approval: { id: item.approval.id, approved: true } });
      messages.push(reloaded);
    }
    const delivery = holdDelivery(t);
    delivery.release();
    const active = await request(messages);
    const body = await active.stop(entered.promise, path === "panel" ? "panel" : "chat");
    assert.doesNotMatch(body, /tool-output-|tool-approval-request/);
    const state = () => db.agentStep.findMany({ where: { runId: active.runId, toolCallId: target.toolCallId },
      select: { state: true, errorCode: true, finishedAt: true, output: true } });
    const stopped = await state();
    gate.resolve();
    await delivery.ready;
    assert.equal(execute.mock.callCount(), 0);
    assert.equal(stopped.length, 1);
    assert.equal(stopped[0].state, "cancelled");
    assert.equal(stopped[0].errorCode, submitted ? UNKNOWN_STEP_OUTCOME : "INTERRUPTED");
    assert.equal(stopped[0].output, null);
    assert.ok(stopped[0].finishedAt);
    assert.deepEqual(await state(), stopped);
  });
}

test("stopping a claimed approval before delivery updates the saved proposal with its one execution", async t => {
  const descriptor = getToolDescriptor(task.toolName)!;
  const execute = t.mock.method(descriptor, "execute", async () => ({ id: "confirmed-task" }));
  const { request, saved, prompts, outcomes } = await conversation(t, (controller, step) =>
    emit(controller, step === 1 ? [call(task), finish("tool-calls")] : answer));
  const proposal = await request();
  assert.match(await proposal.wire, /tool-approval-request/);
  assert.equal(execute.mock.callCount(), 0);
  const { reloaded } = await saved();
  const item = reloaded.parts.find(part => part.type === "tool-createTask");
  assert.ok(item && "state" in item && item.state === "approval-requested");
  Object.assign(item, { state: "approval-responded", approval: { id: item.approval.id, approved: true } });
  const gate = holdDelivery(t);
  const resumed = await request([user("question"), reloaded]);
  const body = await resumed.stop(gate.ready);
  gate.release();
  assert.equal(body.match(/"type":"tool-output-available"/g)?.length, 1);
  assert.doesNotMatch(body, /tool-input-available|tool-approval-request/);
  assert.deepEqual(outcomes, ["waiting_approval", "stopped"]);
  const { payload } = await saved();
  assert.deepEqual(payload.runIds, [proposal.runId, resumed.runId]);
  assert.deepEqual(payload.tools.map(tool => tool.output), [{ id: "confirmed-task" }]);
  assert.equal(payload.tools[0].approval?.approved, true);
  await (await request([user("follow-up")])).wire;
  assert.deepEqual(results(prompts[1]).map(part => part.toolCallId), [task.toolCallId]);
  assert.equal(execute.mock.callCount(), 1);
});

test("a parallel batch keeps completed and unconfirmed calls separate across a late result and an identical follow-up", async t => {
  const descriptor = getToolDescriptor(task.toolName)!;
  const entered = barrier(), late = barrier();
  t.after(() => late.resolve());
  let calls = 0;
  const execute = t.mock.method(descriptor, "execute", async () => {
    if (++calls > 1) throw new Error("Unexpected duplicate dispatch");
    entered.resolve(); await late.promise;
    return { id: "late-task" };
  });
  const delivery = holdDelivery(t);
  const { chatId, request, saved, prompts, outcomes } = await conversation(t, (controller, step) =>
    emit(controller, step === 1 ? [call(plan), call(task), finish("tool-calls")]
      : step === 2 ? [call({ ...task, toolCallId: "retry" }), finish("tool-calls")] : answer), "full");
  const { stop, runId } = await request();
  const wire = await stop(Promise.all([entered.promise, delivery.ready]).then(() => {}));
  delivery.release();
  assert.equal(wire.match(/"type":"tool-output-available"/g)?.length, 1);
  assert.match(wire, /OUTCOME_UNKNOWN/);
  const original = (await saved()).payload;
  assert.deepEqual(original.tools.map(item => [item.toolCallId, item.state]),
    [[plan.toolCallId, "output-available"], [task.toolCallId, "output-error"]]);
  assert.equal(JSON.parse(original.tools[1].errorText!).error.details.reason, UNKNOWN_STEP_OUTCOME);
  assert.equal(original.tools[1].output, undefined);
  const step = () => db.agentStep.findFirstOrThrow({ where: { runId, toolName: task.toolName } });
  const interrupted = await step();
  assert.equal(interrupted.state, "cancelled");
  assert.equal(interrupted.errorCode, UNKNOWN_STEP_OUTCOME);
  // A stale explicit-history client can change its copy of the result or
  // reuse a call id across conversations. Neither can change the guard.
  const { reloaded } = await saved();
  const submitted = reloaded.parts.find(part => part.type === "tool-createTask")!;
  Object.assign(submitted, { input: { ...task.input, title: "Changed client title" } });
  const guard = (id: string) => interruptedActionCheck(id, { signal: new AbortController().signal })(
    task.toolName, task.input, input => { assert.deepEqual(input, task.input); return true; });
  assert.equal(await guard(chatId), true);
  const other = await db.chat.create({ data: { title: "Different conversation" } });
  assert.equal(await guard(other.id), false);
  const follow = await request([user("question"), reloaded, user("follow-up")], { storedHistory: false });
  const next = await follow.wire;
  assert.match(next, /tool-approval-request/);
  assert.deepEqual(results(prompts[1]).map(part => part.toolCallId), [plan.toolCallId, task.toolCallId]);
  assert.match(JSON.stringify(results(prompts[1])), /OUTCOME_UNKNOWN/);
  assert.deepEqual(outcomes, ["stopped", "waiting_approval"]);
  assert.equal(await guard(chatId), true, "an unanswered proposal is not a decision");
  assert.equal(execute.mock.callCount(), 1);
  late.resolve();
  await delivery.second;
  assert.deepEqual(await step(), interrupted);
  assert.equal((await db.agentRun.findUniqueOrThrow({ where: { id: runId } })).status, "cancelled");
  assert.deepEqual((await saved()).payload, original);
});

for (const path of ["regenerate twice", "follow regeneration", "consecutive proposals", "legacy proposal", "decline", "other schedule"] as const) {
  test(`a repeat proposal cannot clear the interrupted action before a decision (${path})`, async t => {
    const entered = barrier(), pending = barrier();
    t.after(() => pending.resolve());
    let calls = 0;
    const execute = t.mock.method(getToolDescriptor(task.toolName)!, "execute", async () => {
      if (++calls === 1) { entered.resolve(); await pending.promise; }
      return { id: "saved-task" };
    });
    const { request, outcomes, chatId } = await conversation(t, (controller, step) => {
      const input = path === "other schedule" && step === 3 ? { ...task.input, cron: "0 8 * * *" } : task.input;
      emit(controller, step <= 3 ? [call({ ...task, input, toolCallId: "attempt-" + step }), finish("tool-calls")] : answer);
    }, "full");
    const first = await request();
    assert.match(await first.stop(entered.promise), /OUTCOME_UNKNOWN/);
    pending.resolve();
    const regenerate = () => request([user("question")], { trigger: "regenerate-message", messageId: "question" });
    const latest = () => db.message.findFirstOrThrow({ where: { chatId, role: "assistant" }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
    const guard = () => interruptedActionCheck(chatId, { signal: new AbortController().signal })(
      task.toolName, task.input, input => { assert.deepEqual(input, task.input); return true; });
    const proposal = await (path === "regenerate twice" || path === "follow regeneration" ? regenerate() : request([user("second")]));
    assert.match(await proposal.wire, /tool-approval-request/);
    assert.equal(execute.mock.callCount(), 1);
    const row = await latest();
    if (path === "legacy proposal") {
      const { tools } = decodePersistedAssistantToolMessage(row.content)!;
      await db.message.update({ where: { id: row.id }, data: { content: encodePersistedAssistantToolMessage({
        type: "assistant-tool-message", text: "Previous proposal", tools,
      }) } });
    }
    if (path === "decline") assert.deepEqual(await declineToolApprovals(chatId, row.id, "Declined"), ["attempt-2"]);

    const follow = user(path === "regenerate twice" ? "question" : "third");
    const next = await (path === "regenerate twice" ? regenerate() : request([follow]));
    if (path === "decline" || path === "other schedule") {
      assert.doesNotMatch(await next.wire, /tool-approval-request/);
      assert.deepEqual(outcomes, ["stopped", "waiting_approval", "succeeded"]);
    } else {
      assert.match(await next.wire, /tool-approval-request/);
      assert.equal(execute.mock.callCount(), 1);
      assert.equal(await guard(), true, "a further retry still needs a decision");
      const [offer] = mapStoredMessagesToUI([await latest()]).uiMessages;
      const item = offer.parts.find(part => part.type === "tool-createTask");
      assert.ok(item && "state" in item && item.state === "approval-requested");
      Object.assign(item, { state: "approval-responded", approval: { id: item.approval.id, approved: true } });
      assert.doesNotMatch(await (await request([follow, offer])).wire, /tool-approval-request/);
      assert.deepEqual(outcomes, ["stopped", "waiting_approval", "waiting_approval", "succeeded"]);
    }
    assert.equal(execute.mock.callCount(), 2);
    assert.equal(await guard(), false, "a completed reply supersedes the interrupted one");
  });
}

test("only pending tool state keeps earlier execution evidence in scope", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Earlier proposals" } });
  const createdAt = new Date();
  const startedAt = new Date(+createdAt - 1000);
  const guard = () => interruptedActionCheck(chatId, { signal: new AbortController().signal })(
    task.toolName, task.input, () => assert.fail("No saved tool receipt"));
  const reply = (id: string, content: string) => db.message.create({
    data: { id: chatId + "-" + id, chatId, role: "assistant", status: "success", content, createdAt },
  });
  await reply("first", encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "",
    tools: [{ ...task, state: "approval-requested", approval: { id: "pending" } }],
  }));
  assert.equal(await guard(), false, "an ordinary proposal is not an unknown outcome");
  const { id: runId } = await db.agentRun.create({ data: { chatId, status: "cancelled", goal: "Retry", startedAt } });
  await db.agentStep.create({ data: { runId, position: 1, kind: "tool", ...task, state: "cancelled", startedAt, errorCode: UNKNOWN_STEP_OUTCOME } });
  assert.equal(await guard(), true);
  await reply("second", encodePersistedAssistantToolMessage({ type: "assistant-tool-message",
    text: "What does approval-requested mean?", tools: [],
  }));
  assert.equal(await guard(), false, "quoted state names in a later answer are not pending calls");
});

test("a proposal made after restart still needs a decision when regenerated", async t => {
  const execute = t.mock.method(getToolDescriptor(task.toolName)!, "execute", async () => ({ id: "saved-task" }));
  const { request, chatId, outcomes } = await conversation(t, (controller, step) => emit(controller, step <= 2
    ? [call({ ...task, toolCallId: "retry-" + step }), finish("tool-calls")] : answer), "full");
  const startedAt = new Date(currentProcessStart() - 1000);
  await db.message.create({ data: { chatId, role: "user", content: "Check progress", createdAt: new Date(+startedAt - 1) } });
  const { id: runId } = await db.agentRun.create({ data: { chatId, goal: "Check progress", startedAt } });
  const { id } = await db.agentStep.create({ data: { runId, position: 1, kind: "tool", ...task, state: "running", startedAt } });
  const guard = () => interruptedActionCheck(chatId, { signal: new AbortController().signal })(
    task.toolName, task.input, () => assert.fail("No assistant reply was saved before restart"));
  assert.equal(await guard(), true, "regeneration can precede opening the execution list");
  assert.match(await (await request()).wire, /tool-approval-request/);
  assert.equal((await db.agentRun.findUniqueOrThrow({ where: { id: runId } })).stopReason, RESTART_INTERRUPTION);
  assert.equal((await db.agentStep.findUniqueOrThrow({ where: { id } })).errorCode, UNKNOWN_STEP_OUTCOME);
  const next = await request([user("question")], { trigger: "regenerate-message", messageId: "question" });
  assert.match(await next.wire, /tool-approval-request/);
  assert.deepEqual(outcomes, ["waiting_approval", "waiting_approval"]);
  assert.equal(execute.mock.callCount(), 0);
  await db.agentStep.update({ where: { id }, data: { errorCode: null } });
  assert.equal(await guard(), true, "legacy interrupted records did not distinguish dispatched calls");
  await db.agentStep.update({ where: { id }, data: { errorCode: "INTERRUPTED" } });
  assert.equal(await guard(), false, "a cancelled wait did not dispatch an operation");
});

for (const path of ["stored regeneration", "legacy regeneration", "stopped regeneration", "lost reply", "changed schedule",
  "changed schedule after stopped regeneration", "different target"] as const) {
  test(`an interrupted action only repeats after a fresh decision on the same target (${path})`, async t => {
    const orphan = path === "stopped regeneration" || path === "different target" || path === "changed schedule after stopped regeneration";
    const lost = path === "lost reply";
    const changed = path === "changed schedule" || path === "changed schedule after stopped regeneration";
    const other = path === "different target" || changed;
    const entered = barrier(), pending = barrier();
    t.after(() => pending.resolve());
    let calls = 0;
    const execute = t.mock.method(getToolDescriptor(task.toolName)!, "execute", async () => {
      if (++calls === 1) { entered.resolve(); await pending.promise; }
      return { id: "saved-task" };
    });
    const hold = holdDelivery(t);
    const retry = { ...task, toolCallId: "retry", input: changed ? { ...task.input, cron: "0 8 * * *" }
      : path === "different target" ? { ...task.input, title: "Other target" } : task.input };
    const { request, outcomes, chatId } = await conversation(t, (controller, step) => {
      const index = step - Number(orphan);
      emit(controller, index === 1 || index === 2 ? [call(index === 1 ? task : retry), finish("tool-calls")] : answer);
    }, "full");
    const regenerate = () => request([user("question")], { storedHistory: path !== "legacy regeneration",
      trigger: "regenerate-message", messageId: "question" });
    if (orphan) await (await request()).wire;
    if (lost) {
      await db.$executeRawUnsafe("CREATE TRIGGER lose_reply BEFORE INSERT ON messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
      t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER IF EXISTS lose_reply"); });
    }
    const active = await (orphan ? regenerate() : request());
    const wire = await (lost ? active.interrupt(entered.promise) : active.stop(entered.promise));
    assert.match(wire, /OUTCOME_UNKNOWN/);
    hold.release();
    pending.resolve();
    await hold.ready;
    const row = () => db.message.findFirstOrThrow({ where: { chatId, role: "assistant" }, orderBy: { createdAt: "desc" } });
    if (lost) {
      await db.$executeRawUnsafe("DROP TRIGGER lose_reply");
      assert.equal(await db.message.count({ where: { chatId, role: "assistant" } }), 0);
      assert.deepEqual(outcomes, ["failed"]);
    } else {
      const prior = await row();
      assert.equal(prior.status, orphan ? "success" : "error");
      if (orphan) assert.doesNotMatch(prior.content, /OUTCOME_UNKNOWN|saved-task/);
    }
    const follow = user(orphan || lost ? "follow-up" : "question");
    const next = await (orphan || lost ? request([follow]) : regenerate());
    const body = await next.wire;
    if (other) {
      assert.doesNotMatch(body, /tool-approval-request/);
    } else {
      assert.match(body, /tool-approval-request/);
      assert.equal(execute.mock.callCount(), 1);
      const [offer] = mapStoredMessagesToUI([await row()]).uiMessages;
      const item = offer.parts.find(part => part.type === "tool-createTask");
      assert.ok(item && "state" in item && item.state === "approval-requested");
      Object.assign(item, { state: "approval-responded", approval: { id: item.approval.id, approved: true } });
      const confirmed = await request([follow, offer]);
      assert.doesNotMatch(await confirmed.wire, /tool-approval-request/);
    }
    assert.equal(execute.mock.callCount(), 2);
    assert.equal(outcomes.at(-1), "succeeded");
    assert.equal(outcomes.filter(status => status === "waiting_approval").length, other ? 0 : 1);
    assert.match((await row()).content, /saved-task/);
  });
}

test("an orphaned task can be distinguished by its full schedule but not by a missing prompt suffix", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Schedules" } });
  const { id: runId } = await db.agentRun.create({ data: { chatId, goal: "Check schedule", status: "cancelled" } });
  const prefix = "a".repeat(198) + "  ";
  const input = { ...task.input, prompt: prefix };
  const row = await db.agentStep.create({ data: { runId, position: 1, kind: "tool", toolName: task.toolName,
    state: "cancelled", errorCode: UNKNOWN_STEP_OUTCOME, input } });
  const matches = (request: unknown) => interruptedActionCheck(chatId, { signal: new AbortController().signal })(
    task.toolName, request, () => assert.fail("No saved reply"));
  assert.equal(await matches({ ...input, prompt: prefix + "edited" }), true);
  assert.equal(await matches({ ...input, timeZone: "Asia/Shanghai" }), false);
  const oneTime = { title: input.title, prompt: input.prompt, timeZone: "UTC", runAt: "2030-06-12T12:00" };
  assert.equal(await matches(oneTime), false);
  await db.agentStep.update({ where: { id: row.id }, data: { input: { title: input.title } } });
  assert.equal(await matches(oneTime), true);
});

test("an orphaned action belongs to its own chat, parent execution and workspace revision", async () => {
  const root = realpathSync.native(mkdtempSync(join(dirname(process.env.MEDIA_DIRECTORY!), "project-")));
  const startedAt = new Date();
  const grant = await db.directoryGrant.create({ data: { label: "Work", path: root, realPath: root, updatedAt: startedAt } });
  const { id: chatId } = await db.chat.create({ data: { title: "Test", workspaceGrantId: grant.id } });
  const { id: runId } = await db.agentRun.create({ data: { chatId, goal: "Check operation", status: "cancelled", startedAt } });
  const input = { grantId: grant.id, command: "test command" };
  const step = await db.agentStep.create({ data: { runId, position: 1, kind: "tool", toolName: "runTerminalCommand",
    input, state: "cancelled", startedAt, errorCode: UNKNOWN_STEP_OUTCOME, toolCallId: "repeat" } });
  const check = (workspaceId?: string) => interruptedActionCheck(chatId, { workspaceId, signal: new AbortController().signal })(
    "runTerminalCommand", input, () => assert.fail("The row has no saved full request"));
  assert.equal(await check(grant.id), true);
  assert.equal(await check(), false);
  await db.agentStep.update({ where: { id: step.id }, data: { parentToolCallId: "child" } });
  assert.equal(await check(grant.id), false);
  await db.agentStep.update({ where: { id: step.id }, data: { parentToolCallId: null, state: "skipped" } });
  assert.equal(await check(grant.id), false);
  await db.agentStep.update({ where: { id: step.id }, data: { state: "cancelled" } });
  await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: null } });
  assert.equal(await check(grant.id), false);
  await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: grant.id } });
  await db.directoryGrant.update({ where: { id: grant.id }, data: { updatedAt: new Date(+startedAt + 1000) } });
  assert.equal(await check(grant.id), false);
});

test("a rejected receipt write never supplies an invented success on interruption", async t => {
  await db.$executeRawUnsafe("CREATE TRIGGER reject_receipt BEFORE UPDATE OF output ON agent_steps WHEN OLD.toolName='updatePlan' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER reject_receipt"); });
  const delivery = holdDelivery(t);
  const { request, saved } = await conversation(t, controller => emit(controller, [call(plan), finish("tool-calls")]));
  const { stop, runId } = await request();
  const wire = await stop(delivery.ready);
  delivery.release();
  assert.doesNotMatch(wire, /tool-output-available|synthetic failure/);
  const { payload } = await saved();
  assert.deepEqual(payload.tools.map(item => item.state), ["output-error"]);
  assert.equal(JSON.parse(payload.tools[0].errorText!).error.details.reason, UNKNOWN_STEP_OUTCOME);
  const step = await db.agentStep.findFirstOrThrow({ where: { runId, toolName: plan.toolName } });
  assert.equal(step.errorCode, UNKNOWN_STEP_OUTCOME);
});

test("failure to persist the stopped reply publishes only a failure after settling the run", async t => {
  await db.$executeRawUnsafe("CREATE TRIGGER reject_reply BEFORE INSERT ON messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER reject_reply"); });
  const delivery = holdDelivery(t);
  const { request, outcomes, chatId } = await conversation(t, controller => emit(controller, [call(plan), finish("tool-calls")]));
  const { interrupt, runId } = await request();
  const wire = await interrupt(delivery.ready);
  delivery.release();
  assert.deepEqual(wire.match(/"type":"(abort|finish|error)"/g), ['"type":"error"']);
  assert.doesNotMatch(wire, /synthetic failure/);
  assert.deepEqual(outcomes, ["failed"]);
  const run = await db.agentRun.findUniqueOrThrow({ where: { id: runId }, include: { steps: true } });
  assert.equal(run.status, "failed");
  assert.equal(run.stopReason, "persistence-error");
  assert.deepEqual(run.steps.map(step => step.state), ["done"]);
  assert.equal(await db.message.count({ where: { chatId, role: "assistant" } }), 0);
});

test("a call held for review is restored in provider order with its submitted input, never private preparation", async t => {
  const item = picture;
  const descriptor = getToolDescriptor(item.toolName)!;
  const prepareInput = descriptor.prepareInput;
  t.after(() => { descriptor.prepareInput = prepareInput; });
  descriptor.prepareInput = async () => ({ ...item.input, prompt: "private preparation" });
  const execute = t.mock.method(descriptor, "execute", async () => ({ status: "completed" }));
  const gate = holdDelivery(t);
  const { request, saved, prompts } = await conversation(t, (controller, step) =>
    emit(controller, step === 1 ? [call(item), call(plan), finish("tool-calls")] : answer), "full");
  const { stop } = await request();
  const wire = await stop(gate.second);
  gate.release();
  assert.equal(execute.mock.callCount(), 1);
  assert.doesNotMatch(wire, /private preparation/);
  assert.equal(wire.match(/"type":"tool-input-available"/g)?.length, 2);
  const { payload } = await saved();
  assert.deepEqual(payload.tools.map(tool => tool.toolCallId), [item.toolCallId, plan.toolCallId]);
  assert.deepEqual(payload.tools[0].input, item.input);
  assert.doesNotMatch(JSON.stringify(payload), /private preparation/);
  await (await request([user("follow-up")])).wire;
  assert.doesNotMatch(JSON.stringify(prompts[1]), /private preparation/);
  assert.deepEqual(results(prompts[1]).map(part => part.toolCallId), [item.toolCallId, plan.toolCallId]);
});
