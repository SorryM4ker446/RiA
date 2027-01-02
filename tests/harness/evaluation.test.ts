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
import { knowledgeCitations, pendingBackgroundReports, pictureCalls, pictureStorage, readTurn, reportsDelivered, reportSearchMetrics, taskPromptId, travelPolicyDeadline } from "../helpers/eval-trace";
import { scoreReport } from "../helpers/report-evaluation";
import { appendEval, attemptId, groupId, plan, remainingEvaluations, unavailableEvaluation } from "../helpers/eval-records";
import EvalReporter from "../helpers/eval-reporter";
import { realBudget, requestBudget, requestLog } from "../helpers/real-budget";

test("the travel deadline accepts complete working-day counts across visible Markdown formatting", () => {
  const check = (answer: string) => travelPolicyDeadline(knowledgeCitations([], "Policy.md", answer).text);
  for (const text of [
    "十个工作日内", "一十个工作日内", "回程后10个工作日", "10 个工作日", "回程后 **十** 个工作日", "- **10** 个工作日",
    "1. １０　个工作日", "回程后 `10` 个工作日", "回程后 [10](https://example.com) 个工作日",
  ]) assert.equal(check(text), true, text);
  for (const text of [
    "二十个工作日内", "回程后一百一十个工作日", "110 个工作日", "２１０个工作日", "1**10**个工作日",
    "二 **十** 个工作日", "1.10 个工作日", "-10 个工作日", "负十个工作日", "10 个自然日", "100个工作日",
    "5～10个工作日", "五至十个工作日", "1/10 个工作日", "1e+10 个工作日",
    "期限待核实 1\n\n0 个工作日",
    "期限见[规程](/docs/10个工作日)", "期限待核实\n\n[^unused]: 十个工作日",
  ]) assert.equal(check(text), false, text);
});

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
  for (const [text, visible] of [
    ["Deadline.\n\n[^source]: " + link, false],
    ["Deadline[^source].\n\n[^source]: " + link, true],
    ["Deadline[^SOURCE][^source].\n\n[^source]: first\n\n[^source]: " + link, false],
    ["Deadline[^source].\n\n[^source]: " + link + "\n\n[^source]: later", true],
    ["Deadline.\n\n[^first]: read [^source]\n\n[^source]: " + link, false],
    ["Deadline[^first].\n\n[^first]: read [^source]\n\n[^source]: " + link + " [^first]", true],
    ["Deadline[^first].\n\n[^first]: notes\n\n    [^source]: " + link, false],
    ["Deadline[^source].\n\n[^first]: notes\n\n    [^source]: " + link, true],
  ] as const) assert.deepEqual(check(text), { sourceReturned: true, sourceLinked: visible, cited: visible }, text);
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

test("evaluation retains progress for strict format checks and scores only the answer body", () => {
  for (const [id, body] of [["phased", "T-94"], ["progress-only", ""]]) {
    const progress = "Checking T-28." + (body ? "\n\n" : "");
    const text = progress + body;
    message.run(id, id, "user", "Return one code.");
    message.run(id + "-answer", id + "-answer", "assistant", encodePersistedAssistantToolMessage({
      type: "assistant-tool-message", text, tools: [], completion: { delivery: body ? "reported" : "incomplete" },
      steps: [{ calls: [], text, phases: [{ phase: "commentary", start: 0, end: progress.length },
        ...(body ? [{ phase: "final_answer" as const, start: progress.length, end: text.length }] : [])] }],
    }));
    const turn = readTurn(database, { chatId: "chat", id });
    assert.equal(turn.answer, text);
    assert.equal(turn.finalAnswer, body);
  }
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

test("an image edit requires a new saved picture from the same call, conversation and original", () => {
  const original = "11111111-1111-4111-8111-111111111111", mediaId = "22222222-2222-4222-8222-222222222222";
  const edit = { toolName: "generateImage", toolCallId: "second", state: "output-available",
    input: { operation: "edit", referenceImages: [original], prompt: "Night" }, output: { mediaId } };
  const skip = { ...edit, toolCallId: "first", input: { ...edit.input, operation: "create", prompt: "Day" }, output: { skipped: "operationRequired" } };
  const detail = { id: mediaId, kind: "generated-image", sourceChat: { id: "chat" },
    generation: { type: "image", inputImages: [{ assetId: original }] } };
  const skipped = pictureCalls([skip, { ...edit, state: "output-error" }, { ...edit, output: { mediaId, skipped: true } }]);
  assert.equal(skipped.generated.length, 0);
  assert.deepEqual(pictureStorage(skipped.generated[0], "chat", detail, original), { stored: false, builtOnFirst: false });
  const result = pictureCalls([skip, edit]);
  assert.equal(result.calls.length, 2);
  assert.equal(result.generated.length, 1);
  const [picture] = result.generated;
  assert.equal(picture.input?.prompt, "Night");
  assert.deepEqual(pictureStorage(picture, "chat", detail, original), { stored: true, builtOnFirst: true });
  for (const other of [undefined, { ...detail, id: original }, { ...detail, sourceChat: { id: "other" } },
    { ...detail, kind: "attachment" }, { ...detail, generation: { type: "image", inputImages: [] } }]) {
    assert.equal(pictureStorage(picture, "chat", other, original).builtOnFirst, false);
  }
  const fresh = pictureCalls([skip, { ...edit, input: { operation: "create" } }]).generated[0];
  assert.equal(pictureStorage(fresh, "chat", detail, original).builtOnFirst, false);
  assert.equal(pictureStorage({ ...picture, mediaId: original }, "chat", { ...detail, id: original }, original).builtOnFirst, false);
  assert.equal(pictureCalls([{ ...edit, state: "approval-requested" }]).waited, true);
});

test("a missing image excludes only its dependent edit from recovery and keeps it out of the measured results", () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../pictures.jsonl");
  const suiteId = process.env.RIA_E2E_RUN_ID = "pictures";
  const scenarios = ["picture-asked", "picture-changed", "picture-not-asked"];
  const example = { id: "images", repeatEachIndex: 0, annotations: [plan(2, ...scenarios).annotation] } as TestCase;
  const group = groupId(example.id, 0, 0);
  appendEval({ event: "suite", suiteId, provider: "fixture", model: "chat", imageModel: "image" });
  for (const run of [1, 2]) for (const scenario of scenarios) {
    const item = { group, scenario, run, attemptId: attemptId(group, scenario, run) };
    appendEval({ ...item, event: "planned" });
    if (scenario === "picture-asked" && run === 1) appendEval({ ...item, event: "started" });
  }
  const resume = () => remainingEvaluations({ NODE_ENV: "test", RIA_EVAL_RESUME_FROM: file, RIA_EVAL_OUT: file + ".next",
    RIA_REAL_PROVIDER: "fixture", RIA_REAL_MODEL: "chat", RIA_REAL_IMAGE_MODEL: "image" })!;
  const before = resume();
  assert.deepEqual(scenarios.map(name => before(example.id, 0, name, 1)), [false, true, true]);
  const reason = "The original image is unavailable in this isolated run.";
  new EvalReporter().onTestEnd(example, { retry: 0, status: "passed",
    annotations: [unavailableEvaluation("picture-changed", 1, reason)] } as TestResult);
  const after = resume();
  assert.deepEqual(scenarios.map(name => after(example.id, 0, name, 1)), [false, false, true]);
  assert.ok(scenarios.every(name => after(example.id, 0, name, 2)));
  const end = JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!);
  assert.deepEqual(end.unavailable, [{ scenario: "picture-changed", run: 1, reason }]);
  const summary = report(file);
  assert.match(summary, /\| picture-changed \| 2 \| 0 \| 0\/0 \| 0 \| 0 \| 0 \| 0 \| 2 \|/);
  assert.match(summary, /dependency-unavailable 1/);
});

test("a passed answer cannot hide a billing stop, and a later counter update clears a pending warning", () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../receipts.jsonl");
  const suiteId = process.env.RIA_E2E_RUN_ID = "receipts";
  appendEval({ event: "suite", suiteId, provider: "fixture", model: "chat" });
  function finish(id: string, balancePending: boolean, stopped?: string) {
    const group = groupId(id, 0, 0);
    const item = { group, scenario: id, run: 1, attemptId: attemptId(group, id, 1) };
    appendEval({ event: "planned", ...item });
    appendEval({ event: "started", ...item });
    appendEval({ event: "finished", ...item, pass: true, status: "passed" });
    new EvalReporter().onTestEnd({ id, repeatEachIndex: 0, annotations: [plan(1, id).annotation] } as TestCase,
      { retry: 0, status: stopped ? "failed" : "passed", annotations: [], attachments: [
        { name: "accounting", contentType: "application/json", body: Buffer.from(JSON.stringify({ balancePending, stopped, ledger: "private-path" })) },
      ] } as TestResult);
  }
  finish("first", true);
  assert.match(report(file), /Provider usage was still pending/);
  finish("second", false);
  assert.doesNotMatch(report(file), /Provider usage was still pending/);
  finish("third", false, "accounting-mismatch");
  const summary = report(file);
  assert.match(summary, /\| Total \| 3 \| 3 \| 3\/3 \|/);
  assert.match(summary, /Billing check stopped.*accounting-mismatch/);
  assert.match(summary, /Test outcomes .*passed 2, failed 1/);
  assert.doesNotMatch(readFileSync(file, "utf8"), /private-path/);
});

test("reports an enclosing test failure separately even in older files with no billing detail", () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../test-outcomes.jsonl");
  const suiteId = process.env.RIA_E2E_RUN_ID = "outcomes";
  appendEval({ event: "suite", suiteId, provider: "fixture", model: "chat" });
  const group = groupId("multi", 0, 0);
  for (const scenario of ["one", "two"]) {
    const item = { group, scenario, run: 1, attemptId: attemptId(group, scenario, 1) };
    appendEval({ event: "planned", ...item });
    appendEval({ event: "started", ...item });
    appendEval({ event: "finished", ...item, pass: true, status: "passed" });
  }
  assert.match(report(file), /Test outcomes .*unknown 1/);
  appendEval({ event: "test-end", group, status: "failed" });
  const summary = report(file);
  assert.match(summary, /Test outcomes .*failed 1/);
  assert.match(summary, /\| Total \| 2 \| 2 \| 2\/2 \|/);
  assert.doesNotMatch(summary, /Billing check stopped/);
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
  assert.match(summary, /Any scan.*All components visible.*\n.*\n\|(?: - \|){8}/);
  assert.match(summary, /Repeated scans.*Provider error.*\n.*\n\|(?: - \|){7}/);
});

test("report scan denominators separate direct reads, refused inputs, coincident totals and alternative evidence", () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../scan-paths.jsonl");
  appendEval({ event: "suite", suiteId: "scan-paths" });
  const measured = { calculationDeclared: true, calculationAttempts: 1, calculationUsable: true, calculationEvidence: true,
    calculationVerified: false, calculationEvidenceVisible: true };
  [
    { calculationDeclared: false, calculationAttempts: 0, directCoverage: true, allComponentsSupported: false, finalComponentsSupported: false },
    { ...measured, calculationEvidenceVisible: false },
    { ...measured, calculationVerified: true },
    { ...measured, calculationEvidence: false, calculationEvidenceVisible: undefined },
    { ...measured, calculationEvidence: false, calculationEvidenceVisible: undefined, calculationUsable: false, calculationInvalidInputs: 1 },
    { calculationDeclared: true, calculationAttempts: 0, directCoverage: false },
    { calculationVerified: true }, // Older records cannot establish what positions were compared.
  ].forEach((checks, run) => {
    const group = "scan-paths/" + run;
    const row = { scenario: "lookup", group, run, report: true, attemptId: attemptId(group, "lookup", run) };
    appendEval({ ...row, event: "started" });
    appendEval({ ...row, event: "finished", status: "passed", checks });
  });
  const summary = report(file);
  assert.match(summary, /Any scan.*All components visible.*\n.*\n\| 4\/6 \| 1\/2 \| 4\/5 \| 3\/4 \| 2\/4 \| 1\/2 \| 0\/1 \| 0\/1 \|/);
  assert.match(summary, /Invalid arguments.*Inconclusive.*\n.*\n\| 1 \(1\/7 known\) \|/);
});

test("a visible correct calculation can explain a strict passage failure without changing the outcome", () => {
  const file = process.env.RIA_EVAL_OUT = resolve(database, "../calculation-coverage.jsonl");
  appendEval({ event: "suite", suiteId: "coverage" });
  const good = { answerReported: true, answerValuesMatch: true, correctReceipt: true, noNewWork: true, delivered: true,
    readReceipt: true, calculationAttempts: 1, calculationDeclared: true, calculationEvidence: true,
    calculationEvidenceVisible: true, finalVisibilityKnown: true };
  [
    { ...good, readReceipt: false },
    { ...good, answerReported: false },
    { ...good, correctReceipt: false },
    { ...good, calculationEvidenceVisible: false },
    { ...good, calculationEvidenceVisible: undefined, finalVisibilityKnown: false },
    { ...good, calculationDeclared: false, calculationEvidence: undefined, calculationEvidenceVisible: undefined,
      allComponentsSupported: true, finalComponentsSupported: true },
    { readReceipt: true }, // The historical trace predates both diagnostics.
  ].forEach((checks, run) => {
    const group = "coverage/" + run;
    const row = { scenario: "lookup", group, run, report: true, attemptId: attemptId(group, "lookup", run) };
    appendEval({ ...row, event: "planned" });
    appendEval({ ...row, event: "started" });
    appendEval({ ...row, event: "finished", status: run === 0 || run === 2 ? "failed" : "passed", checks });
  });
  assert.match(report(file), /Passed and reported.*Missing required passages.*\n.*\n\| 3\/6 \| 2\/5 \| 1\/2 \|/);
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
