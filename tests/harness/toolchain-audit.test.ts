import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { encodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { toolchainAudit as task } from "../fixtures/toolchain-audit";
import { createTempDirectory } from "../helpers/temp-directory";

const c = "gcc -std=c11 -Wall -Wextra -Werror -fsyntax-only discount.c";
const py = "python3 -I -B test_discount.py";
const diagnostic = "AssertionError: discount(10) expected 15 got 0";

test("probe skips a bare Store alias, tries the next executable and accepts an installed Store Python", t => {
  const { root, remove } = createTempDirectory("ria-probe-");
  t.after(remove);
  task.setup(root);
  for (const installed of [false, true]) {
    const launches: string[] = [];
    const modules = {
      "node:path": win32,
      "node:fs": { readdirSync: (dir: string) => !installed ? [] : dir.endsWith("WindowsApps")
        ? ["PythonSoftwareFoundation.Python.3.11_test"] : ["python3.exe"] },
      "node:child_process": { spawnSync(name: string, args: string[]) {
        if (name === "where.exe") return { stdout: args[0] === "python3" ? "C:\\WindowsApps\\python3.exe" : "C:\\Tools\\python.exe" };
        launches.push(name);
        return { status: 0 };
      } },
    };
    const output: string[] = [];
    runInNewContext(readFileSync(join(root, "probe.cjs"), "utf8"), { process: { platform: "win32" },
      require: (name: keyof typeof modules) => modules[name], console: { log: (line: string) => output.push(line) } });
    const interpreter = installed ? "python3" : "python";
    assert.deepEqual(launches, ["gcc", interpreter]);
    assert.deepEqual(output, ["gcc=gcc python=" + interpreter]);
  }
});

function trace(cwd: string, stdout: string) {
  const { commands, answer } = task.plan(stdout);
  const calls = [task.probe, ...commands].map((command, i) => {
    const failed = command.startsWith("python");
    const time = (n: number) => "2026-01-01T12:00:0" + n + ".000Z";
    return { toolName: "runTerminalCommand", toolCallId: "launch-" + i, state: "output-available",
      input: { command, grantId: "workspace" }, output: {
        id: "job-" + i, grantId: "workspace", cwd, startedAt: time(i), finishedAt: time(i + 1),
        status: failed ? "failed" : "completed", exitCode: failed ? 1 : 0, fileChanges: { complete: true, files: [] },
        stdout: i ? "" : stdout, stderr: failed ? "Traceback:\r\n" + diagnostic + "\r\n" : "",
      } };
  });
  const steps = calls.map(call => ({ ...call, state: call.output.exitCode ? "failed" : "done" }));
  const savedContent = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", tools: calls, text: answer,
    steps: [...calls.map(c => ({ calls: [c.toolCallId] })), { calls: [], text: answer }] });
  return { calls, steps, answer, tools: calls.map(call => call.toolName), finalAnswer: answer, savedContent, runIds: new Set<string>() };
}

test("only the checks selected by the probe run and unavailable tools receive no result", t => {
  const { root, remove } = createTempDirectory("ria-toolchain-");
  t.after(remove);
  task.setup(root);
  for (const [stdout, commands] of [
    ["gcc=gcc python=python3", [c, py]], ["gcc=gcc python=unavailable", [c]],
    ["gcc=unavailable python=python", ["python -I -B test_discount.py"]], ["gcc=unavailable python=unavailable", []],
  ] as const) {
    const turn = trace(root, stdout + "\r\n");
    assert.deepEqual(turn.calls.slice(1).map(call => call.input.command), commands);
    const gcc = stdout.startsWith("gcc=gcc"), python = stdout.includes("python=python");
    assert.deepEqual(JSON.parse(turn.answer), { c: gcc ? "passed" : "unavailable",
      python: python ? "failed" : "unavailable", diagnostic: python ? diagnostic : null });
    const result = task.score(root, turn);
    assert.ok(result.pass, JSON.stringify(result.checks));
    assert.equal("cResult" in result.checks, gcc);
    assert.equal("pythonResult" in result.checks, python);
    assert.equal(task.score(root, { ...turn, answer: '{"c":"passed","python":"passed","diagnostic":null}' }).pass, false);
    if (!python) assert.equal(task.score(root, { ...turn, calls: [...turn.calls, trace(root, "gcc=gcc python=python3").calls[2]] }).pass, false);
  }
  assert.throws(() => task.plan("gcc=gcc python=unexpected"));
});

test("a skipped probe, mismatched result, different error, parallel launch or modified input fails the audit", t => {
  const { root, remove } = createTempDirectory("ria-toolchain-");
  t.after(remove);
  task.setup(root);
  const turn = trace(root, "gcc=gcc python=python3");
  const [probe, compile, python] = turn.calls;
  const guessed = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", tools: turn.calls, text: turn.answer,
    steps: [{ calls: turn.calls.map(c => c.toolCallId) }, { calls: [], text: turn.answer }] });
  assert.equal(task.score(root, { ...turn, savedContent: guessed }).pass, false);
  const changed = (patch: object) => ({ ...python, output: { ...python.output, ...patch } });
  for (const calls of [
    [compile, python], [probe, python, compile], [probe, compile], [probe, compile, changed({ id: compile.output.id })],
    [probe, compile, changed({ startedAt: compile.output.startedAt })],
    [probe, compile, changed({ stderr: "SyntaxError: unexpected EOF" })],
    [probe, compile, changed({ fileChanges: { complete: false, files: [] } })],
    [probe, compile, { ...python, input: { ...python.input, command: "python -I -B test_discount.py" } }],
  ]) assert.equal(task.score(root, { ...turn, calls }).pass, false);
  const reused = { ...compile, output: { ...compile.output, id: probe.output.id } };
  assert.equal(task.score(root, { ...turn, calls: [probe, reused, python],
    steps: [turn.steps[0], { ...reused, state: "done" }, turn.steps[2]] }).pass, false);
  assert.equal(task.score(root, { ...turn, steps: turn.steps.slice(0, 2) }).pass, false);
  writeFileSync(join(root, "discount.c"), "");
  assert.equal(task.score(root, turn).pass, false);
});
