import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { readUIMessageStream, type ProviderMetadata, type UIMessage, type UIMessageChunk } from "ai";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, resetProviderState } from "../helpers/model-provider";
import { wireText } from "../helpers/wire-text";
import { replyStages } from "@/features/chat/steering-display";
import { displayReasoningMetadata, runningToolCall } from "@/lib/chat/thinking";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const chatRoute = await import("@/app/api/chat/route");
const { createChat } = await import("@/lib/chat/store");
const { decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
const { createThinkingClock, readThinking, reasoningKindOf, thinkingMarks } = await import("@/lib/chat/thinking");
const { currentTurn } = await import("@/lib/agent/turn-context");

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {});
  resetProviderState(); globalThis.__riaRateLimitStore?.clear();
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await db.chat.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

const usage = (reasoning = 0) => ({ inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10 + reasoning, text: 10, reasoning } });
const post = (body: unknown) => chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body) }));
type Step = { reasoning?: string; reasoningMetadata?: Record<string, Record<string, never[] | unknown>>; tool?: string; text?: string; reasoningTokens?: number; updates?: string[]; providerMetadata?: ProviderMetadata };
function script(t: TestContext, steps: Step[]) {
  let index = 0;
  t.mock.method(languageModel, "doStream", async () => {
    const step = steps[index++] ?? { text: "Done." };
    for (const text of step.updates ?? []) {
      const state = currentTurn()!.steering!;
      assert.ok(state.submit({ target: state.snapshot().target, id: crypto.randomUUID(), text }));
    }
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (step.reasoning) {
        controller.enqueue({ type: "reasoning-start", id: "r", ...(step.reasoningMetadata ? { providerMetadata: step.reasoningMetadata as never } : {}) });
        controller.enqueue({ type: "reasoning-delta", id: "r", delta: step.reasoning });
        controller.enqueue({ type: "reasoning-end", id: "r" });
      }
      if (step.tool) controller.enqueue({ type: "tool-call", toolCallId: `call-${index}`, toolName: step.tool, input: JSON.stringify({ query: "周报" }) });
      if (step.text) { controller.enqueue({ type: "text-start", id: "a" }); controller.enqueue({ type: "text-delta", id: "a", delta: step.text }); controller.enqueue({ type: "text-end", id: "a" }); }
      controller.enqueue({ type: "finish", finishReason: { unified: step.tool ? "tool-calls" : "stop", raw: undefined },
        usage: usage(step.reasoningTokens), providerMetadata: step.providerMetadata });
      controller.close();
    } }) };
  });
}
async function saved(chatId: string) {
  const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  return { payload: decodePersistedAssistantToolMessage(row.content), ui: mapStoredMessagesToUI([row]).uiMessages[0] };
}
const ask = async (t: TestContext, steps: Step[]) => {
  script(t, steps);
  const chat = await createChat({ title: "Thinking" });
  await wireText(await post({ chatId: chat.id, messages: [{ id: `user-${chat.id}`, role: "user", parts: [{ type: "text", text: "想一想" }] }] }));
  return saved(chat.id);
};

test("the clock counts each step's reasoning, not the tools or the answer around it", () => {
  let at = 0;
  const clock = createThinkingClock(() => at);
  assert.equal(clock.report(), null, "nothing reasoned yet");
  clock.stepStarted(); at = 3000; clock.reasoning(); at = 5000; clock.output(); at = 9000;
  assert.equal(clock.elapsedMs(), 3000, "the time shown during tool execution is already final");
  clock.stepFinished({ reasoning: [{ type: "reasoning", text: "想" }], hiddenReasoning: false });
  at = 20_000; clock.stepStarted(); at = 22_000; clock.output(); at = 30_000;
  clock.stepFinished({ reasoning: [], hiddenReasoning: false });
  assert.deepEqual(clock.report(), { kind: "full", durationMs: 3000 }, "the second step did not reason");
  clock.stepStarted(); at = 34_000; clock.output(); at = 40_000;
  clock.stepFinished({ reasoning: [], hiddenReasoning: true });
  assert.deepEqual(clock.report(), { kind: "full", durationMs: 7000 }, "hidden reasoning runs to the first output, and readable reasoning names the turn");
  const carried = createThinkingClock(() => 0, { kind: "summary", durationMs: 4000 });
  assert.deepEqual(carried.report(), { kind: "summary", durationMs: 4000 }, "an approval resume that does not reason keeps the turn's earlier record");
  carried.stepStarted(); carried.stepFinished({ reasoning: [{ type: "reasoning", text: "想" }], hiddenReasoning: false });
  assert.deepEqual(carried.report(), { kind: "full", durationMs: 4000 });
});

test("live reasoning preserves summary labels without exposing replay items", () => {
  for (const metadata of [
    { openai: { itemId: "private", reasoningEncryptedContent: "private" } },
    { anthropic: { signature: "private" } },
    { openrouter: { reasoning_details: [{ type: "reasoning.summary", text: "private" }, { type: "reasoning.encrypted", data: "private" }] } },
  ]) {
    const providerMetadata = displayReasoningMetadata({ ...metadata, riaReasoning: { responseId: "private" } });
    assert.doesNotMatch(JSON.stringify(providerMetadata), /private|riaReasoning/);
    assert.equal(reasoningKindOf([{ type: "reasoning", text: "Progress", providerMetadata }]), "summary");
  }
});

test("display metadata exposes only portable labels and gives them priority over SDK inference", () => {
  const cases: [ProviderMetadata, "summary" | "full"][] = [
    [{ openai: {} }, "summary"],
    [{ anthropic: { signature: "private" } }, "summary"],
    [{ openrouter: { reasoning_details: [{ type: "reasoning.summary", summary: "private" }] } }, "summary"],
    [{ riaDisplay: { reasoning: "full", extra: "private" }, openai: { itemId: "private" } }, "full"],
    [{ riaDisplay: { reasoning: "summary" }, openrouter: { reasoning_details: [{ type: "reasoning.text" }] } }, "summary"],
    [{ riaDisplay: { reasoning: "summary" }, another: { payload: "private" } }, "summary"],
  ];
  for (const [metadata, reasoning] of cases) {
    const display = displayReasoningMetadata(metadata);
    assert.deepEqual(display, { riaDisplay: { reasoning } });
    assert.equal(reasoningKindOf([{ type: "reasoning", text: "Visible", providerMetadata: metadata }]), reasoning);
    assert.deepEqual(displayReasoningMetadata(display), display);
  }
  assert.equal(displayReasoningMetadata({ another: { payload: "private" }, riaDisplay: { reasoning: "private" } }), undefined);
});

test("private blocks without token counts are hidden across SDK formats", () => {
  const samples: ProviderMetadata[] = [
    { openai: { reasoningEncryptedContent: "private" } },
    { anthropic: { redactedData: "private" } },
    { openrouter: { reasoning_details: [{ type: "reasoning.encrypted", data: "private" }] } },
    { riaDisplay: { hidden: true }, another: { details: "private" } },
  ];
  for (const providerMetadata of samples) {
    const filtered = displayReasoningMetadata(providerMetadata);
    assert.equal(filtered?.riaDisplay?.hidden, true);
    assert.deepEqual(Object.keys(filtered!), ["riaDisplay"]);
    assert.doesNotMatch(JSON.stringify(filtered), /private/);
    const empty = { type: "reasoning" as const, text: "", providerMetadata };
    assert.equal(readThinking({ id: "m", role: "assistant", parts: [empty] })?.kind, "hidden");
    const clock = createThinkingClock();
    clock.stepStarted();
    clock.stepFinished({ reasoning: [empty], hiddenReasoning: false });
    assert.equal(clock.report()?.kind, "hidden");
  }
  assert.equal(readThinking({ id: "m", role: "assistant", parts: [
    { type: "reasoning", text: "", providerMetadata: { anthropic: { signature: "private" }, openai: { itemId: "private" } } },
  ] }), null);
});

test("finish metadata alone can confirm hidden thinking after reload", async t => {
  const { ui, payload } = await ask(t, [{ text: "Reply.", providerMetadata: { anthropic: { redactedData: "private" } } }]);
  assert.equal(payload?.thinking?.kind, "hidden");
  assert.equal(readThinking(ui)?.kind, "hidden");
  assert.doesNotMatch(JSON.stringify(ui), /redactedData|private/);
});

test("a provider that sent only summary details is not presented as the reasoning itself", () => {
  const details = (...types: string[]) => ({ openrouter: { reasoning_details: types.map(type => ({ type })) } });
  assert.equal(reasoningKindOf([]), null);
  assert.equal(reasoningKindOf([{ type: "reasoning", text: "  " }]), null);
  assert.equal(reasoningKindOf([{ type: "reasoning", text: "想" }]), "full", "a provider with no details sent its reasoning");
  assert.equal(reasoningKindOf([{ type: "reasoning", text: "想", providerMetadata: details("reasoning.text") }]), "full");
  assert.equal(reasoningKindOf([{ type: "reasoning", text: "摘要", providerMetadata: details("reasoning.summary") }]), "summary");
  assert.equal(reasoningKindOf([{ type: "reasoning", text: "摘要", providerMetadata: details("reasoning.summary", "reasoning.text") }]), "full");
});

test("a summary, later full text and intervening output stay distinct live and in flattened history", () => {
  const summary = { type: "reasoning" as const, text: "Brief.", providerMetadata: { riaDisplay: { reasoning: "summary" } } };
  const parts = [
    summary, { type: "reasoning" as const, text: "Details." },
    { type: "text" as const, text: "Update." }, { type: "reasoning" as const, text: "More." },
    { ...summary, text: "End." },
  ];
  assert.equal(reasoningKindOf(parts), "full");
  const live = readThinking({ id: "answer", role: "assistant", parts })!;
  const saved = readThinking({ id: "answer", role: "assistant", parts: [{ type: "reasoning", text: live.text }],
    metadata: { thinking: { kind: live.kind, marks: thinkingMarks(parts) } } });
  assert.deepEqual(live.segments, [
    { text: "Brief.", tools: [], summary: true }, { text: "Details.", tools: [] },
    { text: "More.", tools: [] }, { text: "End.", tools: [], summary: true },
  ]);
  assert.deepEqual(saved?.segments, live.segments);
});

test("independent summary blocks stay separate live and after reload while deltas within a block join", async t => {
  const { id } = await createChat({ title: "Summary blocks" });
  t.mock.method(languageModel, "doStream", async () => ({
    stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      const blocks = [["  Fi", "rst"], ["Second"], [], [" \n "], ["Th", "ird  "]];
      for (const [index, chunks] of blocks.entries()) {
        const id = "rs-1:" + index;
        const providerMetadata = { riaDisplay: chunks.length ? { reasoning: "summary" } : { hidden: true } };
        controller.enqueue({ type: "reasoning-start", id, providerMetadata });
        for (const delta of chunks) controller.enqueue({ type: "reasoning-delta", id, delta });
        controller.enqueue({ type: "reasoning-end", id, providerMetadata });
      }
      controller.enqueue({ type: "text-start", id: "t" });
      controller.enqueue({ type: "text-delta", id: "t", delta: "Answer." });
      controller.enqueue({ type: "text-end", id: "t" });
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage(10) });
      controller.close();
    } }),
  }));
  const response = await post({ chatId: id, messages: [{ id: "user", role: "user", parts: [{ type: "text", text: "Think." }] }] });
  assert.equal(response.status, 200);
  const chunks = (await response.text()).split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  let live: UIMessage | undefined;
  for await (const message of readUIMessageStream({ stream: new ReadableStream<UIMessageChunk>({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  } }) })) live = message;
  assert.ok(live);
  const restored = await saved(id);
  for (const message of [live, restored.ui]) {
    const thinking = readThinking(message)!;
    assert.equal(thinking.kind, "summary");
    assert.equal(thinking.text, "FirstSecond \n Third");
    assert.deepEqual(thinking.segments.map(segment => segment.text), ["First", "Second", "Third"]);
  }
});

test("opaque empty blocks are hidden evidence only when there is no readable reasoning", () => {
  for (const riaDisplay of [{ reasoning: "hidden" }, { reasoning: "summary", hidden: true }]) {
    const providerMetadata = { riaDisplay, openai: { reasoningEncryptedContent: "private" } };
    const empty = { type: "reasoning" as const, text: "", providerMetadata };
    const shown = { type: "reasoning" as const, text: "Overview.", providerMetadata: { riaDisplay: { reasoning: "summary" } } };
    const clock = createThinkingClock();
    clock.stepStarted();
    clock.stepFinished({ reasoning: [empty], hiddenReasoning: false });
    assert.equal(clock.report()?.kind, "hidden");
    const metadata = displayReasoningMetadata(providerMetadata);
    assert.doesNotMatch(JSON.stringify(metadata), /private/);
    assert.equal(readThinking({ id: "m", role: "assistant", parts: [{ ...empty, providerMetadata: metadata }] })?.kind, "hidden");
    clock.stepStarted();
    clock.stepFinished({ reasoning: [empty, shown], hiddenReasoning: false });
    assert.equal(clock.report()?.kind, "summary");
  }
});

test("long reasoning retains every summary boundary after reload", () => {
  const parts = Array.from({ length: 300 }, (_, index) => ({
    type: "reasoning" as const, text: index + " 🔎 " + "字".repeat(256),
    ...(index % 2 && { providerMetadata: { riaDisplay: { reasoning: "summary" } } }),
  }));
  const live = readThinking({ id: "answer", role: "assistant", parts })!;
  const restored = readThinking({ id: "answer", role: "assistant", parts: [{ type: "reasoning", text: live.text }],
    metadata: { thinking: { kind: live.kind, durationMs: 90000, marks: thinkingMarks(parts) } } });
  assert.equal(live.segments.length, parts.length);
  assert.equal(restored?.durationMs, 90000);
  assert.deepEqual(restored?.segments, live.segments);
});

test("stopping while the provider is summarizing preserves the public summary and its duration", async t => {
  const { stopTurn } = await import("@/lib/chat/live-turns");
  const id = (await createChat({ title: "Stopped summary" })).id;
  let release = () => {};
  t.mock.method(languageModel, "doStream", async () => ({
    stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      release = () => controller.close();
      const providerMetadata = { riaDisplay: { reasoning: "summary" } };
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "reasoning-start", id: "r", providerMetadata });
      controller.enqueue({ type: "reasoning-delta", id: "r", delta: "Progress", providerMetadata });
    } }),
  }));
  const response = await post({ chatId: id, messages: [{ id: "user", role: "user", parts: [{ type: "text", text: "Check." }] }] });
  const reader = response.body!.getReader();
  let wire = "";
  try {
    while (!wire.includes("reasoning-delta")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      wire += new TextDecoder().decode(chunk.value);
    }
    assert.equal(stopTurn(id), true);
  } finally {
    release();
    while (!(await reader.read()).done) { /* Finish persistence. */ }
    reader.releaseLock();
  }
  const { ui, payload } = await saved(id);
  assert.equal(readThinking(ui)?.kind, "summary");
  assert.equal(payload?.reasoning, "Progress");
  assert.equal(typeof payload?.thinking?.durationMs, "number");
});

test("tool calls split the reasoning into stretches, live and from what was stored", () => {
  assert.deepEqual(thinkingMarks([
    { type: "reasoning", text: "Checking" },
    { type: "tool-webSearch", toolCallId: "a", state: "input-streaming", input: {} },
    { type: "tool-webSearch", toolCallId: "b", state: "input-available", input: {} },
    { type: "tool-webSearch", toolCallId: "c", state: "output-available", input: {}, output: { skipped: "temporarilyUnavailable" } },
    { type: "tool-createTask", toolCallId: "d", state: "approval-requested", input: {}, approval: { id: "review" } },
    { type: "tool-createTask", toolCallId: "e", state: "output-available", input: {}, output: { status: "skipped" } },
    { type: "dynamic-tool", toolName: "lookup", toolCallId: "f", state: "output-available", input: {}, output: {}, preliminary: true },
  ]), []);
  const parts = [
    { type: "step-start" }, { type: "reasoning", text: "  先查一下", state: "done" },
    { type: "tool-webSearch", toolCallId: "a", state: "output-available", input: {}, output: {} },
    { type: "tool-webSearch", toolCallId: "b", state: "output-available", input: {}, output: {} },
    { type: "tool-createTask", toolCallId: "c", state: "output-available", input: {}, output: {} },
    { type: "step-start" }, { type: "reasoning", text: "再想一步", state: "done" }, { type: "text", text: "回答" },
  ] as never;
  assert.deepEqual(thinkingMarks(parts), [{ at: 4, tools: ["webSearch", "createTask"] }]);
  const live = readThinking({ id: "m", role: "assistant", parts });
  assert.deepEqual(live?.segments, [{ text: "先查一下", tools: ["webSearch", "createTask"] }, { text: "再想一步", tools: [] }]);
  // A stored message has one reasoning part, so its stored marks are what divide it.
  const stored = readThinking({ id: "m", role: "assistant", metadata: { thinking: { kind: "summary", durationMs: 2000, marks: [{ at: 4, tools: ["webSearch"] }] } }, parts: [{ type: "reasoning", text: "先查一下再想一步" }] as never });
  assert.equal(stored?.kind, "summary");
  assert.deepEqual(stored?.segments.map(segment => segment.text), ["先查一下", "再想一步"]);
  // Older messages have only the text.
  assert.deepEqual(readThinking({ id: "m", role: "assistant", parts: [{ type: "reasoning", text: "旧的思考" }] as never })?.segments, [{ text: "旧的思考", tools: [] }]);
  assert.equal(readThinking({ id: "m", role: "assistant", parts: [{ type: "text", text: "回答" }] }), null);
  assert.equal(readThinking({ id: "m", role: "assistant", metadata: { thinking: { kind: "hidden", durationMs: 1000 } }, parts: [{ type: "text", text: "回答" }] })?.kind, "hidden");
});

test("a turn stores what kind of reasoning it had, and reads back the same", async t => {
  const full = await ask(t, [{ reasoning: "逐步推理", text: "回答" }]);
  assert.equal(full.payload?.thinking?.kind, "full");
  assert.equal(typeof full.payload?.thinking?.durationMs, "number");
  assert.equal(readThinking(full.ui)?.text, "逐步推理");

  t.mock.restoreAll();
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {});
  const summary = await ask(t, [{ reasoning: "概括", reasoningMetadata: { openrouter: { reasoning_details: [{ type: "reasoning.summary" }] } }, text: "回答" }]);
  assert.equal(summary.payload?.thinking?.kind, "summary");
  assert.equal(readThinking(summary.ui)?.kind, "summary");

  t.mock.restoreAll();
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {});
  const hidden = await ask(t, [{ reasoningTokens: 200, text: "回答" }]);
  assert.equal(hidden.payload?.thinking?.kind, "hidden");
  assert.equal(hidden.payload?.reasoning, undefined);
  assert.equal(readThinking(hidden.ui)?.kind, "hidden");

  t.mock.restoreAll();
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {});
  const none = await ask(t, [{ text: "回答" }]);
  assert.equal(none.payload?.thinking, undefined, "a plain answer records nothing about reasoning");
  assert.equal(readThinking(none.ui), null);
});

test("a reasoning turn with tool steps stores where the tools fell", async t => {
  const { payload, ui } = await ask(t, [{ reasoning: "先查一下", tool: "searchKnowledge" }, { reasoning: "再想一步", text: "回答" }]);
  assert.deepEqual(payload?.thinking?.marks, [{ at: 4, tools: ["searchKnowledge"] }]);
  assert.deepEqual(readThinking(ui)?.segments, [{ text: "先查一下", tools: ["searchKnowledge"] }, { text: "再想一步", tools: [] }]);
});

test("updates admitted together share a boundary and later updates keep their own reasoning kind and time", async t => {
  const { payload, ui } = await ask(t, [
    { reasoning: "  First 📝\n ", tool: "searchKnowledge", updates: ["Shorter", "In English"] },
    { reasoningTokens: 10, text: "Draft.", updates: ["Use bullets"] },
    { reasoning: " Summary", reasoningMetadata: { openrouter: { reasoning_details: [{ type: "reasoning.summary" }] } }, text: "Final." },
  ]);
  const records = payload?.steering;
  assert.ok(records);
  assert.deepEqual(records.map(record => record.text), ["Shorter", "In English", "Use bullets"]);
  assert.deepEqual(records.map(record => record.state), ["applied", "applied", "applied"]);
  assert.deepEqual(records.map(record => record.toolCount), [1, 1, 1]);
  assert.deepEqual(records.map(record => record.reasoningOffset), Array(3).fill("First 📝\n ".length));
  assert.deepEqual(records.map(record => record.textOffset), [0, 0, "Draft.".length]);
  assert.deepEqual(records.map(record => record.thinkingKind), ["full", "full", "hidden"]);
  assert.equal(typeof records[0].thinkingMs, "number");
  assert.equal(records[0].thinkingMs, records[1].thinkingMs);
  assert.ok(records[2].thinkingMs! >= records[1].thinkingMs!);
  assert.ok(payload!.thinking!.durationMs! >= records[2].thinkingMs!);
  assert.equal(payload!.thinking!.tailKind, "summary");
  const restored = replyStages(ui, payload!.text, null, records);
  assert.deepEqual(restored.map(stage => stage.thinking?.kind), ["full", undefined, "hidden", "summary"]);
  assert.deepEqual(restored.map(stage => stage.content), [[], [], [{ kind: "text", text: "Draft." }], [{ kind: "text", text: "Final." }]]);
  assert.deepEqual(restored.map(stage => stage.parts.filter(part => "toolCallId" in part).length), [1, 0, 0, 0]);
  assert.equal(restored.at(-1)?.thinking?.text, "Summary");
  assert.equal(readThinking(ui)?.text, "First 📝\n  Summary");
  assert.deepEqual((ui.metadata as { steering: unknown }).steering, records);
});

test("only the tools kept in history count toward the restored update position", async () => {
  const { getToolItemsFromResponseMessage, storedToolPositions } = await import("@/lib/chat/persistence");
  const parts = [
    { type: "dynamic-tool", toolName: "other", toolCallId: "temp", state: "output-available", input: {}, output: {} },
    { type: "dynamic-tool", toolName: "unknown", toolCallId: "invalid", state: "output-error", input: {}, errorText: "missing" },
    { type: "tool-searchKnowledge", toolCallId: "saved", state: "output-available", input: {}, output: {} },
  ] as const;
  const tools = getToolItemsFromResponseMessage({ id: "answer", role: "assistant", parts: [...parts] });
  const live = [0, 1, 2, 3, undefined].map(toolCount => ({
    state: "applied" as const, id: crypto.randomUUID(), text: "Update", toolCount, started: [],
  }));
  assert.deepEqual(tools.map(tool => tool.toolCallId), ["invalid", "saved"]);
  assert.deepEqual(storedToolPositions([...parts], tools, live).steering!.map(record => record.toolCount), [0, 0, 1, 2, undefined]);
  assert.deepEqual(live.map(record => record.toolCount), [0, 1, 2, 3, undefined]);
});

test("a report arriving after an omitted dynamic result keeps its position before the next approval", async () => {
  const { prepareChatPersistence, persistChatResponse } = await import("@/lib/chat/persistence");
  const { parseChatRequest } = await import("@/lib/chat/request");
  const { id: chatId } = await createChat({ title: "Position" });
  const input = await parseChatRequest({ chatId, messages: [{ role: "user", id: "q", parts: [{ type: "text", text: "Check." }] }] });
  const conversation = await prepareChatPersistence(input);
  const boundary = { afterTools: 2, reportIds: ["report"] };
  await persistChatResponse({ input, conversation, isAborted: false, generationFailed: false,
    steering: [{ id: crypto.randomUUID(), state: "applied", text: "Proceed.", started: [], toolCount: 2 }],
    completion: { delivery: "waiting_approval" }, progressBoundary: boundary,
    responseMessage: { id: "reply", role: "assistant", parts: [
      { type: "dynamic-tool", toolName: "other", toolCallId: "omitted", state: "output-available", input: {}, output: {} },
      { type: "tool-searchKnowledge", toolCallId: "saved", state: "output-available", input: {}, output: {} },
      { type: "step-start" },
      { type: "tool-createTask", toolCallId: "pending", state: "approval-requested", input: {}, approval: { id: "decision" } },
    ] },
  });
  const { payload } = await saved(chatId);
  assert.deepEqual(payload!.tools.map(tool => tool.toolCallId), ["saved", "pending"]);
  assert.equal(payload!.steering?.[0]?.toolCount, 1);
  assert.deepEqual(payload!.progressBoundary, { afterTools: 1, reportIds: ["report"] });
  assert.equal(boundary.afterTools, 2);
});

test("a running turn names the call it is waiting on, and a sub-agent the work it was handed", () => {
  const subagent = { type: "tool-runSubagent", state: "input-available", toolCallId: "call-2", input: { title: "整理差旅资料", task: "…" } };
  const done = { type: "tool-searchKnowledge", state: "output-available", toolCallId: "call-1", input: {} };
  assert.deepEqual(runningToolCall([done, subagent], true), { tool: "runSubagent", callId: "call-2", subagentTitle: "整理差旅资料" });
  assert.deepEqual(runningToolCall([{ type: "tool-readDocument", state: "input-streaming", toolCallId: "call-3" }], true), { tool: "readDocument", callId: "call-3" });
  // Nothing once the turn has ended, when every call has its result, or while the user is being asked.
  assert.equal(runningToolCall([subagent], false), null);
  assert.equal(runningToolCall([done, { type: "text", state: "done" }], true), null);
  assert.equal(runningToolCall([subagent, { type: "tool-askUser", state: "approval-requested", toolCallId: "call-4" }], true), null);
});
