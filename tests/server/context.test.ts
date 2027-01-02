import assert from "node:assert/strict";
import { test } from "node:test";
import { convertToModelMessages, readUIMessageStream, type TextPart, type ToolApprovalResponse, type UIMessage, type UIMessageChunk } from "ai";
import { buildChatContext, isToolApprovalContinuation, withSteps } from "@/lib/chat/context";
import { estimateTextTokens } from "@/lib/models/context-budget";
import { encodePersistedAssistantToolMessage, stepsOfMessage } from "@/lib/ai/ui-message";
import { displaySteps } from "@/lib/ai/message-steps";
import { projectReasoning, readTextPhase, reasoningOrigin, reasoningReplayMetadata } from "@/lib/models/reasoning-replay";
import { readThinking, thinkingMarks } from "@/lib/chat/thinking";
import { mapStoredMessagesToUI, type ToolPart } from "@/features/chat/page-utils";

type TextUIPart = Extract<UIMessage["parts"][number], { type: "text" }>;
const message = (id: string, role: UIMessage["role"], text: string): UIMessage => ({ id, role, parts: [{ type: "text", text }] });
const approvalRecord = { type: "tool-createTask", toolCallId: "call-1", state: "approval-responded", input: { title: "Buy milk" }, approval: { id: "approval-1", approved: true } };
const approval = approvalRecord as ToolPart;

test("the interval outside the window separates complete user instructions from private history", () => {
  const earlier = message("u1", "user", "Keep the approved wording.");
  earlier.parts.push({ type: "file", mediaType: "text/plain", filename: "confidential.txt", url: "private" });
  const replies = [earlier, message("a1", "assistant", "Previous draft"),
    message("u2", "user", "Use short lines."), message("a2", "assistant", "Understood."),
    message("u3", "user", "Finish the draft.")];
  const gap = buildChatContext(replies, { maxMessages: 2 }).historyGap;
  assert.deepEqual(gap().requests, ["Keep the approved wording.", "Use short lines."]);
  assert.deepEqual(gap(["a1"]).requests, ["Use short lines."]);
  assert.deepEqual(gap(["a2"]).requests, []);
  assert.equal(buildChatContext(replies, { maxMessages: 2, excerptCharacters: 20 }).historyGap().requests, undefined);
  assert.equal(buildChatContext(replies, { maxMessages: 2, excerptMessageCharacters: 10 }).historyGap().requests, undefined);
});

test("normal follow-up retains the previous assistant answer", async () => {
  const messages: UIMessage[] = [message("u1", "user", "Give me two options"), message("a1", "assistant", "A: SQLite; B: PostgreSQL"), message("u2", "user", "Explain option B")];
  const context = buildChatContext(messages);
  assert.deepEqual(context.messages, messages);
  const model = await convertToModelMessages(context.messages);
  assert.equal(model[1].role, "assistant");
  assert.equal((model[1].content[0] as TextPart).text, "A: SQLite; B: PostgreSQL");
});

test("trailing reasoning preserves a visible answer while tool-only history still needs a closing reply", async () => {
  const ref = { providerId: "openrouter", modelId: "author/test" } as const;
  const origin = reasoningOrigin(ref, ref.modelId, crypto.randomUUID())!;
  const hidden = { type: "reasoning" as const, text: "", providerMetadata: reasoningReplayMetadata({
    origin, details: [{ type: "reasoning.encrypted", data: "opaque" }],
  }) };
  const tool = { type: "tool-readFile" as const, toolCallId: "read", state: "output-available" as const, input: {}, output: "Result" };
  const visible = { type: "text" as const, text: "Actual answer." };
  const turn = async (parts: UIMessage["parts"]) => {
    const restored = withSteps({ role: "assistant", id: "a1", parts }, stepsOfMessage(parts));
    const context = buildChatContext([message("u1", "user", "Answer."), restored, message("u2", "user", "Continue.")],
      { toolRecords: { reasoningModel: ref } });
    const history = projectReasoning(await convertToModelMessages(context.messages), ref, true);
    assert.match(JSON.stringify(history), /opaque/);
    return history.flatMap(item => item.role === "assistant" && Array.isArray(item.content)
      ? item.content.flatMap(part => part.type === "text" ? [part.text] : []) : []);
  };
  assert.deepEqual(await turn([visible, hidden]), [visible.text]);
  assert.deepEqual(await turn([tool, { type: "step-start" }, visible, hidden]), [visible.text]);
  assert.deepEqual(await turn([hidden]), ["(no reply text)"]);
  assert.deepEqual(await turn([visible, tool, { type: "step-start" }, hidden]), [visible.text, "(no reply text)"]);
});

test("historical tool facts survive without replaying old approvals", async () => {
  const messages: UIMessage[] = [message("u1", "user", "create task"), { id: "a1", role: "assistant", parts: [approval, { type: "text", text: "Previously requested" }] }, message("u2", "user", "What happened earlier?")];
  assert.equal(isToolApprovalContinuation(messages), false);
  const context = buildChatContext(messages);
  assert.match((context.messages[1].parts[0] as TextUIPart).text, /Buy milk/);
  const model = await convertToModelMessages(context.messages);
  assert.equal(model.some((item) => item.role === "tool"), false);
});

test("current approval preserves call and decision through model conversion", async () => {
  const messages: UIMessage[] = [message("u1", "user", "create task"), { id: "a1", role: "assistant", parts: [approval] }];
  assert.equal(isToolApprovalContinuation(messages), true);
  const context = buildChatContext(messages);
  assert.deepEqual(context.messages, messages);
  const model = await convertToModelMessages(context.messages);
  assert.equal(model.at(-1).role, "tool");
  const decision = model.at(-1).content[0] as ToolApprovalResponse;
  assert.equal(decision.approvalId, "approval-1");
  assert.equal(decision.approved, true);
});

test("long histories retain the active turn and bounded excerpts without base64", () => {
  const messages: UIMessage[] = Array.from({ length: 40 }, (_, index) => message(String(index), index % 2 ? "assistant" : "user", `turn ${index} ` + "x".repeat(600)));
  messages[0].parts.push({ type: "file", url: "data:image/png;base64,PRIVATE_IMAGE", mediaType: "image/png" });
  const context = buildChatContext(messages, { maxMessages: 6, maxCharacters: 2000, excerptCharacters: 1000 });
  assert.ok(context.omittedMessages > 0);
  assert.equal(context.messages[0].role, "user");
  assert.deepEqual(context.messages.slice(-2), messages.slice(-2));
  assert.ok(context.historyGap().text.length < 1150);
  assert.equal(context.historyGap().text.includes("PRIVATE_IMAGE"), false);
});

test("approval metadata survives storage and reloading", () => {
  const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [{ toolName: "createTask", toolCallId: approvalRecord.toolCallId, state: "approval-requested", input: approvalRecord.input, approval: { id: "approval-1" } }] });
  // The API returns the row's status alongside the columns StoredMessage names.
  const stored = { id: "row", clientMessageId: "a1", role: "assistant" as const, content, status: "success" as const };
  const result = mapStoredMessagesToUI([stored]);
  assert.deepEqual((result.uiMessages[0].parts[0] as ToolPart).approval, { id: "approval-1" });
});

test("history exposes only display fields even when a new adapter adds private step data", () => {
  const visible = { calls: ["call-1"], text: "First", reasoning: "Summary" };
  const step = { ...visible, order: ["reasoning" as const, 5, "call" as const], reasoningParts: [{ text: "native" }],
    nextProtocol: { token: "private" } };
  assert.deepEqual(displaySteps.parse([step]), [visible]);
  const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: visible.text,
    tools: [{ toolName: "createTask", toolCallId: "call-1", state: "approval-requested", input: approvalRecord.input,
      approval: { id: "approval-1" } }], steps: [step] });
  const [message] = mapStoredMessagesToUI([{ id: "1", clientMessageId: "a1", role: "assistant", content, status: "success" }]).uiMessages;
  assert.deepEqual((message.metadata as { steps: unknown }).steps, [visible]);
  const restored = withSteps({ ...message, metadata: { steps: [step] } });
  assert.doesNotMatch(JSON.stringify(restored.parts), /native|private/);
});

test("replay keeps a whole character and its tool receipt when a saved boundary splits a surrogate pair", async () => {
  const ref = { providerId: "openai", modelId: "sample" } as const;
  const origin = reasoningOrigin(ref, ref.modelId, crypto.randomUUID())!;
  const span = (start: number, end: number) => ({ origin, phase: "commentary" as const, start, end });
  const text = "A🧭B";
  const tool = { type: "tool-readFile", toolCallId: "read", state: "output-available", input: {}, output: "Result" } as const;
  const turn = message("a", "assistant", text);
  turn.parts.push(tool);
  const step = { text, calls: [tool.toolCallId] };
  for (const steps of [
    [{ ...step, textPhases: [span(0, 2)] }],
    [{ ...step, textPhases: [span(2, 4)] }],
    [{ ...step, order: [2, "call" as const, 4] }],
    [{ ...step, order: [2, "call" as const, 4], textPhases: [span(0, 2)] }],
    [{ ...step, text: text.slice(0, 2) }, { calls: [] }, { text: text.slice(2), calls: [] }],
  ]) {
    const restored = withSteps(turn, steps);
    assert.deepEqual(restored.parts.filter(part => part.type !== "step-start"), turn.parts);
    const model = await convertToModelMessages([restored]);
    assert.deepEqual(model.flatMap(item => item.role === "assistant" && Array.isArray(item.content)
      ? item.content.map(part => part.type === "text" ? part.text : part.type) : []), [text, "tool-call"]);
    assert.deepEqual(model.flatMap(item => item.role === "tool" ? item.content.map(part => part.type) : []), ["tool-result"]);
  }
  const valid = withSteps(turn, [{ ...step, order: [1, 3, "call", 4], textPhases: [span(1, 3)] }]);
  assert.deepEqual(valid.parts.map(part => part.type === "text" ? part.text : part.type),
    ["step-start", "A", "🧭", "tool-readFile", "B"]);
  assert.deepEqual(valid.parts.flatMap(part => part.type === "text" ? [readTextPhase(part.providerMetadata)?.phase] : []),
    [undefined, "commentary", undefined]);
});

test("approval resumes public summary paragraphs without creating private replay data", async () => {
  const summary = (text: string) => ({ type: "reasoning" as const, text,
    providerMetadata: { riaDisplay: { reasoning: "summary" }, anthropic: { signature: "private" } } });
  const pending = { toolName: "createTask", toolCallId: approvalRecord.toolCallId, state: "approval-requested" as const,
    input: approvalRecord.input, approval: { id: "approval-1" } };
  const prefix: UIMessage["parts"] = [summary("  First"), summary(" \n "), summary("Second "), summary(""),
    { ...pending, type: "tool-createTask" }];
  const steps = stepsOfMessage(prefix);
  assert.deepEqual(steps, [{ calls: ["call-1"], reasoning: "  First \n Second " }]);
  assert.equal(stepsOfMessage([summary("ordinary"), { type: "text", text: "Answer" }]), undefined);
  const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [pending],
    reasoning: "First \n Second", thinking: { kind: "summary", marks: thinkingMarks(prefix) }, steps });
  const [stored] = mapStoredMessagesToUI([{ id: "row", clientMessageId: "a1", role: "assistant", content, status: "success" }]).uiMessages;
  assert.doesNotMatch(JSON.stringify(stored), /private|signature|riaReasoning/);
  // The SDK updates tool parts in place as the approval result arrives.
  const decision = { ...stored, parts: stored.parts.map(part => part.type === "tool-createTask" ? structuredClone(approval) : part) };
  const resumed = withSteps(decision, steps);
  const prompt = projectReasoning(await convertToModelMessages([resumed]), { providerId: "openai", modelId: "gpt-5.4" }, true);
  assert.doesNotMatch(JSON.stringify(prompt), /First|Second|private|signature|riaReasoning/);
  const parts: UIMessage["parts"] = [...resumed.parts.map(part => part.type === "tool-createTask" ? {
    type: "tool-createTask" as const, toolCallId: "call-1", state: "output-available" as const, input: pending.input, output: { ok: true },
  } : part), { type: "step-start" }, { type: "reasoning", text: "Details." }, summary("Third"), { type: "text", text: "Done." }];
  const text = parts.flatMap(part => part.type === "reasoning" ? [part.text] : []).join("");
  assert.equal(text, "  First \n Second Details.Third");
  const restored = readThinking({ id: "a1", role: "assistant", parts: [{ type: "reasoning", text: text.trim() }],
    metadata: { thinking: { kind: "full", marks: thinkingMarks(parts) } } });
  const expected = [
    { text: "First", tools: [], summary: true }, { text: "Second", tools: ["createTask"], summary: true },
    { text: "Details.", tools: [] }, { text: "Third", tools: [], summary: true },
  ];
  assert.deepEqual(restored?.segments, expected);
  const stream = new ReadableStream<UIMessageChunk>({ start(controller) {
    controller.enqueue({ type: "start", messageId: decision.id });
    controller.enqueue({ type: "tool-output-available", toolCallId: "call-1", output: { ok: true } });
    controller.enqueue({ type: "start-step" });
    for (const [id, delta] of [["full", "Details."], ["brief", "Third"]]) {
      controller.enqueue({ type: "reasoning-start", id, ...(id === "brief" && { providerMetadata: { riaDisplay: { reasoning: "summary" } } }) });
      controller.enqueue({ type: "reasoning-delta", id, delta });
      controller.enqueue({ type: "reasoning-end", id });
    }
    controller.enqueue({ type: "finish-step" });
    controller.enqueue({ type: "finish", messageMetadata: { thinking: { kind: "full" } } });
    controller.close();
  } });
  const updates = [];
  for await (const message of readUIMessageStream({ message: decision, stream })) {
    const live = readThinking(message);
    if (live?.text.endsWith("Third")) updates.push(live.segments);
  }
  assert.ok(updates.length > 1);
  for (const segments of updates) assert.deepEqual(segments, expected);
});

test("a newly approved tool does not move earlier tools to the end of a flattened prefix", () => {
  const prior = { type: "tool-webSearch" as const, toolCallId: "old", state: "output-available" as const,
    input: {}, output: {}, approval: { id: "a", approved: true as const } };
  const approved = { ...prior, type: "tool-createTask" as const, toolCallId: "new", approval: { id: "b", approved: true as const } };
  const metadata = { steps: [{ calls: ["old"] }, { calls: ["new"] }],
    thinking: { kind: "summary", marks: [{ at: 3, tools: ["webSearch"], summary: true }, { at: 6, tools: [], summary: true }] } };
  const live: UIMessage = { id: "a", role: "assistant", metadata,
    parts: [{ type: "reasoning", text: "OneTwo" }, prior, approved, { type: "step-start" },
      { type: "reasoning", text: "Three", providerMetadata: { riaDisplay: { reasoning: "summary" } } }] };
  assert.deepEqual(readThinking(live)?.segments, [
    { text: "One", tools: ["webSearch"] }, { text: "Two", tools: ["createTask"] }, { text: "Three", tools: [] },
  ]);
  assert.deepEqual(metadata.thinking.marks[1].tools, []);
});

for (const last of ["summary", "full"] as const) {
  test("cumulative OpenRouter replay data preserves a final " + last + " block on approval", async () => {
    const ref = { providerId: "openrouter", modelId: "author/test" } as const;
    const details = last === "summary"
      ? [{ type: "reasoning.text", text: "First" }, { type: "reasoning.summary", summary: "Second" }]
      : [{ type: "reasoning.summary", summary: "First" }];
    const replay = reasoningReplayMetadata({ origin: reasoningOrigin(ref, ref.modelId, crypto.randomUUID())!, details });
    const parts: UIMessage["parts"] = [
      { type: "reasoning", text: "First", providerMetadata: { riaDisplay: { reasoning: last === "summary" ? "full" : "summary" } } },
      { type: "reasoning", text: "Second", providerMetadata: { ...replay, riaDisplay: { reasoning: last } } },
      approval,
    ];
    const marks = thinkingMarks(parts);
    const resumed = withSteps({ id: "a", role: "assistant", parts: [approval],
      metadata: { thinking: { kind: "full", marks } } }, stepsOfMessage(parts));
    assert.deepEqual(thinkingMarks(resumed.parts), marks);
    const history = projectReasoning(await convertToModelMessages([resumed]), ref, true);
    assert.deepEqual(history[0].providerOptions?.openrouter?.reasoning_details, details);
  });
}

test("display marks cannot divide a native item and old approvals keep their readable text", () => {
  const ref = { providerId: "openai", modelId: "gpt-5.4" } as const;
  const replay = { origin: reasoningOrigin(ref, ref.modelId, crypto.randomUUID())!,
    openai: { itemId: "rs-1", reasoningEncryptedContent: "opaque" } };
  const message: UIMessage = { id: "a", role: "assistant", parts: [approval] };
  const step = { calls: ["call-1"], reasoning: "One block" };
  const signed = withSteps({ ...message, metadata: { thinking: { kind: "summary", marks: [{ at: 3, tools: [] }] } } },
    [{ ...step, reasoningParts: [{ text: step.reasoning, replay }] }]);
  assert.deepEqual(signed.parts.filter(part => part.type === "reasoning"), [
    { type: "reasoning", text: step.reasoning, providerMetadata: reasoningReplayMetadata(replay) },
  ]);
  assert.deepEqual(withSteps(message, [step]).parts.filter(part => part.type === "reasoning"),
    [{ type: "reasoning", text: step.reasoning }]);
});

test("a window anchored to the summary keeps its start across turns and refills to a target when it overflows", () => {
  const options = { maxTokens: 2_000, refillRatio: 0.6 };
  const conversation: UIMessage[] = [];
  const starts: number[] = [];
  let anchor: string | undefined;
  for (let turn = 0; turn < 40; turn++) {
    conversation.push(message(`u${turn}`, "user", `question ${turn} `.repeat(20)), message(`a${turn}`, "assistant", `answer ${turn} `.repeat(30)));
    const next = [...conversation, message(`u${turn + 1}-latest`, "user", "latest question")];
    const context = buildChatContext(next, { ...options, maxMessages: next.length, anchorMessageIds: anchor ? [anchor] : [] });
    starts.push(context.omittedMessages);
    // The summary written for this request covers everything before the window.
    if (context.omittedMessages > 0) anchor = next[context.omittedMessages - 1].id;
    const used = context.messages.reduce((sum, item) => sum + estimateTextTokens(item.parts.map(part => part.type === "text" ? part.text : "").join("\n")), 0);
    assert.ok(used <= options.maxTokens, `turn ${turn} uses ${used}`);
  }
  const cuts = starts.filter((start, index) => index > 0 && start !== starts[index - 1]).length;
  const firstCut = starts.findIndex(start => start > 0);
  assert.ok(firstCut > 0 && cuts <= 10, `the start moved ${cuts} times: ${starts.join(",")}`);

  // Without an anchor or a refill target the start follows every new turn.
  const unanchored = conversation.map((_, index) => index).filter(index => index % 2 === 1).map(index => {
    const next = [...conversation.slice(0, index + 1), message("latest", "user", "latest question")];
    return buildChatContext(next, { maxTokens: options.maxTokens, maxMessages: next.length }).omittedMessages;
  });
  const unanchoredCuts = unanchored.filter((start, index) => index > 0 && start !== unanchored[index - 1]).length;
  assert.ok(unanchoredCuts > cuts * 2, `unanchored ${unanchoredCuts} vs anchored ${cuts}`);
});

test("an anchor that no longer fits, or that is not in the conversation, is ignored", () => {
  const messages = Array.from({ length: 10 }, (_, index) => message(`m${index}`, index % 2 ? "assistant" : "user", `turn ${index} `.repeat(40)));
  messages.push(message("latest", "user", "latest"));
  const unknown = buildChatContext(messages, { maxMessages: messages.length, maxTokens: 100_000, anchorMessageIds: ["missing"] });
  assert.equal(unknown.omittedMessages, 0);
  const tooOld = buildChatContext(messages, { maxMessages: messages.length, maxTokens: 300, refillRatio: 0.6, anchorMessageIds: ["m1"] });
  assert.ok(tooOld.omittedMessages > 2);
  assert.equal(tooOld.messages[0].role, "user");
});
