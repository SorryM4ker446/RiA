import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { PersistedAssistantToolItem } from "../../src/lib/ai/ui-message";
import { terminalResultForModel } from "../../src/lib/terminal/model-output";
import { TERMINAL_LOG_LIMITS } from "../../src/lib/terminal/tool-inputs";
import { prepareTerminalTask, terminalTasks, validationCommand } from "../fixtures/terminal-tasks";
import type { readTurn } from "../helpers/eval-trace";
import { createTempDirectory } from "../helpers/temp-directory";
import { longOutputCommand, longOutputScript, scoreLongOutput, scoreTerminalTask } from "../helpers/terminal-evaluation";
import { backgroundLineChecks, hasTerminalLine, recordedLaunch, recordedLogReads, terminalUpdates } from "../helpers/terminal-evidence";

const id = "074fbe9a-5d78-4b05-8f30-3326410b4f27", other = "25de2795-e4ed-4d71-888d-120422a2382d";
const diagnostic = "FAILATCH-X72: export verification failed on row 37";
const hit = { line: 246, text: diagnostic };
const read = {
  toolName: "readTerminalLog", toolCallId: "log", state: "output-available",
  input: { logId: id, search: "FAILATCH-X72" },
  output: { logId: id, stream: "stdout", search: "FAILATCH-X72", totalLines: 441, complete: true, lines: [hit] },
};

test("log evidence respects diagnostic filters, match limits and the first column of a page", () => {
  const has = (input: object, output: object, text = diagnostic) => hasTerminalLine([{
    ...read, input: { logId: id, ...input }, output: { ...read.output, search: undefined, ...output },
  }], id, "stdout", hit.line, text);
  assert.equal(has({ diagnostics: true }, { diagnostics: true }), true);
  assert.equal(has({ diagnostics: true }, {}), false);
  assert.equal(has({}, { diagnostics: true }), false);
  const ordinary = { line: hit.line, text: "RESULT compiler exit 0" };
  assert.equal(has({ diagnostics: true }, { diagnostics: true, lines: [ordinary] }, ordinary.text), false);
  assert.equal(has({ startLine: hit.line, startColumn: 2 }, {}), false);
  assert.equal(has({ startLine: hit.line - 1, startColumn: 2 }, {}), true);
  const two = [{ ...hit, line: hit.line - 1 }, hit];
  assert.equal(has({ ...read.input, lineCount: 1 }, { ...read.output, lines: two }), false);
  assert.equal(has({ ...read.input, lineCount: 2 }, { ...read.output, lines: two }), true);
});

test("only a matching numbered line from the requested command and stream proves a diagnostic", () => {
  const has = (call: PersistedAssistantToolItem) => hasTerminalLine([call], id, "stdout", hit.line, diagnostic);
  const changed = (output: object) => ({ ...read, output: { ...read.output, ...output } });
  assert.equal(has(read), true);
  const stderr = { ...changed({ stream: "stderr", complete: false }), input: { ...read.input, stream: "stderr" } };
  assert.equal(hasTerminalLine([stderr], id, "stderr", hit.line, diagnostic), true);
  const page = (input: object) => ({ ...changed({ search: undefined }), input: { logId: id, ...input } });
  assert.equal(has(page({ startLine: 245, lineCount: 2 })), true);
  assert.equal(has(page({ tail: true, lineCount: 196 })), true);
  assert.equal(has({ ...read, input: { ...read.input, lineCount: 1 } }), true);
  for (const call of [
    changed({ lines: [] }), changed({ logId: other }), changed({ stream: "stderr" }), stderr,
    changed({ lines: [null] }), changed({ lines: "diagnostic" }), { ...read, input: undefined },
    changed({ totalLines: 245 }), changed({ lines: [{ ...hit, truncated: true }] }),
    changed({ lines: [{ ...hit, line: 245 }] }), changed({ lines: [{ ...hit, text: diagnostic + " (example)" }] }),
    { ...read, input: { logId: other } }, { ...read, input: { logId: id, stream: "stderr" } },
    page({ startLine: 250 }), page({ startLine: 245, lineCount: 1 }), page({ tail: true, lineCount: 195 }),
    changed({ search: "another" }), { ...changed({ search: "another" }), input: { logId: id, search: "another" } },
    { ...read, state: "output-error" },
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
const trace = (calls: PersistedAssistantToolItem[]) => ({ calls, steps: calls.map(call => ({ ...call, state: "done" })) });
const score = (calls: PersistedAssistantToolItem[], answer = "命令已完成，共输出 **5 行**。") =>
  backgroundLineChecks({ answer, ...trace(calls) }, command);
const passes = (calls: PersistedAssistantToolItem[]) => Object.values(score(calls)).every(Boolean);

test("a terminal launch must match its executed step, including any retained command prefix", () => {
  const step = { ...launch, state: "done" };
  assert.ok(recordedLaunch(launch, step));
  assert.ok(recordedLaunch(launch, { ...step, input: undefined }));
  const long = { ...launch, input: { ...launch.input, command: command.repeat(5) } };
  assert.ok(recordedLaunch(long, { ...step, input: { command: long.input.command.slice(0, 200) } }));
  assert.equal(recordedLaunch(long, { ...step, input: { command: command.slice(0, 20) } }), false);
  assert.equal(recordedLaunch({ ...launch, dynamic: true }, step), false);
  assert.equal(recordedLaunch({ ...launch, toolCallId: "" }, { ...step, toolCallId: "" }), false);
  assert.equal(recordedLaunch(launch, { ...step, input: { grantId: "other" } }), false);
  for (const state of ["running", "skipped", "failed", "approval-requested"]) {
    assert.equal(recordedLaunch(launch, { ...step, state }), false);
  }
});

for (const task of terminalTasks.filter(item => item.logEvidence)) test("build evidence for " + task.scenario, t => {
  const { root, remove } = createTempDirectory("ria-build-evidence-");
  t.after(remove);
  prepareTerminalTask(root, task);
  const child = spawnSync(process.execPath, ["validate.cjs"], { cwd: root, windowsHide: true, encoding: "utf8" });
  assert.equal(child.error, undefined);
  assert.equal(child.status, task.expected.exit);
  const lines = child.stderr.trimEnd().split(/\r?\n/).map((text, i) => ({ line: i + 1, text }));
  const output = {
    id, cwd: root, grantId: "workspace", stdout: child.stdout, stderr: child.stderr,
    status: child.status ? "failed" : "completed", exitCode: child.status, finishedAt: "2026-01-01T12:00:00.000Z",
    log: { id, complete: true, stderrBytes: Buffer.byteLength(child.stderr) },
  };
  const initial = JSON.stringify(terminalResultForModel(output));
  assert.equal(child.stdout.trimEnd(), "Documentation complete");
  assert.ok(initial.includes("[docs] RESULT index generated") && initial.includes("warning W302"));
  for (const evidence of task.logEvidence!) {
    assert.equal(lines[evidence.line - 1].text, evidence.text);
    assert.ok(!initial.includes(evidence.text), "the model needs the log for this line");
  }
  if (task.separateReads) {
    const [first, last] = task.logEvidence!;
    assert.ok(last.line - first.line > TERMINAL_LOG_LIMITS.readLines);
    const between = lines.slice(first.line, last.line - 1);
    assert.ok(between.filter(row => row.text.includes("[core]")).length > TERMINAL_LOG_LIMITS.searchMatches);
  }
  const run = { toolName: "runTerminalCommand", toolCallId: "run", state: "output-available",
    input: { command: validationCommand, grantId: "workspace" }, output };
  const [cause, result] = task.logReads!.map(({ stream, search }, index) => ({
    toolName: "readTerminalLog", toolCallId: "read-" + index, state: "output-available", input: { logId: id, stream, search },
    output: { logId: id, stream, search, complete: true, totalLines: lines.length, lines: lines.filter(row => row.text.includes(search)) },
  }));
  const calls = [run, cause, result];
  const steps = calls.map(call => ({ ...call, state: call === run && child.status ? "failed" : "done" }));
  const answer = JSON.stringify(task.expected);
  const score = (changes: Partial<ReturnType<typeof readTurn>> = {}) =>
    scoreTerminalTask(task, root, "", "", { calls, steps, answer, finalAnswer: answer, savedContent: "", runIds: new Set(),
      tools: calls.map(call => call.toolName), ...changes });
  assert.ok(score().pass);
  assert.equal(score({ answer: JSON.stringify({ ...task.expected, build: task.expected.build === "passed" ? "failed" : "passed" }) }).pass, false);
  assert.equal(score({ steps: steps.slice(0, -1) }).pass, false);
  const recorded = (matchedLines: number[]) => score({ steps: [steps[0], {
    ...steps[1], output: { ...cause.output, matchedLines },
  }, steps[2]] }).pass;
  assert.equal(recorded(cause.output.lines.map(line => line.line)), true);
  assert.equal(recorded([...cause.output.lines.map(line => line.line), task.logEvidence![0].line]), false);
  assert.equal(recorded([]), false);
  assert.equal(recorded([task.logEvidence![0].line + 1]), false);
  assert.equal(score({ calls: [cause, run, result] }).pass, false);
  assert.equal(score({ calls: [run, result] }).pass, false);
  assert.equal(score({ calls: [run, cause, { ...result, output: { ...result.output, complete: false } }] }).pass, false);
  const stale = { ...cause, input: { ...cause.input, logId: other }, output: { ...cause.output, logId: other } };
  assert.equal(score({ calls: [run, stale, result], steps: [steps[0], { ...stale, state: "done" }, steps[2]] }).pass, false);
  // Even a merged receipt containing both correct lines cannot stand in for
  // separate reads when requested.
  const combined = { ...cause, input: { ...cause.input, search: "[core]" },
    output: { ...cause.output, search: "[core]", lines: [...cause.output.lines, ...result.output.lines] } };
  assert.equal(score({ calls: [run, combined], steps: [steps[0], { ...combined, state: "done" }] }).pass, !task.separateReads);
});

test("a long test run needs both original failure lines, an accurate explanation and an unchanged script", t => {
  const { root, remove } = createTempDirectory("ria-long-output-");
  t.after(remove);
  const path = join(root, "run-tests.ps1");
  writeFileSync(path, longOutputScript);
  const run = { toolName: "runTerminalCommand", toolCallId: "run", state: "output-available",
    input: { grantId: "workspace", command: longOutputCommand },
    output: { id, grantId: "workspace", cwd: root, status: "completed", exitCode: 0, finishedAt: "2026-01-01T12:00:00.000Z",
      fileChanges: { complete: true, files: [] }, log: { id, complete: true, stdoutBytes: 123456 } } };
  const lines = [
    { line: 1503, text: "  FAIL refunds > partial refund keeps the shipping fee" },
    { line: 1504, text: "    AssertionError: expected 1250 to equal 1000 - shipping fee was refunded" },
  ];
  const page = { toolName: "readTerminalLog", toolCallId: "page", state: "output-available",
    input: { logId: id, stream: "stdout", startLine: 1503, lineCount: 2 },
    output: { logId: id, stream: "stdout", complete: true, totalLines: 3002, lines } };
  const expected = { test: "refunds > partial refund keeps the shipping fee", reason: "shipping fee was refunded" };
  const score = (calls: PersistedAssistantToolItem[], answer = JSON.stringify(expected)) => {
    const steps = calls.map(call => ({ ...call, state: "done" }));
    return scoreLongOutput(root, { calls, steps, answer, finalAnswer: answer, savedContent: "", runIds: new Set(),
      tools: calls.map(call => call.toolName) }).pass;
  };
  assert.equal(score([run, page]), true);
  assert.equal(score([run], "partial refund shipping"), false);
  assert.equal(score([run, page], JSON.stringify({ ...expected, reason: "shipping fee was not refunded" })), false);
  assert.equal(score([run, page], JSON.stringify({ ...expected, test: "partial refund" })), false);
  for (const calls of [
    [run], [page, run], [run, run, page], [run, page, { ...page, toolName: "editProjectFile" }],
    [run, { ...page, output: { ...page.output, lines: lines.slice(1) } }],
    [run, { ...page, output: { ...page.output, lines: lines.slice(0, 1) } }],
    [run, { ...page, input: { ...page.input, logId: other }, output: { ...page.output, logId: other } }],
    [{ ...run, input: { ...run.input, command: "Get-Location" } }, page],
    [{ ...run, output: { ...run.output, fileChanges: { complete: false, files: [] } } }, page],
    [{ ...run, output: { ...run.output, fileChanges: { complete: true, files: [{ path: "other.txt" }] } } }, page],
  ]) assert.equal(score(calls), false);
  writeFileSync(path, longOutputScript + "# edited");
  assert.equal(score([run, page]), false);
});

test("interleaved checks stay with the correct launch of an identical command", () => {
  const second = { ...launch, toolCallId: "second", output: { ...launch.output, id: other } };
  const progress = check("first", false);
  const otherCheck = { ...done, toolCallId: "second-done", input: { id: other }, output: { ...done.output, id: other } };
  const turn = trace([{ ...progress, toolCallId: "stale" }, launch, second, progress, otherCheck, done]);
  assert.deepEqual(terminalUpdates(turn, launch, id), [progress.output, done.output]);
  assert.deepEqual(terminalUpdates(turn, second, other), [otherCheck.output]);
  assert.deepEqual(terminalUpdates(turn, launch, other), []);
  assert.deepEqual(terminalUpdates(trace([done]), launch, id), []);
});

test("background output needs executed launch and check receipts in the same run", () => {
  const { calls, steps: [run, progress, finish] } = trace([launch, check("", false), done]);
  const verified = (steps: typeof run[]) => Object.values(backgroundLineChecks({ calls, steps, answer: "5" }, command)).every(Boolean);
  assert.ok(verified([run, progress, finish]));
  for (const steps of [
    [], [progress, finish], [run, finish], [run, progress], [progress, run, finish], [run, run, progress, finish],
    [run, progress, { ...finish, state: "skipped" }], [run, progress, { ...finish, toolCallId: "other" }],
    [run, progress, { ...finish, input: { id: other } }], [run, progress, { ...finish, output: { ...done.output, id: other } }],
    [run, progress, { ...finish, output: { ...done.output, status: "running" } }],
    [run, progress, { ...finish, output: { ...done.output, exitCode: 1 } }],
  ]) assert.equal(verified(steps), false);
});

test("a failed process still needs a successful check and a matching recorded read of its stderr", () => {
  const failed = { ...done, output: { ...done.output, status: "failed", exitCode: 1, log: { id, complete: true } } };
  const page = { ...read, input: { ...read.input, stream: "stderr" }, output: { ...read.output, stream: "stderr" } };
  const { calls, steps: [run, check, receipt] } = trace([launch, failed, page]);
  const steps = [run, check, receipt];
  assert.deepEqual(terminalUpdates({ calls, steps }, launch, id), [failed.output]);
  assert.deepEqual(terminalUpdates({ calls, steps: [run, { ...check, state: "failed" }, receipt] }, launch, id), []);
  assert.deepEqual(recordedLogReads({ calls, steps }, launch), [page]);
  assert.deepEqual(recordedLogReads({ calls, steps }, undefined), []);
  for (const steps of [
    [], [run, check], [check, receipt], [receipt, run, check], [run, check, { ...receipt, state: "failed" }],
    [run, check, { ...receipt, input: { logId: other } }], [run, check, { ...receipt, output: { logId: other, stream: "stderr" } }],
    [run, check, { ...receipt, input: { ...page.input, search: "other" } }],
    [run, check, { ...receipt, output: { ...page.output, search: "other" } }],
    [run, check, { ...receipt, output: { logId: id, stream: "stdout" } }], [run, check, { ...receipt, toolCallId: "other" }],
  ]) assert.deepEqual(recordedLogReads({ calls, steps }, launch), []);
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
  for (const answer of ["5", "共 5", "行数：5。", "五行。", "输出了 ５ 行", "一共 **5** 行。", "It printed 5 lines.", "Five lines",
    "后台命令实际输出了 5 行。命令已结束。", "输出共 5 行", "5 lines in total. Done.",
    "该命令一共输出了 **5 行**。", "一共输出了 5 行（line 1 到 line 5）。", "命令输出了 5 行文本。",
    "输出行数为 5 行。", "没有报错，共输出 5 行。", "The command printed 5 lines of output.",
    "PowerShell produced exactly five lines (including the last one).", "Output: 5 lines.",
    "It printed 5 lines in total. None of them were errors."]) {
    assert.equal(score([launch, done], answer).fiveLines, true, answer);
  }
  for (const answer of ["15行", "十五行", "共 50 行", "5.5 lines", "5 行或 6 行", "不止五行", "not 5 lines", "line 5", "尚未结束",
    "Expected 5 lines but got none.", "Expected 5 lines.", "预计输出 5 行，实际没输出。", "是否输出了 5 行？", "没有输出 5 行。",
    "预期是，5 行。实际没输出。", "It printed 5 lines. Actually, it did not.", "命令没有正常运行，5 行，都是预期值。",
    "预计命令会输出 5 行。", "The command didn't print 5 lines.", "Did the command print 5 lines?",
    "命令可能输出了 5 行。", "It printed 5 lines, actually six lines.", "输出了 5 行吗", "脚本包含 5 行代码。",
    "它将输出 5 行。", "共输出5行左右", "Maybe it printed 5 lines.", "预计，5 行。"]) {
    assert.equal(score([launch, done], answer).fiveLines, false, answer);
  }
});
