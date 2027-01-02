import assert from "node:assert/strict";
import { test } from "node:test";
import { displaySteps, persistedSteps } from "@/lib/ai/message-steps";
import { displayTextMetadata, readDisplayPhase } from "@/lib/ai/text-phase";
import { decodePersistedAssistantToolMessage, encodePersistedAssistantToolMessage, stepsOfMessage } from "@/lib/ai/ui-message";
import { submittedMessageContent } from "@/lib/conversations/message-view";
import { projectReasoning, readTextPhase, reasoningOrigin, tagReasoningPart } from "@/lib/models/reasoning-replay";

const ref = { providerId: "openai", modelId: "sample" } as const;
const origin = reasoningOrigin(ref, ref.modelId, crypto.randomUUID())!;
const metadata = { openai: { phase: "commentary", itemId: "private-id", reasoningEncryptedContent: "cipher" },
  anthropic: { signature: "signed" }, openrouter: { reasoning_details: [{ data: "hidden" }] } };
const visible = { riaDisplay: { phase: "commentary" } };

test("only a decoded Responses item or a valid public label can supply display metadata", () => {
  assert.equal(displayTextMetadata(metadata), undefined);
  assert.equal(displayTextMetadata({ ...metadata, riaReasoning: { ...origin, providerId: "deepseek" } }), undefined);
  assert.equal(readDisplayPhase({ riaDisplay: { phase: "partial_answer" } }), undefined);
  assert.equal(readDisplayPhase({ riaDisplay: { phase: true } }), undefined);
  assert.deepEqual(displayTextMetadata({ riaDisplay: { ...visible.riaDisplay, private: "hidden" }, ...metadata }), visible);
  assert.deepEqual(displayTextMetadata({ ...metadata, riaReasoning: origin }), visible);
  assert.equal(tagReasoningPart({ type: "text", text: "client", providerMetadata: visible }, origin, "responses").providerMetadata, undefined);
  assert.equal(tagReasoningPart({ type: "text-end", id: "unbound", providerMetadata: visible }, origin, "responses").providerMetadata, undefined);
  const text = { type: "text" as const, text: "Progress", providerMetadata: metadata };
  const native = tagReasoningPart(text, origin, "responses").providerMetadata;
  assert.deepEqual(readTextPhase(native), { origin, phase: "commentary" });
  assert.deepEqual(displayTextMetadata(native), visible);
  for (const item of [text, { type: "text-start" as const, id: "p", providerMetadata: metadata },
    { type: "text-delta" as const, id: "p", delta: "Progress", providerMetadata: metadata },
    { type: "text-end" as const, id: "p", providerMetadata: metadata }]) {
    const projected = tagReasoningPart(item, undefined, "responses").providerMetadata;
    assert.deepEqual(projected, visible);
    assert.equal(readTextPhase(projected), undefined);
    assert.equal(tagReasoningPart(item, undefined, "messages").providerMetadata, undefined);
    assert.equal(tagReasoningPart(item, undefined, "chat-completions").providerMetadata, undefined);
    const prompt = projectReasoning([{ role: "assistant", content: [{ type: "text", text: "Progress", providerOptions: projected }] }], ref, true);
    assert.doesNotMatch(JSON.stringify(prompt), /phase|riaDisplay|openai|cipher|signed|hidden/);
  }
});

test("display ranges retain untrimmed text and reject invalid boundaries without changing the message", () => {
  const step = { text: " 🧭\n答 ", calls: [] };
  const first = { phase: "commentary", start: 0, end: 4 };
  const last = { phase: "final_answer", start: 4, end: 6 };
  const expected = [{ ...step, phases: [first, last] }];
  const native = { ...step, textPhases: [first, last].map(range => ({ ...range, origin })) };
  assert.deepEqual(displaySteps.parse([native]), expected);
  assert.deepEqual(displaySteps.parse(persistedSteps.parse(expected)), expected);
  assert.deepEqual(displaySteps.parse([{ ...step, phases: [{ ...first, token: "private" }, { ...last, origin }] }]), expected);
  for (const phases of [[last, first], [first, first], [{ ...first, start: -1 }], [{ ...first, end: 0 }],
    [{ ...first, end: 2 }], [{ ...last, start: 2 }], [{ ...last, end: 7 }], [{ ...first, phase: "guess" }]]) {
    assert.deepEqual(displaySteps.parse([{ ...step, phases }]), [step]);
    assert.deepEqual(displaySteps.parse([{ ...step, textPhases: phases.map(range => ({ ...range, origin })) }]), [step]);
  }
});

test("mixed public and native text keeps only eligible replay ranges even after a client submits the whole record", () => {
  const steps = stepsOfMessage([
    { type: "text", text: "先查 ", providerMetadata: visible },
    { type: "text", text: "✅", providerMetadata: { riaReasoning: origin, openai: { phase: "final_answer" } } },
  ])!;
  const phases = [{ phase: "commentary", start: 0, end: 3 }, { phase: "final_answer", start: 3, end: 4 }];
  assert.deepEqual(steps[0].textPhases, [{ ...phases[1], origin }]);
  assert.deepEqual(displaySteps.parse(steps), [{ calls: [], text: "先查 ✅", phases }]);
  const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "先查 ✅", steps, tools: [] });
  const direct = submittedMessageContent("assistant", content);
  assert.deepEqual(decodePersistedAssistantToolMessage(direct)?.steps, [{ calls: [], text: "先查 ✅", phases }]);
  assert.doesNotMatch(direct, /openai|textPhases|origin|responseId/);
});
