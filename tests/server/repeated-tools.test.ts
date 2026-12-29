import assert from "node:assert/strict";
import { mkdtemp, realpath, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { LanguageModelV3CallOptions, LanguageModelV3GenerateResult, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { NextRequest } from "next/server";
import { ToolRunError } from "@/lib/chat/tool-failure";
import { createModelProgress } from "@/tools/model-progress";
import { repetitionAdvice } from "../helpers/tool-progress";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel } from "../helpers/model-provider";

type Interaction = { name: string; input: unknown; output: unknown };
function trace(...calls: Interaction[]) {
  return Array.from({ length: 4 }, (_, step) => ({
    toolCalls: calls.map(({ name, input }, i) => ({ toolName: name, toolCallId: `${step}-${i}`, input })),
    toolResults: calls.map(({ output }, i) => ({ toolCallId: `${step}-${i}`, output })).reverse(),
  }));
}
const log = { name: "readTerminalLog", input: { logId: "a", stream: "stdout" }, output: { complete: true, lines: [] } };
const check = (waitSeconds?: number, status = "running", outcome?: string) => ({
  name: "checkTerminalCommand", input: { id: "a", waitSeconds, ...(outcome && { waitForOutput: { text: "ready" } }) },
  output: { status, newStdout: "", ...(outcome && { outputEvidence: { outcome } }) },
});

function search(query: string, hits: string[] = []): Interaction {
  return { name: "searchKnowledge", input: { query }, output: {
    query, results: hits, total: hits.length, diagnostics: { semantic: "ready", durationMs: query.length },
  } };
}

test("varying queries with the same evidence prompt a new strategy without exhausting tools", () => {
  const progress = createModelProgress();
  for (let i = 1; i <= 12; i++) {
    const [step] = trace(search("a".repeat(i)), { name: "webSearch", input: { query: String(i) },
      output: { query: String(i), requestId: String(i), usage: { costUsd: i }, results: [{ url: "same" }] } });
    const notes = progress.beforeStep(step);
    assert.equal(notes.length, i % 3 === 0 ? 1 : 0);
    assert.equal(progress.finalAnswerOnly, false);
    if (notes.length) assert.match(String(notes[0].content), /Change approach/);
  }
  // Timing differences alone must not bypass the exact-call rule either.
  const exact = trace(search("same"));
  exact.forEach((step, i) => { step.toolResults[0].output = { query: "same", results: [], diagnostics: { durationMs: i } }; });
  assert.equal(repetitionAdvice(exact).stop, true);
});

test("a whole batch must be inconclusive, with stable scope, diagnostics and complete receipts", () => {
  for (const other of [
    (i: number) => search(String(i), ["source " + i]),
    (i: number) => ({ ...search(String(i)), output: { results: [], diagnostics: { corpusChunks: i } } }),
    (i: number) => ({ name: "searchProjectFiles", input: { literal: String(i) }, output: { directory: String(i), status: "not-found" } }),
    (i: number) => ({ name: "searchProjectFiles", input: { literal: "heading", includeGlob: i + "/**" }, output: { status: "not-found" } }),
    (i: number) => ({ name: "searchProjectFiles", input: { cursor: String(i) }, output: { status: "not-found" } }),
    (i: number) => ({ name: "readProjectFile", input: { path: String(i) }, output: { hash: "same" } }),
    (i: number) => ({ name: "saveKnowledgeEntry", input: { key: String(i) }, output: { success: true } }),
    (i: number) => ({ name: "updatePlan", input: { items: [] }, output: { completed: i, total: 4 } }),
    (i: number) => ({ name: "extension", input: { query: String(i) }, output: { results: [] } }),
    () => check(1),
  ]) {
    const steps = [1, 2, 3].map(i => trace(search(String(i)), other(i))[0]);
    assert.deepEqual(repetitionAdvice(steps), { messages: [], stop: false });
  }
  const mixed = [1, 2, 3].map(i => trace(search(String(i)), {
    name: "searchProjectFiles", input: { literal: String(i) },
    output: { grantId: "g", directory: "docs", status: "not-found", matches: [], nextCursor: null },
  })[0]);
  assert.equal(repetitionAdvice(mixed).messages.length, 1);
  mixed[1].toolResults.pop();
  assert.equal(repetitionAdvice(mixed).messages.length, 0);
  for (const output of [{ newStdout: "." }, { newStderr: "again" }, { omittedBytes: 32 }]) {
    assert.deepEqual(repetitionAdvice(trace({ ...check(), output })), { messages: [], stop: false });
  }
});

test("alternating searches can stall together, while a loaded tool or a new page breaks the pattern", () => {
  const steps = [1, 2, 3].flatMap(i => [
    trace({ name: "readConversationHistory", input: { query: String(i) },
      output: { found: false, matches: [], moreMayExist: false } })[0],
    trace({ name: "findExtensionTools", input: { query: String(i) }, output: { loaded: [], tools: [] } })[0],
  ]);
  assert.equal(repetitionAdvice(steps.slice(0, 5)).messages.length, 0);
  assert.equal(repetitionAdvice(steps).messages.length, 1);
  steps[3].toolResults[0].output = { loaded: ["readWebPage"], tools: [{ name: "readWebPage" }] };
  assert.equal(repetitionAdvice(steps).messages.length, 0);
  const pages = [1, 2, 3].map(i => trace({ name: "checkSubagents", input: { id: "report", searchOffset: i, search: "a" },
    output: { id: "report", more: false, matches: [] } })[0]);
  assert.equal(repetitionAdvice(pages).messages.length, 0);
});

test("changing inputs to the same failed call warrants replanning, changed error evidence starts a new window", () => {
  const steps = [1, 2, 3].map(i => ({
    toolCalls: [{ toolName: "readProjectFile", input: { path: String(i) }, toolCallId: String(i) }],
    toolResults: [], content: [{ type: "tool-error", toolCallId: String(i),
      error: Object.assign(new Error("Access refused"), { code: "FORBIDDEN", details: { grant: "a" } }) }],
  }));
  assert.equal(repetitionAdvice(steps).messages.length, 1);
  steps[2].content[0].error.details.grant = "b";
  assert.equal(repetitionAdvice(steps).messages.length, 0);
});

test("matching report calculations suggest a new strategy without blocking a different query", () => {
  const output = { id: "field", status: "done", operation: "count", answer: "2",
    scope: { records: 10, qualifyingLines: 2, values: 2 }, examples: [{ line: 6, text: "item 30" }] };
  const steps = ["\\d+", "[0-9]+", "([0-9]+)"].map(extract => trace({
    name: "analyzeReport", input: { id: "field", operation: "count", extract }, output,
  })[0]);
  const { messages, stop } = repetitionAdvice(steps);
  assert.equal(messages.length, 1);
  assert.equal(stop, false);
  for (const change of [{ id: "other" }, { answer: "3" }, { examples: [{ line: 8, text: "item 30" }] },
    { scope: { ...output.scope, qualifyingLines: 1 } }, { verification: { matches: true } }]) {
    steps[2].toolResults[0].output = { ...output, ...change };
    assert.equal(repetitionAdvice(steps).messages.length, 0);
  }
});

test("report search pages advance independently of repeated reads of the same page", () => {
  const read = (searchOffset: number) => ({
    name: "checkSubagents", input: { id: "review", search: "warning", searchOffset },
    output: { status: "done", matches: [{ text: "warning" }], more: true },
  });
  const pages = [32, 81, 130, 257].map((offset, index) => trace(read(offset))[index]);
  assert.deepEqual(repetitionAdvice(pages), { stop: false, messages: [] });
  assert.equal(repetitionAdvice(trace(read(32))).stop, true);
});

const reportPage = (searchOffset: number) => ({
  name: "checkSubagents", input: { id: "survey", search: "sample", searchOffset },
  output: { id: "survey", status: "done", matches: [{ text: "sample" }], more: true, nextSearchOffset: searchOffset + 50 },
});
const calculation = {
  name: "analyzeReport", input: { id: "survey", operation: "count", where: ["sample"] },
  output: { id: "survey", status: "done", operation: "count", answer: "2",
    scope: { records: 10, qualifyingLines: 2, values: 2 }, examples: [{ line: 3, text: "sample" }] },
};
const verified = {
  ...calculation, input: { ...calculation.input, verify: "2" },
  output: { ...calculation.output, verification: { matches: true } },
};

test("the third identical successful calculation allows an evidence-based answer without changing the stop rule", () => {
  for (const call of [calculation, verified]) {
    const steps = trace(call);
    const third = repetitionAdvice(steps.slice(0, 3));
    assert.equal(third.stop, false);
    assert.match(String(third.messages[0]?.content), /repeated three times.*visible evidence covers the request, answer now.*unsupported parts/);
    const fourth = repetitionAdvice(steps);
    assert.equal(fourth.stop, true);
    assert.match(String(fourth.messages[0]?.content), /Finish now/);
  }
  const missing = { ...calculation, output: { ...calculation.output, answer: null } };
  for (const batch of [[missing], [calculation, log], [reportPage(0)]]) {
    const third = repetitionAdvice(trace(...batch).slice(0, 3));
    assert.match(String(third.messages[0]?.content), /repeated three times.*Change approach or report the blocker/);
    assert.equal(third.stop, false);
  }
});

test("reordered literal separators revisit one calculation while a different boundary is a new query", () => {
  const repeated = [" 🪁|Z", "|🪁 Z", "Z🪁| |", "🪁Z |"];
  const steps = (delimiters: string[]) => delimiters.map((splitOn, i) => trace({
    ...calculation, input: { ...calculation.input, splitOn, equals: "sample" },
  })[i]);
  const same = steps(repeated);
  assert.equal(repetitionAdvice(same).stop, true);
  assert.deepEqual(same.map(step => step.toolCalls[0].input), repeated.map(splitOn => ({ ...calculation.input, splitOn, equals: "sample" })));
  for (const changed of ["🪁|Z", " 🪁|z", " 🪁/Z"]) {
    assert.equal(repetitionAdvice(steps([...repeated.slice(0, 3), changed])).stop, false);
  }
});

test("different calculations returning the same inconclusive receipt suggest replanning without a forced stop", () => {
  const calls = ["one", "two", "three"].map(records => trace({
    ...calculation, input: { ...calculation.input, records },
    output: { id: "survey", status: "done", operation: "count", answer: null, note: "Missing record marker" },
  })[0]);
  const decision = repetitionAdvice(calls);
  assert.equal(decision.messages.length, 1);
  assert.equal(decision.stop, false);
});

test("interleaved visits to the same report evidence prompt once and preserve strict repetition limits", () => {
  const [b] = trace(reportPage(50)), [c] = trace(reportPage(100));
  for (const call of [reportPage(0), calculation,
    { ...reportPage(0), output: { ...reportPage(0).output, error: "operation-denied", notRunCount: 1 } },
    { name: "checkSubagents", input: { id: "survey" }, output: { status: "done", id: "survey", report: "sample" } },
    { name: "checkSubagents", input: { id: "survey", offset: 10 }, output: { status: "done", id: "survey", fragment: "sample" } }]) {
    const [a] = trace(call);
    const progress = createModelProgress();
    for (const step of [a, b, a, c]) assert.deepEqual(progress.beforeStep(step), []);
    assert.match(String(progress.beforeStep(a)[0]?.content), /same report calls/);
    assert.equal(progress.finalAnswerOnly, false);
    for (const step of [b, a]) assert.deepEqual(progress.beforeStep(step), []);
    assert.deepEqual(progress.beforeStep(a), []);
    assert.match(String(progress.beforeStep(a)[0]?.content), /three times/);
    assert.match(String(progress.beforeStep(a)[0]?.content), /Finish now/);
    assert.equal(progress.finalAnswerOnly, true);
  }
});

test("only an identical verified calculation gets an early reminder, bounded by the turn and window", () => {
  const [a] = trace(verified);
  const pages = Array.from({ length: 15 }, (_, i) => trace(reportPage(i * 50))[0]);
  const progress = createModelProgress();
  assert.deepEqual(progress.beforeStep(a), []);
  assert.deepEqual(progress.beforeStep(pages[0]), []);
  assert.match(String(progress.beforeStep(a)[0]?.content), /same report calls/);
  assert.equal(progress.finalAnswerOnly, false);
  assert.equal(repetitionAdvice([a, ...pages.slice(1), a]).messages.length, 1);
  assert.equal(repetitionAdvice([a, ...pages, a]).messages.length, 0);
  assert.equal(repetitionAdvice([a, a]).messages.length, 0);
  progress.beforeStep(pages[0]);
  progress.beforeStep(a);
  progress.beforeStep();
  progress.beforeStep(pages[0]);
  assert.deepEqual(progress.beforeStep(a), []);
  for (const change of [
    { input: { ...verified.input, exclude: ["closed"] } },
    { input: { ...verified.input, where: ["open"] } },
    { input: { ...verified.input, verify: "3" } },
    { output: { ...verified.output, examples: [{ line: 4, text: "sample" }] } },
    { output: { ...verified.output, verification: { matches: false } } },
  ]) assert.deepEqual(repetitionAdvice([a, pages[0], trace({ ...verified, ...change })[0]]), { messages: [], stop: false });
});

test("new pages, terms, reports and incomplete or mixed batches do not count as exact report revisits", () => {
  const first = reportPage(0);
  const [a] = trace(first), [b] = trace(reportPage(50)), [c] = trace(reportPage(100));
  for (const change of [
    { input: { ...first.input, search: "other" } },
    { input: { ...first.input, searchOffset: 150 } },
    { input: { ...first.input, id: "second" }, output: { ...first.output, id: "second" } },
    { output: { ...first.output, matches: [{ text: "changed" }] } },
  ]) assert.deepEqual(repetitionAdvice([a, b, a, c, trace({ ...first, ...change })[0]]), { messages: [], stop: false });
  for (const [step] of [
    trace(verified, log), trace({ ...calculation, output: { ...calculation.output, answer: null } }),
    ...[{ status: "running" }, { status: "failed" }, { error: "partial" }, { matches: [] },
      { error: "operation-denied", notRunCount: 0 }, { error: "persistence-error", notRunCount: 1 }].map(change =>
      trace({ ...first, output: { ...first.output, ...change } })),
  ]) assert.deepEqual(repetitionAdvice([step, b, step, c, step]), { messages: [], stop: false });
});

test("command retries compare the operation and outcome independently of per-attempt approval metadata", () => {
  const retries = (change: Record<string, unknown> = {}, target: Record<string, unknown> = {}) =>
    [1, 2, 3, 4].map(attempt => trace({ name: "runTerminalCommand", input: {
      command: "echo review", grantId: "folder", ...(attempt === 4 && change),
      binding: { sessionId: String(attempt), cwd: "/project", revision: "1", instructionsVersion: "v1", ...(attempt === 4 && target) },
      autoReview: { decision: "ask", reason: `Review ${attempt}` },
    }, output: { notRun: true } })[0]);
  assert.equal(repetitionAdvice(retries()).stop, true);
  for (const input of [{ command: "echo other" }, { grantId: "different" }, { interactive: true }]) {
    assert.equal(repetitionAdvice(retries(input)).stop, false);
  }
  for (const target of [{ cwd: "/other" }, { revision: "2" }, { instructionsVersion: "v2" }]) {
    assert.equal(repetitionAdvice(retries({}, target)).stop, false);
  }
  const completed = retries();
  completed[3].toolResults[0].output = { status: "completed", exitCode: 0 };
  assert.equal(repetitionAdvice(completed).stop, false);
});

function failure(attempt: number, change: { input?: object; binding?: object; output?: object } = {}): Interaction {
  const binding = { grantId: "folder", sessionId: "session-" + attempt, revision: "1", cwd: "/root", ...change.binding };
  return { name: "runTerminalCommand", input: {
    command: "build", grantId: binding.grantId, binding, autoReview: { reason: "Allowed " + attempt }, ...change.input,
  }, output: {
    id: binding.sessionId, grantId: binding.grantId, cwd: binding.cwd, shell: "sh", status: "failed", exitCode: 7,
    startedAt: "start-" + attempt, finishedAt: "end-" + attempt, stdout: "out", stderr: "err", truncated: false,
    fileChanges: { complete: true, files: [] },
    log: { id: "log-" + attempt, expiresAt: "expires-" + attempt, complete: true, stdoutBytes: 3, stderrBytes: 3 },
    ...change.output,
  } };
}

test("foreground failures compare full inputs and both streams across one to four steps without editing receipts", () => {
  const aliases = [undefined, ".", "./", ".\\"].map((cwd, i) => trace(failure(i, { input: cwd ? { cwd } : {} }))[0]);
  assert.equal(repetitionAdvice(aliases).stop, true);
  assert.equal(repetitionAdvice([...aliases.slice(0, 3), trace(failure(4, { input: { cwd: "./src" } }))[0]]).stop, false);
  for (let period = 1; period <= 4; period++) {
    const cycle = Array.from({ length: period * 4 }, (_, i) => trace(failure(i, { input: { command: "build-" + (i % period) } }), log)[0]);
    const original = structuredClone(cycle);
    const warning = repetitionAdvice(cycle.slice(0, period * 3));
    assert.match(String(warning.messages[0]?.content), /three times/);
    assert.equal(warning.stop, false);
    assert.equal(repetitionAdvice(cycle.slice(0, -1)).stop, false);
    assert.equal(repetitionAdvice(cycle).stop, true);
    assert.deepEqual(cycle, original);
  }
  const prior = [1, 2, 3].map(i => trace(failure(i))[0]);
  for (const change of [
    { input: { command: "build tests" } }, { input: { timeoutSeconds: 10 } }, { binding: { revision: "2" } },
    { binding: { cwd: "/other" } }, { binding: { grantId: "other" } }, { binding: { directoryIdentity: "v2" } },
    { output: { status: "completed", exitCode: 0 } }, { output: { exitCode: 1 } }, { output: { stdout: "out!" } },
    { output: { stderr: "earlier\nnew\nlater" } }, { output: { shell: "different" } },
  ]) assert.equal(repetitionAdvice([...prior, trace(failure(4, change))[0]]).stop, false);
});

test("equivalent foreground options count toward the same failure limit without changing approval inputs", () => {
  const variants = [{}, { interactive: false }, { runInBackground: false }, { interactive: false, runInBackground: false }];
  const steps = variants.map((input, i) => trace(failure(i, { input }))[0]);
  const original = structuredClone(steps);
  assert.match(String(repetitionAdvice(steps.slice(0, 3)).messages[0]?.content), /three times/);
  assert.equal(repetitionAdvice(steps).stop, true);
  assert.deepEqual(steps, original);
});

test("changed commands and uncertain side effects prompt verification while keeping tools available", () => {
  for (const change of [
    (i: number) => ({ input: { command: "build " + i } }),
    ...[{ truncated: true }, { modelOutputOmitted: true }, { log: { complete: false } }, { fileChanges: undefined },
      { fileChanges: { complete: false, files: [] } }, { fileChanges: { complete: true, files: [{ path: "out" }] } },
    ].map(output => () => ({ output })),
  ]) {
    const cycle = [1, 2, 3, 4].map(i => trace(failure(i, change(i)))[0]);
    const warning = repetitionAdvice(cycle.slice(0, 3));
    assert.match(String(warning.messages[0]?.content), /log.*effects/);
    assert.equal(repetitionAdvice(cycle).stop, false);
  }
  const middle = [1, 2, 3, 4].map(i => trace(failure(i, { output: { stderr: "a".repeat(20000) + i + "z".repeat(20000) } }))[0]);
  assert.deepEqual(repetitionAdvice(middle), { messages: [], stop: false });
  for (const output of [{ background: true }, { status: "running" }, { finishedAt: null }, { status: "stopped" }]) {
    assert.deepEqual(repetitionAdvice([1, 2, 3].map(i => trace(failure(i, { output }))[0])), { messages: [], stop: false });
  }
});

test("a terminal exception can follow side effects, while invalid inputs never start a process", () => {
  const errors = (invalid = false) => [1, 2, 3, 4].map(attempt => {
    const toolCallId = "call-" + attempt;
    const input = invalid ? { command: "" } : failure(attempt).input;
    const error = invalid ? new Error("Invalid command") : new ToolRunError(new Error("Pipe closed"));
    return { toolCalls: [{ toolName: "runTerminalCommand", input, toolCallId, invalid }],
      toolResults: [], content: [{ type: "tool-error", toolCallId, error }] };
  });
  const uncertain = errors();
  assert.equal(repetitionAdvice(uncertain).stop, false);
  assert.match(String(repetitionAdvice(uncertain.slice(0, 3)).messages[0]?.content), /log.*effects/);
  assert.equal(repetitionAdvice(errors(true)).stop, true);
});

test("only an outstanding bounded terminal wait interrupts a repeated check, even with parallel log reads", () => {
  for (const waiting of [check(5), check(5, "running", "wait-expired")]) {
    assert.deepEqual(repetitionAdvice(trace(waiting, log)), { stop: false, messages: [] });
  }
  for (const poll of [check(), check(0), check(0, "running", "pending"), check(5, "running", "matched"),
    check(5, "running", "unavailable"), check(5, "completed"), check(5, "failed", "exited"), log]) {
    const steps = trace(log, poll);
    assert.equal(repetitionAdvice(steps.slice(0, 2)).messages.length, 0);
    assert.equal(repetitionAdvice(steps.slice(0, 3)).messages.length, 1);
    assert.equal(repetitionAdvice(steps).stop, true);
    steps[3].toolResults[0].output = { newStdout: "ready" };
    assert.equal(repetitionAdvice(steps).messages.length, 0);
  }
});

test("a bounded wait can still be pending while a process exit is waiting for its file snapshot", () => {
  for (const status of ["completed", "failed", "timed-out", "stopped"]) {
    const settling = (seconds: number, outcome?: string) => {
      const call = check(seconds, status, outcome);
      return { ...call, output: { ...call.output, finishedAt: null } };
    };
    for (const waiting of [settling(1), settling(1, "wait-expired")]) {
      assert.deepEqual(repetitionAdvice(trace(waiting)), { stop: false, messages: [] });
    }
    for (const immediate of [settling(0), settling(1, "matched"), settling(1, "unavailable"), check(1, status)]) {
      assert.equal(repetitionAdvice(trace(immediate)).stop, true);
    }
  }
});

test("a user response breaks a cycle while repeated unavailable tools and lookalike names do not", () => {
  const question = { name: "askUser", input: { questions: [{ question: "Continue?" }] } };
  assert.equal(repetitionAdvice(trace({ ...question, output: { answers: [{ selected: ["Continue"] }] } })).messages.length, 0);
  for (const name of [question.name, "waitForStatus", "readTerminalReport"]) {
    assert.equal(repetitionAdvice(trace({ ...question, name, output: { skipped: "unavailable" } })).stop, true);
  }
});

test("a shorter repeated suffix cannot hide four complete cycles", () => {
  const steps = Array.from({ length: 16 }, (_, i) => trace(search(i % 4 ? "details" : "status"))[0]);
  assert.equal(repetitionAdvice(steps.slice(0, 15)).stop, false);
  assert.equal(repetitionAdvice(steps).stop, true);
});

test("changing search terms on an unfinished report is still polling the same snapshot", () => {
  const steps = ["name", "address", "location"].map((search, seconds) => trace({
    name: "checkSubagents", input: { id: "a", search }, output: { id: "a", status: "running", seconds, toolCalls: 1 },
  })[0]);
  assert.equal(repetitionAdvice(steps).messages.length, 1);
  assert.equal(repetitionAdvice(steps).stop, false);
  steps[2].toolResults[0].output = { id: "a", status: "running", seconds: 2, toolCalls: 2 };
  assert.equal(repetitionAdvice(steps).messages.length, 0);
});

test("sub-agent polling tracks work and ignores elapsed seconds in both views", () => {
  for (const list of [true, false]) {
    const steps = trace({ name: "checkSubagents", input: list ? {} : { id: "a" }, output: null });
    const views = steps.map((step, seconds) => {
      const view = { id: "a", status: "running", currentStep: "readProjectFile", seconds, toolCalls: 1 };
      step.toolResults[0].output = list ? { subagents: [view] } : view;
      return view;
    });
    assert.equal(repetitionAdvice(steps).stop, true);
    assert.equal(views[3].seconds, 3);
    views[3].currentStep = "editProjectFile";
    assert.equal(repetitionAdvice(steps).messages.length, 0);
    views[3].currentStep = "readProjectFile";
    views[3].toolCalls++;
    assert.equal(repetitionAdvice(steps).messages.length, 0);
  }
});

test("repeated failures compare the error, ignore its stack and require a completed result for every call", () => {
  const steps = trace(check(5)).map(({ toolCalls }, i) => ({
    toolCalls, toolResults: [],
    content: [{ type: "tool-error", toolCallId: toolCalls[0].toolCallId,
      error: Object.assign(new Error("Command not found"), { code: "NOT_FOUND", stack: `stack-${i}` }) }],
  }));
  assert.equal(repetitionAdvice(steps).stop, true);
  const failure = steps[3].content[0].error;
  failure.code = "FORBIDDEN";
  assert.equal(repetitionAdvice(steps).messages.length, 0);
  failure.code = "NOT_FOUND";
  failure.message = "Log not found";
  assert.equal(repetitionAdvice(steps).messages.length, 0);
  for (const step of steps) step.content = [];
  assert.equal(repetitionAdvice(steps).messages.length, 0);
});

test("chat can wait for a silent command and both agents stop repeated log reads alongside failed checks", async t => {
  t.mock.method(console, "info", () => {});
  const cleanup = createTestDatabase();
  process.env.RIA_TEST_PROVIDER = "1";
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  const { db } = await import("@/db");
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const { bindTerminalApproval, runTerminalCommand, stopTerminalCommand } = await import("@/lib/terminal/runtime");
  const { POST } = await import("@/app/api/chat/route");
  const { runTaskAgent } = await import("@/lib/agents/task");
  const { compactionsSettled } = await import("@/lib/chat/compaction");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-wait-")));
  const grant = await createGrant({ path: root });
  await seedTestModelPreferences(db);
  const { id: chatId } = await db.chat.create({ data: { title: "Check command", workspaceGrantId: grant.id } });
  const command = process.platform === "win32" ? "[Console]::ReadLine()" : "IFS= read -r line";
  const bound = await bindTerminalApproval({ grantId: grant.id, command, interactive: true, timeoutSeconds: 60 });
  const { id } = await runTerminalCommand(bound, undefined, null, { chatId });
  t.after(async () => {
    await compactionsSettled();
    await stopTerminalCommand(id, chatId);
    await revokeGrant(grant.id);
    await db.$disconnect();
    await rmdir(root);
    cleanup();
  });
  const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
  const finishReason = { unified: "tool-calls" as const, raw: undefined };
  const read = { toolName: "readTerminalLog", input: JSON.stringify({ logId: id, stream: "stdout" }) };
  const wait = { toolName: "checkTerminalCommand", input: JSON.stringify({ id, waitSeconds: 1 }) };
  const missing = { toolName: "checkTerminalCommand", input: JSON.stringify({ id: crypto.randomUUID(), waitSeconds: 1 }) };
  const main: LanguageModelV3CallOptions[] = [], sub: LanguageModelV3CallOptions[] = [];
  // Both providers deliberately ignore the request to finish without tools.
  t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => {
    const n = main.push(options);
    assert.ok(n <= 9);
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "tool-call", toolCallId: `main-${n}`, ...(n <= 4 ? wait : read) });
      if (n > 4) controller.enqueue({ type: "tool-call", toolCallId: `missing-${n}`, ...missing });
      controller.enqueue({ type: "finish", finishReason, usage });
      controller.close();
    } }) };
  });
  t.mock.method(languageModel, "doGenerate", async (options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> => {
    const n = sub.push(options);
    assert.ok(n <= 5);
    return { content: [{ type: "tool-call", toolCallId: `sub-${n}`, ...read },
      { type: "tool-call", toolCallId: `missing-${n}`, ...missing }], warnings: [], finishReason, usage };
  });
  const task = "Check the current command output.";
  const response = await POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
    body: JSON.stringify({ chatId, messages: [{ id: "wait", role: "user", parts: [{ type: "text", text: task }] }] }) }));
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(main.length, 9);
  assert.doesNotMatch(JSON.stringify(main[3].prompt), /Change approach/);
  const checks = main[4].prompt.flatMap(message => message.role === "tool" ? message.content : [])
    .filter(part => part.type === "tool-result" && part.toolName === wait.toolName);
  assert.equal(checks.length, 4);
  for (const part of checks) {
    assert.ok(part.type === "tool-result" && part.output.type === "json");
    assert.equal((part.output.value as { status: string }).status, "running");
  }
  assert.equal(await db.agentStep.count({ where: { toolName: "readTerminalLog" } }), 4);
  assert.equal(await db.agentStep.count({ where: { toolName: missing.toolName, state: "failed", errorCode: "NOT_FOUND" } }), 4);
  const executed: string[] = [];
  await runTaskAgent({ task, chatId, modelRef: CHAT_MODEL_REF, parentToolCallId: "parent", userText: [task],
    access: "inherit", toolIds: ["runTerminalCommand"], onStep: id => executed.push(id) });
  assert.equal(sub.length, 5);
  assert.equal(executed.filter(id => id === read.toolName).length, 4);
  assert.equal(executed.filter(id => id === missing.toolName).length, 4);
  for (const calls of [main, sub]) {
    const errors = calls.at(-1)?.prompt.flatMap(message => message.role === "tool" ? message.content : [])
      .filter(part => part.type === "tool-result" && part.toolName === missing.toolName && part.output.type === "error-text");
    assert.equal(errors?.length, 4);
    assert.match(JSON.stringify(calls.at(-2)?.prompt), /Change approach/);
    assert.match(JSON.stringify(calls.at(-1)?.prompt), /Finish now/);
    assert.equal(calls.at(-1)?.tools?.length ?? 0, 0);
  }
});
