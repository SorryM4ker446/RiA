import assert from "node:assert/strict";
import { test } from "node:test";
import type { UIMessage } from "ai";
import { answerPieces, generatedPictures, replyBlocks, withTextSections } from "@/features/chat/generated-pictures";
import { mapStoredMessagesToUI, readText } from "@/features/chat/page-utils";
import { replyStages } from "@/features/chat/steering-display";
import { visibleAnswerText } from "@/lib/ai/answer-text";
import type { SteeringRecord } from "@/lib/chat/steering";
import { displaySteps } from "@/lib/ai/message-steps";
import { decodePersistedAssistantToolMessage, encodePersistedAssistantToolMessage, stepsOfMessage } from "@/lib/ai/ui-message";
import { withSteps } from "@/lib/chat/context";
import { submittedMessageContent } from "@/lib/conversations/message-view";

const begin = { type: "step-start" } as const;
const text = (text: string) => ({ type: "text" as const, text });
const picture = (toolCallId: string) => ({ type: "tool-generateImage" as const, toolCallId, input: {},
  state: "output-available" as const, output: { mediaId: crypto.randomUUID() } });
const a = picture("first"), b = picture("second");
const receipt = ({ toolCallId, state, output, input }: typeof a) => ({ toolName: "generateImage", toolCallId, state, output, input });
const loaded = (content: string) => mapStoredMessagesToUI([{ role: "assistant", clientMessageId: null, id: "answer", content }]).uiMessages[0];
const order = (reply: UIMessage) => answerPieces(reply)?.map(piece => piece.kind === "text" ? piece.text : piece.picture?.callId);

test("picture positions survive public history without replaying private order, reasoning or credentials", () => {
  const thought = { type: "reasoning" as const, text: "Summary", providerMetadata: {
    riaReasoning: { providerId: "openai", modelId: "test", protocol: "openai-responses-v1", responseId: crypto.randomUUID() },
    openai: { itemId: "private-item", reasoningEncryptedContent: "private-cipher" },
  } };
  const parts = [begin, thought, text("  🧭"), a, text(" next"), b, text(" end "), begin, text("again  ")];
  const live: UIMessage = { role: "assistant", id: "live", parts };
  const steps = stepsOfMessage(parts)!;
  const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: readText(live),
    reasoning: thought.text, steps, tools: [receipt(a), receipt(b)] });
  assert.match(content, /private-cipher/);
  const visible = submittedMessageContent("assistant", content);
  assert.doesNotMatch(visible, /"order"|reasoningParts|private-|openai|responseId/);
  const projection = decodePersistedAssistantToolMessage(visible)!.steps!;
  assert.deepEqual(projection[0].callOffsets, [4, 9]);
  assert.deepEqual(displaySteps.parse(projection), projection);
  for (const reply of [live, loaded(content), loaded(visible)]) assert.deepEqual(order(reply),
    ["🧭", a.toolCallId, " next", b.toolCallId, " end again"]);
  // Display offsets cannot supply the private model replay sequence.
  const replay = withSteps(loaded(visible), projection);
  assert.deepEqual(replay.parts.filter(part => part.type === "text").map(part => part.text), ["  🧭 next end ", "again  "]);
  assert.doesNotMatch(JSON.stringify(replay), /private-|responseId/);
});

test("paragraphs and pictures keep their original positions even when they share a section", () => {
  const pieces = answerPieces({ parts: [begin, text("one"), text("two"), a, text("three 🧭"), b, text("four")] })!;
  const sections = ["one", "twothree 🧭", "four"];
  const layout = replyBlocks(withTextSections(pieces, sections)!);
  assert.deepEqual(layout.map(block => block.kind === "picture" ? block.callId : block.sections),
    [["one", "two"], "first", ["three 🧭"], "second", ["four"]]);
  assert.equal(layout.flatMap(block => block.kind === "text" ? block.sections : []).join(""), sections.join(""));
  assert.deepEqual(replyBlocks(withTextSections(null, sections)!), [{ kind: "text", sections }]);
});

const failed = { type: "tool-generateImage", toolCallId: "failed", input: {}, state: "output-error", errorText: "Failed" } as const;
const denied = { type: "tool-generateImage", toolCallId: "denied", input: {}, state: "output-denied",
  approval: { id: "decision", approved: false } } as const;

function visibleBlocks(reply: UIMessage, updates?: SteeringRecord[]) {
  const source = readText(reply);
  const { sections } = visibleAnswerText(reply, source, updates);
  return replyStages(reply, source, withTextSections(answerPieces(reply), sections), updates)
    .map(stage => replyBlocks(stage.content).map(block => block.kind === "text" ? block.sections : block.callId));
}

test("image calls without visible output preserve both Markdown and independent paragraphs through reload", () => {
  for (const call of [failed, denied, { ...a, output: {} }]) {
    for (const [left, right, sections] of [
      ["这是**关键", "内容**。", ["这是**关键内容**。"]],
      ["我去检查。", "已完成。", ["我去检查。", "已完成。"]],
    ] as const) {
      const reply: UIMessage = { id: "answer", role: "assistant", parts: [begin, text(left), call, begin, text(right)] };
      const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: readText(reply),
        steps: stepsOfMessage(reply.parts), tools: [{ ...call, toolName: "generateImage" }] });
      for (const current of [reply, loaded(content)]) assert.deepEqual(visibleBlocks(current), [[sections]]);
    }
  }
});

test("hidden image markers cannot consume whitespace inside a shared code fence", () => {
  const reply: UIMessage = { id: "answer", role: "assistant", parts: [
    begin, text("~~~js\nlet x"), failed, begin, text(" "), denied, begin, text("= 1;\n~~~"),
  ] };
  assert.deepEqual(visibleBlocks(reply), [[["~~~js\nlet x = 1;\n~~~"]]]);
  const indented: UIMessage = { id: "answer", role: "assistant", parts: [
    begin, text("说明"), a, begin, text("    "), failed, begin, text("code"),
  ] };
  assert.deepEqual(visibleBlocks(indented), [[["说明"], a.toolCallId, ["    code"]]]);
});

test("applied instructions count hidden calls while previews and actual pictures keep their place", () => {
  const updates = [1, 2].map((pictureCount): SteeringRecord => ({
    id: String(pictureCount), text: "revise", state: "applied", started: [], textOffset: 1, pictureCount,
  }));
  for (const call of [a, ...(["input-streaming", "input-available"] as const).map(state =>
    ({ type: "tool-generateImage" as const, toolCallId: a.toolCallId, state, input: {} }))]) {
    const reply: UIMessage = { id: "answer", role: "assistant", parts: [begin, text("A"), failed, call, begin, text("B")] };
    assert.deepEqual(visibleBlocks(reply, updates), [[["A"]], [a.toolCallId], [["B"]]]);
  }
});

test("reloaded approval prefixes retain their whitespace and do not place a live picture twice", () => {
  const decision = { toolCallId: "approval", toolName: "createTask", input: {}, state: "approval-responded",
    approval: { id: "yes", approved: true } };
  const reply = loaded(encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "A B",
    steps: [{ text: " A B ", calls: ["first", "approval"], order: [2, "call", 5, "call"] }],
    tools: [receipt(a), decision] }));
  assert.deepEqual(order(reply), ["A", "first", " B"]);
  reply.parts.push(begin, text("C"), b, text("D"));
  assert.deepEqual(order(reply), ["A", "first", " B C", "second", "D"]);
});

test("stale step text and duplicate references cannot replace the transcript or duplicate calls on replay", () => {
  for (const steps of [[{ calls: ["first"] }], [{ calls: ["first"], text: "stale" }],
    [{ calls: ["first"], text: "full " }, { calls: ["first"], text: "reply" }]]) {
    const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "full reply",
      steps, tools: [receipt(a)] });
    for (const stored of [content, submittedMessageContent("assistant", content)]) {
      const reply = loaded(stored);
      assert.equal(answerPieces(reply), null);
      assert.equal(readText(reply), "full reply");
      assert.deepEqual(generatedPictures(reply.parts).map(image => image.callId), ["first"]);
      const saved = decodePersistedAssistantToolMessage(stored)!;
      assert.equal(saved.steps, undefined);
      const restored = withSteps(reply, saved.steps);
      assert.equal(readText(restored), "full reply");
      assert.deepEqual(restored.parts.filter(part => "toolCallId" in part), [a]);
    }
  }
});

test("invalid or incomplete picture layouts fall back to original text and separate pictures", () => {
  const whole = { text: "🧭end", calls: ["first", "second"] };
  for (const steps of [
    [{ ...whole, text: "different" }],
    [{ ...whole, order: [2, "call", "call"] }],
    [{ ...whole, order: [2, "call", 5] }],
    [{ ...whole, order: [2, "call", "invalid", "call", 5] }],
    [{ ...whole, calls: ["first", "first"] }],
    [{ ...whole, calls: ["first"] }],
    [{ ...whole, calls: ["second", "first"] }],
    [{ ...whole, order: [1, "call", "call", 5] }],
    [{ text: "🧭".slice(0, 1), calls: ["first"] }, { text: whole.text.slice(1), calls: ["second"] }],
    ...[null, [1, 5], [2, 1], [2, 6], [2], ["2", 5]].map(callOffsets => [{ ...whole, callOffsets }]),
  ]) {
    const parts = [text(whole.text), a, b];
    assert.equal(answerPieces({ parts, metadata: { steps } }), null);
    assert.deepEqual(generatedPictures(parts).map(image => image.callId), ["first", "second"]);
  }
});
