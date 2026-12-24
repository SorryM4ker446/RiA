import assert from "node:assert/strict";
import { test } from "node:test";
import type { UIMessage } from "ai";
import { answerPieces } from "@/features/chat/generated-pictures";
import { interleaveUpdates, replyStages, replyUpdates } from "@/features/chat/steering-display";
import type { SteeringRecord } from "@/lib/chat/steering";

const update = (id: string, textOffset?: number, pictureCount?: number): SteeringRecord =>
  ({ id, text: id, textOffset, pictureCount, state: "applied", started: [] });

test("multiple updates split the answer only at the admitted steps", () => {
  const text = "第一段📝\n\n第二段\n\n最后一段";
  const first = text.indexOf("\n");
  const second = text.indexOf("段", first) + 1;
  const records = [update("a", first), update("b", first), update("c", second)];
  const pieces = interleaveUpdates(text, null, records);
  assert.deepEqual(pieces.map(p => p.kind === "text" ? p.text : p.kind === "update" ? p.record.id : null),
    ["第一段📝", "a", "b", "第二段", "c", "最后一段"]);
  assert.deepEqual(interleaveUpdates("old answer", null, [update("legacy")]).map(p => p.kind), ["update", "text"]);
});

test("updates before and after a picture keep their order even without adjacent text", () => {
  const pieces = interleaveUpdates("Intro", [{ kind: "text", text: "Intro" },
    { kind: "picture", state: "output-available", callId: "one", picture: null }],
  [update("before", 5), update("after", 5, 1)]);
  assert.deepEqual(pieces.map(p => p.kind === "update" ? p.record.id : p.kind), ["text", "before", "picture", "after"]);
});

test("resuming a saved approval keeps the prior picture and correction between the right paragraphs", () => {
  const metadata = { steps: [{ text: "A", calls: ["photo"] }, { text: "B", calls: ["approval"] }] };
  const parts: UIMessage["parts"] = [
    { type: "text", text: "AB" },
    { type: "tool-generateImage", toolCallId: "photo", input: {}, state: "output-available", output: {} },
    { type: "tool-editProjectFile", toolCallId: "approval", input: {}, state: "output-available", output: {} },
  ];
  const order = () => interleaveUpdates("", answerPieces({ parts, metadata }), [update("correction", 1, 1)])
    .map(piece => piece.kind === "text" ? piece.text : piece.kind);
  assert.deepEqual(order(), ["A", "picture", "update", "B"]);
  parts.push({ type: "step-start" }, { type: "text", text: "C" });
  assert.deepEqual(order(), ["A", "picture", "update", "BC"]);
});

test("a leading picture and whitespace do not split the next Unicode character", () => {
  const parts: UIMessage["parts"] = [
    { type: "step-start" },
    { type: "tool-generateImage", toolCallId: "photo", input: {}, state: "output-available", output: {} },
    { type: "text", text: " A📝\n\nC" },
  ];
  const pieces = interleaveUpdates("", answerPieces({ parts }), [update("correction", 3, 1)]);
  assert.deepEqual(pieces.map(p => p.kind === "text" ? p.text : p.kind), ["picture", "A📝", "update", "C"]);
});

test("a replay cannot downgrade applied or expired updates, and pending records stay out of the reply", () => {
  const a = update("a", 0);
  const b = { ...update("b"), state: "expired" as const };
  const records = replyUpdates({ steering: [a, b] }, [a, b, update("new")].map(item => ({ ...item, state: "received" })));
  assert.deepEqual(records?.map(item => item.state), ["applied", "expired", "received"]);
  assert.deepEqual(interleaveUpdates("", null, records), [{ kind: "update", record: a }]);
});

test("older unsplit reasoning keeps its duration, disclosure type and tools across an approval continuation", () => {
  const legacy = update("legacy", 1);
  const message: UIMessage = { id: "answer", role: "assistant", metadata: { steering: [legacy],
    thinking: { kind: "summary", durationMs: 3000 } }, parts: [
    { type: "reasoning", text: "old" }, { type: "text", text: "A" },
    { type: "tool-readProjectFile", input: {}, toolCallId: "a", state: "output-available", output: {} },
  ] };
  const old = replyStages(message, "A", null, [legacy]);
  assert.equal(old[0].thinking?.kind, "summary");
  assert.equal(old[0].thinking?.durationMs, 3000);
  assert.equal(old[1].thinking, null);
  const latest = { ...update("latest", 1), thinkingKind: "summary" as const, thinkingMs: 3000,
    toolCount: 1, reasoningOffset: 3 };
  message.parts.push({ type: "reasoning", text: "new" },
    { type: "tool-readProjectFile", input: {}, toolCallId: "b", state: "input-available" });
  message.metadata = { ...message.metadata as object, reasoningElapsedMs: 11000 };
  const resumed = replyStages(message, "A", null, [legacy, latest]);
  assert.deepEqual(resumed.map(item => item.thinking?.text), ["old", undefined, "new"]);
  assert.deepEqual(resumed.map(item => item.thinking?.durationMs), [3000, undefined, 8000]);
  assert.deepEqual(resumed.map(item => item.parts.flatMap(p => "toolCallId" in p ? [p.toolCallId] : [])), [["a"], [], ["b"]]);
});

test("hidden reasoning appears once for a batch and never leaks into the next live section", () => {
  const first = update("old");
  const message: UIMessage = { id: "answer", role: "assistant", parts: [],
    metadata: { steering: [first], thinking: { kind: "hidden", durationMs: 4000 } } };
  const old = replyStages(message, "", null, [first]);
  assert.deepEqual(old.map(s => s.thinking?.kind), [undefined, "hidden"]);
  const cut = { ...update("next"), thinkingMs: 4000, thinkingKind: "hidden" as const, toolCount: 0, reasoningOffset: 0 };
  const live = replyStages(message, "", null, [first, cut, { ...cut, id: "other" }]);
  assert.deepEqual(live.map(s => s.thinking?.kind), [undefined, "hidden", undefined, undefined]);
});

test("tool boundaries preserve reasoning paragraphs before and after loading flattened history", () => {
  const call: UIMessage["parts"][number] = { type: "tool-readProjectFile", toolCallId: "a", state: "output-available", input: {}, output: {} };
  const live: UIMessage = { id: "reply", role: "assistant", parts: [
    { type: "reasoning", text: "abc" }, call, { type: "reasoning", text: "def" },
  ] };
  const cut = { ...update("now"), reasoningOffset: 6, toolCount: 1, thinkingKind: "summary" as const };
  const saved: UIMessage = { ...live, parts: [{ type: "reasoning", text: "abcdef" }, call],
    metadata: { steering: [cut], thinking: { kind: "summary", tailKind: null, marks: [{ at: 3, tools: ["readProjectFile"] }] } } };
  for (const message of [live, saved]) {
    assert.deepEqual(replyStages(message, "", null, [cut])[0].thinking?.segments.map(item => item.text), ["abc", "def"]);
  }
});
