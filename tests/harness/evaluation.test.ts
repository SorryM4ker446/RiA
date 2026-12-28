import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, after } from "node:test";
import type { FullConfig, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import { ASSISTANT_TOOL_MESSAGE_PREFIX, encodePersistedAssistantToolMessage, encodePersistedUserMessage } from "../../src/lib/ai/ui-message";
import { createTestDatabase } from "../helpers/database";
import { measure, submittedTurn, trackSubmission } from "../helpers/eval-attempt";
import { knowledgeCitations, pendingBackgroundReports, readTurn, reportsDelivered, reportSearchMetrics, taskPromptId } from "../helpers/eval-trace";
import { scoreReport } from "../helpers/report-evaluation";
import { appendEval, attemptId, groupId, plan } from "../helpers/eval-records";
import EvalReporter from "../helpers/eval-reporter";
import { realBudget, requestBudget, requestLog } from "../helpers/real-budget";

test("knowledge citations distinguish a matching label from a link to an actual returned passage", () => {
  const url = "/knowledge/documents/policy?version=abc#details";
  const document = { title: "Policy.md", source: "document", url };
  const call = { toolName: "searchKnowledge", state: "output-available",
    output: { results: [document, { ...document, title: "Other.md", url: "/knowledge/documents/other" }] } };
  const check = (text: string) => knowledgeCitations([call], document.title, text).checks;
  assert.deepEqual(check("[Policy.md](" + url + ")"), { sourceReturned: true, sourceLinked: true, cited: true });
  const link = "[Policy.md](" + url + ")";
  for (const text of ["!" + link, "\\" + link, "`" + link + "`", "```md\n" + link + "\n```"]) {
    assert.deepEqual(check(text), { sourceReturned: true, sourceLinked: false, cited: false });
  }
  assert.equal(check('[Policy.md](' + url + ' "Source")').cited, true);
  assert.equal(check("[Policy.md][policy]\n\n[policy]: " + url).cited, true);
  assert.deepEqual(check("[Source](" + url + ")"), { sourceReturned: true, sourceLinked: true, cited: false });
  for (const other of [url.replace("abc", "old"), url.replace("details", "other"), "/knowledge/documents/other"]) {
    assert.deepEqual(check("[Policy.md](" + other + ")"), { sourceReturned: true, sourceLinked: false, cited: false });
  }
  assert.deepEqual(knowledgeCitations([{ ...call, state: "output-error" }], document.title, "").urls, []);
});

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
  const current = readTurn(database, { chatId: "chat", id: "request", runId: "first" });
  assert.deepEqual(current.tools, ["first-call", "second-call", "editProjectFile"]);
  assert.deepEqual(current.steps[0].input, { file: "private-input" });
  message.run("missing", "missing", "user", "no reply");
  message.run("next", "next", "user", "next");
  answer("next-reply", ["later54"]);
  assert.throws(() => readTurn(database, { chatId: "chat", id: "missing" }), /No saved answer/);
  assert.throws(() => readTurn(database, { chatId: "chat", id: "not-submitted" }), /No saved answer/);
  run.run("wrong", "other", "succeeded", null);
  message.run("mismatched", "mismatched", "user", "mismatched");
  answer("wrong-reply", ["wrong"]);
  assert.throws(() => readTurn(database, { chatId: "chat", id: "mismatched" }), /missing execution/);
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

test("a conflicting or corrupt reply cannot replace the submitted run, text or provider charge", async () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../identity.jsonl");
  const request = db.prepare(`INSERT INTO model_requests
    (id, requestId, usageId, source, mode, modelId, status, durationMs, costUsd, costSource)
    VALUES (?, 'request', ?, 'chat', 'chat', 'model', 'failed', 10, ?, 'provider')`);
  for (const id of ["conflict", "damaged", "usage-conflict", "stale"]) {
    if (id === "stale") run.run(id, "chat", "failed", "output-limit");
    const result = await measure(database, "sample/identity/0/0", id, 1, async () => {
      const submitted = trackSubmission("chat", id);
      message.run(id, id, "user", "request");
      if (id === "stale") {
        answer(id + "-answer", [id]);
        assert.throws(() => submittedTurn(database, "chat"), /missing execution/);
      } else {
        if (id === "usage-conflict") submitted.usageId = id;
        else {
          submitted.runId = id;
          run.run(id, "chat", "failed", "output-limit");
        }
        request.run(id, id, 0.04);
        const other = id + "-other";
        run.run(other, "chat", "succeeded", null);
        request.run(other, other, 0.70);
        if (id === "damaged") message.run(other, other, "assistant", ASSISTANT_TOOL_MESSAGE_PREFIX + "private-broken");
        else if (id === "usage-conflict") message.run(other, other, "assistant", encodePersistedAssistantToolMessage({
          type: "assistant-tool-message", text: "private-notice", usageId: other, tools: [], completion: { delivery: "reported" },
        }));
        else answer(other, [other]);
        assert.throws(() => submittedTurn(database, "chat"), /No saved answer/);
      }
      return { pass: true, checks: {}, tools: [], answer: "guessed" };
    }, undefined, { retainReportAnswer: true });
    assert.equal(result.pass, false);
  }
  const records = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.event === "finished");
  assert.deepEqual(records.map(r => [r.costUsd, r.missingUsageLink]), [[0.04, false], [0.04, false], [0.04, false], [0, true]]);
  assert.equal(records[0].failureType, "model");
  const details = readFileSync(file + ".reports.jsonl", "utf8");
  assert.doesNotMatch(details, /private-|guessed/);
  assert.ok(details.trim().split("\n").every(line => JSON.parse(line).answer === null));
});

test("scoring and settlement reject mixed identities and invalid continuation runs together", async () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../mixed.jsonl");
  const request = db.prepare(`INSERT INTO model_requests
    (id, requestId, usageId, source, mode, modelId, status, durationMs, costUsd, costSource)
    VALUES (?, 'request', ?, 'chat', 'chat', 'model', 'success', 10, ?, 'provider')`);
  run.run("prior-stage", "chat", "succeeded", null);
  const invalid = ["stale-chain", "foreign-chain", "mixed-stage", "mixed-usage", "missing-final", "wrong-final", "reversed-chain"];
  for (const scenario of [...invalid, "valid-chain"]) {
    const result = await measure(database, "sample/mixed/0/0", scenario, 1, async () => {
      const original = trackSubmission("chat", scenario);
      const other = scenario + "-other";
      message.run(scenario, scenario, "user", "request");
      if (scenario === "mixed-usage") original.usageId = scenario;
      else {
        original.runId = scenario;
        run.run(scenario, "chat", "succeeded", null);
      }
      run.run(other, scenario === "foreign-chain" ? "other" : "chat", "succeeded", null);
      request.run(scenario, scenario, 0.04);
      request.run(other, other, 0.70);
      const valid = scenario === "valid-chain";
      const runId = valid || scenario === "mixed-usage" || scenario === "foreign-chain" ? other : scenario;
      const runIds = valid || scenario === "wrong-final" || scenario === "foreign-chain" ? [scenario, other]
        : scenario === "stale-chain" ? ["prior-stage", scenario] : scenario === "reversed-chain" ? [other, scenario] : [runId];
      const usageId = scenario === "mixed-stage" ? other : scenario === "mixed-usage" ? scenario : undefined;
      message.run(scenario + "-reply", scenario + "-reply", "assistant", encodePersistedAssistantToolMessage({
        type: "assistant-tool-message", text: valid ? "continued" : "untrusted", tools: [],
        runId: scenario === "missing-final" ? undefined : runId, runIds, usageId,
        completion: { delivery: "reported" },
      }));
      if (valid) assert.equal(submittedTurn(database, "chat").answer, "continued");
      else assert.throws(() => submittedTurn(database, "chat"), /No saved answer|missing execution/);
      return { pass: true, checks: {}, tools: [], answer: "ignored" };
    }, undefined, { retainReportAnswer: true });
    assert.equal(result.pass, scenario === "valid-chain");
  }
  const records = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.event === "finished");
  assert.deepEqual(records.map(row => row.trace.requests.map((request: { usageId: string }) => request.usageId)),
    [...invalid.map(id => [id]), ["valid-chain", "valid-chain-other"]]);
  assert.deepEqual(records.map(row => row.costUsd), [...invalid.map(() => 0.04), 0.74]);
  const replies = readFileSync(file + ".reports.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(replies.map(row => row.answer), [...invalid.map(() => null), "continued"]);
});

test("a scheduled prompt can be identified beside extra notices but not by guessing between duplicates", () => {
  const text = "Count items";
  const prompt = { role: "user", clientMessageId: "prompt", content: text };
  const automatic = { ...prompt, clientMessageId: "notice", content: encodePersistedUserMessage({
    type: "user-message", files: [], text, notice: { kind: "subagents", titles: ["Inventory"] },
  }) };
  assert.equal(taskPromptId([automatic, { ...prompt, role: "assistant" }], text), undefined);
  assert.equal(taskPromptId([prompt, automatic], text), "prompt");
  assert.equal(taskPromptId([prompt, { ...prompt, clientMessageId: "duplicate" }], text), undefined);
});

test("interrupted work before submission discovery leaves new charges unassigned and totals incomplete", async () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../unidentified.jsonl");
  const group = "sample/unidentified/0/0";
  appendEval({ event: "suite", suiteId: "sample" });
  appendEval({ event: "planned", group, attemptId: attemptId(group, "unidentified", 1), scenario: "unidentified", run: 1 });
  await assert.rejects(measure(database, group, "unidentified", 1, async () => {
    db.exec(`INSERT INTO model_requests
      (id, requestId, usageId, source, mode, modelId, status, durationMs, costUsd, costSource)
      VALUES ('unidentified', 'request', 'unconfirmed-stage', 'chat', 'chat', 'model', 'success', 10, 0.42, 'provider')`);
    throw new Error("Timed out waiting for task history");
  }), /Timed out/);
  const record = JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!);
  assert.equal(record.status, "timedOut");
  assert.equal(record.missingUsageLink, true);
  assert.deepEqual([record.requests, record.costUsd, record.inputTokens, record.outputTokens], [0, 0, null, null]);
  assert.match(report(file), /0\.000000 \(1 incomplete\)/);
});

test("runner cancellation and text-only output limits cannot return a passing attempt", async () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../termination.jsonl");
  for (const runner of ["timedOut", "interrupted", "passed"]) {
    const id = "runner-" + runner;
    const result = await measure(database, "sample/runner/0/0", id, 1, async () => {
      trackSubmission("chat", id).usageId = id;
      message.run(id, id, "user", "request");
      message.run(id + "-reply", id + "-reply", "assistant", encodePersistedAssistantToolMessage({
        type: "assistant-tool-message", text: "partial", usageId: id, tools: [],
        completion: runner === "passed" ? { delivery: "incomplete", reason: "output-limit" } : { delivery: "reported" },
      }));
      return { pass: true, checks: {}, tools: [], answer: "partial" };
    }, () => runner);
    assert.equal(result.pass, false);
  }
  const records = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.event === "finished");
  assert.deepEqual(records.map(row => row.status), ["timedOut", "interrupted", "failed"]);
  assert.equal(records[2].failureType, "model");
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
  assert.equal(existsSync(file + ".reports.jsonl"), false);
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
  assert.match(summary, /\| legacy \|(?: - \|){13}/);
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
             ('approval', 'first-reply', 3, 'approval', 'checkSubagents', NULL, 'done'),
             ('proposal', 'last-reply', 2, 'approval', 'runTerminalCommand', NULL, 'done'),
             ('launched', 'last-reply', 3, 'tool', 'runTerminalCommand', NULL, 'done'),
             ('poll', 'last-reply', 4, 'tool', 'checkTerminalCommand', NULL, 'done'),
             ('finish', 'last-reply', 5, 'tool', 'checkTerminalCommand', NULL, 'done')`);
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
  assert.match(summary, /\| context \| 1250 \| 40 \(2\/3 known\) \| 1 \| 2 \| 75\.0 \| 1 \| 1 \| 1 \| 0 \| 1 \| 1 \| 2 \| 0 \|/);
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

test("a local admission failure is distinct from a provider call and cannot be hidden by a correct answer", async t => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../refused.jsonl");
  const ledger = requestLog(database);
  mkdirSync(dirname(ledger), { recursive: true });
  assert.equal(existsSync(ledger), false);
  t.after(() => rmSync(ledger, { force: true }));
  const result = await measure(database, "sample/refused/0/0", "refused", 1, async () => {
    trackSubmission("chat", "refused");
    message.run("refused", "refused", "user", "request");
    run.run("refused", "chat", "succeeded", null);
    answer("refused-answer", ["refused"]);
    db.exec(`INSERT INTO model_requests (id, requestId, usageId, source, mode, modelId, status, durationMs, costSource)
      VALUES ('local-stop', 'request', 'refused', 'chat', 'chat', 'model', 'error', 0, 'unknown')`);
    assert.throws(() => requestBudget(ledger, 0.01)("local-stop", 0.05, {}), /budget/);
    return { pass: true, checks: {}, tools: [], answer: submittedTurn(database, "chat").answer };
  });
  assert.equal(result.pass, false);
  const record = JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!);
  assert.equal(record.failureType, "dispatch-stopped");
  assert.equal(record.checks.dispatchStopped, true);
  assert.equal(record.requests, 0);
  assert.equal(record.unknownCostRequests, 0);
  assert.equal(record.inputTokens, 0);
  assert.equal(record.trace.requests[0].transport, undefined);
  assert.equal(record.trace.requests[0].refusedBeforeDispatch, true);
});

test("report delivery requires every seeded report to be present, finished and received", () => {
  const received = () => reportsDelivered(database, "other", ["east", "west"]);
  assert.equal(received(), false);
  db.exec(`INSERT INTO subagent_runs(id, chatId, toolCallId, title, task, background, status, delivered)
    VALUES ('east', 'other', 'e', 'East', 'read', 1, 'done', 1), ('west', 'other', 'w', 'West', 'read', 1, 'done', 0)`);
  assert.equal(received(), false);
  db.exec("UPDATE subagent_runs SET delivered = 1 WHERE id = 'west'");
  assert.equal(received(), true);
  assert.equal(reportsDelivered(database, "other", ["east", "east"]), false);
  db.exec("UPDATE subagent_runs SET status = 'failed' WHERE id = 'east'");
  assert.equal(received(), false);
});

test("synthetic reports retain only their own visible answers and dispositions outside the shared log", async () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../synthetic.jsonl");
  const group = "sample/reports/0/0";
  appendEval({ event: "suite", suiteId: "sample" });
  const prefix = "Checking the other entry T-28. ".repeat(6);
  const text = "Selected T-94";
  for (const [i, delivery] of (["reported", "incomplete", "blocked"] as const).entries()) {
    const id = "synthetic-" + i;
    appendEval({ event: "planned", group, attemptId: attemptId(group, "lookup", i), scenario: "lookup", run: i });
    const result = await measure(database, group, "lookup", i, async () => {
      trackSubmission("chat", id);
      message.run(id, id, "user", "private-request");
      run.run(id, "chat", i === 1 ? "failed" : "succeeded", i === 1 ? "output-limit" : null);
      tool.run(id, id, "checkSubagents");
      const before = i === 0 ? prefix : "";
      message.run(id + "-answer", id + "-answer", "assistant", encodePersistedAssistantToolMessage({
        type: "assistant-tool-message", text: before + "T-94", reasoning: "private-reasoning", runId: id,
        completion: { delivery, reason: i === 1 ? "output-limit" : undefined },
        steps: [{ calls: ["lookup"], text: before, reasoning: "private-step" }, { calls: [], text: "T-94" }],
        tools: [{ toolName: "checkSubagents", toolCallId: "lookup", state: "output-available",
          input: { id: "east" }, output: { id: "east", status: "done", title: "East", report: text } }],
      }));
      message.run(id + "-late", id + "-late", "user", "private-notice");
      answer(id + "-other", [id]);
      return scoreReport({ source: { id: "east", title: "East", text }, facts: [text],
        answer: { values: ["T-94"], token: /T-\d+/ }, calculations: [] }, submittedTurn(database, "chat"), true);
    }, undefined, { retainReportAnswer: true });
    assert.equal(result.checks.answerValuesMatch, true);
    assert.equal(result.checks.formatCorrect, i !== 0);
    assert.equal(result.pass, i === 2);
  }
  const log = readFileSync(file, "utf8");
  const details = readFileSync(file + ".reports.jsonl", "utf8");
  assert.doesNotMatch(log, /T-94|T-28|private-/);
  assert.doesNotMatch(details, /private-|Selected T-94/);
  const records = details.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(records[0].attemptId, attemptId(group, "lookup", 0));
  assert.equal(records[0].answer, prefix + "T-94");
  assert.equal(records[0].finalAnswer, "T-94");
  assert.deepEqual(records.map(r => [r.delivery, r.runStatus, r.status]), [
    ["reported", "succeeded", "failed"], ["incomplete", "failed", "failed"], ["blocked", "succeeded", "passed"],
  ]);
  assert.equal(records[1].reason, "output-limit");
  const summary = report(file);
  assert.match(summary, /\| Strict passes \| Answer reported \| Ordered values \| Format \|/);
  assert.match(summary, /Verified calculation visible.*Empty final step.*\n.*\n\|(?: - \|){5} 0\/3 \|/);
  assert.match(summary, /Repeated scans.*Output limit.*\n.*\n\|.* 0 \| 1 \| 0 \|/);
  assert.match(summary, /\| 1\/3 \| 1\/3 \| 3\/3 \| 2\/3 \| 3\/3 \| 3\/3 \|(?: - \|){6}/);
  assert.doesNotMatch(summary, /T-94|T-28|private-/);
});

test("a refused final chat call preserves measured usage and does not count as an upstream error", () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../mixed-dispatch.jsonl");
  appendEval({ event: "suite", suiteId: "sample" });
  for (const scenario of ["local", "upstream"]) {
    const group = "sample/" + scenario + "/0/0";
    const row = { scenario, group, run: 1, report: true, attemptId: attemptId(group, scenario, 1) };
    appendEval({ ...row, event: "planned" });
    appendEval({ ...row, event: "started" });
    const chat = { source: "chat", usageId: "turn" };
    appendEval({ ...row, event: "finished", status: "failed", checks: { dispatchStopped: true },
      trace: {
        requests: [{ ...chat, inputTokens: 40, outputTokens: 10 },
          { ...chat, refusedBeforeDispatch: scenario === "local", inputTokens: null, outputTokens: null },
          { source: "summary", usageId: "turn", refusedBeforeDispatch: true }],
        replies: [{ runId: "turn" }], runs: [{ id: "turn", stopReason: "provider-error" }],
      } });
  }
  const summary = report(file);
  assert.match(summary, /Repeated scans.*Provider error.*\n.*\n\|.* 0 \| 0 \| 1 \|/);
  assert.match(summary, /\| local \| 40 \| 10 \| 0 \|/);
  assert.match(summary, /\| upstream \| 40 \(1\/2 known\) \| 10 \(1\/2 known\) \| 0 \|/);
});

test("report summaries keep ungraded calculations and lost workers out of measured query checks", () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../denominator.jsonl");
  appendEval({ event: "suite", suiteId: "sample" });
  for (const scenario of ["count", "pair", "interrupted"]) {
    const group = "sample/" + scenario + "/0/0";
    const row = { scenario, group, run: 1, report: true, attemptId: attemptId(group, scenario, 1) };
    appendEval({ ...row, event: "planned" });
    appendEval({ ...row, event: "started" });
    if (scenario !== "interrupted") appendEval({ ...row, event: "finished", status: "passed", checks: {
      calculationSource: true, calculationReplay: true, ...(scenario === "count" && {
        calculationConditions: true, calculationScope: true, calculationResult: true, calculationVerified: true,
      }),
    } });
  }
  const summary = report(file);
  assert.match(summary, /\| 2\/3 \|(?: - \|){5} 2\/2 \| 1\/1 \| 1\/1 \| 2\/2 \| 1\/1 \| 1\/1 \|/);
  assert.match(summary, /Repeated scans.*Provider error.*\n.*\n\|(?: - \|){7}/);
});

test("an answer with only a usage ID is reported and a failed detail write still accounts for the attempt", async () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../write-error.jsonl");
  mkdirSync(file + ".reports.jsonl");
  await assert.rejects(measure(database, "sample/text/0/0", "text", 1, async () => {
    trackSubmission("chat", "plain");
    message.run("plain", "plain", "user", "private-question");
    message.run("plain-answer", "plain-answer", "assistant", encodePersistedAssistantToolMessage({
      type: "assistant-tool-message", text: "private-answer", usageId: "plain", tools: [], completion: { delivery: "reported" },
    }));
    db.exec(`INSERT INTO model_requests
      (id, requestId, usageId, source, mode, modelId, status, durationMs, costUsd, costSource)
      VALUES ('plain', 'plain', 'plain', 'chat', 'chat', 'model', 'success', 10, 0.01, 'provider')`);
    return { pass: true, checks: {}, answer: "private-answer", tools: [] };
  }, undefined, { retainReportAnswer: true }), { code: "EISDIR" });
  const log = readFileSync(file, "utf8");
  assert.doesNotMatch(log, /private-/);
  const record = JSON.parse(log.trim().split("\n").at(-1)!);
  assert.equal(record.checks.answerReported, true);
  assert.equal(record.checks.reportRecordFailed, true);
  assert.equal(record.status, "failed");
  assert.equal(record.failureType, "environment");
  assert.equal(record.costUsd, 0.01);
});
