import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { createTestDatabase } from "../helpers/database";
import { languageModel, resetProviderState } from "../helpers/model-provider";
import { seedTestModelPreferences } from "../helpers/model-library";
import { deliveryEvidence, toolStepState } from "@/lib/chat/finish-reason";
import type { UIMessage } from "ai";
import type { PersistedAssistantToolItem } from "@/lib/ai/ui-message";
import { reportDeliveryOperations } from "@/lib/chat/report-scan-recovery";
import { operationKey } from "@/lib/chat/tool-outcome";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { createTask } = await import("@/lib/scheduler/jobs");
const { startTaskNow } = await import("@/lib/scheduler/runner");
const { onTurnEvent } = await import("@/lib/chat/live-turns");
const { decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");

beforeEach(async (t: TestContext) => {
  for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
  process.env.APP_RUNTIME = "test";
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  resetProviderState();
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

test("a corrected operation resolves only its own gap and a process exit cannot verify an artifact", () => {
  const cmd = (command: string, output: unknown) => ({ toolName: "runTerminalCommand", state: "output-available", input: { command }, output });
  const error = cmd("test", { status: "failed", exitCode: 1 });
  const ok = { status: "completed", exitCode: 0 };
  assert.equal(deliveryEvidence([error, cmd("lint", ok)]).delivery, "unverified");
  assert.equal(deliveryEvidence([error, cmd("test", ok)]).delivery, "reported");
  const bound = (sessionId: string, revision: string) => ({ command: "test", binding: { sessionId, revision, cwd: "project" }, autoReview: { id: sessionId } });
  const retry = { ...cmd("test", ok), input: bound("new", "v1") };
  assert.equal(deliveryEvidence([{ ...error, input: bound("old", "v1") }, retry]).delivery, "reported");
  const reordered = { binding: { cwd: "project", revision: "v1", sessionId: "another" }, command: "test" };
  assert.equal(deliveryEvidence([{ ...error, input: bound("old", "v1") }, { ...retry, input: reordered }]).delivery, "reported");
  assert.equal(deliveryEvidence([{ ...error, input: bound("old", "v0") }, retry]).delivery, "unverified");
  for (const toolName of ["editProjectFiles", "organizeProjectFile", "organizeExternalProjectFile"]) {
    assert.equal(toolStepState(toolName, { status: "partial" }), "failed");
    assert.equal(toolStepState(toolName, { status: "cancelled" }), "cancelled");
    assert.equal(deliveryEvidence([{ toolName, state: "output-available", output: { status: "partial" } }]).delivery, "unverified");
  }
  const produced = cmd("generate", { ...ok, fileChanges: { files: [{ path: "a.txt" }], complete: true } });
  assert.equal(deliveryEvidence([produced]).delivery, "unverified");
  const read = (path: string) => ({ toolName: "readProjectFile", state: "output-available", output: { path, status: "ok", lines: [{ line: 1, text: "report" }] } });
  for (const status of ["empty", "out-of-range", "ok"]) {
    const blank = { ...read("a.txt"), output: { path: "a.txt", status, lines: [] } };
    assert.equal(deliveryEvidence([produced, blank]).delivery, "unverified");
  }
  assert.equal(deliveryEvidence([produced, { ...read("a.txt"), input: { grantId: "other" } }]).delivery, "unverified");
  assert.equal(deliveryEvidence([produced, read("b.txt")]).delivery, "unverified");
  assert.equal(deliveryEvidence([produced, read("a.txt")]).delivery, "reported");
  assert.equal(deliveryEvidence([{ ...error, state: "output-denied" }, cmd("test", ok)]).delivery, "blocked");
  assert.equal(toolStepState("runTerminalCommand", { status: "stopped" }), "cancelled");
  assert.equal(toolStepState("runTerminalCommand", { status: "timed-out" }), "failed");
  assert.equal(toolStepState("checkTerminalCommand", { status: "failed" }), "done");
  const child = { toolName: "runSubagent", state: "output-available", output: { id: "child", status: "running" } };
  assert.equal(deliveryEvidence([child], false, ["other"]).reason, "awaiting-subagents");
  assert.equal(deliveryEvidence([child], false, ["child"]).delivery, "reported");
  assert.equal(deliveryEvidence([child], true, ["child"]).delivery, "unverified");
});

test("delivery follows tool receipts without treating a page cursor or extension data as a failure", () => {
  const call = (toolName: string, output: unknown) => ({ toolName, output, state: "output-available" });
  for (const op of [
    call("readProjectDiff", { status: "git-read-incomplete" }),
    call("searchProjectFiles", { status: "incomplete" }),
    call("readTerminalLog", { complete: false }),
    call("readProjectFile", { status: "out-of-range", lines: [] }),
  ]) assert.equal(deliveryEvidence([op]).delivery, "unverified");
  assert.equal(deliveryEvidence([
    call("searchProjectFiles", { status: "ok", nextOffset: 3 }),
    call("extension", { extension: "test", tool: "query", result: { status: "failed" } }),
  ]).delivery, "reported");
  assert.equal(toolStepState("readProjectDiff", { status: "git-unavailable" }), "failed");
  for (const status of ["scheduled", "skipped"]) {
    assert.equal(deliveryEvidence([call("extractMemory", { status }), call("updatePlan", { completed: 1, total: 1 })]).delivery, "unverified");
  }
  assert.equal(toolStepState("extractMemory", { status: "skipped" }), "skipped");
  const running = call("runTerminalCommand", { id: "build", status: "running" });
  const stale = call("checkTerminalCommand", running.output);
  const done = call("checkTerminalCommand", { id: "build", status: "completed" });
  const stopped = call("stopTerminalCommand", { id: "build", status: "stopped" });
  assert.equal(deliveryEvidence([running, done, stale]).delivery, "reported");
  assert.equal(deliveryEvidence([running, stopped, call("checkTerminalCommand", stopped.output)]).delivery, "reported");
  assert.equal(deliveryEvidence([running, done, call("checkTerminalCommand", { id: "other", status: "running" })]).delivery, "unverified");
});

test("command changes require inspection once per execution, including stopped and retried commands", () => {
  const call = (toolName: string, output: object) => ({ toolName, state: "output-available", output });
  const result = { id: "build", status: "completed", grantId: "project", finishedAt: "2030-02-01T00:00:00Z",
    fileChanges: { complete: true, files: [{ path: "report.txt" }] } };
  const checked = call("checkTerminalCommand", result);
  const read = call("readProjectFile", { path: "report.txt", grantId: "project", status: "ok", lines: [{ text: "report" }] });
  const stopping = call("stopTerminalCommand", { ...result, status: "stopped" });
  assert.equal(deliveryEvidence([stopping]).delivery, "unverified");
  assert.equal(deliveryEvidence([stopping, read]).delivery, "reported");
  assert.equal(deliveryEvidence([checked, read, checked]).delivery, "reported");
  assert.equal(deliveryEvidence([checked, read, call("checkTerminalCommand", { ...result, id: "rebuild" })]).delivery, "unverified");
  const failed = call("runTerminalCommand", { ...result, status: "failed", exitCode: 1 });
  const retried = call("runTerminalCommand", { id: "retry", status: "completed", exitCode: 0 });
  assert.equal(deliveryEvidence([failed, retried]).delivery, "unverified");
  assert.equal(deliveryEvidence([failed, retried, read]).delivery, "reported");
  // A process can exit while its final file snapshot is still being captured.
  const settling = call("checkTerminalCommand", { id: "build", status: "completed", exitCode: 0, finishedAt: null });
  assert.equal(deliveryEvidence([settling]).delivery, "unverified");
  assert.equal(deliveryEvidence([settling, checked, read, settling]).delivery, "reported");
});

test("checking a failed process keeps the gap with its launch through a verified retry", () => {
  const run = (id: string, status: string, revision = "same") => ({
    toolName: "runTerminalCommand", input: { command: "build", binding: { sessionId: id, revision, cwd: "work" } },
    state: "output-available", output: { id, status },
  });
  const check = (id: string, status: string) => ({
    toolName: "checkTerminalCommand", input: { id }, state: "output-available", output: { id, status },
  });
  const observed = check("a", "failed");
  const retry = [run("b", "running"), check("b", "completed")];
  for (const initial of ["running", "failed"]) {
    const failed = [run("a", initial), observed];
    assert.equal(deliveryEvidence(failed).delivery, "unverified");
    assert.equal(deliveryEvidence([...failed, ...retry, observed]).delivery, "reported");
    assert.equal(deliveryEvidence([...failed, run("b", "completed", "changed")]).delivery, "unverified");
    assert.equal(deliveryEvidence([...failed, ...retry, { ...observed, state: "output-error", output: {} }]).delivery, "unverified");
  }
  assert.equal(deliveryEvidence([observed, ...retry]).delivery, "unverified");
  assert.equal(deliveryEvidence([observed, observed]).delivery, "unverified");
});

test("observing an older launch or a missing exit does not prove recovery of another process", () => {
  const first = { toolName: "runTerminalCommand", state: "output-available", output: { id: "one", status: "running" } };
  const failed = { ...first, output: { id: "two", status: "failed", exitCode: 1 } };
  const done = { toolName: "checkTerminalCommand", state: "output-available", output: { id: "one", status: "completed", exitCode: 0 } };
  assert.equal(deliveryEvidence([first, failed, done]).delivery, "unverified");
  assert.equal(deliveryEvidence([first, { ...done, output: { id: "one" } }]).delivery, "unverified");
  assert.equal(deliveryEvidence([first, { ...done, output: { ...done.output, exitCode: 7 } }]).delivery, "unverified");
});

test("a successful retry can use an equivalent working directory but must keep the same binding", () => {
  const run = (id: string, status: string, cwd?: string, identity = "root") => ({
    toolName: "runTerminalCommand", state: "output-available", output: { id, status },
    input: { command: "build", ...(cwd ? { cwd } : {}), binding: { sessionId: id, cwd: "/work", directoryIdentity: identity } },
  });
  const failed = run("one", "failed", ".\\");
  for (const cwd of [undefined, ".", "././"]) {
    assert.equal(deliveryEvidence([failed, run("two", "completed", cwd)]).delivery, "reported");
  }
  assert.equal(deliveryEvidence([failed, run("two", "completed", "./", "new")]).delivery, "unverified");
  assert.equal(deliveryEvidence([failed, run("two", "completed", "work/../")]).delivery, "unverified");
});

test("a successful retry resolves the same effective terminal mode even with explicit defaults", () => {
  const run = (id: string, status: string, options: { interactive?: boolean; runInBackground?: boolean }) => ({
    toolName: "runTerminalCommand", state: "output-available", output: { id, status },
    input: { command: "build", ...options, binding: { sessionId: id, cwd: "/work", revision: "v1",
      ...(options.interactive ? { interactive: true } : {}) } },
  });
  const retry = (first: Parameters<typeof run>[2], second: Parameters<typeof run>[2]) =>
    deliveryEvidence([run("a", "failed", first), run("b", "completed", second)]).delivery;
  assert.equal(retry({}, { runInBackground: false, interactive: false }), "reported");
  assert.equal(retry({ runInBackground: true, interactive: false }, { runInBackground: true }), "reported");
  assert.equal(retry({ interactive: true, runInBackground: false }, { interactive: true, runInBackground: true }), "reported");
  assert.equal(retry({}, { runInBackground: true }), "unverified");
  assert.equal(retry({ runInBackground: true }, { interactive: true }), "unverified");
});

for (const toolName of ["checkTerminalCommand", "stopTerminalCommand"]) {
  test(`a stopped retry observed by ${toolName} cannot resolve an earlier failed command`, () => {
    const launch = (id: string, revision = "v1") => ({
      toolName: "runTerminalCommand", state: "output-available",
      input: { command: "build", runInBackground: true, binding: { sessionId: id, revision, cwd: "work" } },
      output: { id, status: "running", finishedAt: null },
    });
    const observe = (id: string, status: string) => ({
      toolName, input: { id }, state: "output-available", output: { id, status },
    });
    const stopped = [launch("b"), observe("b", "stopped")];
    assert.equal(deliveryEvidence(stopped).delivery, "reported");
    const failed = [launch("a"), { ...observe("a", "failed"), toolName: "checkTerminalCommand" }];
    const attempts = [...failed, ...stopped];
    assert.equal(deliveryEvidence(attempts).delivery, "unverified");
    assert.equal(deliveryEvidence([...attempts, launch("c", "v2"), observe("c", "completed")]).delivery, "unverified");
    assert.equal(deliveryEvidence([...attempts, launch("c"), observe("c", "completed")]).delivery, "reported");
  });
}

test("rechecking an earlier turn's process resolves a query error without masking a failed exit", () => {
  const check = (status: string) => ({
    toolName: "checkTerminalCommand", input: { id: "earlier" }, state: "output-available", output: { id: "earlier", status },
  });
  for (const status of ["completed", "failed"]) {
    const query = check(status);
    const failedCheck = { ...query, state: "output-error", output: {} };
    assert.equal(deliveryEvidence([query, failedCheck]).delivery, "unverified");
    assert.equal(deliveryEvidence([query, failedCheck, query]).delivery, status === "completed" ? "reported" : "unverified");
  }
});

test("document and image reads verify terminal files within their workspace across path spellings", () => {
  const generated = {
    toolName: "stopTerminalCommand", state: "output-available",
    output: { id: "one", grantId: "project", status: "stopped", cwd: "D:\\work\\sub", workspaceRoot: "D:\\work",
      fileChanges: { complete: true, files: [{ path: "dir/report.pdf" }] } },
  };
  for (const receipt of [{ kind: "local-file-document", excerpts: [{ text: "report" }] }, { kind: "local-file-image", imageId: "local-1" }]) {
    const read = (path: string, absolute = "D:\\work\\dir\\report.pdf", grantId = "project") => ({
      toolName: "readProjectFile", state: "output-available", input: { path, grantId }, output: { ...receipt, grantId, path: absolute },
    });
    for (const spelling of ["dir/report.pdf", "dir\\report.pdf", "D:/work/dir/report.pdf"]) {
      assert.equal(deliveryEvidence([generated, read(spelling)]).delivery, "reported");
    }
    assert.equal(deliveryEvidence([generated, read("dir/report.pdf", "D:\\elsewhere\\dir\\report.pdf")]).delivery, "unverified");
    assert.equal(deliveryEvidence([generated, read("dir/report.pdf", undefined, "other")]).delivery, "unverified");
  }
});

function scanTranscript(operations: Omit<PersistedAssistantToolItem, "toolCallId">[], parallel = false) {
  const calls = operations.map(item => ({ ...item, toolCallId: "reused" }));
  const parts: UIMessage["parts"] = [];
  for (const call of calls) {
    if (!parallel) parts.push({ type: "step-start" });
    parts.push({ type: "tool-analyzeReport", state: "input-available", toolCallId: call.toolCallId, input: call.input });
  }
  return { calls, parts };
}

function scanDelivery(operations: Omit<PersistedAssistantToolItem, "toolCallId">[], unverified = false,
  mode: "serial" | "parallel" | "missing" | "revised" = "serial") {
  const { calls, parts } = scanTranscript(operations, mode === "parallel");
  const evidence = reportDeliveryOperations(calls, mode === "missing" ? [] : parts, mode === "revised"
    ? [{ id: "update", text: "check another field", state: "applied", toolCount: 1, started: [] }] : []);
  return deliveryEvidence(evidence, unverified);
}

test("an unchanged report retry needs a complete answer in the same request and preserves the original receipts", async () => {
  const { analyzeReport } = await import("@/lib/agents/report-analysis");
  const toolName = "analyzeReport", id = "ledger";
  const input = { id, operation: "select" as const, where: ["posted"], verify: "wrong guess" };
  const failed = { toolName, state: "output-error", input: { ...input, exactReply: true }, errorText: "unavailable" };
  const scan = async (text: string) => ({ toolName, state: "output-available", input,
    output: { id, status: "done", notRunCount: 0, ...await analyzeReport(text, input) } });
  const ok = await scan("Posted A\nRefund B");
  assert.equal(ok.output.verification?.matches, false);
  assert.equal(scanDelivery([failed, ok]).delivery, "reported");
  assert.equal(scanDelivery([{ ...failed, input: { ...input, where: ["POSTED"] } }, ok]).delivery, "reported");
  for (const patch of [{ where: ["refund"] }, { id: "other" }, { verify: "another guess" }]) {
    assert.equal(scanDelivery([{ ...failed, input: { ...input, ...patch } }, ok]).delivery, "unverified");
  }
  assert.equal(scanDelivery([failed, failed, ok]).delivery, "reported");
  for (const mode of ["revised", "missing", "parallel"] as const) {
    assert.equal(scanDelivery([failed, ok], false, mode).delivery, "unverified");
  }
  const ambiguous = await scan("Posted A\nPosted B");
  assert.equal(ambiguous.output.answer, null);
  assert.equal(scanDelivery([failed, ambiguous]).delivery, "unverified");
  assert.equal(scanDelivery([failed, { ...ambiguous, output: { ...ambiguous.output, answer: "Posted A" } }]).delivery, "unverified");
  assert.equal(scanDelivery([failed, { ...ok, dynamic: true }]).delivery, "unverified");
  assert.equal(operationKey(toolName, failed.input), operationKey(toolName, input));
  const malformed = { ...input, exactReply: "yes" };
  assert.notEqual(operationKey(toolName, malformed), operationKey(toolName, input));
  assert.equal(scanDelivery([{ ...failed, input: malformed }, ok]).delivery, "unverified");

  const { calls, parts } = scanTranscript([failed, ok]);
  const original = structuredClone(calls);
  const update = { id: "update", text: "new scope", started: [], state: "applied" as const };
  assert.deepEqual(reportDeliveryOperations(calls, parts, [{ ...update, toolCount: 0 }]), [original[1]]);
  for (const toolCount of [undefined, 1, 3]) {
    assert.deepEqual(reportDeliveryOperations(calls, parts, [{ ...update, toolCount }]), original);
  }
  assert.deepEqual(reportDeliveryOperations(calls, parts.slice(2)), original);
  assert.deepEqual(calls, original);
});

test("a rejected report expression needs a later completed scan on the same source and filters", () => {
  const input = { id: "ledger", operation: "sum", after: "start", where: ["posted", "bus"], extract: "(?<= )\\d+" };
  const error = { toolName: "analyzeReport", state: "output-error", input,
    errorText: JSON.stringify({ error: { code: "VALIDATION_ERROR", details: { reason: "invalid-report-extract" } } }) };
  const fixed = { ...input, retryExtract: true, verify: "0", where: ["BUS", "posted"], extract: "[+-]?[0-9]+" };
  const output = { id: fixed.id, status: "done", notRunCount: 0, operation: fixed.operation, answer: "0",
    scope: { records: 6, qualifyingLines: 2, values: 2 } };
  const ok = { toolName: "analyzeReport", state: "output-available", input: fixed, output };
  const changed = (fields: object) => ({ ...ok, output: { ...output, ...fields } });
  assert.equal(scanDelivery([error, ok]).delivery, "reported");
  assert.equal(scanDelivery([error, error, ok]).delivery, "reported");
  assert.equal(scanDelivery([error, { ...error, input: { ...input, retryExtract: true } }, ok]).delivery, "reported");
  assert.equal(scanDelivery([error, error]).delivery, "unverified");
  assert.equal(scanDelivery([error, ok], false, "parallel").delivery, "unverified");
  assert.equal(scanDelivery([ok, error], false, "parallel").delivery, "unverified");
  assert.equal(scanDelivery([error, ok], false, "revised").delivery, "unverified");
  assert.equal(scanDelivery([error, ok], false, "missing").delivery, "unverified");
  assert.equal(scanDelivery([error, { ...ok, input: { ...input, retryExtract: true } }]).delivery, "unverified");
  const transient = { ...error, input: fixed, errorText: "unavailable" };
  const retried = { ...ok, input: { ...fixed, retryExtract: undefined } };
  assert.equal(scanDelivery([transient, retried]).delivery, "reported");
  assert.equal(scanDelivery([error, transient, retried]).delivery, "reported");
  assert.equal(scanDelivery([error, { ...transient, input: retried.input }, retried]).delivery, "unverified");
  assert.equal(scanDelivery([error, transient, { ...retried, input: { ...retried.input, where: ["posted"] } }]).delivery, "unverified");
  assert.equal(scanDelivery([error, { ...ok, input: { ...fixed, retryExtract: undefined, extract: "[0-9]+ USD" } }]).delivery, "unverified");
  const malformed = { ...error, input: { ...input, records: "\n" },
    errorText: JSON.stringify({ error: { code: "VALIDATION_ERROR", details: { reason: "invalid-report-input" } } }) };
  assert.equal(scanDelivery([malformed, error, ok]).delivery, "reported");
  assert.equal(scanDelivery([error, changed({ answer: null }), ok]).delivery, "unverified");
  const incomplete = { ...changed({ answer: null }), input: { ...fixed, extract: "[0-9]+" } };
  assert.equal(scanDelivery([error, incomplete]).delivery, "unverified");
  assert.equal(scanDelivery([error, incomplete, ok]).delivery, "reported");
  assert.equal(scanDelivery([error, incomplete, incomplete, ok]).delivery, "reported");
  assert.equal(scanDelivery([error, incomplete, incomplete]).delivery, "unverified");
  assert.equal(scanDelivery([error, { ...error, input: { ...input, verify: "10" } }, ok]).delivery, "unverified");
  assert.equal(scanDelivery([error, { ...incomplete, input: { ...incomplete.input, retryExtract: false } }, ok]).delivery, "unverified");
  assert.equal(scanDelivery([ok, error]).delivery, "unverified");
  assert.equal(scanDelivery([error, ok], true).delivery, "unverified");
  assert.equal(scanDelivery([error, { ...error, state: "output-denied" }, ok]).delivery, "blocked");
  for (const patch of [{ where: ["posted"] }, { id: "other" }, { after: "next" }, { extract: undefined }, { operation: "select" },
    { before: "end" }, { records: "booked" }, { includeBounds: "after" }, { previous: ["ok"] }, { next: ["ok"] }, { exclude: ["void"] }]) {
    const request = { ...fixed, ...patch };
    assert.equal(scanDelivery([error, { ...ok, input: request, output: { ...output, id: request.id, operation: request.operation } }]).delivery, "unverified");
  }
  for (const patch of [{ status: "running" }, { id: "other" }, { answer: null }, { answer: "" }, { answer: "unknown" }, { operation: "select" },
    { status: "failed" }, { skipped: true }, { error: "failed" }, { notRunCount: undefined }, { notRunCount: -1 }, { scope: undefined },
    { scope: { values: 2 } }, { scope: { ...output.scope, records: 1 } }, { scope: { ...output.scope, values: -1 } },
    { scope: { ...output.scope, values: 1 } }, { scope: { records: 3, qualifyingLines: 0, values: 0 } }]) {
    assert.equal(scanDelivery([error, changed(patch)]).delivery, "unverified");
  }
  for (const other of [{ ...error, input: { ...input, id: "other" } }, { ...error, errorText: "invalid-report-extract" },
    { ...error, errorText: JSON.stringify({ error: { code: "FORBIDDEN", details: { reason: "invalid-report-extract" } } }) },
    { ...error, input: { ...input, extract: "[x" } }, { ...error, toolName: "editProjectFiles" }]) {
    assert.equal(scanDelivery([other, error, ok]).delivery, "unverified");
  }
});

test("correcting the shape of a refused report argument preserves the requested conditions", () => {
  const input = { id: "log", operation: "count", where: ["lot"], exclude: ["void"], equals: "R", splitOn: ",/|" };
  const ok = { toolName: "analyzeReport", state: "output-available", input,
    output: { id: input.id, status: "done", operation: input.operation, answer: "6", notRunCount: 0,
      scope: { records: 12, qualifyingLines: 3, values: 6 } } };
  const refused = (fields: object, reason = "invalid-report-input") => ({ toolName: "analyzeReport", state: "output-error",
    input: { ...input, ...fields }, errorText: JSON.stringify({ error: { code: "VALIDATION_ERROR", details: { reason } } }) });
  for (const patch of [{ records: "\n" }, { where: "lot" }, { previous: [], exclude: "void" }]) {
    assert.equal(scanDelivery([refused(patch), ok]).delivery, "reported");
    assert.equal(scanDelivery([refused(patch, "other"), ok]).delivery, "unverified");
  }
  const withMarker = { ...ok, input: { ...input, records: "Lot " } };
  assert.equal(scanDelivery([refused({ where: "lot" }), { ...ok, input: { ...input, splitOn: "/|,/" } }]).delivery, "reported");
  for (const patch of [{ splitOn: ",/" }, { equals: "r" }]) {
    assert.equal(scanDelivery([refused({ where: "lot" }), { ...ok, input: { ...input, ...patch } }]).delivery, "unverified");
  }
  assert.equal(scanDelivery([refused({ records: "\n" }), withMarker]).delivery, "unverified");
  assert.equal(scanDelivery([refused({ where: "lot" }), withMarker]).delivery, "unverified");
  for (const patch of [{ records: "Lot\n" }, { records: "\n", exclude: [] }, { where: "other" }, { where: ["lot"], equals: "" },
    { id: "", records: "\n" }, { operation: "count", nth: 1 }, { other: [], where: "lot" }]) {
    assert.equal(scanDelivery([refused(patch), ok]).delivery, "unverified");
  }
});

test("a complete report count can be zero, and a distinct count can be smaller than the number of values", async () => {
  const { analyzeReport } = await import("@/lib/agents/report-analysis");
  const id = "lots", toolName = "analyzeReport";
  for (const operation of ["count", "distinct"] as const) {
    const input = { id, operation, where: ["lot"] };
    const failed = { toolName, state: "output-error", input: { ...input, where: "lot" },
      errorText: JSON.stringify({ error: { code: "VALIDATION_ERROR", details: { reason: "invalid-report-input" } } }) };
    for (const body of ["none", "lot B\nlot B"]) {
      const output = { id, status: "done", notRunCount: 0, ...await analyzeReport(body, input) };
      const scan = { toolName, state: "output-available", input, output };
      assert.equal(scanDelivery([failed, scan]).delivery, "reported");
      assert.equal(scanDelivery([failed, { ...scan, output: { ...output, answer: "3" } }]).delivery, "unverified");
    }
  }
});

test("recovery after a refused report cursor covers the same query again without clearing unrelated errors", () => {
  const id = "manual", search = "branch";
  const errorText = JSON.stringify({ error: { code: "VALIDATION_ERROR", details: { reason: "unknown-report-cursor" } } });
  const denied = { toolName: "checkSubagents", state: "output-error", input: { id, search, searchOffset: 7 }, errorText };
  const part = (offset: number, next?: number, term = search) => ({
    toolName: "checkSubagents", state: "output-available", input: { id, search: term, searchOffset: offset },
    output: { id, status: "done", searchOffset: offset, matches: [{ matchStart: offset }], more: !!next, nextSearchOffset: next },
  });
  const first = part(0, 42), last = part(42);
  for (const reads of [[first], [last], [part(0, undefined, "line")], [first, part(50)]]) {
    assert.equal(deliveryEvidence([denied, ...reads]).delivery, "unverified");
  }
  assert.equal(deliveryEvidence([denied, first, last]).delivery, "reported");
  assert.equal(deliveryEvidence([first, denied, last]).delivery, "reported");
  assert.equal(deliveryEvidence([first, denied, denied, last]).delivery, "reported");
  assert.equal(deliveryEvidence([first, last, denied]).delivery, "unverified");
  assert.equal(deliveryEvidence([part(0, 42, "other"), denied, last]).delivery, "unverified");
  assert.equal(deliveryEvidence([first, denied, part(49)]).delivery, "unverified");
  assert.equal(deliveryEvidence([first, denied, { ...part(0), output: { ...part(0).output, search: "other", matches: [], literalHits: 0 } }]).delivery, "unverified");
  const clipped = { ...first, output: { ...first.output, matches: [{ matchStart: 0 }, { matchStart: 30 }] }, shownReportMatches: 1 };
  assert.equal(deliveryEvidence([denied, clipped, last]).delivery, "unverified");
  assert.equal(deliveryEvidence([clipped, denied, last]).delivery, "unverified");
  assert.equal(deliveryEvidence([clipped, denied, part(30)]).delivery, "reported");
  assert.equal(deliveryEvidence([denied, clipped, part(30)]).delivery, "reported");
  assert.equal(deliveryEvidence([denied, clipped, first, last]).delivery, "reported");
  assert.equal(deliveryEvidence([denied, first, clipped, last]).delivery, "reported");
  assert.equal(deliveryEvidence([denied, clipped, first, part(30)]).delivery, "reported");
  assert.equal(deliveryEvidence([{ ...denied, errorText: "unavailable" }, denied, first, last]).delivery, "unverified");
  const held = { ...last, output: { ...last.output, notRunCount: 1 } };
  const launch = { toolName: "runSubagent", state: "output-available", output: { id, status: "running", background: true } };
  assert.equal(deliveryEvidence([launch, denied, first, last, held]).delivery, "blocked");
  assert.equal(deliveryEvidence([denied, first, last, held]).delivery, "reported");
  assert.equal(deliveryEvidence([denied, held]).delivery, "unverified");
});

test("an issued recovery offset can resume a previous turn but still requires a linked final page", () => {
  const id = "register", search = "Branch", toolName = "checkSubagents";
  const rejected = (nextSearchOffset: unknown, reason = "unknown-report-cursor") => ({
    toolName, state: "output-error", input: { id, search, searchOffset: 99 },
    errorText: JSON.stringify({ error: { code: "VALIDATION_ERROR", details: { reason, nextSearchOffset } } }),
  });
  const page = (searchOffset: number, nextSearchOffset?: number) => ({
    toolName, state: "output-available", input: { id, search, searchOffset },
    output: { id, status: "done", searchOffset, matches: [{ matchStart: searchOffset }], more: !!nextSearchOffset, nextSearchOffset },
  });
  const denied = rejected(42), middle = page(42, 80), last = page(80);
  const clipped = { ...middle, output: { ...middle.output, matches: [{ matchStart: 42 }, { matchStart: 60 }] }, shownReportMatches: 1 };
  assert.equal(deliveryEvidence([denied, page(42)]).delivery, "reported");
  assert.equal(deliveryEvidence([denied, middle, last]).delivery, "reported");
  assert.equal(deliveryEvidence([denied, clipped, page(60)]).delivery, "reported");
  for (const reads of [
    [denied], [denied, middle], [denied, last], [last, denied], [denied, clipped, last],
    [denied, { ...middle, input: { ...middle.input, search: "other" } }, last],
    [denied, { ...middle, output: { ...middle.output, id: "other" } }, last],
    [rejected("42"), page(42)], [rejected(42, "other"), page(42)], [rejected(99), page(99)],
  ]) assert.equal(deliveryEvidence(reads).delivery, "unverified");
});

test("reading earlier held actions cannot authorize, deny or verify an operation in the current turn", () => {
  const id = "report", state = "output-available";
  const check = { toolName: "checkSubagents", state, input: { id },
    output: { id, status: "done", report: "Notes", notRun: [{ tool: "save" }], error: "operation-denied" } };
  const analysis = { toolName: "analyzeReport", state, input: { id },
    output: { id, status: "done", answer: "1", notRunCount: 1 } };
  const launch = { toolName: "runSubagent", state, output: { id, status: "running", background: true } };
  const write = { toolName: "saveKnowledgeEntry", state, output: { status: "saved" } };
  for (const read of [check, analysis]) {
    assert.equal(deliveryEvidence([read]).delivery, "reported");
    assert.equal(deliveryEvidence([read, write]).delivery, "reported");
    assert.equal(deliveryEvidence([read, { ...write, state: "output-denied" }]).delivery, "blocked");
    assert.equal(deliveryEvidence([{ ...write, output: { notRun: true } }, read]).delivery, "blocked");
    assert.equal(deliveryEvidence([read, { ...write, state: "output-error" }]).delivery, "unverified");
    assert.equal(deliveryEvidence([read, launch], false, [id]).delivery, "blocked");
    assert.equal(deliveryEvidence([launch, read]).delivery, "blocked");
    assert.equal(deliveryEvidence([{ ...read, input: { id: "other" } }]).delivery, "blocked");
    assert.equal(deliveryEvidence([{ ...read, output: { ...read.output, error: "persistence-error" } }]).delivery, "blocked");
    assert.equal(deliveryEvidence([read], true, [id]).delivery, "unverified");
  }
});

test("a late running check cannot reopen a finished agent or erase its failed result", () => {
  const check = (status: string, id = "child") => ({
    toolName: "checkSubagents", input: { id }, state: "output-available", output: { id, status, background: true },
  });
  assert.equal(deliveryEvidence([check("done"), check("running")]).delivery, "reported");
  assert.equal(deliveryEvidence([check("done"), check("running", "other")]).reason, "awaiting-subagents");
  for (const status of ["failed", "stopped", "interrupted"]) {
    assert.equal(deliveryEvidence([check(status), check("running")], false, ["child"]).delivery, "unverified");
  }
});

for (const [scenario, status, reason, notice] of [
  ["blank", "failed", "empty-report", "task-failed"],
  ["length", "failed", "output-limit", "task-failed"],
  ["step-write", "unverified", "awaiting-verification", "task-unverified"],
  ["plan", "unverified", "awaiting-verification", "task-unverified"],
  ["text-plan", "succeeded", null, "task-finished"],
  ["save", "failed", "persistence-error", "task-failed"],
  ["normal", "succeeded", null, "task-finished"],
] as const) {
  test(`a scheduled answer and its stored run, notifications and delivery agree for ${scenario}`, async t => {
    const task = await createTask({ kind: "prompt", prompt: "Review the work", title: scenario, timeZone: "UTC", enabled: true, cron: "0 9 * * *" });
    const outcomes: string[] = [];
    t.after(onTurnEvent(event => { if (event.type === "turn-finished") outcomes.push(event.outcome); }));
    if (scenario === "save") {
      await db.$executeRawUnsafe("CREATE TRIGGER refuse_success BEFORE UPDATE ON agent_runs WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
      t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER refuse_success"); });
    }
    if (scenario === "step-write") {
      await db.$executeRawUnsafe("CREATE TRIGGER refuse_receipt BEFORE UPDATE OF output ON agent_steps BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
      t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER refuse_receipt"); });
    }
    const usesTool = scenario === "plan" || scenario === "text-plan" || scenario === "step-write";
    let calls = 0;
    t.mock.method(languageModel, "doStream", async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      const plan = ++calls === 1 && usesTool;
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (plan) controller.enqueue({ type: "tool-call", toolCallId: "checklist", toolName: scenario === "step-write" ? "checkSubagents" : "updatePlan",
        input: JSON.stringify(scenario === "step-write" ? {} : { items: [{ content: "Verify deliverable", status: "completed" }],
          ...(scenario === "plan" ? { deliverables: { grantId: "project", paths: ["report.md"] } } : {}) }) });
      else {
        controller.enqueue({ type: "text-start", id: "reply" });
        controller.enqueue({ type: "text-delta", id: "reply", delta: scenario === "blank" ? "  " : "Report" });
        controller.enqueue({ type: "text-end", id: "reply" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: plan ? "tool-calls" : scenario === "length" ? "length" : "stop", raw: undefined },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      controller.close();
    } }) }));
    const started = await startTaskNow(task.id);
    const outcome = await started.finished;
    assert.equal(outcome.status, status);
    assert.deepEqual(outcomes, [status === "failed" ? "failed" : "succeeded"]);
    assert.equal(calls, usesTool ? 2 : 1);
    const { chatId } = await db.scheduledRun.findUniqueOrThrow({ where: { id: started.task.runId, status } });
    assert.ok(chatId);
    const run = await db.agentRun.findFirstOrThrow({ where: { chatId } });
    if (scenario === "step-write") {
      const steps = await db.agentStep.findMany({ where: { runId: run.id } });
      assert.deepEqual(steps.map(step => [step.toolName, step.state, step.errorCode]), [["checkSubagents", "failed", "OUTCOME_UNKNOWN"]]);
      assert.ok(steps[0].finishedAt);
    }
    assert.equal(run.stopReason, reason);
    assert.equal(run.status, status === "failed" ? "failed" : "succeeded");
    assert.equal((await db.appNotice.findFirstOrThrow({ where: { fingerprint: "task:" + task.id } })).title, notice);
    const messages = await db.message.findMany({ where: { chatId, role: "assistant" } });
    if (scenario === "save" || scenario === "blank") return assert.equal(messages.length, 0);
    assert.equal(messages.length, 1);
    const saved = decodePersistedAssistantToolMessage(messages[0].content)!;
    assert.equal(saved.completion?.reason ?? null, reason);
    assert.equal(saved.completion?.delivery, scenario === "length" ? "incomplete" : status === "unverified" ? "unverified" : "reported");
    assert.ok(saved.completion?.offeredTools?.includes("updatePlan"));
    assert.equal(saved.text, "Report");
    const message = mapStoredMessagesToUI(messages).uiMessages[0];
    assert.deepEqual((message.metadata as { completion: unknown }).completion, saved.completion);
  });
}
