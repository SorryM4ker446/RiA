import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, realpathSync, renameSync, rmSync, existsSync, readFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
import { after, beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { asSchema } from "ai";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { processExited } from "../helpers/process-exit";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant, listGrants, revokeGrant } = await import("@/lib/local-files/grants");
const { bindTerminalApproval, runTerminalCommand, getTerminalSession, stopTerminalSession, terminalEnvironment } = await import("@/lib/terminal/runtime");
const { mergeConfiguredTerminalEnvironment, resolveTerminalEnvironment } = await import("@/lib/terminal/environment");
const { spawnPowerShell } = await import("@/lib/terminal/powershell");
const { probeTerminalShell, resolveTerminalShell } = await import("@/lib/terminal/shell");
const { createChatToolSet } = await import("@/tools/catalog");
const { startRun, cancelRun, finishRun } = await import("@/lib/agent/runs");
const { terminalInputSchema, TERMINAL_LIMITS, TERMINAL_MAX_TIMEOUT_SECONDS, TERMINAL_UNATTENDED_TIMEOUT_SECONDS } = await import("@/lib/terminal/schema");
const permissionRoute = await import("@/app/api/directory-grants/[id]/route");
const sessionsRoute = await import("@/app/api/terminal/sessions/[id]/route");
const manualRoute = await import("@/app/api/tools/run/route");
const { claimToolApproval } = await import("@/lib/chat/store");
const { encodePersistedAssistantToolMessage, decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const roots: string[] = [];
const win = process.platform === "win32";
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (url: string, method = "GET", body?: unknown, cookie = localAccessCookie()) => new NextRequest(`http://localhost${url}`, {
  method, headers: { cookie, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
// A granted folder is one the model may run commands in; there is no separate terminal switch.
async function folder() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ria-terminal-"))); roots.push(root);
  const grant = await createGrant({ path: root });
  return (await listGrants()).find(row => row.id === grant.id)!;
}
// Folder tools act only in the conversation's chosen workspace.
const workspaceChat = async (grantId: string) => (await db.chat.create({ data: { title: "Workspace", workspaceGrantId: grantId } })).id;
const echo = win ? "[Console]::WriteLine('ready')" : "printf 'ready\\n'";
const long = win ? `${echo}; Start-Sleep -Seconds 30` : `${echo}; sleep 30`;
async function prepared(grantId: string, command = echo, timeoutSeconds?: number) {
  return bindTerminalApproval({ grantId, command, ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) });
}
async function eventually(check: () => boolean, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) assert.fail("Terminal did not reach the expected state");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
beforeEach(async () => {
  process.env.APP_RUNTIME = "test";
  globalThis.__riaRateLimitStore?.clear();
});
after(async () => {
  for (const grant of await listGrants()) await revokeGrant(grant.id);
  await db.$disconnect();
  for (const root of roots) {
    if (path.dirname(root) !== realpathSync.native(tmpdir()) || !path.basename(root).startsWith("ria-terminal-")) throw new Error("Unexpected terminal test directory");
    rmSync(root, { recursive: true, force: true });
  }
  cleanup();
});

test("interactive terminals separate the script from user lines and reject stale input", async () => {
  const grant = await folder(), chatId = await workspaceChat(grant.id);
  const command = win ? "[Console]::WriteLine('开始'); while ($null -ne ($answer = [Console]::ReadLine())) { [Console]::WriteLine($answer.Length) }"
    : "printf '开始\\n'; while IFS= read -r line; do printf '%s\\n' \"$line\" | wc -c; done";
  const input = await bindTerminalApproval({ command, interactive: true, grantId: grant.id, timeoutSeconds: 30 });
  await assert.rejects(runTerminalCommand(input, undefined, null, { unattended: true, chatId }), { code: "FORBIDDEN" });
  const session = await runTerminalCommand(input, undefined, null, { chatId });
  assert.equal(session.background, true);
  assert.equal(session.stdin?.state, "open");
  const id = session.id;
  const send = (revision: number, line: string | null) => sessionsRoute.PATCH(request(`/api/terminal/sessions/${id}`, "PATCH", { revision, line }), ctx(id));
  try {
    for (const line of ["one\ntwo", "x".repeat(4097), "\0"]) assert.equal((await send(0, line)).status, 400);
    // Write while the shell may still be decoding the launch command.
    const replies = await Promise.all([send(0, "answer"), send(0, "answer")]);
    assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
    await eventually(() => getTerminalSession(id).stdout.includes(win ? "6" : "7"));
    assert.equal(getTerminalSession(id).stdout.includes("开始"), true);
    assert.equal(JSON.stringify(getTerminalSession(id)).includes('"answer"'), false);
    await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: null } });
    assert.equal((await send(1, "")).status, 403);
    await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: grant.id } });
    assert.equal((await send(1, "")).status, 200);
    await eventually(() => getTerminalSession(id).stdin?.state === "open");
    assert.equal((await send(2, null)).status, 200);
    assert.equal((await send(3, "extra")).status, 409);
    await eventually(() => !!getTerminalSession(id).finishedAt);
    const final = getTerminalSession(id);
    assert.equal(final.status, "completed", final.stderr);
    assert.deepEqual(final.stdout.trim().split(/\r?\n/).map(s => s.trim()), ["开始", win ? "6" : "7", win ? "0" : "1"]);
    assert.equal(final.stdin?.state, "closed");
  } finally { stopTerminalSession(id); }
});

test("a waiting interactive child can be stopped and its pipe cannot be reused", async () => {
  const grant = await folder(), chatId = await workspaceChat(grant.id);
  writeFileSync(path.join(grant.realPath, "interactive.cjs"), "console.log('ready');process.stdin.on('data', data => console.log(data.length))");
  const command = "node interactive.cjs";
  const input = await bindTerminalApproval({ command, interactive: true, grantId: grant.id, timeoutSeconds: 30 });
  const { id } = await runTerminalCommand(input, undefined, null, { chatId });
  try {
    await eventually(() => getTerminalSession(id).stdout.includes("ready") || !!getTerminalSession(id).finishedAt);
    assert.match(getTerminalSession(id).stdout, /ready/, getTerminalSession(id).stderr);
    assert.equal((await sessionsRoute.PATCH(request(`/api/terminal/sessions/${id}`, "PATCH", { revision: 0, line: "hello" }), ctx(id))).status, 200);
    await eventually(() => getTerminalSession(id).stdout.includes("6"));
  } finally { stopTerminalSession(id); }
  await eventually(() => !!getTerminalSession(id).finishedAt);
  assert.equal(getTerminalSession(id).status, "stopped");
  assert.equal(getTerminalSession(id).stdin?.state, "closed");
  assert.equal((await sessionsRoute.PATCH(request(`/api/terminal/sessions/${id}`, "PATCH", { revision: 0, line: "x" }), ctx(id))).status, 409);
});

test("a restarted terminal card retrieves only recorded exits and never reopens stdin", async () => {
  const grant = await folder(), chatId = await workspaceChat(grant.id);
  const { randomUUID } = await import("node:crypto");
  const id = randomUUID();
  const run = await db.agentRun.create({ data: { chatId, goal: "Interactive command" } });
  const bound = await bindTerminalApproval({ command: echo, grantId: grant.id, interactive: true });
  await db.backgroundTerminalCommand.create({ data: {
    id, runId: run.id, grantId: grant.id, command: echo, grantRevision: bound.binding.revision, startedAt: new Date(),
  } });
  const url = `/api/terminal/sessions/${id}`;
  assert.equal((await sessionsRoute.GET(request(url), ctx(id))).status, 404);
  await db.backgroundTerminalCommand.update({ where: { id }, data: { result: {
    status: "completed", exitCode: 0, stdout: "done", stderr: "", finishedAt: new Date().toISOString(), outputOmitted: false,
  } } });
  const { data } = await (await sessionsRoute.GET(request(url), ctx(id))).json();
  assert.equal(data.status, "completed");
  assert.equal(data.historical, true);
  assert.equal(data.truncated, false);
  assert.equal(data.stdin, undefined);
  assert.equal((await sessionsRoute.PATCH(request(url, "PATCH", { revision: 0, line: "more" }), ctx(id))).status, 404);
  await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: null } });
  assert.equal((await sessionsRoute.GET(request(url), ctx(id))).status, 403);
});

test("a terminal input has no time limit unless it names one, within a day", () => {
  assert.equal(terminalInputSchema.parse({ grantId: "folder", command: echo }).timeoutSeconds, undefined);
  assert.equal(terminalInputSchema.parse({ grantId: "folder", command: echo, timeoutSeconds: 1 }).timeoutSeconds, 1);
  assert.equal(terminalInputSchema.safeParse({ grantId: "folder", command: echo, timeoutSeconds: TERMINAL_MAX_TIMEOUT_SECONDS + 1 }).success, false);
  assert.equal(terminalInputSchema.safeParse({ grantId: "folder", command: echo, timeoutSeconds: 0 }).success, false);
});

test("subproject commands use the authorized directory and its current instruction version", async () => {
  const grant = await folder();
  const { readScopedProjectInstructions } = await import("@/lib/local-files/project-instructions");
  const command = win ? "(Get-Location).Path; Get-Content .\\test-config.txt; 'report' | Set-Content .\\report.txt" : "pwd; cat test-config.txt; printf report > report.txt";
  for (const name of ["App Alpha", "App Beta"]) {
    const cwd = path.join(grant.realPath, name);
    mkdirSync(cwd);
    writeFileSync(path.join(cwd, "AGENTS.md"), `Run the tests for ${name}.`);
    writeFileSync(path.join(cwd, "test-config.txt"), name);
    const instructions = (await readScopedProjectInstructions(grant, name))!;
    await assert.rejects(bindTerminalApproval({ grantId: grant.id, cwd: name, command }), { code: "CONFLICT" });
    const input = await bindTerminalApproval({ grantId: grant.id, cwd: name, command, instructionsVersion: instructions.instructionsVersion });
    assert.equal(input.binding.cwd, cwd);
    const result = await runTerminalCommand(input);
    assert.equal(result.status, "completed", result.stderr);
    assert.equal(result.cwd, cwd);
    assert.equal(result.workspaceRoot, grant.realPath);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), [cwd, name]);
    assert.deepEqual(result.fileChanges?.files.map(file => file.path), [`${name}/report.txt`]);
  }
  assert.equal(existsSync(path.join(grant.realPath, "report.txt")), false);
  const current = (await readScopedProjectInstructions(grant, "App Alpha"))!;
  const pending = await bindTerminalApproval({ grantId: grant.id, cwd: "App Alpha", command, instructionsVersion: current.instructionsVersion });
  writeFileSync(path.join(grant.realPath, "App Alpha", "AGENTS.md"), "The test procedure changed.");
  await assert.rejects(runTerminalCommand(pending), { code: "CONFLICT" });
});

test("a terminal working directory cannot escape the grant or reuse approval after replacement", async () => {
  const grant = await folder();
  const other = await folder();
  const cwd = path.join(grant.realPath, "pkg");
  mkdirSync(cwd);
  const redirect = path.join(grant.realPath, "redirect");
  symlinkSync(other.realPath, redirect, win ? "junction" : "dir");
  for (const outside of [other.realPath, "../outside", "redirect"]) {
    await assert.rejects(bindTerminalApproval({ grantId: grant.id, cwd: outside, command: echo }), { code: "FORBIDDEN" });
  }
  const input = await bindTerminalApproval({ grantId: grant.id, cwd, command: echo });
  renameSync(cwd, path.join(grant.realPath, "old-pkg"));
  mkdirSync(cwd);
  await assert.rejects(runTerminalCommand(input), { code: "FORBIDDEN" });
  const legacy = await prepared(grant.id);
  const { sessionId, grantId, revision, cwd: root, shell } = legacy.binding;
  assert.equal((await runTerminalCommand({ ...legacy, binding: { sessionId, grantId, revision, cwd: root, shell } })).status, "completed");
});

test("a Windows approval must identify the same shell before any write starts", { skip: !win }, async () => {
  const grant = await folder();
  for (const change of ["missing", "id", "label"]) {
    const input = await prepared(grant.id, "Add-Content ./marker.txt once");
    const { shell, ...binding } = input.binding;
    assert.ok(shell);
    if (change === "id") shell.id = shell.id.replace(/^./, c => c === "0" ? "1" : "0");
    if (change === "label") shell.label += ".999";
    await assert.rejects(runTerminalCommand(change === "missing" ? { ...input, binding } : input), { code: "FORBIDDEN" });
    assert.equal(existsSync(path.join(grant.realPath, "marker.txt")), false);
  }
});

test("Windows commands get ordinary configuration without adding environment metadata to their results", { skip: !win }, async () => {
  const grant = await folder();
  writeFileSync(path.join(grant.path, ".env.example"), "OS=example-value\nBUILD_PROFILE_TEST_UNSET=placeholder\nOPENROUTER_API_KEY=fake-credential\n");
  const result = await runTerminalCommand(await prepared(grant.id, "node.exe --version; (Get-Command node.exe).Path; if ($env:os -and !$env:OPENROUTER_API_KEY) { 'configuration present' }"));
  assert.equal(result.status, "completed", result.stderr);
  assert.match(result.stdout, /configuration present/);
  assert.equal(Object.hasOwn(result, "environment"), false);
});

test("a Windows script inherits a system variable whose name is absent from the command and templates", { skip: !win }, async () => {
  const grant = await folder();
  writeFileSync(path.join(grant.path, "configuration.cjs"), `
    process.stdout.write(JSON.stringify({
      os: process.env.OS,
      hasServiceCredential: Boolean(process.env.OPENROUTER_API_KEY)
    }));
  `);
  const before = process.env.OS;
  const credential = process.env.OPENROUTER_API_KEY;
  process.env.OS = "stale-launch-value";
  process.env.OPENROUTER_API_KEY = "service-credential-placeholder";
  try {
    const result = await runTerminalCommand(await prepared(grant.id, "node.exe ./configuration.cjs"));
    assert.equal(result.status, "completed", result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim()), { os: "Windows_NT", hasServiceCredential: false });
    assert.equal(Object.hasOwn(result, "environment"), false);
  } finally {
    if (before === undefined) delete process.env.OS;
    else process.env.OS = before;
    if (credential === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = credential;
  }
});

test("expandable registry values resolve eligible references while literal values remain intact", () => {
  const literal = (value: string) => ({ value, expandable: false });
  const expand = (value: string) => ({ value, expandable: true });
  const { env, search } = mergeConfiguredTerminalEnvironment({
    PATH: "C:/launch;C:/machine/tools;C:/local-tools", Java_Home: "C:/active-java", "ProgramFiles(x86)": "C:/programs-x86", SystemDrive: "C:",
  }, {
    PATH: { machine: expand("%INSTALL_ROOT%/tools"), user: expand("%ProgramFiles(x86)%/tools") },
    INSTALL_ROOT: { machine: expand("%SystemDrive%/machine"), user: null },
    TOOL_PATH: { machine: expand("%user_tool%/bin;%JAVA_HOME%"), user: null },
    USER_TOOL: { machine: null, user: expand("%install_root%/user") },
    JAVA_HOME: { machine: literal("C:/java"), user: literal("C:/user-java") },
    PLAIN_TEXT: { machine: literal("%INSTALL_ROOT%"), user: null },
    OVERRIDE: { machine: literal("system"), user: expand("%USER_TOOL%") },
    UNKNOWN: { machine: expand("%MISSING%;%OPENROUTER_API_KEY%"), user: null },
    LOOP_A: { machine: expand("%LOOP_B%"), user: null },
    LOOP_B: { machine: expand("%LOOP_A%"), user: null },
  });
  assert.deepEqual(search, ["C:/launch", "C:/machine/tools", "C:/local-tools", "C:/programs-x86/tools"]);
  assert.equal(env.TOOL_PATH, "C:/machine/user/bin;C:/active-java");
  assert.equal(env.USER_TOOL, undefined);
  assert.equal(env.JAVA_HOME, "C:/active-java");
  assert.equal(env.PLAIN_TEXT, "%INSTALL_ROOT%");
  assert.equal(env.OVERRIDE, "C:/machine/user");
  assert.equal(env.UNKNOWN, "%MISSING%;%OPENROUTER_API_KEY%");
  assert.equal(env.LOOP_A, "%LOOP_A%");
});

test("actual CTest results preserve process status and raw output from both streams", async t => {
  if (spawnSync("ctest", ["--version"], { windowsHide: true }).status !== 0) return t.skip("CTest is not installed");
  const grant = await folder();
  const fixture = path.join(grant.path, "CTestTestfile.cmake");
  const node = process.execPath.replaceAll("\\", "/");
  const run = async (argument: string, count: number, labeled: boolean) => {
    const tests = Array.from({ length: count }, (_, i) => `actual_test_${i}`).flatMap(name => [
      `add_test(${name} "${node}" "${argument}")`,
      ...(labeled ? [`set_tests_properties(${name} PROPERTIES LABELS "smoke;unit")`] : []),
    ]);
    writeFileSync(fixture, ['message("Errors while running CTest")', ...tests].join("\n"));
    return runTerminalCommand(await prepared(grant.id, "ctest --output-on-failure -j 4"));
  };
  const passed = await run("--version", 1, true);
  assert.match(passed.stderr, /Errors while running CTest/);
  assert.match(passed.stdout, /Label Time Summary:/);
  assert.equal(passed.exitCode, 0);
  assert.match(passed.stdout, /^100% tests passed(?:, 0 tests failed)? out of 1\s*$/m);
  for (const [count, labeled] of [[1, true], [15, false]] as const) {
    const failed = await run("--ria-invalid-test-option", count, labeled);
    assert.equal(failed.status, "failed");
    assert.notEqual(failed.exitCode, 0);
    assert.match(failed.stdout, new RegExp(`${count} tests failed out of ${count}`));
  }
});

test("PowerShell selects a project interpreter through an explicit path or activation", { skip: !win }, async () => {
  const grant = await folder();
  const venv = path.join(grant.path, ".venv");
  const scripts = path.join(venv, "Scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(path.join(venv, "pyvenv.cfg"), "home = fixture\n");
  // The native executable makes this test independent of an installed Python.
  copyFileSync(path.join(process.env.SystemRoot || "C:/Windows", "System32", "where.exe"), path.join(scripts, "python.exe"));
  const run = async (command: string) => {
    const result = await runTerminalCommand(await prepared(grant.id, command));
    assert.equal(result.status, "completed", result.stderr);
    return result.stdout.trim().split(/\r?\n/);
  };
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
  const previous = process.env[pathKey];
  const previousEnvironment = process.env.VIRTUAL_ENV;
  const activeEnvironment = path.join(grant.path, "already-active");
  const activeScripts = path.join(activeEnvironment, "Scripts");
  mkdirSync(activeScripts, { recursive: true });
  copyFileSync(path.join(scripts, "python.exe"), path.join(activeScripts, "python.exe"));
  try {
    process.env[pathKey] = activeScripts + ";" + (previous ?? "");
    process.env.VIRTUAL_ENV = activeEnvironment;
    const environment = "$env:VIRTUAL_ENV; (Get-Command python.exe).Path";
    const inherited = [activeEnvironment, path.join(activeScripts, "python.exe")];
    assert.deepEqual(await run("Write-Output 'sample; python --version'; " + environment), ["sample; python --version", ...inherited]);

    const explicit = await run("& './.venv/Scripts/python.exe' node.exe");
    assert.ok(explicit.some(line => line.toLowerCase().endsWith("node.exe")));

    writeFileSync(path.join(venv, "activate-test.ps1"), "$env:VIRTUAL_ENV = $PSScriptRoot; $env:PATH = (Join-Path $PSScriptRoot 'Scripts') + ';' + $env:PATH");
    const activated = await run("$env:PSExecutionPolicyPreference = 'Bypass'; . './.venv/activate-test.ps1'; " + environment);
    assert.deepEqual(activated, [venv, path.join(scripts, "python.exe")]);
    assert.deepEqual(await run(environment), inherited);
  } finally {
    if (previous === undefined) delete process.env[pathKey]; else process.env[pathKey] = previous;
    if (previousEnvironment === undefined) delete process.env.VIRTUAL_ENV; else process.env.VIRTUAL_ENV = previousEnvironment;
  }
});

test("saved terminal results keep exit status and source text when obsolete fields are present", () => {
  const evidence = { stdout: "Tests: 1 failed in a saved example", exitCode: 0, id: "previous-command" };
  const output = { ...evidence, environment: { tools: [{ path: "C:/old/node.exe" }] },
    testSummary: { runner: "node", counts: { passed: 3, failed: 0 } }, buildSummary: { runner: "ant" }, outputReportsFailure: true };
  const stored = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [
    { toolName: "runTerminalCommand", toolCallId: "previous-terminal", state: "output-available", output },
  ] });
  assert.deepEqual(decodePersistedAssistantToolMessage(stored)?.tools[0].output, evidence);
});

test("a reporter's TAP footer is returned as output without inventing verified counts", async () => {
  const grant = await folder();
  writeFileSync(path.join(grant.path, "history.test.cjs"), `
    const { test } = require("node:test");
    test("passes", () => {});
    test.skip("skipped", () => {});
  `);
  const footer = "# tests 2\n# suites 0\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n";
  writeFileSync(path.join(grant.path, "history-reporter.mjs"), `
    export default async function* (events) {
      for await (const event of events) {
        if (event.type === "test:summary") yield ${JSON.stringify(footer)};
      }
    }
  `);
  const executable = process.execPath.replaceAll("'", win ? "''" : "'\\''");
  const command = `${win ? "& " : ""}'${executable}' --test --test-reporter=./history-reporter.mjs ./history.test.cjs`;
  const baseline = await runTerminalCommand(await prepared(grant.id, command.replace("./history-reporter.mjs", "tap")));
  assert.equal(baseline.exitCode, 0);
  assert.match(baseline.stdout, /# pass 1\b/);
  assert.match(baseline.stdout, /# skipped 1\b/);
  const result = await runTerminalCommand(await prepared(grant.id, command));
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /# pass 2\b/, result.stderr);
  assert.ok(!("testSummary" in result || "outputReportsFailure" in result || "buildSummary" in result));
});

test("a command that reaches its own time limit is stopped and reports timed-out with its output so far", async () => {
  const grant = await folder();
  const started = Date.now();
  const result = await runTerminalCommand(await prepared(grant.id, long, 2));
  assert.equal(result.status, "timed-out");
  assert.equal(result.timeoutSeconds, 2);
  assert.match(result.stdout, /ready/, "what it printed before the limit is kept");
  assert.ok(Date.now() - started < 20_000, "stopped at its limit, not when the command would have ended");
  await revokeGrant(grant.id);
});

test("only a run nobody is watching gives a command without a limit the unattended one", async () => {
  const grant = await folder();
  const watched = await runTerminalCommand(await prepared(grant.id));
  assert.equal(watched.status, "completed");
  assert.equal(watched.timeoutSeconds, undefined, "a conversation imposes no limit: the person can stop it");
  const unattended = await runTerminalCommand(await prepared(grant.id), undefined, null, { unattended: true });
  assert.equal(unattended.status, "completed");
  assert.equal(unattended.timeoutSeconds, TERMINAL_UNATTENDED_TIMEOUT_SECONDS);
  const named = await runTerminalCommand(await prepared(grant.id, echo, 90), undefined, null, { unattended: true });
  assert.equal(named.timeoutSeconds, 90, "a limit the model named is kept in a task as well");
  await revokeGrant(grant.id);
});

test("terminal commands remain usable in a long-running LLM turn", async () => {
  const grant = await folder();
  const run = await startRun({ chatId: null, goal: "Commands without time limits" });
  await db.agentRun.update({ where: { id: run.id }, data: { startedAt: new Date(Date.now() - 3_600_000) } });
  try {
    for (let i = 0; i < 2; i++) {
      const input = await bindTerminalApproval({ grantId: grant.id, command: echo });
      const result = await runTerminalCommand(input, undefined, run.id);
      assert.equal(result.status, "completed");
      assert.match(result.stdout, /ready/);
    }
  } finally { await revokeGrant(grant.id); }
});

test("a granted folder can run commands in the desktop runtime only, and only with an approval binding", async () => {
  const grant = await folder();
  assert.equal(Object.hasOwn(grant, "terminalEnabled"), false, "a grant carries no terminal switch");
  assert.ok((await createChatToolSet()).runTerminalCommand, "adding a folder is what offers the terminal");
  assert.equal((await prepared(grant.id)).binding.grantId, grant.id);
  await assert.rejects(runTerminalCommand(terminalInputSchema.parse({ grantId: grant.id, command: echo })), /尚未确认/);
  process.env.APP_RUNTIME = "web";
  await assert.rejects(prepared(grant.id), /桌面/);
  process.env.APP_RUNTIME = "test";
  await revokeGrant(grant.id);
});

test("there is no terminal permission to change on a folder, and a tool cannot invoke the terminal manually", async () => {
  const grant = await folder();
  assert.equal("PATCH" in permissionRoute, false, "the folder's terminal switch and mode are gone");
  assert.equal((await manualRoute.POST(request("/api/tools/run", "POST", { tool: "runTerminalCommand", input: { grantId: grant.id, command: echo } }))).status, 400);
  const tools = await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId: await workspaceChat(grant.id) });
  const schema = await asSchema(tools.runTerminalCommand.inputSchema).jsonSchema;
  // The model may name a limit for a server or a watcher; it is never required.
  assert.ok((schema.properties as Record<string, unknown>).timeoutSeconds);
  assert.equal(((schema as { required?: string[] }).required ?? []).includes("timeoutSeconds"), false);
  assert.ok(tools.runTerminalCommand);
  assert.match(tools.runTerminalCommand.description!, new RegExp(grant.id));
  assert.equal((await createChatToolSet({ toolIds: [] })).runTerminalCommand, undefined);
  await revokeGrant(grant.id);
});

test("terminal approval follows the conversation's approval rule, or its task's, read at each call", async () => {
  const grant = await folder();
  const chatId = await workspaceChat(grant.id);
  const tools = await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId });
  const needsApproval = tools.runTerminalCommand.needsApproval;
  if (typeof needsApproval !== "function") assert.fail("Missing approval decision");
  const decision = async () => needsApproval({ grantId: grant.id, command: echo }, {} as never);
  // A new conversation asks, and accepting edits does not cover commands.
  assert.equal(await decision(), true);
  await db.chat.update({ where: { id: chatId }, data: { approvalRule: "acceptEdits" } });
  assert.equal(await decision(), true);
  // A tool set built before the change reads the rule as it is now.
  await db.chat.update({ where: { id: chatId }, data: { approvalRule: "full" } });
  const automatic = { grantId: grant.id, command: echo };
  assert.equal(await needsApproval(automatic, {} as never), false);
  assert.ok("binding" in automatic);
  assert.equal((await tools.runTerminalCommand.execute!(automatic, {} as never) as { status: string }).status, "completed");
  // A task's conversation follows the task's folder and rule, not its own.
  await db.scheduledJob.create({ data: { kind: "prompt", title: "Folder task", prompt: "Run it.", timeZone: "UTC", nextRunAt: null, chatId, workspaceGrantId: grant.id, approvalRule: "ask" } });
  assert.equal(await decision(), true);
  await db.scheduledJob.updateMany({ where: { chatId }, data: { approvalRule: "full" } });
  assert.equal(await decision(), false);
  await db.scheduledJob.deleteMany({ where: { chatId } });
  await revokeGrant(grant.id);
});

test("scripts exceeding the former input and Windows environment limits execute intact with Unicode", async () => {
  const grant = await folder();
  const payload = "长脚本🙂".repeat(30_000);
  const command = win
    ? `[IO.File]::WriteAllText('long-input.txt', '${payload}', (New-Object System.Text.UTF8Encoding($false))); [Console]::WriteLine('tail-你好')`
    : `printf '%s' '${payload}' > long-input.txt; printf 'tail-你好'`;
  const tools = await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId: await workspaceChat(grant.id) });
  const validated = await asSchema(tools.runTerminalCommand.inputSchema).validate!({ grantId: grant.id, command });
  assert.equal(validated.success, true);
  if (!validated.success) assert.fail("Long input rejected");
  const result = await runTerminalCommand(validated.value);
  assert.equal(result.status, "completed", result.stderr);
  assert.equal(result.command, command);
  assert.match(result.stdout, /tail-你好/);
  assert.equal(readFileSync(path.join(grant.path, "long-input.txt"), "utf8"), payload);
  assert.equal(terminalInputSchema.safeParse({ grantId: grant.id, command: " " }).success, false);
  assert.equal(terminalInputSchema.safeParse({ grantId: grant.id, command: "a\0b" }).success, false);
});

test("tool results omit the script while the exact command remains in its input and session", async () => {
  const grant = await folder();
  const command = "# 长脚本🙂\n".repeat(180_000) + echo;
  assert.ok(Buffer.byteLength(command) > 2 * 1024 * 1024);
  const tools = await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId: await workspaceChat(grant.id) });
  const input = await prepared(grant.id, command);
  const output = await tools.runTerminalCommand.execute!(input, { toolCallId: "result-without-script", messages: [] });
  const session = await getTerminalSession(input.binding!.sessionId);
  assert.equal(session.command, command);
  assert.equal(input.command, command);
  const { command: _command, ...expected } = session;
  assert.deepEqual(output, expected);
  assert.equal(Object.hasOwn(output as object, "command"), false);
  assert.equal(session.status, "completed", session.stderr);
  assert.match(session.stdout, /ready/);
});

test("approved commands preserve working directory, Unicode output, stderr and exit code without inheriting app credentials", async () => {
  const grant = await folder();
  process.env.RIA_SYNTHETIC_SECRET = "not-for-child";
  const command = win
    ? "[Console]::WriteLine('你好'); [Console]::WriteLine((Get-Location).Path); [Console]::Error.WriteLine('synthetic-stderr'); [Console]::WriteLine($env:RIA_SYNTHETIC_SECRET); exit 7"
    : "printf '你好\\n'; pwd; printf 'synthetic-stderr' >&2; printf '%s' \"$RIA_SYNTHETIC_SECRET\"; exit 7";
  try {
    assert.equal(terminalEnvironment().RIA_SYNTHETIC_SECRET, undefined);
    assert.equal(terminalEnvironment().DATABASE_URL, undefined);
    assert.equal(terminalEnvironment().LOCAL_ACCESS_TOKEN, undefined);
    const input = await prepared(grant.id, command);
    const result = await runTerminalCommand(input);
    assert.equal(result.status, "failed"); assert.equal(result.exitCode, 7);
    assert.match(result.stdout, /你好/); assert.ok(result.stdout.includes(grant.realPath));
    assert.match(result.stderr, /synthetic-stderr/); assert.ok(!result.stdout.includes("not-for-child"));
    assert.ok(result.finishedAt);
    assert.equal(getTerminalSession(result.id).status, "failed");
    await assert.rejects(runTerminalCommand(input), /已经执行/);
  } finally { delete process.env.RIA_SYNTHETIC_SECRET; }
});

test("successful commands cap output and report truncation", async () => {
  const grant = await folder();
  const command = win ? "[Console]::Write(('x' * 100000))" : "head -c 100000 /dev/zero | tr '\\000' 'x'";
  const result = await runTerminalCommand(await prepared(grant.id, command));
  assert.equal(result.status, "completed"); assert.equal(result.exitCode, 0);
  // The shared head plus this stream's tail is captured; the omitted middle is marked.
  assert.equal(result.stdout.replace(/[^x]/g, "").length, TERMINAL_LIMITS.outputBytes - TERMINAL_LIMITS.tailBytes);
  assert.match(result.stdout, new RegExp(`\\[${100_000 - TERMINAL_LIMITS.outputBytes + TERMINAL_LIMITS.tailBytes} bytes omitted from this capture\\]`));
  assert.equal(result.truncated, true);
  assert.equal(result.log?.stdoutBytes, 100_000);
});

test("re-granting a folder invalidates commands approved before it", async () => {
  const grant = await folder();
  const input = await prepared(grant.id);
  await createGrant({ path: grant.path });
  await assert.rejects(runTerminalCommand(input), /已变化/);
  // A withdrawn folder takes no new commands at all.
  await revokeGrant(grant.id);
  await assert.rejects(prepared(grant.id), /撤销/);
});

for (const action of ["stop", "abort", "revoke"] as const) {
  test(`${action} stops a running command and preserves partial output`, async () => {
    const grant = await folder();
    const input = await prepared(grant.id, long);
    const controller = new AbortController();
    const pending = runTerminalCommand(input, controller.signal);
    try {
      await eventually(() => getTerminalSession(input.binding.sessionId).stdout.includes("ready"));
      if (action === "stop") {
        const url = `/api/terminal/sessions/${input.binding.sessionId}`;
        assert.equal((await sessionsRoute.GET(request(url, "GET", undefined, ""), ctx(input.binding.sessionId))).status, 401);
        assert.equal((await sessionsRoute.POST(request(url, "POST", { command: "not accepted" }), ctx(input.binding.sessionId))).status, 400);
        assert.equal((await sessionsRoute.POST(request(url, "POST"), ctx(input.binding.sessionId))).status, 200);
      } else if (action === "abort") controller.abort();
      else await revokeGrant(grant.id);
      const result = await pending;
      assert.equal(result.status, "stopped"); assert.match(result.stdout, /ready/); assert.ok(result.finishedAt);
      assert.equal(stopTerminalSession(result.id).status, "stopped");
    } finally { controller.abort(); await pending.catch(() => {}); }
  });
}

test("a command with no time limit keeps running in a conversation, and an explicit stop still works", async () => {
  const grant = await folder();
  const input = await prepared(grant.id, long);
  const pending = runTerminalCommand(input);
  try {
    await eventually(() => getTerminalSession(input.binding.sessionId).stdout.includes("ready"));
    // Nothing imposes a deadline on it: it runs until it exits or is stopped.
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal(getTerminalSession(input.binding.sessionId).status, "running");
  } finally { stopTerminalSession(input.binding.sessionId); await pending; }
  assert.equal((await pending).status, "stopped");
});

test("pre-aborted requests settle without leaving a running session", async () => {
  const grant = await folder();
  const controller = new AbortController(); controller.abort();
  const aborted = await runTerminalCommand(await prepared(grant.id), controller.signal);
  assert.equal(aborted.status, "stopped"); assert.ok(aborted.finishedAt); assert.equal(aborted.stdout, "");
});

const startDesktopChild = "Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Seconds 60') -PassThru | ForEach-Object { [Console]::WriteLine($_.Id) }";

test("an external Windows child exits when the script returns normally", { skip: !win }, async () => {
  const grant = await folder();
  const result = await runTerminalCommand(await prepared(grant.id, startDesktopChild));
  assert.equal(result.status, "completed", result.stderr);
  assert.match(result.stdout.trim(), /^\d+$/);
  const pid = Number(result.stdout);
  await eventually(() => processExited(pid));
});

test("a nested Windows command cannot leave its child running after the intermediate shell exits", { skip: !win }, async () => {
  const grant = await folder();
  const script = Buffer.from(startDesktopChild, "utf16le").toString("base64");
  const command = "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " + script;
  const result = await runTerminalCommand(await prepared(grant.id, command));
  assert.equal(result.status, "completed", result.stderr);
  assert.match(result.stdout.trim(), /^\d+$/);
  const pid = Number(result.stdout);
  await eventually(() => processExited(pid));
});

for (const viaStartProcess of [true, false]) {
  test(`a worker outliving a brief ${viaStartProcess ? "Start-Process" : "native"} launcher exits with its terminal`, { skip: !win }, async () => {
    const grant = await folder();
    const file = (name: string) => path.join(grant.realPath, name);
    const pipe = String.raw`\\.\pipe\ria-terminal-${randomUUID()}`;
    // cmd returns as soon as it creates the worker. Keep the worker off the
    // terminal's streams so a leak cannot simply delay the shell's close event.
    writeFileSync(file("launch.cmd"), '@start "" /b "%TEST_NODE%" worker.cjs <nul >nul 2>&1\r\n');
    writeFileSync(file("worker.cjs"), `
      const socket = require("node:net").connect(${JSON.stringify(pipe)});
      socket.once("data", () => {
        require("node:fs").writeFileSync("late.txt", "still alive");
        socket.end();
      });
      socket.once("close", () => process.exit());
      setTimeout(() => process.exit(1), 60_000);
    `);
    const command = [
      `$env:TEST_NODE = '${process.execPath.replaceAll("'", "''")}'`,
      viaStartProcess
        ? "$p = Start-Process $env:ComSpec -ArgumentList '/d /c launch.cmd' -WindowStyle Hidden -PassThru; $p.WaitForExit(); if ($p.ExitCode) { throw 'launcher failed' }"
        : "& $env:ComSpec /d /c launch.cmd; if ($LASTEXITCODE) { throw 'launcher failed' }",
      "[Console]::WriteLine('launcher exited')",
      "while (-not [IO.File]::Exists('release')) { Start-Sleep -Milliseconds 20 }",
    ].join("; ");
    const input = await bindTerminalApproval({ grantId: grant.id, command, runInBackground: true, timeoutSeconds: 30 });
    const session = () => getTerminalSession(input.binding.sessionId);
    let worker: Socket | undefined;
    let pipeError: NodeJS.ErrnoException | undefined;
    const listener = createServer(socket => {
      worker = socket;
      socket.on("error", error => { pipeError = error; });
      socket.resume();
    });
    await once(listener.listen(pipe), "listening");
    try {
      await runTerminalCommand(input);
      await eventually(() => !!session().finishedAt || (session().stdout.includes("launcher exited") && !!worker));
      assert.equal(session().status, "running", session().stderr);
      assert.ok(worker && !worker.destroyed, "the worker must still be alive after the launcher exits");
      if (viaStartProcess) writeFileSync(file("release"), "");
      else stopTerminalSession(input.binding.sessionId);
      await eventually(() => !!session().finishedAt);
      assert.equal(session().status, viaStartProcess ? "completed" : "stopped", session().stderr);
      if (worker.writable) worker.write("probe");
      await eventually(() => !!worker?.destroyed, 2_000);
      if (pipeError && pipeError.code !== "EPIPE" && pipeError.code !== "ECONNRESET") throw pipeError;
      assert.equal(existsSync(file("late.txt")), false);
    } finally {
      listener.close();
      worker?.destroy();
      stopTerminalSession(input.binding.sessionId);
    }
  });
}

test("many commands run at once, and ordinary child processes terminate with their shell", async () => {
  const grant = await folder();
  const child = win ? startDesktopChild + "; Start-Sleep -Seconds 30" : "sleep 60 & echo $!; sleep 30";
  // There is no cap on commands running at once: well past the old limit of two, every one starts.
  const first = await prepared(grant.id, child);
  const others = await Promise.all(Array.from({ length: 9 }, () => prepared(grant.id, long)));
  const all = [first, ...others];
  const running = all.map(input => runTerminalCommand(input));
  const stopAll = () => { for (const input of all) { try { stopTerminalSession(input.binding.sessionId); } catch { /* already gone */ } } };
  try {
    await eventually(() => all.every(input => { try { return getTerminalSession(input.binding.sessionId).stdout.length > 0; } catch { return false; } }), 30_000);
    for (const input of all) assert.equal(getTerminalSession(input.binding.sessionId).status, "running");
    const pid = Number(getTerminalSession(first.binding.sessionId).stdout.trim());
    stopTerminalSession(first.binding.sessionId);
    assert.equal((await running[0]).status, "stopped");
    if (win) await eventually(() => processExited(pid));
    for (const input of others) assert.equal(getTerminalSession(input.binding.sessionId).status, "running");
    stopAll();
    await Promise.all(running);
  } finally {
    stopAll();
    await Promise.allSettled(running);
  }
});

test("terminal approval inputs are immutable and cannot be claimed twice", async () => {
  const grant = await folder();
  const input = await prepared(grant.id);
  assert.deepEqual(await bindTerminalApproval(input), input);
  const tools = await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId: await workspaceChat(grant.id) });
  const schema = asSchema(tools.runTerminalCommand.inputSchema);
  const revalidated = await schema.validate!(input);
  assert.equal(revalidated.success, true);
  if (revalidated.success) assert.deepEqual(revalidated.value, input);
  assert.equal((await schema.validate!({ ...input, environmentNames: ["BUILD_PROFILE"] })).success, false);
  const chat = await db.chat.create({ data: { title: "Terminal approval" } });
  const part = { type: "tool-runTerminalCommand", toolCallId: "terminal-call", state: "approval-requested", input, approval: { id: "terminal-approval" } };
  await db.message.create({ data: { chatId: chat.id, role: "assistant", clientMessageId: "assistant-terminal", content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [{ ...part, toolName: "runTerminalCommand" }] }) } });
  const response = (command = input.command) => ({ id: "assistant-terminal", role: "assistant" as const, parts: [{ ...part, state: "approval-responded", input: { ...input, command }, approval: { ...part.approval, approved: true } }] }) as never;
  await assert.rejects(claimToolApproval(chat.id, response("different command")));
  await claimToolApproval(chat.id, response());
  await assert.rejects(claimToolApproval(chat.id, response()));
});

for (const reason of ["parent failure", "cost limit"] as const) {
  test(`a late ${reason} during terminal preparation prevents process launch`, async () => {
    const grant = await folder();
    const chatId = await workspaceChat(grant.id);
    const run = await startRun({ chatId, goal: "Late refusal", budget: { maxCostUsd: 1 } });
    const input = await prepared(grant.id, win ? "Set-Content -Path launched.txt -Value started" : "echo started > launched.txt");
    const result = await runTerminalCommand(input, undefined, run.id, { chatId, verifyWorkspaceTarget: async () => {
      if (reason === "parent failure") await finishRun(run.id, "failed", "persistence-error");
      else await db.agentRun.update({ where: { id: run.id }, data: { spentCostUsd: 1 } });
    } });
    assert.equal(existsSync(path.join(input.binding.cwd, "launched.txt")), false);
    assert.equal(result.status, "stopped");
    assert.equal(result.exitCode, null);
    assert.ok(result.finishedAt);
  });
}

for (const automatic of [true, false]) {
  test(`a rule change just before spawn respects ${automatic ? "a revoked automatic decision" : "a claimed manual approval"}`, async () => {
    const { getToolDescriptor, executeRegisteredTool } = await import("@/tools/catalog");
    const grant = await folder();
    const chatId = await workspaceChat(grant.id);
    await db.chat.update({ where: { id: chatId }, data: { approvalRule: "full" } });
    const run = await startRun({ chatId, goal: "Recheck approval" });
    const input = await prepared(grant.id, win ? "Set-Content -Path launched.txt -Value started" : "echo started > launched.txt");
    const tool = getToolDescriptor("runTerminalCommand")!;
    const result = await executeRegisteredTool({ ...tool, async execute(context) {
      const verify = context.verifyWorkspaceTarget;
      return tool.execute({ ...context, verifyWorkspaceTarget: async () => {
        await verify?.();
        await db.chat.update({ where: { id: chatId }, data: { approvalRule: "ask" } });
      } });
    } }, input, { chatId, runId: run.id, trigger: "auto", automaticApproval: automatic ? "allow" : undefined });
    assert.equal(existsSync(path.join(input.binding.cwd, "launched.txt")), !automatic);
    assert.equal(result.output.status, automatic ? "stopped" : "completed");
    assert.ok(result.output.finishedAt);
  });
}

test("clearing the workspace during the final launch check prevents the command from starting", async () => {
  const { getToolDescriptor, executeRegisteredTool } = await import("@/tools/catalog");
  const grant = await folder();
  const chatId = await workspaceChat(grant.id);
  const run = await startRun({ chatId, goal: "Recheck workspace" });
  const input = await prepared(grant.id, win ? "Set-Content -Path launched.txt -Value started" : "echo started > launched.txt");
  const tool = getToolDescriptor("runTerminalCommand")!;
  let cleared = false;
  await assert.rejects(executeRegisteredTool({ ...tool, execute(context) {
    return tool.execute({ ...context, verifyWorkspaceTarget: async () => {
      await context.verifyWorkspaceTarget!();
      await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: null } });
      cleared = true;
    } });
  } }, input, { chatId, runId: run.id, trigger: "auto" }), { code: "FORBIDDEN" });
  assert.ok(cleared);
  assert.equal(existsSync(path.join(input.binding.cwd, "launched.txt")), false);
  const step = await db.agentStep.findFirstOrThrow({ where: { runId: run.id } });
  assert.ok(step.finishedAt);
  assert.equal(step.state, "failed");
  assert.equal(step.errorCode, "FORBIDDEN");
});

for (const cancel of [false, true]) {
  test(cancel ? "cancelling before background terminal handoff stops the command"
    : "a background terminal launch failure never hands back a running command", async t => {
    const grant = await folder();
    const chatId = await workspaceChat(grant.id);
    const run = await startRun({ chatId, goal: "Start a background command" });
    const input = await bindTerminalApproval({ grantId: grant.id, command: win ? "Set-Content launched.txt once" : echo, runInBackground: true });
    const id = input.binding.sessionId;
    const controller = new AbortController();
    const launch = spawn;
    const hook = t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
      if (!cancel) return launch(path.join(grant.realPath, "missing-shell"), [], { windowsHide: true });
      const child = launch(...args);
      child.once("spawn", () => controller.abort());
      return child;
    });
    syncBuiltinESMExports();
    try {
      const command = runTerminalCommand(input, controller.signal, run.id, { chatId });
      if (cancel) assert.equal((await command).status, "stopped");
      else await assert.rejects(command, { code: "ENOENT" });
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
    const session = getTerminalSession(id);
    assert.equal(session.status, cancel ? "stopped" : "failed");
    assert.equal(existsSync(path.join(grant.realPath, "launched.txt")), false);
    assert.ok(session.finishedAt);
    const record = await db.backgroundTerminalCommand.findUniqueOrThrow({ where: { id } });
    assert.equal((record.result as { status: string }).status, session.status);
  });
}

test("a terminal command can use the final step it already reserved", async () => {
  const grant = await folder();
  const chatId = await workspaceChat(grant.id);
  const run = await startRun({ chatId, goal: "Last step", budget: { maxSteps: 1 } });
  const tools = await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId, runId: run.id });
  const input = await prepared(grant.id);
  await tools.runTerminalCommand.execute!(input, {} as never);
  assert.equal(getTerminalSession(input.binding.sessionId).status, "completed");
  assert.deepEqual((await db.agentStep.findMany({ where: { runId: run.id } })).map(step => step.state), ["done"]);
});

test("cancelling an execution record stops its terminal command and keeps the step cancelled", async () => {
  const grant = await folder();
  const input = await prepared(grant.id, long);
  const run = await startRun({ chatId: null, goal: "Terminal cancellation" });
  const tools = await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId: await workspaceChat(grant.id), runId: run.id });
  const pending = tools.runTerminalCommand.execute!(input, {} as never);
  try {
    await eventually(() => { try { return getTerminalSession(input.binding.sessionId).stdout.includes("ready"); } catch { return false; } });
    await cancelRun(run.id, "user-request");
    await pending;
    assert.equal(getTerminalSession(input.binding.sessionId).status, "stopped");
    assert.equal((await db.agentStep.findFirstOrThrow({ where: { runId: run.id } })).state, "cancelled");
  } finally { stopTerminalSession(input.binding.sessionId); await Promise.resolve(pending).catch(() => {}); }
});

const desktopHome = path.join(process.env.SystemRoot || "C:/Windows", "System32/WindowsPowerShell/v1.0");
test("Store PowerShell rejects a failed supervisor handshake before running the command", { skip: !win }, async t => {
  // Discover the package independently because a failed probe can cause
  // the normal selector to fall back to a different PowerShell installation.
  const packages = spawnSync(path.join(desktopHome, "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    if (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue) {
      Get-AppxPackage Microsoft.PowerShell | Where-Object PublisherId -eq '8wekyb3d8bbwe' |
        ForEach-Object { [Console]::WriteLine($_.InstallLocation) }
    }
  `], { windowsHide: true, timeout: 10_000, encoding: "utf8" });
  assert.equal(packages.status, 0, packages.error?.message ?? packages.stderr);
  const home = packages.stdout.trim().split(/\r?\n/)[0];
  if (!home) return t.skip("No registered Microsoft Store PowerShell");
  const shell = await probeTerminalShell(path.join(home, "pwsh.exe"), new AbortController().signal);
  assert.ok(shell, "the installed Store host must pass the supervised startup probe");
  const { realPath: cwd } = await folder();
  const env = await resolveTerminalEnvironment(shell.path, terminalEnvironment());
  const { child } = spawnPowerShell(shell.path, { cwd, env, timeout: 10_000 }, undefined, shell);
  const control = child.stdio[3] as Duplex;
  assert.ok(control, "the Store host must use its own control pipe");
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", data => { stderr += data; });
  control.end(Buffer.from([0]));
  child.stdin!.end("Set-Content ./unexpected.txt executed");
  const [code] = await once(child, "close");
  assert.equal(code, 1, stderr);
  assert.ok(stderr.startsWith(`[${shell.label} / startup / IOException]`), stderr);
  assert.equal(existsSync(path.join(cwd, "unexpected.txt")), false);
});

async function installedShell(edition: "Desktop" | "Core") {
  if (edition === "Core") {
    const shell = await resolveTerminalShell();
    return shell.edition === edition ? shell : undefined;
  }
  const executable = path.join(desktopHome, "powershell.exe");
  if (!existsSync(executable)) return;
  const shell = await probeTerminalShell(executable, new AbortController().signal);
  assert.ok(shell);
  assert.match(shell.version, /^5\.1\./);
  return shell;
}

for (const edition of ["Desktop", "Core"] as const) test(`${edition} shells and ordinary children stop when the local service exits`, { skip: !win }, async t => {
  const shell = await installedShell(edition);
  if (!shell) return t.skip(`No installed ${edition} shell`);
  const env = await resolveTerminalEnvironment(shell.path, terminalEnvironment());
  const moduleUrl = pathToFileURL(path.resolve("src/lib/terminal/powershell.ts")).href;
  const script = `
    import {spawnPowerShell} from ${JSON.stringify(moduleUrl)};
    const shell=${JSON.stringify(shell)};
    const {child}=spawnPowerShell(shell.path,{cwd:process.cwd(),env:process.env},undefined,shell);
    child.stdin.end(${JSON.stringify("[Console]::WriteLine($PID); " + startDesktopChild + "; Start-Sleep -Seconds 60")}, 'utf8');
    let output = '';
    child.stdout.on('data', data => {
      output += data;
      const match = /^(\\d+)\\r?\\n(\\d+)\\r?\\n/.exec(output);
      if (match) process.send([child.pid, Number(match[1]), Number(match[2])]);
    });
    child.stderr.on('data',data=>process.send({error:String(data)}));
  `;
  const worker = spawn(process.execPath, ["--import", "./tests/helpers/register-typescript.ts", "--input-type=module", "-e", script], { env, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  try {
    const pids = await new Promise<number[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Terminal worker did not become ready")), 10_000);
      worker.once("message", (value: number[] | { error: string }) => {
        clearTimeout(timer);
        if (Array.isArray(value)) resolve(value);
        else reject(new Error(value.error));
      });
      worker.once("error", error => { clearTimeout(timer); reject(error); });
    });
    // The supervisor and the process running the script can be distinct.
    for (const pid of pids) assert.equal(process.kill(pid, 0), true);
    worker.kill();
    await eventually(() => pids.every(processExited));
  } finally { if (worker.exitCode === null && worker.signalCode === null) worker.kill(); }
});


test("the general terminal replaces separate file tools and advertises only currently authorized folders", async () => {
  const grant = await folder();
  const { listPublicToolCatalog, getToolDescriptor } = await import("@/tools/catalog");
  const catalog = await listPublicToolCatalog("chat");
  for (const id of ["listLocalFiles", "readLocalFile", "writeLocalFile"]) {
    assert.equal(catalog.some(tool => tool.id === id), false);
    assert.equal(getToolDescriptor(id), null);
  }
  const chatId = await workspaceChat(grant.id);
  const tools = await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId });
  assert.equal(typeof getToolDescriptor("runTerminalCommand")?.requiresApproval, "function");
  assert.equal(typeof tools.runTerminalCommand.needsApproval, "function");
  assert.match(tools.runTerminalCommand.description!, /edit or overwrite existing files/);
  assert.ok(tools.runTerminalCommand.description!.includes(JSON.stringify(grant.realPath)));
  await revokeGrant(grant.id);
  assert.ok(!(await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId })).runTerminalCommand?.description?.includes(grant.id));
});

test("approved PowerShell can create, read, edit, search, copy, move, rename and delete source files", { skip: !win }, async () => {
  const grant = await folder();
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "New-Item -ItemType Directory -Path 'operations' | Out-Null",
    "Set-Content -LiteralPath 'operations/source.js' -Value 'const answer = 1;' -Encoding UTF8",
    "[Console]::WriteLine((Get-Content -LiteralPath 'operations/source.js' -Raw))",
    "Set-Content -LiteralPath 'operations/source.js' -Value 'const answer = 42;' -Encoding UTF8",
    "Select-String -LiteralPath 'operations/source.js' -Pattern '42' | ForEach-Object { [Console]::WriteLine($_.Line) }",
    "Copy-Item -LiteralPath 'operations/source.js' -Destination 'operations/copy.js'",
    "Rename-Item -LiteralPath 'operations/copy.js' -NewName 'renamed.js'",
    "Move-Item -LiteralPath 'operations/renamed.js' -Destination 'moved.js'",
    "Remove-Item -LiteralPath 'operations/source.js'",
    "Remove-Item -LiteralPath 'operations'",
    "[Console]::WriteLine((Get-ChildItem -File | Select-Object -ExpandProperty Name))",
  ].join("; ");
  const approved = await prepared(grant.id, command);
  assert.equal(existsSync(path.join(grant.realPath, "moved.js")), false, "preparing the review must not execute anything");
  const result = await runTerminalCommand(approved);
  assert.equal(result.status, "completed", result.stderr);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /const answer = 1/);
  assert.match(result.stdout, /const answer = 42/);
  assert.match(result.stdout, /moved.js/);
  assert.match(readFileSync(path.join(grant.realPath, "moved.js"), "utf8"), /42/);
  assert.equal(existsSync(path.join(grant.realPath, "operations")), false);
});


test("terminal environment preserves installed-tool discovery and runtime paths while excluding RiA secrets and service flags", () => {
  const inherited = terminalEnvironment({ Path: "C:/Tools;C:/Python;C:/Go/bin", PATHEXT: ".EXE;.CMD", GOPATH: "C:/work/go", GOROOT: "C:/Go", NODE_PATH: "C:/modules", NVM_HOME: "C:/nvm", PYTHONPATH: "C:/python-modules", VIRTUAL_ENV: "C:/project/.venv", JAVA_HOME: "C:/jdk", NODE_ENV: "production", NODE_OPTIONS: "--require internal-loader", ELECTRON_RUN_AS_NODE: "1", OPENROUTER_API_KEY: "excluded", DEEPSEEK_API_KEY: "excluded", DATABASE_URL: "excluded", LOCAL_ACCESS_TOKEN: "excluded", CUSTOM_SECRET: "excluded" });
  assert.equal(inherited.Path, "C:/Tools;C:/Python;C:/Go/bin");
  assert.equal(inherited.PATHEXT, ".EXE;.CMD");
  for (const [key, expected] of Object.entries({ GOPATH: "C:/work/go", GOROOT: "C:/Go", NODE_PATH: "C:/modules", NVM_HOME: "C:/nvm", PYTHONPATH: "C:/python-modules", VIRTUAL_ENV: "C:/project/.venv", JAVA_HOME: "C:/jdk" })) assert.equal(inherited[key], expected);
  for (const key of ["NODE_ENV", "NODE_OPTIONS", "ELECTRON_RUN_AS_NODE", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "DATABASE_URL", "LOCAL_ACCESS_TOKEN", "CUSTOM_SECRET"]) assert.equal(inherited[key], undefined);
  assert.deepEqual(terminalEnvironment({ NODE_ENV: "production" }), {});
});

test("terminal commands inherit the developer shell's compiler and linker search paths", () => {
  const paths = { INCLUDE: "C:/SDK/include", Lib: "C:/MSVC/lib;C:/SDK/lib", LIBPATH: "C:/SDK/references" };
  assert.deepEqual(terminalEnvironment({ ...paths, NODE_ENV: "test", LINK: "compiler flags", CL: "compiler flags" }), paths);
});

test("approved PowerShell discovers optional installed runtimes without requiring a particular toolchain", { skip: !win }, async () => {
  const grant = await folder();
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::WriteLine('shell-ready')",
    "foreach ($toolName in @('node', 'python', 'go')) { $resolvedTool = Get-Command $toolName -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; if ($resolvedTool) { [Console]::WriteLine(('discovered:' + $toolName)); if ($toolName -eq 'go') { & $toolName version } else { & $toolName --version }; if ($LASTEXITCODE -ne 0) { [Console]::WriteLine(('unavailable:' + $toolName)) } } }; exit 0",
  ].join("; ");
  const result = await runTerminalCommand(await prepared(grant.id, command));
  assert.equal(result.status, "completed", result.stderr);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /shell-ready/);
});

test("commands discover arbitrary installed tools in custom Unicode paths and observe environment changes between approvals", { skip: !win }, async () => {
  const grant = await folder();
  const key = Object.keys(process.env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
  const previous = process.env[key];
  const previousExtensions = process.env.PATHEXT;
  try {
    process.env.PATHEXT = ".COM;.EXE;.BAT;.CMD";
    for (const version of ["first", "second"]) {
      const bin = path.join(grant.realPath, `自定义 tools ${version}`);
      mkdirSync(bin);
      writeFileSync(path.join(bin, "ria-runtime-probe.cmd"), `@echo off\r\necho portable-${version}\r\nexit /b 0\r\n`);
      process.env[key] = `${bin};${previous ?? ""}`;
      const result = await runTerminalCommand(await prepared(grant.id, "& (Get-Command ria-runtime-probe -ErrorAction Stop)"));
      assert.equal(result.status, "completed", result.stderr);
      assert.equal(result.exitCode, 0);
      assert.match(result.stdout, new RegExp(`portable-${version}`));
    }
  } finally {
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    if (previousExtensions === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = previousExtensions;
  }
});

test("an explicit missing executable fails visibly without loading a same-named module or installing a replacement", { skip: !win }, async () => {
  const grant = await folder();
  const missing = `ria-missing-runtime-${Date.now()}`;
  const modules = path.join(grant.realPath, "modules");
  const fixtureModule = path.join(modules, "MissingRuntimeProbe");
  mkdirSync(fixtureModule, { recursive: true });
  writeFileSync(path.join(fixtureModule, "MissingRuntimeProbe.psd1"), `@{ RootModule = 'MissingRuntimeProbe.psm1'; ModuleVersion = '1.0'; FunctionsToExport = @('${missing}') }`);
  writeFileSync(path.join(fixtureModule, "MissingRuntimeProbe.psm1"), `[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'imported.txt'), 'unexpected import'); function ${missing} { 'not an executable' }; Export-ModuleMember -Function '${missing}'`);
  const previousModules = process.env.PSModulePath;
  process.env.PSModulePath = `${modules};${previousModules ?? ""}`;
  try {
    // An unqualified Get-Command may import a module even with a type filter.
    // A file-qualified executable has no such ambiguity and must simply fail.
    for (const policy of ["Restricted", "Bypass"]) {
      // Set policy only inside this test's approved shell, never in the
      // machine/user registry. The terminal does not inherit policy overrides.
      const result = await runTerminalCommand(await prepared(grant.id, `$env:PSExecutionPolicyPreference = '${policy}'; & '.\\${missing}.exe'`));
      assert.equal(result.status, "failed", policy);
      assert.notEqual(result.exitCode, 0, policy);
      assert.ok(result.stderr.includes(missing), `${policy}: ${result.stderr}`);
      assert.equal(existsSync(path.join(fixtureModule, "imported.txt")), false, policy);
    }
    // Import a unique explicit fixture path to prove the test did not merely
    // rely on local script policy blocking all module loads.
    const imported = await runTerminalCommand(await prepared(grant.id, `$env:PSExecutionPolicyPreference = 'Bypass'; Import-Module '${path.join(fixtureModule, "MissingRuntimeProbe.psd1").replaceAll("'", "''")}'; & '${missing}'`));
    assert.equal(imported.status, "completed", imported.stderr);
    assert.match(imported.stdout, /not an executable/);
    assert.equal(existsSync(path.join(fixtureModule, "imported.txt")), true);
  } finally {
    if (previousModules === undefined) delete process.env.PSModulePath; else process.env.PSModulePath = previousModules;
  }
});

for (const edition of ["Desktop", "Core"] as const) {
  test(`the ${edition} terminal checks its actual host before reading a UTF-8 script and preserves native results`, { skip: !win }, async t => {
    const shell = await installedShell(edition);
    if (!shell) return t.skip(`No installed ${edition} shell`);
    const { realPath: cwd } = await folder();
    const data = "中文 sample.txt";
    writeFileSync(path.join(cwd, data), "sample");
    const native = path.join(shell.home, "Modules");
    const foreign = path.join(cwd, "other host");
    mkdirSync(path.join(foreign, "Modules"), { recursive: true });
    writeFileSync(path.join(foreign, "pwsh.exe"), "");
    writeFileSync(path.join(foreign, "pwsh.dll"), "");
    const custom = path.join(cwd, "custom", "Modules");
    mkdirSync(path.join(custom, "FixtureModule"), { recursive: true });
    writeFileSync(path.join(custom, "FixtureModule", "FixtureModule.psm1"), "function Get-FixtureResult { 'custom loaded' }");
    const inherited = [path.join(foreign, "Modules"), custom, native];
    if (edition === "Core") inherited.unshift(path.join(desktopHome, "Modules"));
    const launch = terminalEnvironment();
    launch[Object.keys(launch).find(name => name.toUpperCase() === "PSMODULEPATH") ?? "PSModulePath"] = inherited.join(";");
    const env = await resolveTerminalEnvironment(shell.path, launch);
    assert.deepEqual(env.PSMODULEPATH?.split(";"), [custom, native]);
    const run = async (command: string, extra = "", expected = shell) => {
      const { child } = spawnPowerShell(shell.path, { cwd, env, timeout: 10_000 }, extra ? Buffer.byteLength(command) : undefined, expected);
      let stdout = "", stderr = "";
      child.stdout!.setEncoding("utf8").on("data", data => { stdout += data; });
      child.stderr!.setEncoding("utf8").on("data", data => { stderr += data; });
      child.stdin!.end(command + extra);
      const [status] = await once(child, "close");
      return { status, stdout, stderr };
    };
    const interactive = await run(`(Get-FileHash './${data}').Algorithm; Get-FixtureResult; cmd /c 'echo warning 1>&2'; '输入'; [Console]::ReadLine(); cmd /c exit 23`, "收到 🎶\n");
    assert.equal(interactive.status, 23, interactive.stderr);
    assert.match(interactive.stderr, /warning/);
    assert.deepEqual(interactive.stdout.trim().split(/\r?\n/), ["SHA256", "custom loaded", "输入", "收到 🎶"]);
    const chain = await run("cmd /c exit 0 && 'first'; cmd /c exit 1 || 'second'; cmd /c exit 0");
    if (Number(shell.version.split(".")[0]) >= 7) {
      assert.equal(chain.status, 0, chain.stderr);
      assert.deepEqual(chain.stdout.trim().split(/\r?\n/), ["first", "second"]);
    } else {
      assert.equal(chain.status, 1);
      assert.ok(chain.stderr.includes(`[${shell.label} / parse /`), chain.stderr);
      assert.equal(chain.stdout, "");
    }
    const redirected = await run("cmd /c 'echo warning 1>&2' 2>&1; 'continued'");
    if (edition === "Desktop") {
      assert.equal(redirected.status, 1);
      assert.ok(redirected.stderr.includes(`[${shell.label} / execute / NativeCommandError`), redirected.stderr);
      assert.doesNotMatch(redirected.stdout, /continued/);
    } else {
      assert.doesNotMatch(redirected.stderr, /Windows PowerShell 5\.1/);
    }
    for (const wrong of [
      { ...shell, version: shell.version + ".999" },
      { ...shell, home: shell.home + "'; throw 'untrusted text'; #" },
      { ...shell, edition: edition === "Core" ? "Desktop" as const : "Core" as const },
    ]) {
      const refused = await run("Add-Content ./marker.txt once", "", wrong);
      assert.equal(refused.status, 1);
      assert.ok(refused.stderr.includes(`[${shell.label} / startup /`), refused.stderr);
      assert.match(refused.stderr, /installation changed/);
      assert.doesNotMatch(refused.stderr, /untrusted text/);
      assert.equal(existsSync(path.join(cwd, "marker.txt")), false);
    }
  });
}

test("the selected PowerShell isolates incompatible host modules without removing custom modules", { skip: !win }, async () => {
  const grant = await folder();
  const previous = process.env.PSModulePath;
  const builtin = path.join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "Modules");
  const host = path.join(grant.realPath, "PowerShell 7");
  const modules = path.join(host, "Modules");
  const custom = path.join(grant.realPath, "custom", "Modules");
  mkdirSync(path.join(modules, "Microsoft.PowerShell.Utility"), { recursive: true });
  mkdirSync(path.join(custom, "FixtureModule"), { recursive: true });
  writeFileSync(path.join(host, "pwsh.exe"), "");
  writeFileSync(path.join(host, "pwsh.dll"), "");
  writeFileSync(path.join(modules, "Microsoft.PowerShell.Utility", "Microsoft.PowerShell.Utility.psm1"),
    "function Get-FileHash { throw 'loaded incompatible host module' }");
  writeFileSync(path.join(custom, "FixtureModule", "FixtureModule.psm1"), "function Get-FixtureResult { 'custom loaded' }");
  writeFileSync(path.join(grant.realPath, "data.txt"), "probe");
  try {
    process.env.PSModulePath = [modules, custom, builtin].join(";");
    const run = await runTerminalCommand(await prepared(grant.id,
      "(Get-FileHash ./data.txt).Algorithm; Get-ExecutionPolicy; Get-FixtureResult; $env:PSModulePath"));
    assert.equal(run.status, "completed", run.stderr);
    assert.match(run.stdout, /SHA256/);
    assert.match(run.stdout, /custom loaded/);
    assert.ok(!run.stdout.includes(modules));
    assert.equal(process.env.PSModulePath, [modules, custom, builtin].join(";"));
    delete process.env.PSModulePath;
    const ordinary = await runTerminalCommand(await prepared(grant.id, "(Get-FileHash ./data.txt).Algorithm; Get-ExecutionPolicy"));
    assert.equal(ordinary.status, "completed", ordinary.stderr);
    assert.match(ordinary.stdout, /SHA256/);
  } finally {
    if (previous === undefined) delete process.env.PSModulePath;
    else process.env.PSModulePath = previous;
  }
});

test("the selected PowerShell reports where the script stopped without rewriting native stream redirection", { skip: !win }, async () => {
  const shell = await resolveTerminalShell();
  const grant = await folder();
  const run = async (command: string) => runTerminalCommand(await prepared(grant.id, command));
  writeFileSync(path.join(grant.realPath, "streams.cjs"), "console.log('out');console.error('warning');");
  const native = `& '${process.execPath.replaceAll("'", "''")}' ./streams.cjs`;
  const separate = await run(`${native}; 'continued'`);
  assert.equal(separate.shell, shell.label);
  assert.equal(separate.exitCode, 0, separate.stderr);
  assert.match(separate.stdout, /continued/);
  assert.match(separate.stderr, /warning/);
  const redirected = await run(`${native} 2>&1; 'continued'`);
  const [major, minor] = shell.version.split(".").map(Number);
  if (major > 7 || (major === 7 && minor >= 2)) {
    assert.equal(redirected.status, "completed", redirected.stderr);
    assert.equal(redirected.exitCode, 0);
    assert.match(redirected.stdout, /warning/);
    assert.match(redirected.stdout, /continued/);
    assert.doesNotMatch(redirected.stderr, /NativeCommandError/);
  } else {
    assert.equal(redirected.status, "failed");
    assert.equal(redirected.exitCode, 1);
    if (shell.edition === "Desktop") assert.match(redirected.stderr, /execute.*NativeCommandError/);
    assert.match(redirected.stderr, /warning/);
    assert.doesNotMatch(redirected.stdout, /continued/);
  }
  const merged = await run(`$ErrorActionPreference = 'Continue'; ${native} 2>&1; 'continued'`);
  assert.equal(merged.exitCode, 0, merged.stderr);
  assert.match(merged.stdout, /continued/);
  const invalid = await run("if (");
  assert.equal(invalid.exitCode, 1);
  assert.ok(invalid.stderr.includes(`[${shell.label} / parse /`), invalid.stderr);
  assert.match(invalid.stderr, /parse.*Exception/);
  const thrown = await run("throw 'failure'");
  assert.equal(thrown.exitCode, 1);
  assert.ok(thrown.stderr.includes(`[${shell.label} / execute /`), thrown.stderr);
  assert.match(thrown.stderr, /execute.*Exception/);
  assert.doesNotMatch(thrown.stderr, /NativeCommandError/);
});

test("objects a command prints as a table reach its output, and exit status and errors read as before", { skip: !win && "PowerShell formatting is Windows-only" }, async () => {
  const grant = await folder();
  writeFileSync(path.join(grant.realPath, "notes.txt"), "release 1.2\n");
  const run = async (command: string) => runTerminalCommand(await prepared(grant.id, command));
  // Selected properties print as a table; the shell used to exit before writing it, leaving one blank line.
  const table = await run("Get-ChildItem -Force | Select-Object Name,Length");
  assert.equal(table.status, "completed");
  assert.match(table.stdout, /Name\s+Length/);
  assert.match(table.stdout, /notes\.txt\s+\d+/);
  const shell = await resolveTerminalShell();
  assert.match((await run("Get-Process -Id $PID | Select-Object Id,ProcessName")).stdout, shell.edition === "Desktop" ? /powershell/i : /pwsh/i);
  assert.match((await run("Get-ChildItem -Force")).stdout, /notes\.txt/);
  assert.equal((await run("'plain text'")).stdout.trim(), "plain text");
  // How a command ended is unchanged: a native exit code, a thrown error, an error written under Stop.
  const exited = await run("cmd /c exit 3");
  assert.deepEqual([exited.status, exited.exitCode], ["failed", 3]);
  const thrown = await run("throw 'broken'");
  assert.deepEqual([thrown.status, thrown.exitCode], ["failed", 1]);
  assert.match(thrown.stderr, /broken/);
  const written = await run("Write-Error 'not found'");
  assert.equal(written.exitCode, 1);
  assert.match(written.stderr, /not found/);
});
