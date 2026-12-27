import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, after } from "node:test";
import type { FullConfig, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import { encodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { createTestDatabase } from "../helpers/database";
import { measure, submittedTurn, trackSubmission } from "../helpers/eval-attempt";
import { pendingBackgroundReports, readTurn, reportSearchMetrics } from "../helpers/eval-trace";
import { appendEval, attemptId, groupId, plan } from "../helpers/eval-records";
import EvalReporter from "../helpers/eval-reporter";
import { realBudget } from "../helpers/real-budget";

test("report pagination counts only previously issued positions for the same report and term", () => {
  const page = (id: string, search: string, searchOffset: number) => ({
    id, query: { search, searchOffset }, matches: [{ matchStart: searchOffset }], more: false,
  });
  const first = { ...page("a", "word", 0), more: true, nextSearchOffset: 123 };
  const second = page("a", "word", 123);
  const shortened = { ...page("c", "other", 0), matches: [{ matchStart: 2 }, { matchStart: 15 }], shownReportMatches: 1 };
  assert.deepEqual(reportSearchMetrics([
    first, page("b", "word", 123), page("a", "different", 123), second, second,
    page("a", "word", 17), shortened, page("c", "other", 15),
  ]), { continuedSearches: 2, repeatedContinuations: 1, unsupportedOffsets: 3, repeatedSearches: 1 });
});

const dispose = createTestDatabase();
const database = resolve(process.env.MEDIA_DIRECTORY!, "../app.db");
test("real-model spending survives worker replacement and stops on an unsettled scenario", () => {
  const directory = resolve(database, "..");
  assert.throws(() => realBudget(directory, 2), /workers=1/);
  const first = realBudget(directory, 1);
  assert.equal(first.usd, 0);
  first.begin();
  assert.throws(() => realBudget(directory, 1), /did not settle/);
  first.settle({ costUsd: 0.03, unknownCostRequests: 1 });
  const replacement = realBudget(directory, 1);
  assert.equal(replacement.usd, 0.03);
  replacement.begin();
  assert.deepEqual(replacement.settle({ costUsd: 0.02, unknownCostRequests: 0 }), { usd: 0.05, unknown: 1 });
  assert.ok(realBudget(directory, 1).usd >= 0.05);
});
const db = new DatabaseSync(database);
after(() => { db.close(); dispose(); });
db.exec("INSERT INTO chats(id, title, updatedAt) VALUES ('chat', 'test', 0), ('other', 'test', 0)");
const run = db.prepare("INSERT INTO agent_runs(id, chatId, status, stopReason, updatedAt, goal) VALUES (?, ?, ?, ?, 0, 'private-goal')");
const message = db.prepare("INSERT INTO messages(id, clientMessageId, chatId, role, content) VALUES (?, ?, 'chat', ?, ?)");
const tool = db.prepare(`INSERT INTO agent_steps(id, runId, position, kind, toolName, state, input, output)
  VALUES (?, ?, 1, 'tool', ?, 'done', '{"file":"private-input"}', '{"value":"private-output"}')`);
const report = (file: string) => execFileSync(process.execPath, ["scripts/eval-report.mjs", file], { encoding: "utf8", windowsHide: true });
const answer = (id: string, runIds: string[]) => message.run(id, id, "assistant", encodePersistedAssistantToolMessage({
  type: "assistant-tool-message", text: "private-text", reasoning: "private-reasoning", runId: runIds.at(-1), runIds,
  completion: { delivery: "reported", offeredTools: ["readProjectFile"] },
  tools: [{ toolName: "editProjectFile", toolCallId: "a", state: "approval-requested" }],
}));

test("a submitted answer uses only its linked runs, even past the latest run page or after a later report", () => {
  run.run("old", "chat", "succeeded", null);
  tool.run("old", "old", "old-call");
  message.run("previous", "previous", "user", "previous");
  answer("previous-answer", ["old"]);
  message.run("request", "request", "user", "current");
  for (const id of ["first", "second"]) {
    run.run(id, "chat", "succeeded", null);
    tool.run(id, id, id + "-call");
  }
  answer("answer", ["first", "second"]);
  for (let i = 0; i < 55; i++) run.run("later" + i, "chat", "succeeded", null);
  message.run("notice", "notice", "user", "late report");
  answer("late", ["later54"]);
  const current = readTurn(database, "chat", "request");
  assert.deepEqual(current.tools, ["first-call", "second-call", "editProjectFile"]);
  assert.deepEqual(current.steps[0].input, { file: "private-input" });
  message.run("missing", "missing", "user", "no reply");
  message.run("next", "next", "user", "next");
  answer("next-reply", ["later54"]);
  assert.throws(() => readTurn(database, "chat", "missing"), /No saved answer/);
  assert.throws(() => readTurn(database, "chat", "not-submitted"), /No saved answer/);
  run.run("wrong", "other", "succeeded", null);
  message.run("mismatched", "mismatched", "user", "mismatched");
  answer("wrong-reply", ["wrong"]);
  assert.throws(() => readTurn(database, "chat", "mismatched"), /missing execution/);
});

test("a missing answer cannot borrow another failure or its cost from the same chat", async () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../missing.jsonl");
  await assert.rejects(measure(database, "sample/missing/0/0", "missing", 1, async () => {
    trackSubmission("chat", "without-answer");
    message.run("without-answer", "without-answer", "user", "request");
    message.run("later-request", "later-request", "user", "different request");
    run.run("later-failure", "chat", "failed", "provider-error");
    db.exec(`INSERT INTO model_requests
      (id, requestId, usageId, source, mode, modelId, status, durationMs, costUsd, costSource)
      VALUES ('other-failure', 'unrelated', 'later-failure', 'chat', 'chat', 'model', 'failed', 10, 0.03, 'provider')`);
    throw new Error("No saved answer for the evaluation request");
  }));
  const record = JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!);
  assert.equal(record.trace.runs.length, 0);
  assert.equal(record.requests, 0);
  assert.equal(record.failureType, "application");
  assert.equal(record.missingUsageLink, true);
  assert.equal(record.inputTokens, null);
  assert.equal(record.outputTokens, null);
});

test("the plan survives worker loss, timeouts and thrown work; the report counts each attempt exactly once", async () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../status.jsonl");
  process.env.RIA_E2E_RUN_ID = "sample";
  const reporter = new EvalReporter();
  const cases = ["pass", "truncated", "save-error", "timeout", "interrupted", "crash", "skipped", "environment"].map(id => ({
    id, repeatEachIndex: 0, annotations: [plan(1, id).annotation],
  } as TestCase));
  reporter.onBegin({} as FullConfig, { allTests: () => cases } as Suite);
  const group = (name: string) => groupId(name, 0, 0);
  const execute = (name: string, stopReason: string | null) => measure(database, group(name), name, 1, async () => {
    trackSubmission("chat", name).runId = name;
    message.run(name, name, "user", "private-request");
    run.run(name, "chat", stopReason ? "failed" : "succeeded", stopReason);
    tool.run(name, name, "readProjectFile");
    if (stopReason === "persistence-error") throw new Error("private-error");
    answer(name + "-reply", [name]);
    const { answer: text, tools } = submittedTurn(database, "chat");
    return { pass: true, checks: { matched: true, title: "private-title" }, tools, answer: text };
  });
  assert.equal((await execute("pass", null)).pass, true);
  assert.equal((await execute("truncated", "output-limit")).pass, false);
  await assert.rejects(execute("save-error", "persistence-error"), /private-error/);
  await assert.rejects(measure(database + ".missing", group("environment"), "environment", 1, async () => {
    throw new Error("unreachable");
  }));
  for (const [id, status] of [["timeout", "timedOut"], ["interrupted", "interrupted"], ["crash", "failed"], ["skipped", "skipped"]]) {
    if (id !== "skipped") appendEval({ event: "started", attemptId: attemptId(group(id), id, 1), group: group(id), scenario: id, run: 1 });
    reporter.onTestEnd(cases.find(item => item.id === id)!, { status, retry: 0 } as TestResult);
  }
  const log = readFileSync(file, "utf8");
  assert.doesNotMatch(log, /private-/);
  assert.match(log, /"offeredTools":\["readProjectFile"\]/);
  const summary = report(file);
  assert.match(summary, /\| Total \| 8 \| 7 \| 1\/7 \| 3 \| 1 \| 1 \| 1 \| 1 \|/);
  for (const reason of ["application", "model", "environment", "skipped"]) assert.ok(summary.includes(reason + " 1"));
  assert.doesNotMatch(summary, /P50/);
});

test("historical files keep all observed repetitions, unknown costs and raw small-sample latencies", () => {
  const file = resolve(database, "../history.jsonl");
  writeFileSync(file, [true, false].map((pass, index) => JSON.stringify({
    scenario: "legacy", run: 1, pass, requests: 1, costUsd: 0.01, unknownCostRequests: index, elapsedMs: 100 + index,
  })).join("\n"));
  const summary = report(file);
  assert.match(summary, /Historical results only/);
  assert.match(summary, /1\/2/);
  assert.match(summary, /0\.020000 \(1 incomplete\) \| - \| 100, 101/);
  assert.match(summary, /\| legacy \|(?: - \|){10}/);
});

test("context metrics separate linked requests, per-reply estimates and executed tools", async () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../context.jsonl");
  const request = db.prepare(`INSERT INTO model_requests
    (id, requestId, usageId, source, mode, modelId, status, durationMs, costUsd, costSource, inputTokens, outputTokens)
    VALUES (?, 'request', ?, ?, 'chat', 'model', 'success', 12, 0.01, 'provider', ?, ?)`);
  const group = "sample/context/0/0";
  appendEval({ event: "suite", suiteId: "sample" });
  appendEval({ event: "planned", group, attemptId: attemptId(group, "context", 1), scenario: "context", run: 1 });
  await measure(database, group, "context", 1, async () => {
    for (const [id, tokens] of [["first-reply", 100], ["last-reply", 0]] as const) {
      trackSubmission("chat", id);
      message.run(id, id, "user", "private-request");
      run.run(id, "chat", "succeeded", null);
      const first = id === "first-reply";
      tool.run(id, id, first ? "findExtensionTools" : "readConversationHistory");
      message.run(id + "-answer", id + "-answer", "assistant", encodePersistedAssistantToolMessage({
        type: "assistant-tool-message", text: "private-text", runId: id,
        tools: [{ toolName: "checkSubagents", toolCallId: "pending", state: "approval-requested" }],
        contextBudget: {
          checks: 3, compactions: first ? 2 : 0, degraded: false, estimatedInputTokens: 500, measuredInputTokens: 475,
          budget: { contextWindow: 32000, capacitySource: "configured", counting: "character-class-estimate" },
          breakdown: { messages: 50, toolResults: 100, summary: 100, system: 100, tools: tokens, extensionTools: tokens / 2, skills: 0, reference: 0 },
          ...(first ? { lastFold: { reason: "trigger", coveredTurns: 1, beforeTokens: 700, afterTokens: 500, degraded: false } } : {}),
        },
      }));
      request.run(id, id, "chat", 475, first ? 40 : 0);
    }
    db.exec(`INSERT INTO agent_steps(id, runId, position, kind, toolName, parentToolCallId, state)
      VALUES ('child', 'first-reply', 2, 'tool', 'readTerminalLog', 'parent', 'failed'),
             ('approval', 'first-reply', 3, 'approval', 'checkSubagents', NULL, 'done')`);
    request.run("summary", "first-reply", "summary", 300, null);
    request.run("unrelated", "outside", "summary", 999, 999);
    return { pass: true, checks: {}, tools: ["findExtensionTools"], answer: "private-text" };
  });
  const log = readFileSync(file, "utf8");
  assert.doesNotMatch(log, /private-/);
  const record = JSON.parse(log.trim().split("\n").at(-1)!);
  assert.equal(record.inputTokens, 1250);
  assert.equal(record.outputTokens, null);
  assert.equal(record.trace.replies[0].lastFold.beforeTokens, 700);
  assert.equal(record.trace.replies[0].toolDefinitionTokens, 150);
  assert.equal(record.trace.replies[1].toolDefinitionTokens, 0);
  const summary = report(file);
  assert.match(summary, /\| context \| 1250 \| 40 \(2\/3 known\) \| 1 \| 2 \| 75\.0 \| 1 \| 1 \| 1 \| 0 \| 1 \|/);
});

test("a late unrelated failure and model call cannot change the submitted answer's score or charge", async () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../usage.jsonl");
  const request = db.prepare(`INSERT INTO model_requests
    (id, requestId, usageId, source, mode, modelId, status, durationMs, costUsd, costSource)
    VALUES (?, 'request', ?, 'chat', 'chat', 'model', 'success', 12, ?, 'provider')`);
  const result = await measure(database, "sample/cost/0/0", "cost", 1, async () => {
    trackSubmission("chat", "measured");
    message.run("measured", "measured", "user", "request");
    run.run("measured", "chat", "succeeded", null);
    answer("measured-answer", ["measured"]);
    request.run("owned", "measured", 0.02);
    message.run("unrelated", "unrelated", "user", "next");
    run.run("unrelated", "chat", "failed", "provider-error");
    answer("unrelated-answer", ["unrelated"]);
    request.run("other", "unrelated", 0.15);
    request.run("unlinked", null, 0.05);
    db.exec(`INSERT INTO subagent_runs(id, chatId, runId, toolCallId, title, task, background, status)
      VALUES ('delegated', 'chat', 'measured', 'call', 'title', 'task', 1, 'done')`);
    assert.equal(pendingBackgroundReports(database, "chat"), true);
    db.exec("UPDATE subagent_runs SET delivered = 1 WHERE id = 'delegated'");
    assert.equal(pendingBackgroundReports(database, "chat"), false);
    return { pass: true, checks: {}, tools: [], answer: submittedTurn(database, "chat").answer };
  });
  assert.equal(result.pass, true);
  const record = JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!);
  assert.equal(record.requests, 1);
  assert.equal(record.unattributedRequests, 1);
  assert.equal(record.costUsd, 0.02);
  assert.equal(record.trace.runs.length, 1);
  assert.equal(record.trace.runs[0].agents[0].delivered, 1);
});
