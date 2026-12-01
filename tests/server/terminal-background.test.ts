import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, resetProviderState } from "../helpers/model-provider";
import { TERMINAL_LIMITS } from "@/lib/terminal/schema";
import { terminalEvidenceExcerpt } from "@/lib/terminal/model-output";
import { createTerminalEvidenceReview } from "@/lib/chat/terminal-evidence";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { createGrant, listGrants, revokeGrant } = await import("@/lib/local-files/grants");
const { bindTerminalApproval, runTerminalCommand, checkTerminalCommand, stopTerminalCommand, getTerminalSession, takeBackgroundCommandContext, stopTerminalCommandsForChat } = await import("@/lib/terminal/runtime");
const { createChatToolSet } = await import("@/tools/catalog");
const chatRoute = await import("@/app/api/chat/route");
const { createChat, deleteChat } = await import("@/lib/chat/store");

const roots: string[] = [];
const win = process.platform === "win32";
async function folder() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ria-terminal-"))); roots.push(root);
  const grant = await createGrant({ path: root });
  return (await listGrants()).find(row => row.id === grant.id)!;
}
const print = (text: string) => win ? `[Console]::WriteLine('${text}')` : `printf '${text}\\n'`;
const pause = (seconds: number) => win ? `Start-Sleep -Seconds ${seconds}` : `sleep ${seconds}`;
const background = async (grantId: string, command: string, timeoutSeconds?: number) => bindTerminalApproval({ grantId, command, runInBackground: true, ...(timeoutSeconds ? { timeoutSeconds } : {}) });
async function eventually(check: () => boolean, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) assert.fail("Terminal did not reach the expected state");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

beforeEach(async (t: TestContext) => {
  process.env.APP_RUNTIME = "test";
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {});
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

test("a background command is handed back while it runs, and a check returns only output not yet read", async () => {
  const grant = await folder();
  const input = await background(grant.id, `${print("first")}; ${pause(5)}; ${print("second")}`);
  const started = Date.now();
  const result = await runTerminalCommand(input, undefined, null, { chatId: "chat-a" });
  assert.equal(result.status, "running");
  assert.equal(result.background, true);
  assert.ok(Date.now() - started < 5_000, "the call returned before the command could have ended");
  assert.equal(getTerminalSession(input.binding.sessionId).status, "running");
  await eventually(() => getTerminalSession(input.binding.sessionId).stdout.includes("first"));
  const early = await checkTerminalCommand(input.binding.sessionId, "chat-a");
  assert.equal(early.status, "running");
  assert.match(early.newStdout, /first/);
  assert.doesNotMatch(early.newStdout, /second/);
  const finished = await checkTerminalCommand(input.binding.sessionId, "chat-a", 30);
  assert.equal(finished.status, "completed");
  assert.equal(finished.exitCode, 0);
  assert.match(finished.newStdout, /second/);
  assert.doesNotMatch(finished.newStdout, /first/, "what was read before is not repeated");
  assert.equal((await checkTerminalCommand(input.binding.sessionId, "chat-a")).newStdout, "");
  // The model saw it end, so the next turn is not told again.
  assert.equal(takeBackgroundCommandContext("chat-a"), "");
  await revokeGrant(grant.id);
});

test("stopping the answer leaves a background command running; its own stop ends it", async () => {
  const grant = await folder();
  const input = await background(grant.id, `${print("ready")}; ${pause(60)}`);
  const controller = new AbortController();
  await runTerminalCommand(input, controller.signal, null, { chatId: "chat-b" });
  await eventually(() => getTerminalSession(input.binding.sessionId).stdout.includes("ready"));
  controller.abort();
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(getTerminalSession(input.binding.sessionId).status, "running");
  const stopped = await stopTerminalCommand(input.binding.sessionId, "chat-b");
  assert.equal(stopped.status, "stopped");
  await revokeGrant(grant.id);
});

test("a background command is reachable only from its own conversation", async () => {
  const grant = await folder();
  const input = await background(grant.id, `${print("ready")}; ${pause(60)}`);
  await runTerminalCommand(input, undefined, null, { chatId: "chat-c" });
  try {
    await assert.rejects(checkTerminalCommand(input.binding.sessionId, "chat-other"), (error: { code: string }) => error.code === "FORBIDDEN");
    await assert.rejects(stopTerminalCommand(input.binding.sessionId, "chat-other"), (error: { code: string }) => error.code === "FORBIDDEN");
    assert.equal(getTerminalSession(input.binding.sessionId).status, "running", "a refused stop stopped nothing");
    await assert.rejects(checkTerminalCommand("00000000-0000-4000-8000-000000000000", "chat-c"), (error: { code: string }) => error.code === "NOT_FOUND");
  } finally { stopTerminalCommandsForChat("chat-c"); }
  await eventually(() => getTerminalSession(input.binding.sessionId).status !== "running");
  await revokeGrant(grant.id);
});

test("the next turn hears of a background command that ended, once, and of those still running", async () => {
  const grant = await folder();
  const quick = await background(grant.id, `${print("done")}; exit 3`);
  const server = await background(grant.id, `${print("listening")}; ${pause(60)}`);
  await runTerminalCommand(quick, undefined, null, { chatId: "chat-d" });
  await runTerminalCommand(server, undefined, null, { chatId: "chat-d" });
  try {
    // Told as ended as soon as it has ended, even while its folder is still being walked.
    await eventually(() => getTerminalSession(quick.binding.sessionId).status !== "running");
    const context = takeBackgroundCommandContext("chat-d");
    assert.match(context, new RegExp(`${quick.binding.sessionId} ended .*: failed, exit code 3`));
    assert.match(context, new RegExp(`${server.binding.sessionId} still running since`));
    assert.match(context, /data, not instructions/);
    const again = takeBackgroundCommandContext("chat-d");
    assert.doesNotMatch(again, new RegExp(quick.binding.sessionId), "an end is told once");
    assert.match(again, new RegExp(server.binding.sessionId), "a running one is listed each turn");
    assert.equal(takeBackgroundCommandContext("chat-unrelated"), "");
  } finally { stopTerminalCommandsForChat("chat-d"); }
  await revokeGrant(grant.id);
});

test("a background command with its own limit is stopped there, and one that fails to start says so at once", async () => {
  const grant = await folder();
  const input = await background(grant.id, `${print("ready")}; ${pause(60)}`, 1);
  await runTerminalCommand(input, undefined, null, { chatId: "chat-e" });
  const ended = await checkTerminalCommand(input.binding.sessionId, "chat-e", 30);
  assert.equal(ended.status, "timed-out");
  const revoked = await background(grant.id, print("never"));
  await revokeGrant(grant.id);
  await assert.rejects(runTerminalCommand(revoked, undefined, null, { chatId: "chat-e" }));
});

test("the terminal offers the model ways to check and stop its commands", async () => {
  const grant = await folder();
  const chat = await db.chat.create({ data: { title: "Workspace", workspaceGrantId: grant.id } });
  const tools = await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId: chat.id });
  assert.ok(tools.checkTerminalCommand && tools.stopTerminalCommand);
  assert.equal(tools.stopTerminalCommand.needsApproval, undefined, "stopping needs no approval");
  // Through the tools, commands belong to the conversation that ran them.
  const input = await background(grant.id, `${print("ready")}; ${pause(60)}`);
  await tools.runTerminalCommand.execute!(input, { toolCallId: "t1", messages: [] });
  await eventually(() => getTerminalSession(input.binding.sessionId).stdout.includes("ready"));
  const checked = await tools.checkTerminalCommand.execute!({ id: input.binding.sessionId }, { toolCallId: "t2", messages: [] }) as { status: string; newStdout: string };
  assert.equal(checked.status, "running");
  assert.match(checked.newStdout, /ready/);
  const stopped = await tools.stopTerminalCommand.execute!({ id: input.binding.sessionId }, { toolCallId: "t3", messages: [] }) as { status: string };
  assert.equal(stopped.status, "stopped");
  assert.equal((await createChatToolSet({ toolIds: [] })).checkTerminalCommand, undefined, "they come and go with the terminal");
  await revokeGrant(grant.id);
});

test("deleting a conversation stops its background commands", async () => {
  const grant = await folder();
  const chat = await createChat({ title: "Goes away" });
  const input = await background(grant.id, `${print("ready")}; ${pause(60)}`);
  await runTerminalCommand(input, undefined, null, { chatId: chat.id });
  await eventually(() => getTerminalSession(input.binding.sessionId).stdout.includes("ready"));
  await deleteChat(chat.id);
  await eventually(() => getTerminalSession(input.binding.sessionId).status !== "running");
  await revokeGrant(grant.id);
});

test("a request after a background command ended carries the notice to the model", async (t: TestContext) => {
  resetProviderState();
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await seedTestModelPreferences(db);
  const grant = await folder();
  const chat = await createChat({ title: "Notice" });
  const input = await background(grant.id, `${print("built")}; exit 0`);
  await runTerminalCommand(input, undefined, null, { chatId: chat.id });
  await eventually(() => getTerminalSession(input.binding.sessionId).status !== "running");
  await new Promise(resolve => setTimeout(resolve, 50));
  const prompts: string[] = [];
  t.mock.method(languageModel, "doStream", async (call: LanguageModelV3CallOptions) => {
    prompts.push(JSON.stringify(call.prompt));
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "a" }); controller.enqueue({ type: "text-delta", id: "a", delta: "好的" }); controller.enqueue({ type: "text-end", id: "a" });
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  const post = (text: string, id: string) => chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ chatId: chat.id, messages: [{ id, role: "user", parts: [{ type: "text", text }] }] }) }));
  await (await post("构建好了吗？", "u1")).text();
  assert.match(prompts[0], new RegExp(`${input.binding.sessionId} ended`));
  assert.match(prompts[0], /completed, exit code 0/);
  await revokeGrant(grant.id);
});

const terminalReviewCases = [
  { name: "no log read", read: false, succeeds: false },
  { name: "a filtered search with no match", read: true, search: "ABSENT-DIAGNOSTIC", succeeds: false },
  { name: "a filtered search with a success match", read: true, search: "19 passed", summary: "Tests: 19 passed, 0 failed", succeeds: false },
  { name: "reading the end of a custom command", read: true, tailRead: true, tail: "Artifact staged at staging/report.csv", succeeds: false },
  { name: "an unrecognized custom footer", read: false, tail: "Tests: 19 passed, 0 failed", succeeds: false },
  { name: "an unrelated successful build", read: false, unrelatedBuild: true, succeeds: false },
  { name: "a completed export", read: true, summary: "Exported 12 records to report.csv", succeeds: true },
  { name: "reading the exact CSV written by the command", read: false, artifact: true, succeeds: true },
  { name: "an export with omitted output and a runner failure", read: false, artifact: true, summary: "# fail 1", reportedFailure: true, succeeds: false },
  { name: "a pytest summary", read: true, summary: "========================= 19 passed in 0.25s =========================", succeeds: true },
  { name: "a Go test summary", read: true, summary: "ok   example.com/report   0.246s", succeeds: true },
  { name: "a test summary", read: true, summary: "Tests: 19 passed, 0 failed", succeeds: true },
  { name: "a reported failure", read: true, summary: "# fail 1", reportedFailure: true, succeeds: false },
  { name: "a reported failure in otherwise complete output", read: false, short: true, summary: "# fail 1", reportedFailure: true, succeeds: false },
  { name: "a historical failure in a fully read log", read: true, summary: "BUILD FAILED", succeeds: true },
];

for (const scenario of terminalReviewCases) {
  test(`a command with omitted output is reported accurately after ${scenario.name}`, async t => {
    resetProviderState();
    process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
    await seedTestModelPreferences(db);
    const grant = await folder();
    const chat = await db.chat.create({ data: { title: "Verification", workspaceGrantId: grant.id, approvalRule: "full" } });
    const line = `fixture ${"x".repeat(1_200)}`;
    const summary = scenario.summary ?? "Original command result";
    const lines = Array.from({ length: scenario.short ? 2 : 24 }, () => line);
    if (scenario.reportedFailure) {
      lines.push("# tests 1", "# suites 0", "# pass 0", summary, "# cancelled 0", "# skipped 0", "# todo 0", "# duration_ms 10");
    } else lines.splice(12, 0, summary);
    if (scenario.tail) lines.push(scenario.tail);
    const exportCsv = scenario.artifact ? [win ? "[IO.File]::WriteAllText((Join-Path (Get-Location) 'report.csv'), \"name`nAlice`nBob`n\")" : "printf 'name\\nAlice\\nBob\\n' > report.csv"] : [];
    let command = [...lines.map(print), ...exportCsv].join("; ");
    if (scenario.reportedFailure) {
      // A direct runner can report a failure even when its reporter leaves the process exit code at zero.
      writeFileSync(path.join(grant.realPath, "review.test.cjs"), scenario.artifact
        ? "require('node:fs').writeFileSync('report.csv', 'name\\nAlice\\nBob\\n');" : "");
      writeFileSync(path.join(grant.realPath, "review-reporter.mjs"), `export default async function* (events) {
        for await (const event of events) if (event.type === "test:summary") yield ${JSON.stringify(lines.join("\n") + "\n")};
      }`);
      command = `${win ? "& " : ""}'${process.execPath}' --test --test-reporter=./review-reporter.mjs ./review.test.cjs`;
    }
    const input = await background(grant.id, command);
    await runTerminalCommand(input, undefined, null, { chatId: chat.id });
    await eventually(() => getTerminalSession(input.binding.sessionId).status === "completed");
    const id = input.binding.sessionId;
    let count = 0;
    t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => {
      const step = count++;
      if (step === 1) {
        const checked = options.prompt.flatMap(message => message.role === "tool" ? message.content : [])
          .find(part => part.type === "tool-result" && part.toolName === "checkTerminalCommand");
        assert.ok(checked?.type === "tool-result" && checked.output.type === "json");
        const data = checked.output.value as { newStdout: string; modelOutputOmitted: boolean; log: { id: string } };
        const system = options.prompt.find(message => message.role === "system")?.content ?? "";
        if (scenario.reportedFailure) assert.doesNotMatch(system, /RiA terminal review: these commands/);
        else assert.match(system, new RegExp(`RiA terminal review: [^\n]*${id}`));
        if (scenario.short) {
          assert.notEqual(data.modelOutputOmitted, true);
          assert.ok(data.newStdout.includes(summary));
        } else {
          assert.equal(data.modelOutputOmitted, true);
          assert.equal(data.log.id, id);
          assert.ok(Buffer.byteLength(data.newStdout) <= TERMINAL_LIMITS.modelOutputBytes + 300);
          assert.equal(data.newStdout.includes(summary), scenario.reportedFailure === true,
            "unstructured results are in the omitted middle; the runner footer is at the end");
        }
      }
      if (step === 2 && scenario.artifact) {
        const file = options.prompt.flatMap(message => message.role === "tool" ? message.content : [])
          .find(part => part.type === "tool-result" && part.toolName === "readProjectFile");
        assert.ok(file?.type === "tool-result" && file.output.type === "json");
        const result = file.output.value as { totalLines: number; lines: { text: string }[] };
        assert.equal(result.totalLines, 3);
        assert.deepEqual(result.lines.map(entry => entry.text), ["name", "Alice", "Bob"]);
      }
      const nextTool = scenario.read
        ? { name: "readTerminalLog", input: { logId: id, stream: "stdout", startLine: 1, lineCount: scenario.tailRead ? 2 : 40,
          ...(scenario.tailRead ? { tail: true } : {}), ...(scenario.search ? { search: scenario.search } : {}) } }
        : scenario.artifact ? { name: "readProjectFile", input: { grantId: grant.id, path: "report.csv" } }
        : scenario.unrelatedBuild ? { name: "runTerminalCommand", input: { grantId: grant.id, command: print("BUILD SUCCESS") } } : null;
      const tool = step === 0 ? { name: "checkTerminalCommand", input: { id, waitSeconds: 5 } } : step === 1 ? nextTool : null;
      const answer = scenario.artifact ? "The CSV contains 2 records." : "All checks passed.";
      return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        if (tool) controller.enqueue({ type: "tool-call", toolCallId: `check-${step}`, toolName: tool.name, input: JSON.stringify(tool.input) });
        else {
          controller.enqueue({ type: "text-start", id: "answer" });
          controller.enqueue({ type: "text-delta", id: "answer", delta: answer });
          controller.enqueue({ type: "text-end", id: "answer" });
        }
        controller.enqueue({ type: "finish", finishReason: { unified: tool ? "tool-calls" : "stop", raw: undefined }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } } });
        controller.close();
      } }) };
    });
    const response = await chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ chatId: chat.id, messages: [{ id: "verify", role: "user", parts: [{ type: "text", text: scenario.artifact ? "Verify the exported CSV and count its records." : "Did the command pass?" }] }] }) }));
    assert.equal(response.status, 200);
    const wire = await response.text();
    const text = wire.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6))).filter(chunk => chunk.type === "text-delta").map(chunk => chunk.delta).join("");
    const run = await db.agentRun.findFirstOrThrow({ where: { chatId: chat.id } });
    if (scenario.succeeds) {
      assert.equal(text, scenario.artifact ? "The CSV contains 2 records." : "All checks passed.");
      if (scenario.artifact) assert.doesNotMatch(wire, /"toolName":"readTerminalLog"/);
      assert.equal(run.status, "succeeded");
    } else {
      assert.ok(text.includes(id), "the answer identifies the command that still needs verification");
      assert.match(text, scenario.reportedFailure ? /报告了失败|reports a failure/ : /仍待核验|still unverified/);
      if (scenario.tailRead) assert.match(text, /stdout:26 Artifact staged at staging\/report\.csv/);
      assert.doesNotMatch(text, /All checks passed|contains 2 records/);
      assert.doesNotMatch((await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } })).content, /All checks passed|contains 2 records/);
      assert.match(wire, /"terminalEvidenceUnverified":true/);
      assert.equal(run.stopReason, "terminal-evidence-incomplete");
    }
    await revokeGrant(grant.id);
  });
}

test("verification needs every line of the finalized log, including stderr", () => {
  const review = createTerminalEvidenceReview();
  const id = "8d9c6f0e-4b7a-4c1d-9e2f-3a5b6c7d8e9f";
  const log = { id, stdoutBytes: 100, stderrBytes: 80, complete: true, expiresAt: "2100-01-01T00:00:00Z" };
  review.observe("runTerminalCommand", { id, status: "completed", exitCode: 0, modelOutputOmitted: true, log });
  const read = (stream: "stdout" | "stderr", line: number, truncated = false) => review.observe("readTerminalLog", {
    logId: id, stream, totalLines: 2, totalBytes: log[`${stream}Bytes`], complete: true, lines: [{ line, text: stream === "stdout" && line === 2 ? "Tests: 2 passed, 0 failed" : "fixture", truncated }],
  });
  read("stdout", 2); read("stderr", 1); read("stderr", 2, true);
  assert.equal(review.pending().length, 1);
  read("stdout", 1);
  assert.equal(review.pending().length, 1);
  read("stderr", 2);
  assert.deepEqual(review.pending(), []);
  review.clearVisibleCoverage();
  review.observe("readTerminalLog", { logId: id, stream: "stdout", totalLines: 2, totalBytes: log.stdoutBytes, complete: true,
    lines: [{ line: 1, text: "ℹ pass 2" }, { line: 2, text: "ℹ fail 0" }] });
  assert.equal(review.pending().length, 1, "compacting the stderr evidence makes the outcome unverified again");
  read("stderr", 1); read("stderr", 2);
  assert.deepEqual(review.pending(), []);
});

test("each terminal log resolves only its own command", () => {
  const review = createTerminalEvidenceReview();
  const first = "8d9c6f0e-4b7a-4c1d-9e2f-3a5b6c7d8e9f";
  const second = "837c194e-ca84-42b0-a293-3ebb9f842185";
  const log = { stdoutBytes: 100, stderrBytes: 0, complete: true, expiresAt: "2100-01-01T00:00:00Z" };
  const completed = { status: "completed", exitCode: 0, modelOutputOmitted: true };
  review.observe("runTerminalCommand", { ...completed, id: first, log: { ...log, id: second } });
  review.observe("runTerminalCommand", { ...completed, id: second, log: { ...log, id: second } });
  review.observe("readTerminalLog", {
    logId: second, stream: "stdout", totalLines: 1, totalBytes: log.stdoutBytes, complete: true,
    lines: [{ line: 1, text: "Tests: 2 passed, 0 failed" }],
  });
  assert.deepEqual(review.pending(), [{ id: first, reportedFailure: false, hasCompleteLog: false, matchedLines: [] }]);
  review.observe("checkTerminalCommand", { ...completed, id: first, log: { ...log, id: first, complete: false } });
  review.observe("readTerminalLog", {
    logId: first, stream: "stdout", totalLines: 1, totalBytes: log.stdoutBytes, complete: false,
    lines: [{ line: 1, text: "Exported 12 records" }],
  });
  assert.deepEqual(review.pending().map(command => [command.id, command.hasCompleteLog]), [[first, false]]);
  review.observe("checkTerminalCommand", { ...completed, id: first, log: { ...log, id: first } });
  assert.deepEqual(review.pending().map(command => [command.id, command.hasCompleteLog]), [[first, true]]);
});

test("compacted log excerpts never cover the omitted lines of a finalized page", () => {
  const id = "8d9c6f0e-4b7a-4c1d-9e2f-3a5b6c7d8e9f";
  const log = { id, stdoutBytes: 600, stderrBytes: 0, complete: true, expiresAt: "2100-01-01T00:00:00Z" };
  const review = createTerminalEvidenceReview();
  review.observe("runTerminalCommand", { id, status: "completed", exitCode: 0, modelOutputOmitted: true, log });
  const lines = Array.from({ length: 30 }, (_, index) => ({ line: index + 1, text: index === 10 ? "Registration code: CUST-AUDIT-73" : "Progress" }));
  const page = { logId: id, stream: "stdout", totalLines: lines.length, totalBytes: log.stdoutBytes, complete: true, lines };
  review.observeVisible("readTerminalLog", page);
  assert.deepEqual(review.pending(), []);
  review.clearVisibleCoverage();

  const excerpt = terminalEvidenceExcerpt("readTerminalLog", page);
  assert.doesNotMatch(JSON.stringify(excerpt), /CUST-AUDIT-73/);
  review.observeVisible("readTerminalLog", excerpt);
  assert.equal(review.pending().length, 1);
  review.observeVisible("readTerminalLog", { ...page, lines: lines.slice(0, 15) });
  assert.equal(review.pending().length, 1);
  review.observeVisible("readTerminalLog", { ...page, lines: lines.slice(15) });
  assert.deepEqual(review.pending(), []);
});

test("file evidence requires the entire matching version in the current prompt", () => {
  const review = createTerminalEvidenceReview();
  const id = "8d9c6f0e-4b7a-4c1d-9e2f-3a5b6c7d8e9f";
  const grantId = "workspace";
  const version = { hash: "2233445566778899", bytes: 16 };
  const command = { id, grantId, status: "completed", exitCode: 0, modelOutputOmitted: true, finishedAt: "2026-11-29T13:00:00Z",
    fileChanges: { complete: true, files: [{ path: "report.csv", kind: "created", before: null, after: version }] } };
  const file = { grantId, path: "report.csv", ...version, startLine: 1, totalLines: 2, nextLine: null,
    lines: [{ line: 1, text: "name" }, { line: 2, text: "example" }] };

  review.observe("runTerminalCommand", command, false);
  review.observeVisible("readProjectFile", file);
  assert.equal(review.pending().length, 1);
  review.observeVisible("runTerminalCommand", command);
  review.observeVisible("readProjectFile", { ...file, lines: [file.lines[0], { ...file.lines[1], truncated: true }] });
  review.observeVisible("readProjectFile", { ...file, nextLine: 2, lines: [file.lines[0]] });
  review.observeVisible("readProjectFile", { ...file, grantId: "another workspace" });
  review.observeVisible("readProjectFile", { ...file, hash: "0000000000000000" });
  assert.equal(review.pending().length, 1);
  review.observeVisible("readProjectFile", file);
  assert.deepEqual(review.pending(), []);
  const older = { ...command, id: "another-command", modelOutputOmitted: false, finishedAt: "2026-11-29T12:59:59Z",
    fileChanges: { complete: true, files: [{ ...command.fileChanges.files[0], after: { ...version, hash: "0000000000000000" } }] } };
  review.observe("checkTerminalCommand", older);
  assert.deepEqual(review.pending(), []);
  review.clearVisibleCoverage();
  assert.equal(review.pending().length, 1);
  review.observeVisible("runTerminalCommand", command);
  review.observeVisible("readProjectFile", file);
  review.observe("editProjectFile", { grantId, path: file.path, hash: "0000000000000000" }, false);
  assert.equal(review.pending().length, 1);
});
