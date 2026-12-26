import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolPart } from "@/features/chat/page-utils";
import type { SubagentView } from "@/features/chat/subagent-card";
import { hasSubagentResult, questionRecords, subagentOutcome, subagentView } from "@/features/chat/turn-outcomes";

const launch = { type: "tool-runSubagent", toolCallId: "call", state: "output-available", output: { id: "third", status: "running" } };
function task(id: string, status: SubagentView["status"], previousId?: string): SubagentView {
  return {
    id, previousId, runId: "turn", toolCallId: id === "third" ? "call" : id, status, title: "Same title", background: true,
    startedAt: "2026-01-01", finishedAt: null, currentStep: null, toolCalls: 0, report: null, notRun: [], error: null,
  };
}

test("a launch stays visible before records arrive and only its own final status supersedes the receipt", () => {
  const views = [task("first", "done"), task("second", "done"), task("third", "failed")];
  assert.equal(hasSubagentResult(launch), true);
  assert.equal(hasSubagentResult(launch, views), true);
  assert.equal(subagentView(launch, views)?.status, "failed");
  assert.equal(hasSubagentResult(launch, [...views, task("fourth", "done", "second")]), true);
  const final = { ...launch, output: { id: "third", status: "failed" } };
  assert.equal(subagentView(final, [task("third", "running")]), undefined);
  assert.equal(subagentView(final, [task("third", "done")])?.status, "done");
});

test("unstarted calls do not borrow cards from an unrelated turn, while a recorded stop survives an output error", () => {
  const part = { type: launch.type, toolCallId: "call", state: "output-error" };
  const views = [task("third", "stopped")];
  assert.equal(hasSubagentResult(part, views), false);
  assert.equal(hasSubagentResult(part, views, "other"), false);
  assert.equal(hasSubagentResult(part, views, "turn"), true);
  assert.equal(hasSubagentResult({ ...launch, output: { skipped: true } }), false);
});

test("a resumed reply cannot match a new launch to a reused call ID from its previous run", () => {
  const previous = { ...task("third", "done"), runId: "previous", report: "Earlier findings" };
  const pending = { type: launch.type, toolCallId: launch.toolCallId, state: "input-available" };
  const current = { ...task("fourth", "running"), toolCallId: launch.toolCallId };
  assert.equal(hasSubagentResult(pending, [previous], "turn"), false);
  assert.equal(subagentView(pending, [previous, current], "turn"), current);
  const previousReceipt = { ...launch, output: { id: previous.id, status: previous.status } };
  assert.equal(subagentView(previousReceipt, [previous, current], "turn"), previous);
});

test("a completion event retains the report from its own foreground receipt while the record loads", () => {
  const output = { id: "third", status: "failed", report: "Partial findings", error: "Read failed", notRun: [{ tool: "editProjectFile" }] };
  const part = { ...launch, output };
  const event = task("third", "failed");
  const view = subagentView(part, [event]);
  const contextInfo = { requested: "fork", actual: "summary", reason: "window" };
  assert.deepEqual(subagentOutcome({ ...output, contextInfo }, { ...event, contextInfo: { requested: "fork", actual: "fork" } })?.contextInfo, contextInfo);
  assert.deepEqual(subagentOutcome(output, view), {
    status: "failed", report: "Partial findings", error: "Read failed", notRun: [{ tool: "editProjectFile" }],
  });
  // A different sub-agent may reuse the provider's call ID.
  const other = { ...task("second", "failed"), toolCallId: launch.toolCallId, report: "Unrelated findings" };
  assert.equal(subagentOutcome(output, subagentView(part, [other]))?.report, output.report);

  const saved = { ...event, finishedAt: "2026-01-02", report: "Saved findings", error: "Saved error", notRun: [] };
  assert.equal(subagentOutcome(output, subagentView(part, [saved])), saved);
  assert.equal(subagentOutcome(launch.output, subagentView(launch, [saved])), saved);
});

test("question records preserve distinct decisions and never present failed attempts as pending questions", () => {
  const input = { questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] };
  const failed = { type: "tool-askUser", toolCallId: "ask", input, state: "output-error", errorText: "error" } as const;
  const replied = { ...failed, approval: { id: "decision", approved: true, reason: JSON.stringify({ answers: [{ selected: ["A"] }] }) } };
  const skipped = { ...failed, state: "output-denied", approval: { id: "skip", approved: false } };
  const another = { ...failed, toolCallId: "another", state: "output-available", output: { answers: [{ question: "Which?", selected: ["A"] }] } };
  const records = questionRecords([failed, replied, replied, skipped, another] as ToolPart[]);
  assert.deepEqual(records.map(record => record.answer), [["A"], null, ["A"]]);
});
