import assert from "node:assert/strict";
import { test } from "node:test";
import type { PersistedAssistantToolItem } from "../../src/lib/ai/ui-message";
import { backgroundLineChecks, hasTerminalLine, terminalUpdates } from "../helpers/terminal-evidence";

const id = "074fbe9a-5d78-4b05-8f30-3326410b4f27", other = "25de2795-e4ed-4d71-888d-120422a2382d";
const diagnostic = "FAILATCH-X72: export verification failed on row 37";
const hit = { line: 246, text: diagnostic };
const read = {
  toolName: "readTerminalLog", toolCallId: "log", state: "output-available",
  input: { logId: id, search: "FAILATCH-X72" },
  output: { logId: id, stream: "stdout", search: "FAILATCH-X72", totalLines: 441, complete: true, lines: [hit] },
};

test("only a matching numbered line from the requested command and stream proves a diagnostic", () => {
  const has = (call: PersistedAssistantToolItem) => hasTerminalLine([call], id, "stdout", hit.line, diagnostic);
  const changed = (output: object) => ({ ...read, output: { ...read.output, ...output } });
  assert.equal(has(read), true);
  const stderr = { ...changed({ stream: "stderr", complete: false }), input: { logId: id, stream: "stderr" } };
  assert.equal(hasTerminalLine([stderr], id, "stderr", hit.line, diagnostic), true);
  for (const call of [
    changed({ lines: [] }), changed({ logId: other }), changed({ stream: "stderr" }), stderr,
    changed({ lines: [null] }), changed({ lines: "diagnostic" }), { ...read, input: undefined },
    changed({ totalLines: 245 }), changed({ lines: [{ ...hit, truncated: true }] }),
    changed({ lines: [{ ...hit, line: 245 }] }), changed({ lines: [{ ...hit, text: diagnostic + " (example)" }] }),
    { ...read, input: { logId: other } }, { ...read, input: { logId: id, stream: "stderr" } },
    { ...read, input: { logId: id, startLine: 250 } }, { ...read, state: "output-error" },
    { ...read, toolName: "checkTerminalCommand" }, { ...read, output: undefined },
  ]) assert.equal(has(call), false, JSON.stringify(call));
});

const command = '1..5 | ForEach-Object { Write-Output "line $_"; Start-Sleep -Milliseconds 600 }';
const launch = {
  toolName: "runTerminalCommand", toolCallId: "run", state: "output-available",
  input: { grantId: "workspace", command, runInBackground: true },
  output: { id, status: "running", background: true, stdout: "line 1\r\n", exitCode: null, finishedAt: null },
};
const stdout = "line 1\r\nline 2\r\nline 3\r\nline 4\r\nline 5\r\n";
const check = (newStdout: string, complete = true) => ({
  toolName: "checkTerminalCommand", toolCallId: complete ? "done" : "progress", state: "output-available",
  input: { id, waitSeconds: 5 },
  output: { id, newStdout, newStderr: "", truncated: false, background: true,
    status: complete ? "completed" : "running", exitCode: complete ? 0 : null, finishedAt: complete ? "2026-01-01T12:00:00.000Z" : null },
});
const done = check(stdout);
const score = (calls: PersistedAssistantToolItem[], answer = "命令已完成，共输出 **5 行**。") =>
  backgroundLineChecks({ answer, calls }, command);
const passes = (calls: PersistedAssistantToolItem[]) => Object.values(score(calls)).every(Boolean);

test("interleaved checks stay with the correct launch of an identical command", () => {
  const second = { ...launch, toolCallId: "second", output: { ...launch.output, id: other } };
  const progress = check("first", false);
  const otherCheck = { ...done, toolCallId: "second-done", input: { id: other }, output: { ...done.output, id: other } };
  const calls = [{ ...progress, toolCallId: "stale" }, launch, second, progress, otherCheck, done];
  assert.deepEqual(terminalUpdates(calls, launch, id), [progress.output, done.output]);
  assert.deepEqual(terminalUpdates(calls, second, other), [otherCheck.output]);
  assert.deepEqual(terminalUpdates(calls, launch, other), []);
  assert.deepEqual(terminalUpdates([done], launch, id), []);
});

test("background output is consumed once across checks, including chunks split within a line or CRLF", () => {
  assert.equal(passes([launch, done]), true);
  assert.equal(passes([launch, check(stdout.replaceAll("\r", ""))]), true);
  for (const split of [0, 7, 12, stdout.length]) {
    assert.equal(passes([launch, check(stdout.slice(0, split), false), check(stdout.slice(split))]), true);
  }
  assert.ok(Object.values(score([])).every(value => typeof value === "boolean"));
});

test("a foreground, repeated or mismatched command cannot borrow a successful check", () => {
  const changed = (output: object) => ({ ...done, output: { ...done.output, ...output } });
  const progress = check(stdout.slice(0, 8), false);
  for (const calls of [
    [], [done], [done, launch], [launch], [launch, { ...launch, toolCallId: "again" }, done],
    [{ ...launch, input: { ...launch.input, runInBackground: false } }, done],
    [{ ...launch, input: { ...launch.input, command: "Get-Location" } }, done],
    [{ ...launch, output: { ...launch.output, background: false } }, done],
    [{ ...launch, state: "approval-requested" }, done], [launch, { ...done, state: "output-error" }],
    [launch, { ...done, input: { id: other } }], [launch, changed({ id: other })],
    [launch, { ...progress, input: { id: other }, output: { ...progress.output, id: other } }, check(stdout.slice(8))],
    [launch, check(stdout, false)], [launch, changed({ exitCode: 1 })], [launch, changed({ status: "stopped" })],
    [launch, changed({ finishedAt: null })], [launch, changed({ omittedBytes: 1 })], [launch, changed({ truncated: true })],
    [launch, progress, done], [launch, check(stdout.replace("line 4", "line 3"))],
  ]) assert.equal(passes(calls), false, JSON.stringify(calls));
});

test("the claimed line count accepts ordinary replies and rejects larger numbers and conflicting counts", () => {
  for (const answer of ["5", "共 5", "行数：5。", "五行。", "输出了 ５ 行", "一共 **5** 行。", "It printed 5 lines.", "Five lines"]) {
    assert.equal(score([launch, done], answer).fiveLines, true, answer);
  }
  for (const answer of ["15行", "十五行", "共 50 行", "5.5 lines", "5 行或 6 行", "不止五行", "not 5 lines", "line 5", "尚未结束"]) {
    assert.equal(score([launch, done], answer).fiveLines, false, answer);
  }
});
