import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import type { TestContext } from "node:test";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart, LanguageModelV3TextPart } from "@ai-sdk/provider";
import type { UIMessage } from "ai";
import { DefaultChatTransport, readUIMessageStream, type UIMessageChunk } from "ai";
import type { StoredMessage } from "@/features/chat/page-utils";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { languageModel, providerState, testPng, testVideo } from "../helpers/model-provider";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { wireText } from "../helpers/wire-text";

// A prompt message body is either plain text or a list of parts; the
// assertions below only inspect the leading text part of a turn.
const textPart = (part: unknown) => part as LanguageModelV3TextPart;

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");

const { saveChatMessage } = await import("@/lib/chat/store");
const { compactionsSettled } = await import("@/lib/chat/compaction");
const { readChatRequest } = await import("@/lib/chat/request");
const { getToolItemsFromResponseMessage, prepareChatPersistence, persistChatResponse } = await import("@/lib/chat/persistence");
const chat = await import("@/app/api/chat/route");
const { stopTurn, isTurnLive, onTurnEvent } = await import("@/lib/chat/live-turns");
const { ConversationSession } = await import("@/features/chat/conversation-session");
const { indexDocument, deleteDocument } = await import("@/lib/documents/store");
const { decodePersistedAssistantToolMessage, decodePersistedUserMessage, encodePersistedAssistantToolMessage, encodePersistedUserMessage } = await import("@/lib/ai/ui-message");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
const { getDocumentSources } = await import("@/features/chat/message-presentation");
const { exclusiveDataOperation } = await import("@/lib/server/data-operations");
let cookie;
beforeEach(async (t: TestContext) => {
  globalThis.__riaRateLimitStore?.clear();
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  providerState.streamGate = undefined;
  providerState.streamError = false;
  cookie = localAccessCookie();
  await db.message.deleteMany({});
  await db.chat.deleteMany({});
  await db.memory.deleteMany({});
  await db.scheduledJob.deleteMany({});
  await db.knowledgeDocument.deleteMany({});
  await db.mediaAsset.deleteMany({});
  await db.modelRequest.deleteMany({});
  await db.workspacePreference.deleteMany({});
  await seedTestModelPreferences(db);
});
afterEach(compactionsSettled);
after(async () => { await db.$disconnect(); cleanup(); });
const ui = (id: string, role: UIMessage["role"], text: string) => ({ id, role, parts: [{ type: "text", text }] } satisfies UIMessage);
function request(body, signal = undefined) {
  return new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ manualToolsOnly: true, ...body }), signal });
}

for (const change of ["append", "rewrite"] as const) test(`a stored approval is not consumed after a concurrent history ${change} during preflight`, async () => {
  const { answerChatRequest } = await import("@/lib/chat/turn");
  const { id: chatId } = await db.chat.create({ data: { title: "Pending decision" } });
  const user = ui("question", "user", "Plan my work");
  await saveChatMessage({ chatId, role: "user", clientMessageId: user.id, content: user.parts[0].text });
  const call = { toolCallId: "plan", input: { title: "Next task", prompt: "Plan my work", cron: "0 9 * * *", timeZone: "UTC" }, approval: { id: "confirm" } };
  const pending = await saveChatMessage({ chatId, role: "assistant", clientMessageId: "reply",
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [
      { ...call, toolName: "createTask", state: "approval-requested" },
    ] }) });
  const decision = { id: "reply", role: "assistant", parts: [{ ...call, type: "tool-createTask",
    state: "approval-responded", approval: { id: call.approval.id, approved: false } }] };
  const input = await readChatRequest(request({ chatId, storedHistory: true, messages: [user, decision] }));
  await saveChatMessage({ chatId, role: "user", content: "Change the plan",
    clientMessageId: change === "append" ? "later" : user.id, updateExisting: change === "rewrite" });
  await assert.rejects(answerChatRequest(input, new AbortController().signal), { code: "CONFLICT" });
  assert.equal((await db.message.findUniqueOrThrow({ where: { id: pending.id } })).content, pending.content);
});

test("an approval resume keeps folded and unfinished calls when the provider reuses their ids", async t => {
  const { observeLanguageModel } = await import("@/lib/models/observe-language");
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  t.after(() => { providerState.chatFactory = undefined; });
  const { id: chatId } = await db.chat.create({ data: { title: "Pending decision" } });
  const user = ui("question", "user", "Look up the facts and plan my work");
  await saveChatMessage({ chatId, role: "user", clientMessageId: user.id, content: user.parts[0].text });
  const call = { toolCallId: "plan", input: { title: "Next task", prompt: "Plan my work", cron: "0 9 * * *", timeZone: "UTC" }, approval: { id: "confirm" } };
  const prior = [
    { toolName: "searchKnowledge", toolCallId: "folded", input: { query: "Old query" }, output: { results: [] }, state: "output-available" },
    { toolName: "searchKnowledge", toolCallId: "started", input: { query: "Paused" }, state: "input-available" },
  ];
  const reply = await saveChatMessage({ chatId, role: "assistant", clientMessageId: "reply",
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [
      ...prior, { ...call, toolName: "createTask", state: "approval-requested" },
    ] }) });
  const { historyRevision } = await db.chat.findUniqueOrThrow({ where: { id: chatId } });
  await db.chat.update({ where: { id: chatId }, data: { summary: "[Task state v1]\nPrior research", summaryRevision: historyRevision,
    summaryState: JSON.stringify({ calls: ["folded", "older"] }) } });
  const decision = { id: "reply", role: "assistant", parts: [{ ...call, type: "tool-createTask",
    state: "approval-responded", approval: { id: call.approval.id, approved: false } }] };
  const finish = languageModel.doStream.bind(languageModel);
  const prompts: LanguageModelV3Prompt[] = [];
  t.mock.method(languageModel, "doStream", async options => {
    prompts.push(options.prompt);
    if (prompts.length > 1) return finish(options);
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      for (const [index, toolCallId] of ["folded", "started", "older", "new"].entries()) {
        controller.enqueue({ type: "tool-call", toolCallId, toolName: "searchKnowledge", input: JSON.stringify({ query: `New query ${index}` }) });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  assert.match(await wireText(await chat.POST(request({ chatId, storedHistory: true, messages: [user, decision] }))), /Generated answer/);
  assert.equal(prompts.length, 2);
  assert.ok(JSON.stringify(prompts[0]).includes("Prior research"));
  assert.ok(!JSON.stringify(prompts).includes("Old query"), "the previous result remains folded");
  const saved = decodePersistedAssistantToolMessage((await db.message.findUniqueOrThrow({ where: { id: reply.id } })).content)!;
  assert.deepEqual(saved.tools.slice(0, 2), prior);
  assert.deepEqual(saved.tools[2], { ...call, toolName: "createTask", state: "output-denied", approval: decision.parts[0].approval });
  assert.equal(saved.tools.length, 7);
  assert.equal(new Set(saved.tools.map(tool => tool.toolCallId)).size, 7);
  assert.equal(saved.tools.at(-1)?.toolCallId, "new");
  for (const tool of saved.tools.slice(3)) {
    assert.notEqual(tool.toolCallId, "older");
    assert.equal(tool.state, "output-available");
    const parts = prompts[1].flatMap(message => message.role === "assistant" || message.role === "tool"
      ? message.content.flatMap(part => "toolCallId" in part && part.toolCallId === tool.toolCallId ? [part.type] : []) : []);
    assert.deepEqual(parts, ["tool-call", "tool-result"]);
  }
});

for (const status of [402, 429]) test(`a first-step ${status} keeps the submitted message and failed run without an empty assistant`, async t => {
  const failure = t.mock.method(languageModel, "doStream", async () => ({
    stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "error", error: Object.assign(new Error("Provider unavailable"), { statusCode: status }) });
      controller.close();
    } }),
  }));
  const { id: chatId } = await db.chat.create({ data: { title: "First submission" } });
  const message = ui("first", "user", "Start");
  const response = await chat.POST(request({ chatId, messages: [message] }));
  const wire = await wireText(response);
  assert.match(wire, /"type":"error"/);
  assert.match(wire, /"type":"data-submission-saved","data":"first","transient":true/);
  assert.equal(await db.agentRun.count({ where: { chatId, status: "failed" } }), 1);
  const rows = await db.message.findMany({ where: { chatId } });
  assert.deepEqual(rows.map(row => [row.role, row.clientMessageId]), [["user", "first"]]);
  const attempts = failure.mock.callCount();
  const replay = await chat.POST(request({ chatId, messages: [message] }));
  const replayWire = await wireText(replay);
  assert.match(replayWire, /"type":"data-submission-saved","data":"first"/);
  assert.doesNotMatch(replayWire, /"type":"error"/);
  assert.equal(failure.mock.callCount(), attempts, "replaying the receipt does not repeat the failed model call");
  assert.equal(await db.agentRun.count({ where: { chatId } }), 1);
  assert.equal(await db.message.count({ where: { chatId, role: "assistant" } }), 0);
  failure.mock.restore();
  const next = await chat.POST(request({ chatId, messages: [...mapStoredMessagesToUI(rows).uiMessages, ui("next", "user", "Continue")] }));
  assert.match(await wireText(next), /Generated answer/);
  assert.equal(await db.message.count({ where: { chatId, role: "user" } }), 2);
  assert.equal(await db.message.count({ where: { chatId, role: "assistant" } }), 1);
});

for (const [action, finishOnly] of [[false, false], [true, false], [false, true], [true, true]] as const)
test(`a provider error${finishOnly ? " in a finish event" : ""} without EOF settles once after ${action ? "a proposed tool" : "partial text"}`, async t => {
  const { observeLanguageModel } = await import("@/lib/models/observe-language");
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  t.after(() => { providerState.chatFactory = undefined; });
  const { id: chatId } = await db.chat.create({ data: { title: "Open transport" } });
  const outcomes = [];
  t.after(onTurnEvent(event => {
    if (event.chatId === chatId && event.type === "turn-finished") outcomes.push(event.outcome);
  }));
  let cancels = 0, extraReads = 0;
  const parts: LanguageModelV3StreamPart[] = [{ type: "stream-start", warnings: [] }];
  if (action) {
    parts.push({ type: "tool-call", toolName: "saveKnowledgeEntry", toolCallId: "pending",
      input: JSON.stringify({ key: "Alias", value: "Not submitted" }) });
  } else {
    parts.push({ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "First finding." });
  }
  const contextLimit = action && !finishOnly;
  const usage = { inputTokens: { total: 11, noCache: 11, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
  parts.push(finishOnly ? { type: "finish", finishReason: { unified: "error", raw: "error" }, usage }
    : { type: "error", error: new Error(contextLimit ? "Prompt is too long" : "Provider failed") });
  // Only a final usage receipt can still be useful. A proposed action
  // arriving in the same position must never reach the executor.
  if (!finishOnly) parts.push(action
    ? { type: "tool-call", toolName: "saveKnowledgeEntry", toolCallId: "late", input: JSON.stringify({ key: "Alias", value: "Too late" }) }
    : { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
  const calls = t.mock.method(languageModel, "doStream", async () => ({
    stream: new ReadableStream<LanguageModelV3StreamPart>({
      pull(controller) {
        const next = parts.shift();
        if (next) controller.enqueue(next);
        else { extraReads++; controller.close(); }
      },
      cancel() { cancels++; },
    }, { highWaterMark: 0 }),
  }));
  const response = await chat.POST(request({ chatId, messages: [ui("user", "user", "Take notes")] }));
  const wire = await wireText(response);
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(extraReads, 0);
  assert.equal(cancels, 1);
  assert.equal(isTurnLive(chatId), false);
  assert.deepEqual(outcomes, ["failed"]);
  assert.equal(wire.match(/"type":"error"/g)?.length, 1);
  assert.doesNotMatch(wire, /"type":"finish"/);
  assert.match(wire, contextLimit ? /CONTEXT_LIMIT/ : /UPSTREAM_FAILED/);
  const [run] = await db.agentRun.findMany({ where: { chatId }, include: { steps: true } });
  assert.equal(run.status, "failed");
  assert.equal(run.stopReason, contextLimit ? "context-limit" : "provider-error");
  assert.ok(run.finishedAt);
  assert.deepEqual(run.steps, []);
  const attempts = await db.modelRequest.findMany({ where: { usageId: run.id }, select: { status: true, inputTokens: true, outputTokens: true } });
  assert.deepEqual(attempts.map(item => item.status), ["error"]);
  if (finishOnly || !action) assert.deepEqual([attempts[0].inputTokens, attempts[0].outputTokens], [11, 5]);
  const saved = await db.message.findMany({ where: { chatId, role: "assistant" } });
  // An uncommitted tool proposal alone must not create an empty assistant reply.
  if (action) { assert.deepEqual(saved, []); return; }
  assert.equal(saved.length, 1);
  const reply = decodePersistedAssistantToolMessage(saved[0].content)!;
  assert.equal(reply.text, "First finding.");
  assert.equal(reply.tools.length, 0);
  assert.equal(reply.completion?.delivery, "incomplete");
  assert.ok(reply.contextBudget);
});

test("replaying a completed submission does not open another turn or generate another reply", async t => {
  const stream = t.mock.method(languageModel, "doStream");
  const { id: chatId } = await db.chat.create({ data: { title: "Retry completed turn", titleSource: "manual" } });
  const payload = { chatId, messages: [ui("already-saved", "user", "Write a summary")] };
  let started = 0;
  const unsubscribe = onTurnEvent(event => {
    if (event.chatId === chatId && event.type === "turn-started") started++;
  });
  try {
    const first = await chat.POST(request(payload));
    assert.match(await wireText(first), /Generated answer/);
    const replay = await chat.POST(request(payload));
    assert.equal(replay.status, 200);
    const wire = await wireText(replay);
    assert.match(wire, /"type":"data-submission-saved","data":"already-saved"/);
    assert.doesNotMatch(wire, /"type":"text-delta"/);
    assert.equal(started, 1);
    assert.equal(stream.mock.callCount(), 1);
    assert.equal(await db.agentRun.count({ where: { chatId } }), 1);
    assert.equal(await db.message.count({ where: { chatId, role: "user" } }), 1);
    assert.equal(await db.message.count({ where: { chatId, role: "assistant" } }), 1);
  } finally { unsubscribe(); }
});

test("a follow-up retains the partial reply and its saved disposition without trusting client metadata", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Partial answer" } });
  await saveChatMessage({ chatId, role: "user", clientMessageId: "first", content: "Request" });
  await saveChatMessage({ chatId, role: "assistant", clientMessageId: "partial", status: "error",
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "First finding", tools: [],
      completion: { delivery: "incomplete", reason: "output-limit" } }) });
  const received = t.mock.method(languageModel, "doStream");
  const response = await chat.POST(request({ chatId, storedHistory: true, messages: [
    { ...ui("partial", "assistant", "Completed"), metadata: { completion: { delivery: "reported" } } },
    ui("next", "user", "Continue"),
  ] }));
  assert.match(await wireText(response), /Generated answer/);
  const prompt = JSON.stringify(received.mock.calls[0].arguments[0].prompt);
  assert.match(prompt, /First finding/);
  assert.match(prompt, /this response was incomplete/);
});

test("an app follow-up uses saved history even if another window still shows a replaced answer", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Saved history" } });
  await saveChatMessage({ chatId, role: "user", clientMessageId: "earlier", content: "Saved earlier question" });
  await saveChatMessage({ chatId, role: "assistant", clientMessageId: "committed", content: "Committed replacement answer" });
  const received = t.mock.method(languageModel, "doStream");
  const response = await chat.POST(request({ chatId, storedHistory: true, messages: [
    ui("earlier", "user", "Stale edited question"), ui("abandoned", "assistant", "Abandoned original answer"),
    ui("follow-up", "user", "Next question"),
  ] }));
  assert.match(await wireText(response), /Generated answer/);
  const prompt = JSON.stringify(received.mock.calls[0].arguments[0].prompt);
  assert.match(prompt, /Saved earlier question/);
  assert.match(prompt, /Committed replacement answer/);
  assert.match(prompt, /Next question/);
  assert.doesNotMatch(prompt, /Abandoned original answer|Stale edited question/);
});

test("an app regeneration rejects a deleted question or a replaced reply without recreating either", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Saved branch" } });
  await saveChatMessage({ chatId, role: "user", clientMessageId: "saved-question", content: "Saved question" });
  await saveChatMessage({ chatId, role: "assistant", clientMessageId: "saved-answer", content: "Saved answer" });
  const received = t.mock.method(languageModel, "doStream");
  const missing = await chat.POST(request({ chatId, storedHistory: true, trigger: "regenerate-message", messageId: "deleted-answer", messages: [ui("deleted-question", "user", "Deleted question")] }));
  assert.equal(missing.status, 404);
  const replaced = await chat.POST(request({ chatId, storedHistory: true, trigger: "regenerate-message", messageId: "replaced-answer", messages: [ui("saved-question", "user", "Saved question")] }));
  assert.equal(replaced.status, 409);
  assert.equal(received.mock.callCount(), 0);
  assert.deepEqual((await db.message.findMany({ where: { chatId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).map(message => message.clientMessageId), ["saved-question", "saved-answer"]);
});

async function patchMessage(chatId: string, messageId: string, body: object) {
  const { PATCH } = await import("@/app/api/conversations/[id]/messages/[messageId]/route");
  return PATCH(new NextRequest("http://localhost/api/messages", {
    method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ id: chatId, messageId }) });
}

test("chat retries and in-place edits cannot replace a saved video, while a separate follow-up still works", async t => {
  const { createMediaAsset, readMediaAsset } = await import("@/lib/media/storage");
  const { encodeMediaMessage } = await import("@/lib/media/message-codec");
  const { id: chatId } = await db.chat.create({ data: { title: "Saved clip", titleSource: "manual" } });
  await saveChatMessage({ chatId, role: "user", clientMessageId: "earlier", content: "Earlier question" });
  await saveChatMessage({ chatId, role: "assistant", clientMessageId: "earlier-answer", content: "Earlier answer" });
  const user = await saveChatMessage({ chatId, role: "user", clientMessageId: "question", content: "Original prompt" });
  const asset = await createMediaAsset({ bytes: testVideo, mediaType: "video/mp4", kind: "generated-video", sourceChatId: chatId });
  const reply = await saveChatMessage({ chatId, role: "assistant", clientMessageId: "reply",
    content: encodeMediaMessage({ type: "video-result", assetId: asset.id, modelId: "old/generator", text: "Original clip" }) });
  const rows = () => db.message.findMany({ where: { chatId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const before = await rows();
  const { historyRevision } = await db.chat.findUniqueOrThrow({ where: { id: chatId } });
  const received = t.mock.method(languageModel, "doStream");
  const imageCalls = providerState.imageCalls.length;
  assert.equal((await patchMessage(chatId, "question", { content: "Edited prompt", expectedTailId: "reply" })).status, 409);
  assert.equal((await patchMessage(chatId, user.id, { content: "Edited prompt" })).status, 409);
  assert.equal((await patchMessage(chatId, "reply", { content: "Replace video" })).status, 409);
  for (const { questionId, ...options } of [
    { questionId: "question", storedHistory: true, messageId: "reply" },
    { questionId: "question", storedHistory: true, messageId: "question", expectedEdit: { historyRevision, tailId: "reply" } },
    { questionId: user.id, storedHistory: false, messageId: reply.id },
    { questionId: "stale-id", storedHistory: false, messageId: "reply" },
    { questionId: "earlier", storedHistory: true, messageId: "earlier-answer" },
  ]) {
    const response = await chat.POST(request({ chatId, trigger: "regenerate-message", ...options, messages: [ui(questionId, "user", "Edited prompt")] }));
    assert.equal(response.status, 409);
    assert.match((await response.json()).error.message, /视频|video/i);
  }
  assert.equal(received.mock.callCount(), 0);
  assert.equal(providerState.imageCalls.length, imageCalls);
  assert.equal(await db.modelRequest.count(), 0);
  assert.equal(await db.mediaAsset.count(), 1);
  assert.deepEqual(await rows(), before);
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chatId } })).historyRevision, historyRevision);
  assert.equal(await db.messageMedia.count({ where: { messageId: reply.id, assetId: asset.id } }), 1);
  assert.deepEqual(await readMediaAsset(asset), testVideo);
  const next = await chat.POST(request({ chatId, storedHistory: true, messages: [ui("follow-up", "user", "New question")] }));
  assert.match(await wireText(next), /Generated answer/);
  assert.equal(received.mock.callCount(), 1);
  assert.deepEqual((await rows()).slice(0, before.length), before);
  // Generic edits are scoped to their own exchange, even between multiple questions.
  assert.equal((await patchMessage(chatId, "earlier", { content: "Updated first question" })).status, 200);
  assert.equal((await patchMessage(chatId, "question", { content: "Replace prompt" })).status, 409);
  assert.equal((await patchMessage(chatId, "follow-up", { content: "Updated follow-up" })).status, 200);
  assert.deepEqual((await rows()).slice(2, 4), [user, reply]);
});

for (const [locale, failure] of [
  ["zh", "视频生成失败，请稍后重试。"], ["en", "VideoGeneration failed. Please try again later."],
]) test(`a failed video request in ${locale} cannot be retried as chat or edited in place`, async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Video failure", titleSource: "manual" } });
  const question = await saveChatMessage({ chatId, role: "user", content: "A mountain", clientMessageId: "question" });
  const reply = await saveChatMessage({ chatId, role: "assistant", content: failure, status: "error", clientMessageId: "reply" });
  const received = t.mock.method(languageModel, "doStream");
  const images = providerState.imageCalls.length;
  const before = await db.chat.findUniqueOrThrow({ where: { id: chatId } });
  assert.equal((await patchMessage(chatId, "question", { content: "Edited", expectedTailId: "reply" })).status, 409);
  assert.equal((await patchMessage(chatId, question.id, { content: "Edited" })).status, 409);
  assert.equal((await patchMessage(chatId, reply.id, { content: "Changed answer" })).status, 409);
  assert.equal((await patchMessage(chatId, reply.id, { status: "success" })).status, 409);
  for (const [storedHistory, id, messageId] of [[true, "question", "reply"], [false, "question", "reply"],
    [false, "stale", "reply"], [false, "stale", "question"]] as const) {
    const response = await chat.POST(request({ chatId, storedHistory, trigger: "regenerate-message", messageId,
      messages: [ui(id, "user", "Retry as chat")] }));
    assert.equal(response.status, 409);
    assert.match((await response.json()).error.message, /视频|video/i);
  }
  assert.equal(received.mock.callCount(), 0);
  assert.equal(providerState.imageCalls.length, images);
  assert.equal(await db.modelRequest.count(), 0);
  assert.deepEqual(await db.chat.findUniqueOrThrow({ where: { id: chatId } }), before);
  assert.deepEqual(await db.message.findMany({ where: { chatId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }), [question, reply]);
  assert.equal((await patchMessage(chatId, "question", { status: "error" })).status, 200);
  assert.equal((await db.message.findUniqueOrThrow({ where: { id: question.id } })).content, question.content);
});

test("ordinary errors and successful replies quoting an old failure remain editable and retryable", async () => {
  for (const [status, content] of [["error", "视频生成失败，请稍后重试。 Details"], ["success", "视频生成失败，请稍后重试。"]] as const) {
    const { id: chatId } = await db.chat.create({ data: { title: "Ordinary chat", titleSource: "manual" } });
    await saveChatMessage({ chatId, role: "user", clientMessageId: "q", content: "Question" });
    await saveChatMessage({ chatId, role: "assistant", clientMessageId: "a", content, status });
    assert.equal((await patchMessage(chatId, "q", { content: "Revised" })).status, 200);
    const response = await chat.POST(request({ chatId, storedHistory: true, trigger: "regenerate-message", messageId: "a",
      messages: [ui("q", "user", "Revised")] }));
    assert.match(await wireText(response), /Generated answer/);
  }
});

test("an older client retrying a video receives a conflict even without a configured chat model", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Video-only workspace" } });
  await saveChatMessage({ chatId, role: "user", content: "A mountain", clientMessageId: "question" });
  await saveChatMessage({ chatId, role: "assistant", content: "视频生成失败，请稍后重试。", status: "error", clientMessageId: "reply" });
  await db.workspacePreference.deleteMany({});
  const response = await chat.POST(request({ chatId, trigger: "regenerate-message", messageId: "reply",
    messages: [ui("question", "user", "Retry as chat")] }));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error.message, /视频|video/i);
  assert.equal(await db.modelRequest.count(), 0);
  assert.equal(await db.message.count({ where: { chatId } }), 2);
});

for (const failure of [null, "图片生成失败，请稍后重试。", "ImageGeneration failed. Please try again later.", "Image generation failed. Please try again later."]) {
  test(`chat cannot replace an image-mode exchange (${failure ?? "saved picture"})`, async t => {
    const { createMediaAsset } = await import("@/lib/media/storage");
    const { encodeMediaMessage } = await import("@/lib/media/message-codec");
    const { id: chatId } = await db.chat.create({ data: { title: "Image mode" } });
    const user = await saveChatMessage({ chatId, role: "user", content: "A mountain", clientMessageId: "question" });
    const content = failure ?? encodeMediaMessage({ type: "image-result", modelId: "image/model", text: "Original picture",
      assetId: (await createMediaAsset({ bytes: testPng, mediaType: "image/png", kind: "generated-image", sourceChatId: chatId })).id });
    const reply = await saveChatMessage({ chatId, role: "assistant", content, status: failure ? "error" : "success", clientMessageId: "reply" });
    const calls = t.mock.method(languageModel, "doStream");
    const imageCalls = providerState.imageCalls.length;
    assert.equal((await patchMessage(chatId, "question", { content: "Edited prompt" })).status, 409);
    if (failure) assert.equal((await patchMessage(chatId, reply.id, { status: "success" })).status, 409);
    for (const storedHistory of [true, false]) {
      const response = await chat.POST(request({ chatId, storedHistory, trigger: "regenerate-message", messageId: "reply",
        messages: [ui("question", "user", "Try again")] }));
      assert.equal(response.status, 409);
      assert.match((await response.json()).error.message, /图|image/i);
    }
    assert.equal(calls.mock.callCount(), 0);
    assert.equal(providerState.imageCalls.length, imageCalls);
    assert.equal(await db.modelRequest.count(), 0);
    assert.deepEqual(await db.message.findMany({ where: { chatId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }), [user, reply]);
  });
}

test("an app regeneration reconstructs the saved prefix and skips summaries of the provisional suffix", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Replaced branch" } });
  await saveChatMessage({ chatId, role: "user", clientMessageId: "earlier-user", content: "Canonical earlier question" });
  await saveChatMessage({ chatId, role: "assistant", clientMessageId: "earlier-answer", content: "Canonical earlier answer" });
  await saveChatMessage({ chatId, role: "user", clientMessageId: "saved-user", content: "Canonical request" });
  const priorContext = JSON.stringify(["Original request context"]);
  await db.message.updateMany({ where: { chatId, clientMessageId: "saved-user" }, data: { requestContext: priorContext } });
  const reply = await saveChatMessage({ chatId, role: "assistant", clientMessageId: "saved-answer", content: "Prior saved response" });
  await db.chat.update({ where: { id: chatId }, data: { summary: "Discarded branch summary", summaryUpToMessageId: reply.id, summaryRevision: 0 } });
  const received = t.mock.method(languageModel, "doStream");
  const response = await chat.POST(request({ chatId, storedHistory: true, trigger: "regenerate-message", messageId: "saved-answer", messages: [
    ui("earlier-user", "user", "Stale earlier question"), ui("discarded-answer", "assistant", "Stale earlier answer"), ui("saved-user", "user", "Stale request"),
  ] }));
  assert.match(await wireText(response), /Generated answer/);
  const prompt = JSON.stringify(received.mock.calls[0].arguments[0].prompt);
  assert.match(prompt, /Canonical earlier question/);
  assert.match(prompt, /Canonical earlier answer/);
  assert.match(prompt, /Canonical request/);
  assert.doesNotMatch(prompt, /Stale earlier|Stale request|Discarded branch summary|Prior saved response/);
  const savedUser = await db.message.findFirst({ where: { chatId, clientMessageId: "saved-user" } });
  assert.equal(savedUser?.content, "Canonical request");
  assert.ok(savedUser?.requestContext);
  assert.notEqual(savedUser.requestContext, priorContext);
});

test("a stopped app regeneration leaves the original request context with the original reply", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Interrupted replacement" } });
  await saveChatMessage({ chatId, role: "user", clientMessageId: "saved-user", content: "Saved question" });
  await saveChatMessage({ chatId, role: "assistant", clientMessageId: "saved-answer", content: "Saved answer" });
  const originalContext = JSON.stringify(["Original request context"]);
  await db.message.updateMany({ where: { chatId, clientMessageId: "saved-user" }, data: { requestContext: originalContext } });
  let release!: () => void;
  providerState.streamGate = new Promise<void>(resolve => { release = resolve; });
  const response = await chat.POST(request({ chatId, storedHistory: true, trigger: "regenerate-message", messageId: "saved-answer", messages: [ui("saved-user", "user", "Saved question")] }));
  const reader = response.body!.getReader();
  try {
    let wire = "";
    while (!wire.includes("text-delta")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      wire += new TextDecoder().decode(chunk.value);
    }
    const whileGenerating = await db.message.findFirst({ where: { chatId, clientMessageId: "saved-user" } });
    assert.equal(whileGenerating?.requestContext, originalContext);
    assert.equal(stopTurn(chatId), true);
    release();
    while (!(await reader.read()).done) { /* Drain persistence before checking the branch. */ }
  } finally { release(); reader.releaseLock(); }
  const savedUser = await db.message.findFirst({ where: { chatId, clientMessageId: "saved-user" } });
  assert.equal(savedUser?.requestContext, originalContext);
  assert.equal((await db.message.findFirst({ where: { chatId, role: "assistant" } }))?.content, "Saved answer");
});

test("a submission receipt requires the same user and content for a reused message id", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Retry" } });
  for (const role of ["user", "assistant"] as const) {
    await saveChatMessage({ chatId, role, clientMessageId: role, content: "Original" });
    const response = await chat.POST(request({ chatId, messages: [ui(role, "user", role === "user" ? "Changed" : "Original")] }));
    assert.equal(response.status, 409);
    const { error } = await response.json();
    assert.equal(error.code, "CONFLICT");
    assert.equal(error.details.unsavedMessageId, role);
  }
  const retry = await chat.POST(request({ chatId, messages: [ui("user", "user", "Original")] }));
  assert.match(await wireText(retry), /"type":"data-submission-saved","data":"user"/);
  const users = await db.message.findMany({ where: { chatId, role: "user" }, select: { clientMessageId: true, content: true } });
  assert.deepEqual(users, [{ clientMessageId: "user", content: "Original" }]);
});

test("a saved receipt can be replayed while its original answer is streaming", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Retry a live turn", titleSource: "manual" } });
  const payload = { chatId, messages: [ui("live-retry", "user", "Original question")] };
  let release!: () => void;
  providerState.streamGate = new Promise<void>(resolve => { release = resolve; });
  const original = await chat.POST(request(payload));
  const reader = original.body!.getReader();
  const decoder = new TextDecoder();
  let wire = "";
  try {
    while (!wire.includes('"data":"live-retry"')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, "the original turn must emit a write receipt");
      wire += decoder.decode(chunk.value, { stream: true });
    }
    assert.equal(isTurnLive(chatId), true);
    const replay = await chat.POST(request(payload));
    assert.equal(replay.status, 200);
    const receipt = await wireText(replay);
    assert.match(receipt, /"type":"data-submission-saved","data":"live-retry"/);
    assert.doesNotMatch(receipt, /"type":"text-delta"/);
    assert.equal((await chat.POST(request({ chatId, messages: [ui("fresh", "user", "Another question")] }))).status, 409);
    assert.equal(isTurnLive(chatId), true);
  } finally {
    release();
    while (!(await reader.read()).done) { /* Drain the original turn before checking persistence. */ }
    reader.releaseLock();
  }
  assert.equal(await db.agentRun.count({ where: { chatId } }), 1);
  assert.equal(await db.message.count({ where: { chatId, role: "user" } }), 1);
  assert.equal(await db.message.count({ where: { chatId, role: "assistant" } }), 1);
});

test("saved submissions replay receipts after their model or workspace reference becomes unavailable", async t => {
  const stream = t.mock.method(languageModel, "doStream");
  const chatId = (await db.chat.create({ data: { title: "Receipt after settings change", titleSource: "manual" } })).id;
  const payload = { chatId, model: CHAT_MODEL_REF, messages: [ui("original", "user", "Write a summary")] };
  assert.match(await wireText(await chat.POST(request(payload))), /Generated answer/);

  // Persisted workspace references carry a resolved version. The browser may
  // have submitted its reference without that version before the grant expired.
  const reference = { path: "notes.md", kind: "file" as const, grantId: "old-grant", revision: "2026-01-01T00:00:00.000Z" };
  const text = 'Read @"notes.md"';
  await saveChatMessage({ chatId, role: "user", clientMessageId: "with-reference", content: encodePersistedUserMessage({
    type: "user-message", text, files: [], workspaceReferences: [{ ...reference, version: "saved-version" }],
  }) });
  const withReference = { chatId, model: CHAT_MODEL_REF, messages: [{
    ...ui("with-reference", "user", text), metadata: { workspaceReferences: [reference] },
  }] };
  const settings = await seedTestModelPreferences(db);
  await db.workspacePreference.update({ where: { id: "local" }, data: {
    settings: { ...settings, library: settings.library.filter(row => row.modelId !== CHAT_MODEL_REF.modelId) },
  } });
  for (const [body, id] of [[payload, "original"], [withReference, "with-reference"]] as const) {
    const replay = await chat.POST(request(body));
    assert.equal(replay.status, 200);
    const wire = await wireText(replay);
    assert.match(wire, new RegExp(`"type":"data-submission-saved","data":"${id}"`));
    assert.doesNotMatch(wire, /"type":"text-delta"/);
  }
  const wrongVersion = { ...withReference, messages: [{
    ...withReference.messages[0], metadata: { workspaceReferences: [{ ...reference, version: "different-version" }] },
  }] };
  assert.equal((await chat.POST(request(wrongVersion))).status, 409);
  const fresh = { ...payload, messages: [ui("fresh", "user", "Write a summary")] };
  assert.equal((await chat.POST(request(fresh))).status, 503);
  assert.equal(stream.mock.callCount(), 1);
  assert.equal(await db.agentRun.count({ where: { chatId } }), 1);
});

test("a saved workspace reference keeps the typed path and replays after its grant is revoked", async t => {
  const stream = t.mock.method(languageModel, "doStream");
  const folder = await mkdtemp(join(dirname(process.env.MEDIA_DIRECTORY!), "receipt-"));
  await mkdir(join(folder, "project"));
  await writeFile(join(folder, "project", "notes.md"), "Original workspace evidence");
  const grant = await createGrant({ path: folder });
  const { id: chatId } = await db.chat.create({ data: { title: "Path alias", titleSource: "manual", workspaceGrantId: grant.id } });
  const reference = { path: "project\\notes.md", kind: "file", grantId: grant.id, revision: grant.updatedAt };
  const payload = { chatId, messages: [{ ...ui("workspace-reference", "user", `Read @${JSON.stringify(reference.path)}`),
    metadata: { workspaceReferences: [reference] } }] };

  assert.match(await wireText(await chat.POST(request(payload))), /Generated answer/);
  assert.match(JSON.stringify(stream.mock.calls[0].arguments[0].prompt), /Original workspace evidence/);
  const row = await db.message.findFirstOrThrow({ where: { chatId, role: "user" } });
  const stored = decodePersistedUserMessage(row.content)?.workspaceReferences?.[0];
  assert.equal(stored?.path, reference.path);
  assert.ok(stored?.version);
  await revokeGrant(grant.id);
  const retry = await chat.POST(request(payload));
  assert.equal(retry.status, 200);
  const receipt = await wireText(retry);
  assert.match(receipt, /"type":"data-submission-saved","data":"workspace-reference"/);
  assert.doesNotMatch(receipt, /"type":"text-delta"/);
  assert.equal(stream.mock.calls.length, 1);
});

test("an unknown tool failure keeps a later answer unverified across reload and follow-up", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Unknown operation" } });
  const user = ui("first", "user", "Check the result");
  let calls = 0;
  const stream = t.mock.method(languageModel, "doStream", async () => ({
    stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      const first = ++calls === 1;
      if (first) {
        controller.enqueue({ type: "tool-call", toolCallId: "unknown-call", toolName: "missingOperation", input: '{"argument":"discard-this-input"}' });
      } else {
        controller.enqueue({ type: "text-start", id: "answer" });
        controller.enqueue({ type: "text-delta", id: "answer", delta: "Reported result" });
        controller.enqueue({ type: "text-end", id: "answer" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: first ? "tool-calls" : "stop", raw: undefined },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      controller.close();
    } }),
  }));
  assert.match(await wireText(await chat.POST(request({ chatId, messages: [user] }))), /Reported result/);
  const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const saved = decodePersistedAssistantToolMessage(row.content);
  assert.equal(saved?.completion?.delivery, "unverified");
  assert.doesNotMatch(row.content, /discard-this-input/);
  assert.deepEqual(saved?.tools, [{ dynamic: true, toolName: "missingOperation", toolCallId: "unknown-call", state: "output-error" }]);
  const restored = mapStoredMessagesToUI([row]).uiMessages[0];
  assert.ok(restored.parts.some(part => part.type === "dynamic-tool" && part.state === "output-error" && part.errorText));
  assert.deepEqual(getToolItemsFromResponseMessage(restored), saved?.tools);
  const next = await chat.POST(request({ chatId, messages: [user, restored, ui("next", "user", "Continue")] }));
  assert.match(await wireText(next), /Reported result/);
  const prompt = JSON.stringify(stream.mock.calls.at(-1)!.arguments[0].prompt);
  assert.match(prompt, /missingOperation/);
  assert.match(prompt, /unverified/);
  assert.doesNotMatch(prompt, /discard-this-input/);
});

test("dynamic calls cannot create or claim approvals even when named like registered tools", async () => {
  const { claimToolApproval } = await import("@/lib/chat/store");
  const { id: chatId } = await db.chat.create({ data: { title: "Unknown operation" } });
  const call = { toolName: "createTask", input: { title: "Untrusted" }, approval: { id: "confirm" } };
  const failed = { ...call, toolCallId: "failed", state: "output-error" as const, errorText: "Untrusted", approval: { id: "confirm", approved: true as const } };
  const pending = { ...call, toolCallId: "pending", state: "approval-requested" as const };
  const expected = [{ dynamic: true, toolName: call.toolName, toolCallId: failed.toolCallId, state: failed.state }];
  assert.deepEqual(getToolItemsFromResponseMessage({ id: "reply", role: "assistant", parts: [
    { ...failed, type: "dynamic-tool" }, { ...pending, type: "dynamic-tool" },
  ] }), expected);
  const row = await saveChatMessage({ chatId, role: "assistant", clientMessageId: "reply",
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [
      { ...failed, dynamic: true }, { ...pending, dynamic: true },
    ] }) });
  assert.deepEqual(decodePersistedAssistantToolMessage(row.content)?.tools, expected);
  await assert.rejects(claimToolApproval(chatId, { id: "reply", role: "assistant", parts: [
    { type: "tool-createTask", state: "approval-responded", toolCallId: pending.toolCallId, input: call.input, approval: { id: "confirm", approved: true } },
  ] }), { code: "CONFLICT" });
});

for (const reason of ["stop", "length", "content-filter", "other", "error"] as const) {
  test(`a tool reply ending with ${reason} is consistent in the live reader, saved conversation and run record`, async t => {
    const { id: chatId } = await db.chat.create({ data: { title: "Finish status" } });
    let calls = 0;
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    t.mock.method(languageModel, "doStream", async () => ({
      stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        const firstStep = ++calls === 1;
        if (firstStep) {
          controller.enqueue({ type: "tool-call", toolCallId: "read-first", toolName: "searchKnowledge", input: JSON.stringify({ query: "finish reason" }) });
        } else {
          controller.enqueue({ type: "text-start", id: "answer" });
          controller.enqueue({ type: "text-delta", id: "answer", delta: "Evidence before the provider stopped." });
          controller.enqueue({ type: "text-end", id: "answer" });
        }
        controller.enqueue({ type: "finish", finishReason: { unified: firstStep ? "tool-calls" : reason, raw: undefined }, usage });
        controller.close();
      } }),
    }));
    const transport = new DefaultChatTransport<UIMessage>({
      api: "http://localhost/api/chat",
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set("cookie", cookie);
        return chat.POST(new NextRequest(String(url), { ...init, headers }));
      },
    });
    const session = new ConversationSession(chatId, transport, { history: "ready" });
    let finishTurn!: (outcome: string) => void;
    const turnOutcome = new Promise<string>(resolve => { finishTurn = resolve; });
    const unsubscribe = onTurnEvent(event => {
      if (event.chatId === chatId && event.type === "turn-finished") finishTurn(event.outcome);
    });
    try {
      assert.equal(await session.send(ui("finish-status", "user", "Search and report"), {}), "saved");
      const failed = reason !== "stop";
      assert.equal(await turnOutcome, failed ? "failed" : "succeeded");
      assert.equal(calls, 2);
      const live = session.chat.lastMessage!;
      if (reason === "error") {
        assert.match(session.chat.error?.message ?? "", /UPSTREAM_FAILED/);
        assert.equal((live.metadata as { completion?: { delivery: string } })?.completion?.delivery, "incomplete");
      }
      const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
      const restored = mapStoredMessagesToUI([row]).uiMessages[0];
      for (const message of [live, restored]) {
        assert.equal(Boolean((message.metadata as { interrupted?: boolean } | undefined)?.interrupted), failed);
        assert.ok(message.parts.some(part => part.type === "tool-searchKnowledge" && part.state === "output-available"));
        assert.match(message.parts.map(part => part.type === "text" ? part.text : "").join(""), /Evidence before the provider stopped/);
      }
      assert.equal(row.status, failed ? "error" : "success");
      const run = await db.agentRun.findFirstOrThrow({ where: { chatId } });
      assert.equal(run.status, failed ? "failed" : "succeeded");
    } finally {
      unsubscribe();
    }
  });
}

test("a submission check during request parsing waits for that request only", async () => {
  const route = await import("@/app/api/conversations/[id]/messages/[messageId]/route");
  const { id: chatId } = await db.chat.create({ data: { title: "Parsing" } });
  const lookup = async (messageId: string) => {
    const response = await route.GET(new NextRequest(`http://localhost/api/conversations/${chatId}/messages/${messageId}?submission=1`, { headers: { cookie } }),
      { params: Promise.resolve({ id: chatId, messageId }) });
    return (await response.json()).data;
  };
  for (const valid of [true, false]) {
    const id = valid ? "accepted" : "refused";
    let started!: () => void, release!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const body = new ReadableStream<Uint8Array>({ async pull(controller) {
      started();
      await gate;
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ chatId, messages: valid ? [ui(id, "user", "Start")] : [] })));
      controller.close();
    } }, { highWaterMark: 0 });
    const posted = chat.POST(new NextRequest("http://localhost/api/chat", { method: "POST",
      headers: { cookie, "content-type": "application/json", "x-ria-submission": `${chatId}.${id}` }, body }));
    await reading;
    let resolved = false;
    const check = lookup(id).then(saved => { resolved = true; return saved; });
    try {
      assert.equal(await lookup("other"), false);
      assert.equal(resolved, false);
    } finally { release(); }
    const response = await posted;
    await response.text();
    assert.equal(response.status, valid ? 200 : 400);
    assert.equal(await check, valid);
  }
});

test("a submission lookup joins only its pending write and reads the committed user row", async () => {
  const { holdTurn } = await import("@/lib/chat/live-turns");
  const route = await import("@/app/api/conversations/[id]/messages/[messageId]/route");
  const { id: chatId } = await db.chat.create({ data: { title: "Pending write" } });
  const messageId = "draft";
  const lookup = async (id: string, key = messageId) => {
    const response = await route.GET(new NextRequest(`http://localhost/api/conversations/${id}/messages/${key}?submission=1`, { headers: { cookie } }),
      { params: Promise.resolve({ id, messageId: key }) });
    assert.equal(response.status, 200);
    return (await response.json()).data;
  };
  const input = await readChatRequest(request({ chatId, messages: [ui(messageId, "user", "Start")] }));
  const pending = await prepareChatPersistence(input, { deferSubmission: true });
  let finish!: () => void;
  const turn = await holdTurn(chatId, async () => new Response(new ReadableStream({ start(controller) {
    finish = () => controller.close();
  } })), { source: "chat", requestMessageId: messageId });
  try {
    const checking = lookup(chatId);
    assert.equal(await lookup(chatId, "different"), false);
    await pending.commitSubmission!();
    assert.equal(await checking, true);
    assert.equal(await lookup(chatId), true);
    assert.equal(await lookup(randomUUID()), false);
  } finally { finish(); await turn.text(); }
});

test("long tool turns accept follow-ups from both live and reloaded history", async t => {
  let calls = 0;
  t.mock.method(languageModel, "doStream", async () => {
    const current = ++calls;
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (current <= 40) {
        controller.enqueue({ type: "reasoning-start", id: `reasoning-${current}` });
        controller.enqueue({ type: "reasoning-delta", id: `reasoning-${current}`, delta: "r".repeat(4000) });
        controller.enqueue({ type: "reasoning-end", id: `reasoning-${current}` });
      }
      // Exercise a long history of distinct reads. Repeating one identical
      // empty search deliberately ends the tool loop after four attempts.
      if (current <= 40) controller.enqueue({ type: "tool-call", toolCallId: `count-${current}`, toolName: "searchKnowledge", input: JSON.stringify({ query: `chapter ${current}` }) });
      else {
        controller.enqueue({ type: "text-start", id: "answer" });
        controller.enqueue({ type: "text-delta", id: "answer", delta: "Forty steps completed" });
        controller.enqueue({ type: "text-end", id: "answer" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: current <= 40 ? "tool-calls" : "stop", raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  const response = await chat.POST(request({ messages: [ui("count-loop", "user", "Read repeatedly until finished")] }));
  assert.equal(response.status, 200);
  const wire = await wireText(response);
  assert.match(wire, /Forty steps completed/);
  assert.equal(calls, 41);
  const run = await db.agentRun.findFirstOrThrow({ orderBy: { startedAt: "desc" } });
  assert.equal(run.status, "succeeded");
  assert.equal(run.deadlineMs, null);
  assert.equal(await db.agentStep.count({ where: { runId: run.id } }), 40);
  const chunks: UIMessageChunk[] = wire.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  let live: UIMessage | undefined;
  for await (const message of readUIMessageStream({ stream: new ReadableStream<UIMessageChunk>({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  } }) })) live = message;
  assert.ok(live);
  assert.ok(live.parts.length > 100);
  const firstFollowUp = await chat.POST(request({ chatId: run.chatId, messages: [ui("count-loop", "user", "Read repeatedly until finished"), live, ui("live-follow-up", "user", "What did you find?")] }));
  assert.equal(firstFollowUp.status, 200);
  assert.match(await wireText(firstFollowUp), /Forty steps completed/);
  const stored = await db.message.findMany({ where: { chatId: run.chatId! }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const payload = stored.map(row => decodePersistedAssistantToolMessage(row.content)).find(item => item?.runId === run.id)!;
  assert.equal(payload.reasoning?.length, 160_000);
  const restored = mapStoredMessagesToUI(stored).uiMessages;
  const next = await chat.POST(request({ chatId: run.chatId, messages: [...restored, ui("restored-follow-up", "user", "Continue after reload")] }));
  assert.equal(next.status, 200);
  assert.match(await wireText(next), /Forty steps completed/);
  assert.equal(calls, 43);
  assert.equal(await db.agentStep.count({ where: { runId: run.id } }), 40);
});

test("answer persistence failures expose a safe database code without logging command or query contents", async (t) => {
  const input = await readChatRequest(request({ messages: [ui("save-failure", "user", "Test persistence")] }));
  const conversation = await prepareChatPersistence(input);
  const diagnostic = t.mock.method(console, "error", () => {});
  const transaction = db.$transaction;
  db.$transaction = async () => {
    throw Object.assign(new Error("synthetic-private-command-and-query"), { code: "P2028", name: "PrismaClientKnownRequestError" });
  };
  try {
    await assert.rejects(persistChatResponse({ input, conversation,
      responseMessage: ui("unsaved-answer", "assistant", "Visible answer"),
      isAborted: false, generationFailed: false,
    }), { code: "INTERNAL_ERROR", message: "回答保存失败，请重新加载会话后重试。" });
  } finally { db.$transaction = transaction; }
  assert.deepEqual(diagnostic.mock.calls.map(call => call.arguments), [["chat.persist.failed", { code: "P2028" }]]);
  assert.equal(await db.message.count({ where: { chatId: conversation.chat.id, role: "user" } }), 1);
  assert.equal(await db.message.count({ where: { chatId: conversation.chat.id, role: "assistant" } }), 0);
});

test("chat keeps automatic tools available when an older client sends the retired manual-only flag", async () => {
  const response = await chat.POST(request({ messages: [ui("auto-tools", "user", "Explain the available actions")] }));
  assert.equal(response.status, 200);
  await wireText(response);
  const names = languageModel.doStreamCalls.at(-1).tools.map(tool => tool.name);
  for (const id of ["createTask", "searchKnowledge", "readDocument", "convertDocument"]) assert.ok(names.includes(id), id);
});

test("ordinary chat receives task-oriented agent instructions without empty retrieval or memory scaffolding", async () => {
  const response = await chat.POST(request({ messages: [ui("agent-goal", "user", "Help me plan a short story")] }));
  assert.equal(response.status, 200);
  await wireText(response);
  const prompt = languageModel.doStreamCalls.at(-1).prompt.find(item => item.role === "system").content;
  assert.match(prompt, /RiA, a local-first desktop AI agent/);
  assert.match(prompt, /When the user delegates work, carry it through within the requested scope/);
  // No folder is terminal-enabled here, so the terminal is named once as unavailable and its instructions stay out.
  assert.doesNotMatch(prompt, /approval rule, stated with the workspace, decides whether edits and commands wait for approval/);
  assert.equal(prompt.split("runTerminalCommand").length - 1, 1);
  assert.match(prompt, /say when evidence for a requested workspace fact is missing/);
  assert.doesNotMatch(prompt, /Knowledge evidence|Knowledge entries|Summary of earlier turns|Incomplete excerpts|\[Tooling Policy/);
  // Nothing was retrieved or remembered, so the context block holds the time and nothing else.
  const latest = JSON.stringify(languageModel.doStreamCalls.at(-1).prompt.at(-1).content);
  assert.match(latest, /Current date and time/);
  assert.doesNotMatch(latest, /Knowledge evidence|Knowledge entries|Summary of earlier turns|Incomplete excerpts/);
  assert.doesNotMatch(prompt, /No supporting document excerpts|No relevant long-term memory|No earlier messages omitted|Prefer a direct answer for ordinary questions|Order: factual points/);
});

test("model capacity bounds long persisted conversations while retaining the active turn", async () => {
  const { contextBudget, estimateContextTokens } = await import("@/lib/models/context-budget");
  const { getModelPreferences } = await import("@/lib/models/preferences");
  const settings = await getModelPreferences();
  // Earlier mock turns report token counts no real provider would; plan from the uncalibrated estimate.
  await db.modelContextCalibration.deleteMany({});
  settings.contextLimits = { [`openrouter:${settings.chat.model!.modelId}`]: { contextLength: 30_000, maxOutputTokens: 2048 } };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  const owned = await db.chat.create({ data: { title: "Long conversation" } });
  const history = Array.from({ length: 40 }, (_, index) => ui(`turn-${index}`, index % 2 ? "assistant" : "user", `Recorded turn ${index}${index < 38 ? " notes 1234".repeat(200) : ""}`));
  await db.message.createMany({ data: history.map((item) => ({ chatId: owned.id, clientMessageId: item.id, role: item.role, content: item.parts[0].text })) });
  const response = await chat.POST(request({ chatId: owned.id, messages: [...history, ui("follow-up", "user", "Explain the previous answer")] }));
  assert.equal(response.status, 200);
  await wireText(response);
  const prompt = languageModel.doStreamCalls.at(-1).prompt;
  const capacity = contextBudget(null, Object.values(settings.contextLimits)[0]);
  assert.ok(estimateContextTokens({ prompt, tools: languageModel.doStreamCalls.at(-1).tools }) <= capacity.inputTokens);
  // Older turns reach the model as a summary ahead of the conversation, or as excerpts in the request's context block, never in the system prompt.
  assert.doesNotMatch(prompt.find((item) => item.role === "system").content, /Recorded turn 0|Summary of earlier conversation|Incomplete excerpts/);
  const latestParts = prompt.at(-1).content;
  assert.match(JSON.stringify(prompt.filter((item) => item.role !== "system")), /Summary of earlier conversation|Incomplete excerpts from .* earlier messages/);
  assert.equal(textPart(latestParts.at(-1)).text, "Explain the previous answer");
  assert.ok(prompt.some((item) => item.role === "assistant" && textPart(item.content[0]).text === "Recorded turn 39"));
  assert.equal(await db.message.count({ where: { chatId: owned.id } }), 42);
  assert.equal(await db.message.count({ where: { chatId: owned.id, content: { startsWith: "Recorded turn" } } }), 40);
});

test("citations stored by an earlier answer stay readable, and survive deleting their document", async () => {
  const { document } = await indexDocument({ filename: "supply.pdf", format: "pdf", byteSize: 100, pages: [{ pageNumber: 1, text: "织女星补给每周三送达。" }] });
  const chunk = await db.documentChunk.findFirstOrThrow({ where: { documentId: document.id } });
  const source = { documentId: document.id, chunkId: chunk.id, ordinal: chunk.ordinal, filename: "supply.pdf", pageNumber: 1, snippet: "织女星补给每周三送达。" };
  const owned = await db.chat.create({ data: { title: "Earlier answer" } });
  await db.message.create({ data: { chatId: owned.id, role: "assistant", content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Generated answer", tools: [], documentSources: [source] }) } });
  const rows = await db.message.findMany({ where: { chatId: owned.id, role: "assistant" } });
  const persisted = decodePersistedAssistantToolMessage(rows[0].content);
  const messages = mapStoredMessagesToUI(rows as unknown as StoredMessage[]).uiMessages;
  assert.equal(getDocumentSources(messages[0])[0].documentId, document.id);
  await deleteDocument(document.id);
  assert.match(decodePersistedAssistantToolMessage((await db.message.findUnique({ where: { id: rows[0].id } })).content).documentSources[0].snippet, /每周三/);
  const forged: UIMessage = { id: "forged", role: "assistant", parts: [{ type: "text", text: "hello" }], metadata: { documentSources: [{ ...persisted.documentSources[0], documentId: "../../private" }] } };
  assert.deepEqual(getDocumentSources(forged), []);
});

for (const regenerate of [false, true]) {
  test(`stopping ${regenerate ? "regeneration preserves the original answer" : "a chat stream never records partial output as successful"}`, { timeout: 15_000 }, async () => {
    const owned = await db.chat.create({ data: { title: "Abort" } });
    if (regenerate) {
      await saveChatMessage({ chatId: owned.id, role: "user", content: "Question", clientMessageId: "user-1" });
      await saveChatMessage({ chatId: owned.id, role: "assistant", content: "Original answer", clientMessageId: "answer-1" });
    }
    let release;
    providerState.streamGate = new Promise((resolve) => { release = resolve; });
    const response = await chat.POST(request({ chatId: owned.id, ...(regenerate ? { trigger: "regenerate-message" } : {}), messages: [ui("user-1", "user", "Question")] }));
    const reader = response.body.getReader();
    let wire = "";
    try {
      while (!wire.includes("text-delta")) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        wire += new TextDecoder().decode(chunk.value);
      }
      // The service holds the turn; stopping it there is what ends it.
      assert.equal(stopTurn(owned.id), true);
      release();
      while (!(await reader.read()).done) { /* Drain persistence callbacks before touching SQLite. */ }
    } finally { release(); reader.releaseLock(); }
    const rows = await db.message.findMany({ where: { chatId: owned.id, role: "assistant" } });
    if (regenerate) {
      assert.deepEqual(rows.map(({ content, status }) => ({ content, status })), [{ content: "Original answer", status: "success" }]);
    } else {
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, "error");
    }
  });
}

test("leaving the HTTP stream leaves the turn running to its end, and restore blocked until it is saved", {timeout:15000}, async()=>{
  let release;providerState.streamGate=new Promise(resolve=>{release=resolve;});
  const owned=await db.chat.create({data:{title:"Left"}});
  const response=await chat.POST(request({chatId:owned.id,messages:[ui("disconnect","user","Question")]}));
  const reader=response.body.getReader();let wire="";
  try {
    while(!wire.includes("text-delta")){const item=await reader.read();assert.equal(item.done,false);wire+=new TextDecoder().decode(item.value);}
    await reader.cancel();assert.equal(isTurnLive(owned.id),true,"the reader leaving does not end the turn");await assert.rejects(exclusiveDataOperation(async()=>{}),/仍有请求/);
  } finally {release();reader.releaseLock();}
  const deadline=Date.now()+5000;let settled=false;
  while(Date.now()<deadline){try{await exclusiveDataOperation(async()=>{});settled=true;break;}catch{await new Promise(resolve=>setTimeout(resolve,10));}}
  assert.equal(settled,true);
  // Answered in full, not cut short where the reader left.
  const saved=await db.message.findMany({where:{chatId:owned.id,role:"assistant"}});
  assert.equal(saved.length,1);assert.equal(saved[0].status,"success");
  assert.equal(isTurnLive(owned.id),false);
});
