import assert from "node:assert/strict";
import { test } from "node:test";
import { InvalidToolInputError, jsonSchema, type ModelMessage, type ToolSet, type UIMessage } from "ai";
import { createStepHarness } from "@/lib/agent/step-harness";
import type { ToolStep } from "@/lib/agent/tool-progress";
import { analyzeReport } from "@/lib/agents/report-analysis";
import { reportPreview, searchReport } from "@/lib/agents/report-context";
import { approvalProgress, approvalReportIds, checkedReports, createAnswerHarness } from "@/lib/chat/answer-harness";
import { createStepContext } from "@/lib/chat/step-context";
import { contextBudget, estimateContextTokens, estimateTextTokens } from "@/lib/models/context-budget";
import { ApiError } from "@/lib/server/api-error";
import { rememberToolLoading } from "@/tools/deferred";
import { ANALYZE_REPORT_DESCRIPTION, analyzeReportInput } from "@/tools/definitions/analyze-report";
import { CHECK_SUBAGENTS_DESCRIPTION, checkSubagentsInput } from "@/tools/definitions/run-subagent";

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
  toolCalls: [{ toolName: "analyzeReport", toolCallId: "a", input: { id: "report", operation: "count", verify: "12" } }],
  toolResults: [{ toolCallId: "a", output: { id: "report", operation: "count", status: "done", answer: "12", verification: { matches: true } } }],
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
  assert.equal(answer.conflictsWithAnswer("12", "earlier 12"), false);
  answer.beforeStep(loop, lookup, { ...prior, revised: true, instructions: ["Check the new scope"] })(new Set());
  assert.equal(answer.conflictsWithAnswer("13", "13"), false);
  assert.equal(loop.finalAnswerOnly, false);
  assert.deepEqual(loop.selection().activeTools, Object.keys(tools));
  const mismatched = { ...calculation, toolResults: [{ ...calculation.toolResults[0], toolCallId: "other" }] };
  answer.beforeStep(loop, lookup, { ...prior, previous: mismatched })(new Set());
  assert.equal(answer.conflictsWithAnswer("13", "13"), false);
});

test("only one final result bound to the requested source and operation constrains an exact reply", async () => {
  const tools = registry(), harness = await createStepHarness(tools);
  const context = createStepContext({ system: "", budget: contextBudget(), summarize: async () => "" });
  const answer = createAnswerHarness(harness, context, tools);
  const call = calculation.toolCalls[0], result = calculation.toolResults[0];
  const changed = (output: Partial<typeof result.output>) => ({ ...calculation, toolResults: [{ ...result, output: { ...result.output, ...output } }] });
  for (const previous of [
    changed({ id: "other" }), changed({ operation: "sum" }), changed({ status: "failed" }),
    { ...calculation, toolCalls: [{ ...call, invalid: true }] },
    { ...calculation, toolResults: [result, result] },
    { ...calculation, toolResults: [{ ...result, preliminary: true }] },
  ]) {
    answer.beforeStep(harness.startLoop(), lookup, { first: false, revised: false, instructions: [], previous });
    assert.equal(answer.conflictsWithAnswer("13", "13"), false);
  }
  const previous = { ...calculation, toolResults: [{ ...result, preliminary: true }, result] };
  answer.beforeStep(harness.startLoop(), lookup, { first: false, revised: false, instructions: [], previous });
  assert.equal(answer.conflictsWithAnswer("13", "13"), true);
});

test("a candidate, a calculated value and a verbatim reply are independent", async () => {
  const tools = registry(), harness = await createStepHarness(tools);
  const context = createStepContext({ system: "", budget: contextBudget(), summarize: async () => "" });
  const answer = createAnswerHarness(harness, context, tools);
  const check = (verify?: string, exactReply?: boolean, operation = "count") => {
    const input = { id: "report", operation, verify, exactReply };
    const output = { ...calculation.toolResults[0].output, operation, verification: verify ? { matches: verify === "12" } : undefined };
    answer.beforeStep(harness.startLoop(), lookup, { first: false, revised: false, instructions: [], previous: {
      toolCalls: [{ ...calculation.toolCalls[0], input }], toolResults: [{ toolCallId: "a", output }],
    } });
  };
  for (const verify of [undefined, "12", "13"]) {
    check(verify);
    for (const text of ["12", "12.00", "Twelve records.", "报告共 12 行。", "12 records (source rows 4–15)."]) {
      assert.equal(answer.conflictsWithAnswer(text, "Looking up the report. " + text), false);
    }
    assert.equal(answer.conflictsWithAnswer("Twelve records.", "I checked page 4. Twelve records."), false);
    assert.equal(answer.conflictsWithAnswer("12", "312"), true);
    for (const text of ["13", "112", "-12", ".12", "12.5", "1.12", "12e3", "12,345 records"]) {
      assert.equal(answer.conflictsWithAnswer(text, "12 " + text), true);
    }
  }
  check(undefined, false, "select");
  assert.equal(answer.conflictsWithAnswer("Code 12.", "Code 12."), false);
  assert.equal(answer.conflictsWithAnswer("Code 12.00", "Code 12.00"), true);
  assert.equal(answer.conflictsWithAnswer("No code.", "No code."), true);
  check(undefined, true);
  assert.equal(answer.conflictsWithAnswer("12", "12"), false);
  assert.equal(answer.conflictsWithAnswer("12", "progress 12"), true);
  assert.equal(answer.conflictsWithAnswer("12 rows", "12 rows"), true);
});

test("approval recovery restores only complete, distinct batches after the latest task change", () => {
  const reply: UIMessage = { id: "pending", role: "assistant", parts: [] };
  const done = (id: string): UIMessage["parts"][number] => ({
    type: "tool-readProjectFile", toolCallId: id, input: { path: "ready" }, state: "output-available", output: { hash: id },
  });
  for (let i = 0; i < 20; i++) reply.parts.push({ type: "step-start" }, done("file-" + i));
  const approval = { type: "tool-runTerminalCommand" as const, toolCallId: "command", input: { command: "build" },
    state: "approval-responded" as const, approval: { id: "approve", approved: true } };
  reply.parts.push({ type: "step-start" }, done("peer"), approval);
  const outputs = new Map([["command", { status: "failed" }]]);
  assert.equal(approvalProgress(reply, outputs, 0)?.length, 16);
  const suffix = approvalProgress(reply, outputs, 19)!;
  assert.deepEqual(suffix.map(step => step.toolCalls.map(call => call.toolCallId)), [["file-19"], ["peer", "command"]]);
  assert.deepEqual(suffix.at(-1)?.toolResults.at(-1)?.output, { status: "failed" });
  assert.equal(approvalProgress(reply, outputs, 21), undefined, "the boundary cuts through a batch");
  assert.equal(approvalProgress(reply, new Map(), 0), undefined);
  assert.equal(approvalProgress(reply, new Map([["command", { skipped: "budget" }]]), 0), undefined);
  reply.parts.push(done("file-19"));
  assert.equal(approvalProgress(reply, outputs, 0), undefined, "duplicated tool ID");
  reply.parts.pop();
  reply.parts.push({ type: "tool-readProjectFile", toolCallId: "late", input: {}, state: "input-available" });
  assert.equal(approvalProgress(reply, outputs, 0), undefined, "a missing receipt invalidates the whole batch");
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

function reportTools() {
  return rememberToolLoading({
    checkSubagents: { inputSchema: checkSubagentsInput, description: CHECK_SUBAGENTS_DESCRIPTION },
    analyzeReport: { inputSchema: analyzeReportInput, description: ANALYZE_REPORT_DESCRIPTION },
  }, { catalog: [], deferred: new Set(["checkSubagents", "analyzeReport"]) });
}

test("a short complete report can lose the optional scan tool under pressure without losing its body", async () => {
  const tools = reportTools(), harness = await createStepHarness(tools);
  const budget = contextBudget({ contextLength: 32_000 });
  const report = "red\nred\nblue";
  const previews = [reportPreview({ id: "colors", title: "Log", status: "done", report, error: null, notRun: [] })];
  const prepare = async (padding: number) => {
    const context = createStepContext({ system: "", budget, summarize: async () => assert.fail("no fold required") });
    const answer = createAnswerHarness(harness, context, tools), loop = harness.startLoop();
    const history: ModelMessage[] = [{ role: "user", content: "Count the red rows.\n" + "1".repeat(padding) }];
    const selectTools = answer.beforeStep(loop, history, { first: true, revised: false, instructions: [],
      reports: { previews, running: 0 } });
    const { messages } = await context.prepare(history, { selectTools });
    assert.ok(JSON.stringify(messages.at(-1)).includes(JSON.stringify(report).slice(1, -1)));
    assert.equal(context.report.estimatedInputTokens, estimateContextTokens({ system: "", messages, tools: harness.offered }));
    assert.equal(context.report.breakdown?.tools, harness.offered ? estimateTextTokens(JSON.stringify(harness.offered)) : 0);
    assert.deepEqual(loop.selection().activeTools, padding ? [] : ["analyzeReport"]);
    return context.report.estimatedInputTokens;
  };
  const regular = await prepare(0);
  assert.ok(await prepare(budget.triggerTokens - regular + 1) < budget.triggerTokens);
});

test("a fold keeps a short report but drops reminders based on the calculation it removed", async () => {
  const tools = reportTools(), harness = await createStepHarness(tools), loop = harness.startLoop();
  const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }), summarize: async () => "Read the log." });
  const answer = createAnswerHarness(harness, context, tools);
  const id = "colors", report = "red\nred\nblue", status = "done" as const;
  const history: ModelMessage[] = [{ role: "user", content: "Check the count and the log." }];
  const settings = { first: false, revised: false, instructions: [] };
  answer.beforeStep(loop, history, { ...settings, first: true, reports: {
    previews: [reportPreview({ id, title: "Log", status, report, error: null, notRun: [] })], running: 0 } });
  const input = { id, operation: "count" as const, where: ["red"] };
  const scan = { toolName: "analyzeReport", toolCallId: "scan" }, read = { toolName: "checkSubagents", toolCallId: "read" };
  history.push(
    { role: "assistant", content: [{ type: "tool-call", ...scan, input }] },
    { role: "tool", content: [{ type: "tool-result", ...scan, output: { type: "json",
      value: { id, status, notRunCount: 0, ...await analyzeReport(report, input) } } }] },
    { role: "assistant", content: [{ type: "tool-call", ...read, input: { id } }] },
    { role: "tool", content: [{ type: "tool-result", ...read, output: { type: "json", value: { id, status, report, notRun: [] } } }] },
  );
  const selectTools = answer.beforeStep(loop, history, settings);
  const initial = await context.prepare(history, { selectTools });
  assert.match(JSON.stringify(initial.messages.at(-1)), /Latest calculation/);
  const folded = await context.prepare(history, { selectTools, force: true });
  assert.doesNotMatch(JSON.stringify(folded.messages), /Latest calculation|analyzeReport/);
  assert.ok(JSON.stringify(folded.messages.at(-1)).includes(JSON.stringify(report).slice(1, -1)));
  assert.deepEqual(loop.selection().activeTools, []);
});

for (const rows of [15, 80]) test(`a repeat reminder preserves the full ${rows}-row report and its calculation tool`, async () => {
  const tools = reportTools();
  const harness = await createStepHarness(tools);
  const loop = harness.startLoop();
  const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 20_480, maxOutputTokens: 4096 }), summarize: async () => "" });
  const answer = createAnswerHarness(harness, context, tools);
  const history: ModelMessage[] = [{ role: "user", content: "Count rows and check the heading." }];
  const id = "sa_000000000001", report = "ID | local\n".repeat(rows);
  const previews = [reportPreview({ id, title: "Register", status: "done", report, error: null, notRun: [] })];
  const settings = { first: false, revised: false, instructions: [] };
  const selectTools = answer.beforeStep(loop, history, { ...settings, reports: { previews, running: 0 } });
  await context.prepare(history, { selectTools });
  assert.deepEqual(loop.selection().activeTools, ["analyzeReport"]);
  const input = { id, operation: "count" as const };
  const output = { id, status: "done", notRunCount: 0, ...await analyzeReport(report, input) };
  for (const toolCallId of ["initial", "repeat"]) {
    const call = { toolName: "analyzeReport", toolCallId };
    history.push(
      { role: "assistant", content: [{ type: "tool-call", ...call, input }] },
      { role: "tool", content: [{ type: "tool-result", ...call, output: { type: "json", value: output } }] },
    );
    const previous = { toolCalls: [{ ...call, input }], toolResults: [{ ...call, output }] };
    const prepared = await context.prepare(history, { selectTools: answer.beforeStep(loop, history, { ...settings, previous }) });
    const prompt = JSON.stringify(prepared.messages);
    assert.ok(prompt.includes(JSON.stringify(report).slice(1, -1)));
    if (toolCallId === "repeat") assert.match(prompt, /Identical calculation/);
    assert.ok(loop.selection().activeTools?.includes("analyzeReport"), toolCallId);
  }
});

test("preview guidance recommends a scan only for an available tool and an eligible body", async () => {
  const source = { id: "stock", title: "Register", status: "done" as const, error: null, notRun: [], report: "Row.\n".repeat(4000) };
  const held = { ...source, error: "operation-denied", notRun: [{ tool: "edit", reason: "held" }] };
  const reader = reportTools().checkSubagents;
  const readOnly = rememberToolLoading({ checkSubagents: reader }, { catalog: [], deferred: new Set(["checkSubagents"]) });
  const permanentReader = rememberToolLoading({ ...reportTools() }, { catalog: [], deferred: new Set(["analyzeReport"]) });
  for (const [tools, report, available] of [
    [reportTools(), held, true],
    [permanentReader, source, true],
    [readOnly, source, false],
    [reportTools(), { ...source, status: "failed" as const, error: "interrupted" }, false],
    [reportTools(), { ...held, error: "interrupted" }, false],
  ] as const) {
    const harness = await createStepHarness(tools);
    const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }), summarize: async () => "" });
    const answer = createAnswerHarness(harness, context, tools), loop = harness.startLoop();
    const history: ModelMessage[] = [{ role: "user", content: "Read the register." }];
    const selectTools = answer.beforeStep(loop, history, { first: true, revised: false, instructions: [],
      reports: { previews: [reportPreview(report)], running: 0 } });
    const { messages } = await context.prepare(history, { selectTools });
    assert.ok(loop.selection().activeTools?.includes("checkSubagents"));
    assert.equal(loop.selection().activeTools?.includes("analyzeReport"), available);
    assert.equal(JSON.stringify(messages).includes("analyzeReport"), available);
  }
});

test("optional totals on a long report reread leave the next calculation available", async () => {
  const tools = reportTools(), harness = await createStepHarness(tools);
  const source = { id: "sa_000000000001", title: "Register", status: "done" as const, error: null, notRun: [],
    report: "Warning Warning\nitem\n" + "Notes.\n".repeat(4000) };
  const { id, status } = source;
  const query = { id, operation: "count" as const, where: ["item"] };
  const scan = { id, status, notRunCount: 0, ...await analyzeReport(source.report, query) };
  const search = { id, status, ...searchReport(source, "Warning")! };
  for (const contextLength of [20_480, 21_700, 32_000]) {
    const context = createStepContext({ system: "", budget: contextBudget({ contextLength, maxOutputTokens: 4096 }), summarize: async () => "" });
    const answer = createAnswerHarness(harness, context, tools), loop = harness.startLoop();
    const history: ModelMessage[] = [{ role: "user", content: "Check the count, the warning total and the last item." }];
    const settings = { first: false, revised: false, instructions: [] };
    answer.beforeStep(loop, history, { ...settings, first: true, reports: { previews: [reportPreview(source)], running: 0 } });
    for (const toolName of ["analyzeReport", "checkSubagents"]) {
      const call = { toolName, toolCallId: toolName };
      const reading = toolName === "checkSubagents";
      const input = reading ? { id, search: "Warning" } : query;
      const output = reading ? search : scan;
      history.push({ role: "assistant", content: [{ type: "tool-call", ...call, input }] },
        { role: "tool", content: [{ type: "tool-result", ...call, output: { type: "json", value: output } }] });
      const previous = { toolCalls: [{ ...call, input }], toolResults: [{ ...call, output }] };
      const selectTools = answer.beforeStep(loop, history, { ...settings, previous });
      const { messages } = await context.prepare(history, { selectTools });
      assert.deepEqual(loop.selection().activeTools, ["checkSubagents", "analyzeReport"], `${contextLength} after ${toolName}`);
      if (!reading) continue;
      const notice = JSON.stringify(messages.filter(message => message.role === "user"));
      assert.equal(notice.includes("Latest calculation"), contextLength !== 20_480);
      assert.equal(notice.includes("exactly 2 occurrences"), contextLength === 32_000);
    }
  }
});

test("report guidance leaves room for lookup and calculation and follows the visible evidence", async () => {
  const tools = reportTools();
  const source = { id: "sa_000000000001", title: "Register", status: "done" as const, error: null, notRun: [],
    report: "Notes.\n".repeat(4000) + "Item A approved\nItem B approved" };
  const { id, status } = source;
  const harness = await createStepHarness(tools);
  const loop = harness.startLoop();
  const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }), summarize: async () => "" });
  const history: ModelMessage[] = [{ role: "user", content: "Only the approved item codes in reverse order, joined by a slash." }];
  const fresh = createAnswerHarness(harness, context, tools);
  const previews = Array.from({ length: 4 }, (_, index) => reportPreview({ ...source, id: "sa_" + String(index).padStart(12, "0") }));
  const settings = { first: false, revised: false, instructions: [] };
  const selectTools = fresh.beforeStep(loop, history, { ...settings, reports: { previews, running: 0 } });
  const initial = await context.prepare(history, { selectTools });
  assert.deepEqual(loop.selection().activeTools, ["checkSubagents", "analyzeReport"]);
  assert.match(JSON.stringify(initial.messages), /specified separators/);
  for (const preview of previews) assert.ok(JSON.stringify(initial.messages).includes(preview.heading + "\\nNotes."));
  const analysis = harness.definitions.find(tool => tool.name === "analyzeReport");
  assert.ok(analysis?.type === "function" && analysis.description);
  assert.match(analysis.description, /all requested conditions/i);
  assert.match(analysis.description, /after and before exclude unique marker lines/);
  assert.match(analysis.description, /case-insensitive literal substrings.*where requires all on the target row.*exclude drops entire rows on any match/);
  assert.match(analysis.description, /previous\/next test immediate neighbors before filtering/);
  assert.match(analysis.description, /splitOn with case-sensitive equals/);
  assert.match(analysis.description, /count rows or matches including repeats.*exact list items.*splitOn/i);
  assert.match(analysis.description, /distinct.*extract only the shared key across all groups/i);
  assert.match(analysis.description, /nth after filtering and extraction/i);
  assert.match(analysis.description, /field delimiters.*active.*inactive/i);
  assert.match(analysis.description, /each requested part/i);

  // A later turn can read an already delivered source, with no new preview.
  const smaller = createStepContext({ system: "", budget: contextBudget({ contextLength: 20_200, maxOutputTokens: 4096 }), summarize: async () => "" });
  const answer = createAnswerHarness(harness, smaller, tools);
  const search = "Item";
  history.push(
    { role: "assistant", content: [{ type: "tool-call", toolName: "checkSubagents", toolCallId: "find", input: { id, search } }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "checkSubagents", toolCallId: "find",
      output: { type: "json", value: { id, status, ...searchReport(source, search)! } } }] },
  );
  const read = await smaller.prepare(history, { selectTools: answer.beforeStep(loop, history, settings) });
  assert.ok(loop.selection().activeTools?.includes("analyzeReport"));
  assert.match(JSON.stringify(read.messages), /Literal totals include substrings.*Search hits can skip records/);
  assert.match(JSON.stringify(read.messages), /analyzeReport scans the saved body directly without paging/);
  assert.match(JSON.stringify(read.messages), /direct facts.*[Pp]refer .*totals.*repeated items/);
  assert.match(JSON.stringify(read.messages), /requested unit, range, filters and exceptions/);
  assert.match(JSON.stringify(read.messages), /requested row in where and its immediate neighbors/);
  for (const nth of [-1, 1]) {
    const input = { id, operation: "select" as const, where: ["approved"], extract: "[AB]", nth };
    const output = { id, status, notRunCount: 0, ...await analyzeReport(source.report, input) };
    const call = { toolCallId: String(nth), toolName: "analyzeReport" };
    history.push(
      { role: "assistant", content: [{ type: "tool-call", ...call, input }] },
      { role: "tool", content: [{ type: "tool-result", ...call, output: { type: "json", value: output } }] },
    );
    const previous = { toolCalls: [{ ...call, input }], toolResults: [{ ...call, output }] };
    const prepared = await smaller.prepare(history, { selectTools: answer.beforeStep(loop, history, { ...settings, previous }) });
    const prompt = JSON.stringify(prepared.messages);
    assert.equal(output.answer, nth === 1 ? "A" : "B");
    assert.match(prompt, /Check the source, unit, range, filters and exceptions against the request/);
    assert.match(prompt, /Reuse supported parts.*Address only gaps or discrepancies/);
    assert.match(prompt, /without recalculating/);
    assert.match(prompt, /only the requested values in order with the specified separators/);
    assert.doesNotMatch(prompt, /Previously announced background reports/);
    if (nth === 1) assert.match(prompt, /values differ across scans with different nth.*component alone cannot verify/);
    assert.equal(answer.conflictsWithAnswer("B/A", "B/A"), false, "one component cannot constrain the entire reply");
  }
  const revised = await smaller.prepare(history, { selectTools: answer.beforeStep(loop, history,
    { ...settings, revised: true, instructions: ["Explain the exceptions instead."] }) });
  assert.doesNotMatch(JSON.stringify(revised.messages), /without recalculating/);
});

test("a corrected extraction that also changes row filters can be checked before using its total", async () => {
  const id = "freight", report = "Bin 1 | west | posted | 3 kg\nBin 2 | east | posted | 8 kg\nBin 3 | west | posted | 4 kg";
  const original = { id, operation: "sum" as const, where: ["west", "posted"], extract: "[0-9]+" };
  const corrected = { ...original, extract: "[0-9]+ kg" };
  const tools = reportTools(), harness = await createStepHarness(tools);
  for (const scenario of ["changed", "preview", "same", "other", "revised", "parallel", "mixed-first", "mixed-last",
    "equal-size", "folded", "discovered", "tight", "repeat", "repeat-preview"]) {
    const preview = scenario === "preview" || scenario === "repeat-preview";
    const small = scenario === "discovered" || scenario === "tight";
    const budget = contextBudget({ contextLength: small ? 13_500 : 32_000, maxOutputTokens: 4096 });
    const context = createStepContext({ system: "", budget, summarize: async () => "summary" });
    const answer = createAnswerHarness(harness, context, tools), loop = harness.startLoop();
    const history: ModelMessage[] = [{ role: "user", content: "Total posted freight from the west." }];
    if (scenario === "discovered") history.push(...lookup);
    const step = { first: false, revised: false, instructions: [] };
    const previews = [reportPreview({ id, title: "Freight", status: "done", error: null, notRun: [], report })];
    answer.beforeStep(loop, history, { ...step, first: true, reports: preview ? { previews, running: 0 } : undefined });
    async function run(input: typeof original, first = false) {
      const output = { id: input.id, status: "done", notRunCount: 0, ...await analyzeReport(report, input) };
      const calls = [{ toolName: "analyzeReport", toolCallId: first && scenario === "folded" ? "initial" : "scan", input, output }];
      if (first && (scenario === "parallel" || scenario.startsWith("mixed-"))) {
        const source = scenario === "parallel" ? input.id : "other";
        const sibling = { ...calls[0], toolCallId: "sibling", input: { ...input, id: source }, output: { ...output, id: source } };
        if (scenario === "mixed-last") calls.push(sibling);
        else calls.unshift(sibling);
      }
      history.push(
        { role: "assistant", content: calls.map(({ output: _, ...call }) => ({ type: "tool-call", ...call })) },
        { role: "tool", content: calls.map(({ toolName, toolCallId, output }) => ({ type: "tool-result", toolName, toolCallId, output: { type: "json", value: output } })) },
      );
      const previous = { toolCalls: calls, toolResults: calls };
      const selectTools = answer.beforeStep(loop, history, { ...step, previous, revised: !first && scenario === "revised" });
      if (!first && scenario === "folded") {
        await context.prepare(history, { selectTools, force: true });
        answer.refreshStepNotes(history);
      }
      const { messages } = await context.prepare(history, { selectTools });
      const prompt = JSON.stringify(messages.filter(message => message.role === "user"));
      return { output, prompt, offered: !!loop.selection().activeTools?.includes("analyzeReport") };
    }
    const repeated = scenario === "repeat" || scenario === "repeat-preview";
    if (repeated) await run({ ...corrected, where: ["posted"] });
    const bad = await run(original, true);
    assert.equal(bad.output.answer, null);
    assert.equal(bad.offered, scenario !== "tight", scenario);
    const second = await run({ ...corrected, id: scenario === "other" ? "other" : id,
      where: scenario === "same" ? original.where : scenario === "equal-size" ? ["west"] : ["posted"] });
    const changed = small || repeated || ["changed", "preview", "equal-size"].includes(scenario);
    if (repeated) assert.match(second.prompt, /same result again/);
    assert.equal(second.prompt.includes("changed where as well as extract"), changed, scenario);
    assert.equal(second.offered, changed && scenario !== "tight", scenario);
    if (!changed) continue;
    assert.ok(second.prompt.includes("qualifying rows: 2 → " + (scenario === "equal-size" ? 2 : 3)));
    const total = scenario === "equal-size" ? "7" : "15";
    assert.equal(second.output.answer, total);
    assert.equal(answer.conflictsWithAnswer(total, total), false, "a deliberate filter change remains possible");
    assert.equal(answer.conflictsWithAnswer("11", "11"), true);
    const fixed = await run(corrected);
    assert.equal(fixed.output.answer, "7");
    assert.doesNotMatch(fixed.prompt, /as well as extract/);
    if (!preview) assert.equal(fixed.offered, scenario === "discovered");
  }
});

test("equal values under different filters remain separate and a later corrected scan supersedes the guess", async () => {
  const tools = reportTools(), harness = await createStepHarness(tools);
  const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }), summarize: async () => "" });
  const answer = createAnswerHarness(harness, context, tools), loop = harness.startLoop();
  const id = "counts", report = "A paid\nB paid\nB unpaid";
  const previews = [reportPreview({ id, title: "Ledger", status: "done", error: null, notRun: [], report })];
  const history: ModelMessage[] = [{ role: "user", content: "Report only the number of paid B entries." }];
  const step = { first: false, revised: false, instructions: [] };
  answer.beforeStep(loop, history, { ...step, first: true, reports: { previews, running: 0 } });
  async function compute(where: string[], revised = false) {
    const input = { id, operation: "count" as const, where, verify: "2" };
    const output = { id, status: "done", notRunCount: 0, ...await analyzeReport(report, input) };
    const call = { toolCallId: "reused", toolName: "analyzeReport" };
    history.push(
      { role: "assistant", content: [{ type: "tool-call", ...call, input }] },
      { role: "tool", content: [{ type: "tool-result", ...call, output: { type: "json", value: output } }] },
    );
    const previous = { toolCalls: [{ ...call, input }], toolResults: [{ ...call, output }] };
    const selectTools = answer.beforeStep(loop, history, { ...step, previous, revised });
    return JSON.stringify((await context.prepare(history, { selectTools })).messages.filter(message => message.role === "user"));
  }
  assert.doesNotMatch(await compute([" paid"]), /across scans/);
  assert.match(await compute(["B "]), /values agree across scans with different where/);
  assert.match(await compute(["B ", " paid"]), /values differ across scans with different where/);
  assert.equal(answer.conflictsWithAnswer("1", "1"), false);
  assert.equal(answer.conflictsWithAnswer("2", "2"), true);
  assert.doesNotMatch(await compute(["A "], true), /across scans/);
  assert.equal(answer.conflictsWithAnswer("2", "2"), false);
});

test("parallel report checks have per-source receipts but no implied order or combined total", async () => {
  const tools = reportTools(), harness = await createStepHarness(tools);
  const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }), summarize: async () => "" });
  const answer = createAnswerHarness(harness, context, tools);
  const calls = ["one", "two"].map((id, index) => ({ toolName: "analyzeReport", toolCallId: id,
    input: { id, operation: "sum" as const, verify: String(index + 1) } }));
  const results = (await Promise.all(calls.map(async ({ input, toolCallId, toolName }) => ({
    toolName, toolCallId, output: { id: input.id, status: "done", notRunCount: 0, ...await analyzeReport(input.verify, input) },
  })))).reverse();
  const history: ModelMessage[] = [
    { role: "user", content: "Combine the two totals." },
    { role: "assistant", content: calls.map(call => ({ type: "tool-call" as const, ...call })) },
    { role: "tool", content: results.map(({ toolName, toolCallId, output }) => ({ type: "tool-result" as const,
      toolName, toolCallId, output: { type: "json" as const, value: output } })) },
  ];
  const selectTools = answer.beforeStep(harness.startLoop(), history, { first: false, revised: false, instructions: [],
    previous: { toolCalls: calls, toolResults: results } });
  const prompt = JSON.stringify((await context.prepare(history, { selectTools })).messages);
  assert.match(prompt, /own source and conditions.*cannot verify a combined answer.*requested order/);
  assert.equal(answer.conflictsWithAnswer("3", "3"), false);
  assert.equal(answer.conflictsWithAnswer("2\/1", "2\/1"), false);
});

test("a complete batch of inconclusive report scans leaves the answer unverified until a retry or revision", async () => {
  const tools = reportTools(), harness = await createStepHarness(tools);
  const context = createStepContext({ system: "", budget: contextBudget(), summarize: async () => "" });
  const answer = createAnswerHarness(harness, context, tools), loop = harness.startLoop();
  const calls = ["one", "two"].map(id => ({ toolName: "analyzeReport", toolCallId: "scan-" + id,
    input: { id, operation: "select" as const, verify: "C" } }));
  const scan = async ({ input, toolCallId }: typeof calls[number]) => ({
    toolCallId, output: { id: input.id, status: "done", notRunCount: 0, ...await analyzeReport("A\nC", input) },
  });
  const [a, b] = await Promise.all(calls.map(scan));
  assert.deepEqual([a.output.answer, b.output.answer], [null, null]);
  const conflicts = (previous: ToolStep, revised = false) => {
    answer.beforeStep(loop, [], { first: false, previous, revised, instructions: revised ? ["Change the scope"] : [] });
    return answer.conflictsWithAnswer("C", "C");
  };
  const batch = { toolCalls: calls, toolResults: [b, a] };
  assert.equal(conflicts({ toolCalls: [calls[0]], toolResults: [a] }), true);
  assert.equal(conflicts(batch), true);
  const revisedCall = { ...calls[1], input: { ...calls[1].input, nth: 2 } };
  const retry = await scan(revisedCall);
  assert.equal(retry.output.answer, "C");
  assert.equal(conflicts({ toolCalls: [revisedCall], toolResults: [retry] }), false);
  assert.equal(conflicts(batch, true), false);
  for (const previous of [
    { toolCalls: [calls[0], revisedCall], toolResults: [a, retry] },
    { ...batch, toolResults: [a] },
    { ...batch, toolResults: [a, { ...b, preliminary: true }] },
    { ...batch, toolResults: [a, a] },
    { ...batch, toolCalls: [calls[0], calls[0]] },
    { ...batch, toolResults: [a, { ...b, output: a.output }] },
    { ...batch, toolResults: [a, { ...b, output: { ...b.output, status: "running" } }] },
    { ...batch, content: [{ type: "tool-error", toolCallId: a.toolCallId }] },
    { ...batch, toolCalls: [calls[0], { ...calls[1], toolName: "checkSubagents" }] },
  ]) assert.equal(conflicts(previous), false);
});

test("an inconclusive parallel scan keeps both the retry tool and guidance about the supported parts", async () => {
  const tools = reportTools(), harness = await createStepHarness(tools);
  for (const other of ["same", "another"]) {
    const calls = ["same", other].map((id, i) => ({ toolName: "analyzeReport", toolCallId: "part-" + i,
      input: { id, operation: "select" as const, ...(i === 0 && { nth: 1 }) } }));
    const results = await Promise.all(calls.map(async ({ input, toolName, toolCallId }) => ({
      toolName, toolCallId, output: { id: input.id, status: "done", notRunCount: 0, ...await analyzeReport("A\nB", input) },
    })));
    assert.deepEqual(results.map(r => r.output.answer), ["A", null]);
    for (const order of [results, results.slice().reverse()]) {
      const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }), summarize: async () => "" });
      const answer = createAnswerHarness(harness, context, tools), loop = harness.startLoop();
      const history: ModelMessage[] = [
        { role: "user", content: "Give both values." },
        { role: "assistant", content: calls.map(call => ({ type: "tool-call" as const, ...call })) },
        { role: "tool", content: order.map(({ toolName, toolCallId, output }) => ({ type: "tool-result" as const,
          toolName, toolCallId, output: { type: "json" as const, value: output } })) },
      ];
      const selectTools = answer.beforeStep(loop, history, { first: false, revised: false, instructions: [],
        previous: { toolCalls: calls, toolResults: order } });
      const { messages } = await context.prepare(history, { selectTools });
      const advice = JSON.stringify(messages.filter(item => item.role === "user"));
      assert.match(advice, /cannot verify a combined answer/);
      assert.match(advice, /inconclusive/i);
      assert.doesNotMatch(advice, /Latest calculation|same result again/);
      assert.ok(loop.selection().activeTools?.includes("analyzeReport"));
    }
  }
});

test("a background notice preserves the current lookup of a previously delivered report", async () => {
  const tools = reportTools(), harness = await createStepHarness(tools);
  for (const report of ["New report", "New report ".repeat(4000)]) {
    const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }), summarize: async () => "" });
    const answer = createAnswerHarness(harness, context, tools), loop = harness.startLoop();
    const previews = [reportPreview({ id: "new-source", title: "New log", status: "done", report, error: null,
      notRun: [{ tool: "edit", reason: "needs approval" }] })];
    const history: ModelMessage[] = [{ role: "user", content: "Compare with the prior log." }];
    const step = { first: false, revised: false, instructions: [] };
    answer.beforeStep(loop, history, { ...step, first: true, reports: { previews, running: 0 } });
    const scan = { id: "older-source", operation: "count" as const, where: ["accepted"] };
    const text = "accepted\naccepted\nrejected";
    async function run(toolCallId: string, read = false, revised = false) {
      const call = { toolName: read ? "checkSubagents" : "analyzeReport", toolCallId };
      const input = read ? { id: scan.id } : scan;
      const output = { id: scan.id, status: "done", ...(read ? { report: text, notRun: [] } :
        { notRunCount: 0, ...await analyzeReport(text, scan) }) };
      history.push({ role: "assistant", content: [{ type: "tool-call", ...call, input }] },
        { role: "tool", content: [{ type: "tool-result", ...call, output: { type: "json", value: output } }] });
      const previous = { toolCalls: [{ ...call, input }], toolResults: [{ ...call, output }] };
      const selectTools = answer.beforeStep(loop, history, { ...step, previous, revised });
      const { messages } = await context.prepare(history, { selectTools });
      const advice = JSON.stringify(messages.filter(item => item.role === "user"));
      assert.match(advice, /new-source.*(?:not run|Not run)/);
      return advice;
    }
    assert.doesNotMatch(await run("initial"), /same result again/);
    assert.match(await run("repeat"), /older-source.*same result again/);
    assert.match(await run("read", true), /Latest calculation.*older-source.*accepted.*answer.*2/);
    assert.doesNotMatch(await run("revision", true, true), /Latest calculation|same result again/);
    assert.doesNotMatch(await run("again", true), /Latest calculation/);
  }
});

test("parallel calculations on one report cannot arbitrarily become the latest answer on a later lookup", async () => {
  const tools = reportTools(), harness = await createStepHarness(tools);
  const id = "audit", report = "A\nB\nB";
  const calls = ["A", "B"].map(term => ({ toolName: "analyzeReport", toolCallId: term,
    input: { id, operation: "count" as const, where: [term] } }));
  const results = await Promise.all(calls.map(async ({ input, toolName, toolCallId }) => ({
    type: "tool-result" as const, toolName, toolCallId, output: { type: "json" as const,
      value: { id, status: "done", notRunCount: 0, ...await analyzeReport(report, input) } },
  })));
  for (const ordered of [calls, [...calls].reverse()]) {
    const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }), summarize: async () => "" });
    const answer = createAnswerHarness(harness, context, tools);
    const history: ModelMessage[] = [
      { role: "user", content: "Compare the totals." },
      { role: "assistant", content: ordered.map(call => ({ type: "tool-call" as const, ...call })) },
      { role: "tool", content: results },
    ];
    const read: ModelMessage[] = [
      { role: "assistant", content: [{ type: "tool-call", toolName: "checkSubagents", toolCallId: "read", input: { id } }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "checkSubagents", toolCallId: "read",
        output: { type: "json", value: { id, status: "done", report, notRun: [] } } }] },
    ];
    history.push(...read);
    const activity = context.visibleReportEvidence(history, 0);
    assert.ok(activity.calculated.has(id));
    assert.equal(activity.revisited, undefined);
    const incomplete = results.map(result => result.toolCallId === "B" ? { ...result,
      output: { type: "json" as const, value: { id, status: "done", operation: "count", answer: null } },
    } : result);
    const mixed = context.visibleReportEvidence([...history.slice(0, 2), { role: "tool", content: incomplete }, ...read], 0);
    assert.ok(mixed.calculated.has(id));
    assert.equal(mixed.revisited, undefined);
    const selectTools = answer.beforeStep(harness.startLoop(), history, { first: false, revised: false, instructions: [] });
    assert.doesNotMatch(JSON.stringify((await context.prepare(history, { selectTools })).messages), /Latest calculation/);
    history.push({ role: "assistant", content: [{ type: "tool-call", ...calls[1] }] }, { role: "tool", content: [results[1]] }, ...read);
    assert.equal(context.visibleReportEvidence(history, 0).revisited?.answer, "2");
  }
});

test("separate successful checks do not constrain a combined answer to the last component", async () => {
  const tools = reportTools(), harness = await createStepHarness(tools);
  for (const second of ["east", "west"]) {
    const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }), summarize: async () => "" });
    const answer = createAnswerHarness(harness, context, tools), loop = harness.startLoop();
    const history: ModelMessage[] = [{ role: "user", content: "Give both counts in order." }];
    const step = async (id: string, where: string[], verify: string) => {
      const input = { id, operation: "count" as const, where, verify };
      const call = { toolCallId: "reused", toolName: "analyzeReport" };
      const output = { id, status: "done", notRunCount: 0, ...await analyzeReport("A opens\nB open\nB open", input) };
      history.push({ role: "assistant", content: [{ type: "tool-call", ...call, input }] },
        { role: "tool", content: [{ type: "tool-result", ...call, output: { type: "json", value: output } }] });
      answer.beforeStep(loop, history, { first: false, revised: false, instructions: [],
        previous: { toolCalls: [{ ...call, input }], toolResults: [{ ...call, output }] } });
    };
    await step("east", ["A", "opens"], "1");
    await step("east", ["OPENſ", "a", "A"], "1");
    assert.equal(answer.conflictsWithAnswer("3", "3"), true);
    await step(second, ["B", "open"], "2");
    assert.equal(answer.conflictsWithAnswer("1/2", "1/2"), false);
    assert.equal(answer.conflictsWithAnswer("3", "3"), false);
  }
});

test("a forced fold before the final request removes the earlier check from the answer comparison", async () => {
  const tools = reportTools(), harness = await createStepHarness(tools);
  const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }), summarize: async () => "Counted earlier rows." });
  const answer = createAnswerHarness(harness, context, tools), loop = harness.startLoop();
  const history: ModelMessage[] = [{ role: "user", content: "Check the counts." }];
  answer.beforeStep(loop, history, { first: true, revised: false, instructions: [] });
  for (const [term, verify] of [["A", "1"], ["B", "2"]]) {
    const input = { id: "audit", operation: "count" as const, where: [term], verify };
    const call = { toolCallId: term, toolName: "analyzeReport" };
    const output = { id: input.id, status: "done", notRunCount: 0, ...await analyzeReport("A\nB\nB", input) };
    history.push({ role: "assistant", content: [{ type: "tool-call", ...call, input }] },
      { role: "tool", content: [{ type: "tool-result", ...call, output: { type: "json", value: output } }] });
    const selectTools = answer.beforeStep(loop, history, { first: false, revised: false, instructions: [],
      previous: { toolCalls: [{ ...call, input }], toolResults: [{ ...call, output }] } });
    await context.prepare(history, { selectTools });
    if (term === "B") {
      assert.equal(answer.conflictsWithAnswer("1/2", "1/2"), false);
      const sent = await context.prepare(history, { selectTools, force: true });
      assert.deepEqual(sent.messages.flatMap(message => message.role === "tool"
        ? message.content.flatMap(item => item.type === "tool-result" ? [item.toolCallId] : []) : []), ["B"]);
      assert.equal(answer.conflictsWithAnswer("99", "99"), true);
      assert.equal(answer.conflictsWithAnswer("2", "2"), false);
    }
  }
});

test("a delivered report supports analysis after a full read and a retry after an ambiguous selection", async () => {
  const tools = reportTools();
  const harness = await createStepHarness(tools);
  const loop = harness.startLoop();
  const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 20_480, maxOutputTokens: 4096 }), summarize: async () => "" });
  const answer = createAnswerHarness(harness, context, tools);
  const history: ModelMessage[] = [{ role: "user", content: "Check the last entry." }];
  const id = "ledger", report = "north 18\nsouth 29";
  const settings = { first: false, revised: false, instructions: [] };
  for (const toolCallId of ["fragment", "page", "ambiguous", "resolved"]) {
    const reading = toolCallId === "page" || toolCallId === "fragment";
    const call = { toolCallId, toolName: reading ? "checkSubagents" : "analyzeReport" };
    const query = { id, operation: "select" as const, extract: "[0-9]+", ...(toolCallId === "resolved" && { nth: -1 }) };
    const input = reading ? { id } : query;
    const page = toolCallId === "fragment" ? { fragment: "north", nextOffset: 5 } : { report, notRun: [] };
    const output = { id, status: "done", ...(reading ? page : { notRunCount: 0, ...await analyzeReport(report, query) }) };
    history.push({ role: "assistant", content: [{ type: "tool-call", ...call, input }] },
      { role: "tool", content: [{ type: "tool-result", ...call, output: { type: "json", value: output } }] });
    const previous = { toolCalls: [{ ...call, input }], toolResults: [{ ...call, output }] };
    const prepared = await context.prepare(history, { selectTools: answer.beforeStep(loop, history, { ...settings, previous }) });
    const prompt = JSON.stringify(prepared.messages);
    if (toolCallId === "resolved") {
      assert.match(prompt, /without recalculating/);
      assert.equal(loop.selection().activeTools?.includes("analyzeReport"), false);
    } else {
      assert.ok(loop.selection().activeTools?.includes("analyzeReport"), toolCallId);
      if (toolCallId === "fragment") assert.match(prompt, /Omitted text.*analyzeReport scans the saved body directly without paging.*Never act on a fragment/);
      assert.doesNotMatch(prompt, /successful calculation covers|Latest calculation/);
    }
  }
});

test("a visible read of a delivered report permits one correction of a rejected scan", async () => {
  const id = "ledger";
  const read = { toolName: "checkSubagents", toolCallId: "page" };
  const settings = { first: false, revised: false, instructions: [] };
  const query = { id, operation: "count" as const, extract: "(?<= )paid" };
  const report = "A paid\nB paid";
  const rejection = await analyzeReport(report, query).catch((error: unknown) => error);
  assert.ok(rejection instanceof ApiError);
  const countInput = { id, operation: "count" as const };
  const count = { toolName: "analyzeReport", toolCallId: "total", input: countInput,
    output: { id, status: "done", notRunCount: 0, ...await analyzeReport(report, countInput) } };
  for (const scenario of ["input", "extract", "read-first", "scan-first", "other-source", "no-id", "miss", "revised", "folded",
    "different-call", "stale-step", "unavailable", "forbidden", "unreadable", "text-only", "tight-budget"]) {
    const tools: ToolSet = reportTools();
    if (scenario === "unavailable") delete tools.analyzeReport;
    const harness = await createStepHarness(tools), loop = harness.startLoop();
    const budget = contextBudget({ contextLength: scenario === "tight-budget" ? 8_192 : 32_000, maxOutputTokens: 4096 });
    const context = createStepContext({ system: "", budget, summarize: async () => "Read the report." });
    const answer = createAnswerHarness(harness, context, tools);
    const history: ModelMessage[] = [{ role: "user", content: "Count the entries in the ledger." }];
    answer.beforeStep(loop, history, { ...settings, first: true });
    const output = { id, status: "done", report: scenario === "miss" ? "" : report, notRun: [] };
    const page = { ...read, input: { id }, output };
    const batch = scenario === "read-first" ? [page, count] : scenario === "scan-first" ? [count, page] : [page];
    const toolCalls = batch.map(({ toolName, toolCallId, input }) => ({ toolName, toolCallId, input }));
    const toolResults = batch.map(({ toolName, toolCallId, output }) => ({ toolName, toolCallId, output })).reverse();
    history.push(
      { role: "assistant", content: toolCalls.map(call => ({ type: "tool-call", ...call })) },
      { role: "tool", content: toolResults.map(({ output, ...call }) => ({ type: "tool-result", ...call, output: { type: "json", value: output } })) },
    );
    await context.prepare(history, { selectTools: answer.beforeStep(loop, history, { ...settings, previous: { toolCalls, toolResults } }) });
    if (scenario === "text-only") for (let i = 0; i < 4; i++) loop.beforeStep(calculation);
    for (let attempt = 0; attempt < 2; attempt++) {
      const call = { toolName: "analyzeReport", toolCallId: "scan" + attempt };
      const invalid = ["input", "no-id", "other-source"].includes(scenario);
      const input = invalid ? { ...(scenario !== "no-id" && { id: scenario === "other-source" ? "elsewhere" : id }),
        operation: "count", where: "paid" } : query;
      const message = rejection.message;
      const error = invalid ? new InvalidToolInputError({ toolName: call.toolName, toolInput: JSON.stringify(input), cause: {}, message })
        : scenario === "forbidden" ? new ApiError({ code: "FORBIDDEN", message, details: rejection.details })
        : scenario === "unreadable" ? new ApiError({ code: "VALIDATION_ERROR", message }) : rejection;
      const recorded = scenario === "stale-step" ? { ...call, toolCallId: "newer" } : call;
      history.push(
        { role: "assistant", content: [{ type: "tool-call", ...recorded, input }] },
        { role: "tool", content: [{ type: "tool-result", ...recorded, output: { type: "error-text", value: message } }] },
      );
      const previous: ToolStep = {
        toolCalls: [{ ...call, input, ...(invalid && { invalid, error }) }], toolResults: [],
        content: [{ type: "tool-error", toolCallId: scenario === "different-call" ? "other" : call.toolCallId, error: invalid ? message : error }],
      };
      const selectTools = answer.beforeStep(loop, history, { ...settings, previous, revised: scenario === "revised" });
      if (scenario === "folded") {
        await context.prepare(history, { selectTools, force: true });
        answer.refreshStepNotes(history);
      }
      const prepared = await context.prepare(history, { selectTools });
      const expected = attempt === 0 && ["input", "extract", "read-first", "scan-first"].includes(scenario);
      assert.equal(loop.selection().activeTools?.includes("analyzeReport"), expected, scenario);
      const notes = JSON.stringify(prepared.messages.filter(message => message.role === "user"));
      assert.equal(notes.includes("rejected scan"), expected, scenario);
      assert.equal(notes.includes(message), false);
      assert.doesNotMatch(notes, /successful calculation covers/);
      if (!expected) break;
    }
  }
});

test("reading a delivered source again recalls its calculation only in the same turn and scope", async () => {
  const tools = registry();
  const harness = await createStepHarness(tools);
  const context = createStepContext({ system: "", budget: contextBudget({ contextLength: 32_000 }), summarize: async () => "" });
  const loop = harness.startLoop();
  const answer = createAnswerHarness(harness, context, tools);
  const history: ModelMessage[] = [{ role: "user", content: "Count complete words and check the notes." }];
  const step = async (first = false, revised = false) => {
    const selectTools = answer.beforeStep(loop, history, { first, revised, instructions: revised ? ["Look up the heading."] : [] });
    const { messages } = await context.prepare(history, { selectTools });
    return JSON.stringify(messages.filter(item => item.role === "user"));
  };
  const id = "register";
  const tool = (toolName: string, toolCallId: string, input: Record<string, string>,
    output: Record<string, string | number | boolean | string[] | { records: number; unit?: string } | { matches: boolean }>) => {
    history.push(
      { role: "assistant", content: [{ type: "tool-call", toolName, toolCallId, input }] },
      { role: "tool", content: [{ type: "tool-result", toolName, toolCallId,
        output: { type: "json", value: { id: input.id, status: "done", notRunCount: 0, ...output } } }] },
    );
  };
  const count = (key: string) => tool("analyzeReport", key,
    { id, operation: "count", splitOn: ";", equals: "elm", verify: "wrong-guess" },
    { operation: "count", answer: "2", scope: { records: 1 }, verification: { matches: false } });
  const read = (key: string, source = id) => tool("checkSubagents", key, { id: source }, { report: "elm;elm" });
  await step(true);
  count("count");
  assert.doesNotMatch(await step(), /same result again/);
  read("unrelated", "other");
  assert.doesNotMatch(await step(), /Latest calculation/);
  read("page");
  const hint = await step();
  assert.match(hint, /Latest calculation.*answer.*2.*proposalMatched.*false/);
  assert.match(hint, /splitOn/);
  assert.match(hint, /elm/);
  assert.doesNotMatch(hint, /wrong-guess/);
  tool("checkSubagents", "miss", { id, search: "absent" }, { matches: [], more: false, literalHits: 0, searchOffset: 0 });
  assert.doesNotMatch(await step(), /Latest calculation/);
  tool("checkSubagents", "fragment", { id }, { fragment: "partial", nextOffset: 7 });
  const fragment = await step();
  assert.doesNotMatch(fragment, /Latest calculation/);
  assert.match(fragment, /Never act on a fragment/);
  count("again");
  assert.match(await step(), /same result again.*all requested parts are supported.*missing evidence/);
  assert.equal(loop.finalAnswerOnly, false);
  assert.ok(tools.analyzeReport);
  assert.equal(answer.conflictsWithAnswer("Header", "Header"), false);
  await step(false, true);
  read("revised");
  assert.doesNotMatch(await step(), /Latest calculation/);
  count("later");
  assert.doesNotMatch(await step(), /same result again/);
  history.push({ role: "user", content: "Next task" });
  await step(true);
  read("new-turn");
  assert.doesNotMatch(await step(), /Latest calculation/);
  count("different-turn");
  assert.doesNotMatch(await step(), /same result again/);
  tool("analyzeReport", "mass", { id, operation: "sum", extract: "[0-9]+[a-z]+" },
    { operation: "sum", answer: "56", scope: { records: 4, unit: "kg" } });
  await step();
  read("source");
  assert.match(await step(), /Latest calculation.*answer.*56.*unit.*kg/);
});

test("only a complete background lookup can replace a pending report notice", () => {
  const result = { type: "tool-result", toolName: "checkSubagents", toolCallId: "read" } as const;
  const done = { background: true, status: "done" };
  assert.deepEqual(checkedReports([{ role: "tool", content: [
    { ...result, output: { type: "json", value: { ...done, id: "full", report: "Done", notRun: [] } } },
    { ...result, output: { type: "json", value: { ...done, id: "status-only" } } },
    { ...result, output: { type: "json", value: { ...done, id: "snippets", matches: [] } } },
    { ...result, output: { type: "json", value: { ...done, id: "first", offset: 0, fragment: "part", nextOffset: 4 } } },
    { ...result, output: { type: "json", value: { ...done, id: "last", offset: 4, fragment: "end", notRunCount: 1 } } },
    { ...result, output: { type: "json", value: { ...done, id: "live", status: "running" } } },
  ] }]), ["full"]);
});

test("approval replay recognizes only complete, unambiguous background reads from this reply", () => {
  const read = (id: string, toolCallId = id) => ({
    type: "tool-checkSubagents" as const, state: "output-available" as const, toolCallId, input: { id },
    output: { id, background: true, status: "done", report: "Done", notRun: [] },
  });
  const reply: UIMessage = { id: "pending", role: "assistant", parts: [
    read("full"), read("full", "again"),
    { ...read("different"), input: { id: "other" } },
    { ...read("running"), output: { ...read("running").output, status: "running" } },
    { ...read("partial"), output: { id: "partial", background: true, status: "done", fragment: "part" } },
    { ...read("missing"), output: { id: "missing", background: true, status: "done", notRun: [] } },
    { ...read("incomplete"), output: { id: "incomplete", background: true, status: "done", report: "Done" } },
    { ...read("preview"), preliminary: true },
  ] };
  assert.deepEqual(approvalReportIds(reply), new Set(["full"]));
  reply.parts.push(read("ambiguous", "again"));
  assert.equal(approvalReportIds(reply), undefined);
});
