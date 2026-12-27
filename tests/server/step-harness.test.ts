import assert from "node:assert/strict";
import { test } from "node:test";
import { jsonSchema, type ModelMessage, type ToolSet } from "ai";
import { createStepHarness } from "@/lib/agent/step-harness";
import { checkedReports, createAnswerHarness } from "@/lib/chat/answer-harness";
import { createStepContext } from "@/lib/chat/step-context";
import { contextBudget } from "@/lib/models/context-budget";
import { rememberToolLoading } from "@/tools/deferred";

function registry(): ToolSet {
  const inputSchema = jsonSchema({ type: "object", properties: {} });
  return rememberToolLoading({
    findExtensionTools: { inputSchema }, readProjectFile: { inputSchema }, analyzeReport: { inputSchema },
  }, { catalog: [], deferred: new Set(["analyzeReport"]) });
}

const lookup: ModelMessage[] = [
  { role: "assistant", content: [{ type: "tool-call", toolName: "findExtensionTools", toolCallId: "lookup", input: {} }] },
  { role: "tool", content: [{ type: "tool-result", toolName: "findExtensionTools", toolCallId: "lookup",
    output: { type: "json", value: { loaded: ["analyzeReport"] } } }] },
];
const calculation = {
  toolCalls: [{ toolName: "analyzeReport", toolCallId: "a", input: { id: "report" } }],
  toolResults: [{ toolCallId: "a", output: { answer: "12", verification: { matches: true } } }],
};

test("a fold changes the tool offer, SDK selection and summary prefix together", async () => {
  const tools = registry();
  const harness = await createStepHarness(tools);
  const loop = harness.startLoop();
  const select = loop.select(lookup);
  for (const covered of [new Set<string>(), new Set(["lookup"])]) {
    select(covered);
    const expected = Object.keys(tools).filter(id => id !== "analyzeReport" || !covered.size);
    assert.deepEqual(harness.offered?.map(item => item.name), expected);
    assert.deepEqual(loop.selection().activeTools, expected);
    assert.deepEqual(Object.keys(harness.sent()!), expected);
  }
});

test("a text-only decision removes executable tools for this response and leaves a revised task a fresh registry", async () => {
  const tools = registry();
  const harness = await createStepHarness(tools);
  const loop = harness.startLoop();
  let checks = 0;
  const stop = loop.stopWhen(async () => ++checks > 1);
  assert.equal(await stop(), true);
  assert.equal(await stop(), false);
  for (let i = 0; i < 4; i++) loop.beforeStep(calculation);
  assert.equal(await stop(), true);
  assert.equal(checks, 2, "the text-only policy must not ask for another step");
  loop.select(lookup, { only: ["analyzeReport"], include: () => ["readProjectFile"] })(new Set());
  assert.deepEqual(loop.selection(), { activeTools: [], toolChoice: "none" });
  assert.deepEqual(Object.keys(loop.tools!), []);
  assert.equal(harness.sent(), undefined);
  assert.equal(harness.offered, undefined);

  const next = harness.startLoop();
  next.select([])(new Set());
  assert.deepEqual(next.selection(), { activeTools: ["findExtensionTools", "readProjectFile"] });
  assert.deepEqual(Object.keys(next.tools!), Object.keys(tools));
  assert.deepEqual(Object.keys(loop.tools!), []);
});

test("updated instructions clear stale answer expectations and repeated-call history without consuming the new tool offer", async () => {
  const tools = registry();
  const harness = await createStepHarness(tools);
  const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 30000 }), summarize: async () => "" });
  const answer = createAnswerHarness(harness, context, tools, "readProjectFile");
  const loop = harness.startLoop();
  answer.initialOffer(lookup)(new Set());
  assert.deepEqual(loop.selection().activeTools, ["readProjectFile"]);
  const prior = { first: false, previous: calculation, instructions: [], revised: false };
  for (let i = 0; i < 3; i++) answer.beforeStep(loop, lookup, prior)(new Set());
  assert.equal(answer.conflictsWithAnswer("13", "13"), true);
  assert.equal(answer.conflictsWithAnswer("12", "12"), false);
  assert.equal(answer.conflictsWithAnswer("12", "earlier 12"), true);
  answer.beforeStep(loop, lookup, { ...prior, revised: true, instructions: ["Check the new scope"] })(new Set());
  assert.equal(answer.conflictsWithAnswer("13", "13"), false);
  assert.equal(loop.finalAnswerOnly, false);
  assert.deepEqual(loop.selection().activeTools, Object.keys(tools));
  const mismatched = { ...calculation, toolResults: [{ ...calculation.toolResults[0], toolCallId: "other" }] };
  answer.beforeStep(loop, lookup, { ...prior, previous: mismatched })(new Set());
  assert.equal(answer.conflictsWithAnswer("13", "13"), false);
});

test("only a finished answer, yielded text or fully rejected final batch can start a revision", async () => {
  const tools = registry();
  const harness = await createStepHarness(tools);
  const loop = harness.startLoop();
  const context = createStepContext({ system: "", budget: contextBudget(), summarize: async () => "" });
  const answer = createAnswerHarness(harness, context, tools);
  const rejected = { invalid: true };
  assert.ok(answer.canRevise("stop", false, []));
  assert.ok(answer.canRevise("length", true, []));
  assert.equal(answer.canRevise("length", false, []), false);
  assert.equal(answer.canRevise("tool-calls", false, [rejected]), false);
  for (let i = 0; i < 4; i++) {
    answer.beforeStep(loop, lookup, { first: false, previous: calculation, instructions: [], revised: false });
  }
  assert.ok(answer.canRevise("tool-calls", false, [rejected, rejected]));
  for (const calls of [[], [rejected, {}], [{ ...rejected, providerExecuted: true }]]) {
    assert.equal(answer.canRevise("tool-calls", false, calls), false);
  }
  assert.equal(answer.canRevise("error", true, [rejected]), false);
});

test("only a complete background lookup can replace a pending report notice", () => {
  const result = { type: "tool-result", toolName: "checkSubagents", toolCallId: "read" } as const;
  const done = { background: true, status: "done" };
  assert.deepEqual(checkedReports([{ role: "tool", content: [
    { ...result, output: { type: "json", value: { ...done, id: "full" } } },
    { ...result, output: { type: "json", value: { ...done, id: "snippets", matches: [] } } },
    { ...result, output: { type: "json", value: { ...done, id: "live", status: "running" } } },
  ] }]), ["full"]);
});
