import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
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

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { createGrant, listGrants, revokeGrant } = await import("@/lib/local-files/grants");
const { bindTerminalApproval, runTerminalCommand, checkTerminalCommand, stopTerminalCommand, getTerminalSession, takeBackgroundCommandContext, stopTerminalCommandsForChat } = await import("@/lib/terminal/runtime");
const { readTerminalLog, terminalLogRoot, TERMINAL_LOG_LIMITS } = await import("@/lib/terminal/logs");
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
  assert.equal(await takeBackgroundCommandContext("chat-a"), "");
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
  const { exclusiveDataOperation } = await import("@/lib/server/data-operations");
  await assert.rejects(exclusiveDataOperation(async () => {}), /终端命令/);
  const stopped = await stopTerminalCommand(input.binding.sessionId, "chat-b");
  await exclusiveDataOperation(async () => {});
  assert.equal(stopped.status, "stopped");
  await revokeGrant(grant.id);
});

test("cancelling while a background log opens finalizes it without starting the command", async () => {
  const grant = await folder();
  const input = await background(grant.id, print("unexpected launch"));
  const metaPath = path.join(terminalLogRoot(), input.binding.sessionId, "meta.json");
  const controller = new AbortController();
  const writeFile = fs.writeFile;
  try {
    fs.writeFile = async (...args) => {
      await writeFile(...args);
      if (args[0] === metaPath) controller.abort();
    };
    syncBuiltinESMExports();
    const result = await runTerminalCommand(input, controller.signal);
    assert.equal(result.status, "stopped");
    assert.equal(result.stdout, "");
    assert.equal(result.exitCode, null);
    assert.equal(result.log?.complete, false);
    const meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
    assert.ok(meta.finishedAt, "the log must be finalized before the stopped result is returned");
    assert.equal(meta.complete, false);
    assert.equal(meta.stdoutBytes + meta.stderrBytes, 0);
  } finally {
    fs.writeFile = writeFile;
    syncBuiltinESMExports();
  }
});

test("output waiting follows the chosen saved stream, preserves source line numbers and leaves the process running", async () => {
  const grant = await folder();
  const stderr = win ? "[Console]::Error.WriteLine('starting'); [Console]::Error.Write('SERV'); [Console]::Error.WriteLine('ICE READY')" : "printf 'starting\\nSERV' >&2; printf 'ICE READY\\n' >&2";
  const input = await background(grant.id, `${print("SERVICE READY")}; ${stderr}; ${pause(60)}`);
  const run = await runTerminalCommand(input, undefined, null, { chatId: "readiness" });
  try {
    const found = await checkTerminalCommand(run.id, "readiness", 15, undefined, { stream: "stderr", text: "SERVICE READY" });
    assert.deepEqual(found.outputEvidence, { outcome: "matched", logId: run.id, stream: "stderr", line: 2, column: 1, text: "SERVICE READY" });
    assert.equal(found.status, "running");
    assert.equal(found.exitCode, null);
    const page = await readTerminalLog({ logId: run.id, stream: "stderr", startLine: 2, lineCount: 1 }, async id => assert.equal(id, grant.id));
    assert.equal(page.cwd, grant.realPath);
    assert.deepEqual(page.lines, [{ line: 2, text: "SERVICE READY" }]);
    const replay = await checkTerminalCommand(run.id, "readiness", 0, undefined, { stream: "stderr", text: "SERVICE READY" });
    assert.deepEqual(replay.outputEvidence, found.outputEvidence);
    assert.equal(replay.newStderr, "");
  } finally {
    await stopTerminalCommand(run.id, "readiness");
  }
});

test("an immediate check includes the final output when a command exits while its log opens", async t => {
  const grant = await folder();
  const wait = win ? "while (!(Test-Path release)) { Start-Sleep -Milliseconds 20 }" : "while [ ! -e release ]; do sleep 0.02; done";
  const run = await runTerminalCommand(await background(grant.id, `${wait}; ${print("READY")}`));
  const metaPath = path.join(terminalLogRoot(), run.id, "meta.json");
  const read = fs.readFile;
  try {
    t.mock.method(fs, "readFile", async (...args: Parameters<typeof read>) => {
      if (args[0] === metaPath) {
        writeFileSync(path.join(grant.realPath, "release"), "");
        await eventually(() => !!getTerminalSession(run.id).finishedAt);
      }
      return read(...args);
    });
    syncBuiltinESMExports();
    const result = await checkTerminalCommand(run.id, null, 0, undefined, { stream: "stdout", text: "READY" });
    assert.equal(result.status, "completed");
    assert.match(result.newStdout, /READY/);
    assert.equal(result.outputEvidence?.outcome, "matched");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await stopTerminalCommand(run.id, null);
  }
});

test("the saved log can reread a late match by source column or case-insensitive search", async () => {
  const grant = await folder();
  const prefix = "İ🚀".repeat(1_200);
  const marker = "READY-FOR-CHECK";
  const script = path.join(grant.realPath, "long-line.cjs");
  writeFileSync(script, `console.log(${JSON.stringify(`${prefix}${marker}`)}); console.log('next line')`);
  const node = `'${process.execPath.replaceAll("'", win ? "''" : "'\\''")}'`;
  const run = await runTerminalCommand(await background(grant.id, `${win ? "& " : ""}${node} ./long-line.cjs`));
  assert.equal((await checkTerminalCommand(run.id, null, 15)).exitCode, 0);
  const { outputEvidence } = await checkTerminalCommand(run.id, null, 0, undefined, { stream: "stdout", text: marker });
  assert.ok(outputEvidence?.outcome === "matched");
  assert.equal(outputEvidence.column, prefix.length + 1);
  assert.ok(outputEvidence.text.includes(marker));
  const input = { logId: outputEvidence.logId, stream: outputEvidence.stream, startLine: outputEvidence.line, lineCount: 2 };
  const authorize = async (id: string) => assert.equal(id, grant.id);
  const positioned = await readTerminalLog({ ...input, startColumn: outputEvidence.column }, authorize);
  assert.deepEqual(positioned.lines, [{ line: 1, text: `… ${marker}`, truncated: true }, { line: 2, text: "next line" }]);
  const searched = await readTerminalLog({ ...input, search: marker.toLowerCase() }, authorize);
  assert.equal(searched.lines.length, 1);
  assert.equal(searched.lines[0].line, 1);
  assert.ok(searched.lines[0].text.includes(marker));
  assert.ok(searched.lines[0].text.length <= TERMINAL_LOG_LIMITS.lineCharacters + 22);
});

test("a readiness deadline or cancellation leaves the command running and missing output after failure preserves its exit code", async () => {
  const grant = await folder();
  const absent = { stream: "stdout", text: "READY" } as const;
  const run = await runTerminalCommand(await background(grant.id, `${print("first")}; ${pause(60)}`), undefined, null, { chatId: "wait-cancel" });
  try {
    const timeout = await checkTerminalCommand(run.id, "wait-cancel", 1, undefined, absent);
    assert.deepEqual(timeout.outputEvidence, { outcome: "wait-expired" });
    const controller = new AbortController();
    const waiting = checkTerminalCommand(run.id, "wait-cancel", 60, controller.signal, absent);
    setImmediate(() => controller.abort());
    await assert.rejects(waiting, { name: "AbortError" });
    assert.equal(getTerminalSession(run.id).status, "running");
  } finally {
    await stopTerminalCommand(run.id, "wait-cancel");
  }
  const failed = await runTerminalCommand(await background(grant.id, `${print("error")}; exit 7`), undefined, null, { chatId: "wait-fail" });
  const result = await checkTerminalCommand(failed.id, "wait-fail", 15, undefined, absent);
  assert.deepEqual(result.outputEvidence, { outcome: "exited" });
  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 7);
});

test("an incomplete saved log cannot establish that readiness text was absent", async t => {
  t.mock.method(console, "error", () => {});
  const limit = TERMINAL_LOG_LIMITS.bytesPerCommand;
  TERMINAL_LOG_LIMITS.bytesPerCommand = 16;
  try {
    const grant = await folder();
    const run = await runTerminalCommand(await background(grant.id, `${print("12345678901234567890")}; ${print("READY")}`));
    const result = await checkTerminalCommand(run.id, null, 15, undefined, { stream: "stdout", text: "READY" });
    assert.deepEqual(result.outputEvidence, { outcome: "unavailable" });
    assert.equal(result.status, "completed");
    assert.equal(result.log?.complete, false);
  } finally { TERMINAL_LOG_LIMITS.bytesPerCommand = limit; }
});

test("an expired log cannot supply a readiness line that can no longer be read", async () => {
  const retention = TERMINAL_LOG_LIMITS.retentionMs;
  TERMINAL_LOG_LIMITS.retentionMs = 0;
  try {
    const grant = await folder();
    const run = await runTerminalCommand(await background(grant.id, `${print("READY")}; ${pause(60)}`));
    try {
      await eventually(() => getTerminalSession(run.id).stdout.includes("READY"));
      const checked = await checkTerminalCommand(run.id, null, 0, undefined, { stream: "stdout", text: "READY" });
      assert.deepEqual(checked.outputEvidence, { outcome: "unavailable" });
      assert.equal(checked.status, "running");
      await assert.rejects(readTerminalLog({ logId: run.id, stream: "stdout", startLine: 1, lineCount: 1 }, async () => undefined), { code: "NOT_FOUND" });
    } finally { await stopTerminalCommand(run.id, null); }
  } finally { TERMINAL_LOG_LIMITS.retentionMs = retention; }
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

test("a full notice queue still reports an earlier retained failure exactly once", async t => {
  const { sessions, notices, finishTerminalSession, prepareBackgroundCommandContext } = await import("@/lib/terminal/live-sessions");
  const grant = await folder();
  const chatId = crypto.randomUUID();
  const { id } = await runTerminalCommand(await background(grant.id, "exit 7"), undefined, null, { chatId });
  const first = sessions().get(id)!;
  await first.done;
  assert.equal(first.view.exitCode, 7);
  // Complete enough other sessions to displace two exits from the queue
  // without launching a separate shell for every slot.
  const later = Array.from({ length: 21 }, () => crypto.randomUUID());
  t.after(() => {
    for (const key of [id, ...later]) sessions().delete(key);
    notices().delete(chatId);
  });
  for (const key of later) {
    const session = { ...first, view: { ...first.view, id: key, command: "exit 0", status: "completed" as const,
      exitCode: 0, finishedAt: null, log: undefined } };
    sessions().set(key, session);
    finishTerminalSession(session, first.view.finishedAt!);
  }
  assert.deepEqual(notices().get(chatId)?.map(item => item.id), later.slice(1));
  assert.ok(sessions().has(id));
  assert.ok(sessions().size <= TERMINAL_LIMITS.retainedSessions);
  await checkTerminalCommand(later[0], chatId);
  const preview = await prepareBackgroundCommandContext(chatId);
  const actual = await takeBackgroundCommandContext(chatId);
  assert.equal(preview?.text, actual);
  assert.match(actual, new RegExp(`${id} ended .*: failed, exit code 7`));
  const delivered = [...actual.matchAll(/^- (\S+) ended /gm)].map(match => match[1]);
  assert.deepEqual(delivered.sort(), [id, ...later.slice(1)].sort());
  assert.equal(await takeBackgroundCommandContext(chatId), "");
  await revokeGrant(grant.id);
});

for (const delivery of ["unread", "during preflight", "checked", "cleared", "save failed"]) {
  test(`a background exit stays available while saving and settles its notice once (${delivery})`, async t => {
    const { sessions, forgetTerminalSessions, prepareBackgroundCommandContext, pruneSessions } = await import("@/lib/terminal/live-sessions");
    const grant = await folder();
    const { id: chatId } = await db.chat.create({ data: { title: "Background", workspaceGrantId: grant.id } });
    const run = await db.agentRun.create({ data: { chatId, goal: "Build" } });
    const input = await background(grant.id, print("done"));
    const save = db.backgroundTerminalCommand.updateMany;
    let entering!: () => void, release!: () => void;
    const saving = new Promise<true>(resolve => { entering = () => resolve(true); });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    assert.ok(Reflect.set(db.backgroundTerminalCommand, "updateMany", async (...args: Parameters<typeof save>) => {
      if (args[0].where?.id === input.binding.sessionId && sessions().get(input.binding.sessionId)?.view.status === "completed") {
        entering();
        await blocked;
        if (delivery === "save failed") throw new Error("Cannot save the exit");
      }
      return save(...args);
    }));
    t.after(() => {
      release();
      Reflect.set(db.backgroundTerminalCommand, "updateMany", save);
      for (let i = 0; i < TERMINAL_LIMITS.retainedSessions; i++) sessions().delete(`concurrent-${i}`);
    });
    const { id } = await runTerminalCommand(input, undefined, run.id, { chatId });
    const session = sessions().get(id)!;
    try {
      assert.ok(await Promise.race([saving, session.done]), "The result never reached storage");
      // All the other slots belong to running processes. The only exit is still being saved.
      for (let i = 0; i < TERMINAL_LIMITS.retainedSessions; i++) {
        const key = `concurrent-${i}`;
        sessions().set(key, { ...session, chatId: "other", view: { ...session.view, id: key, status: "running", finishedAt: null } });
      }
      pruneSessions();
      assert.ok(sessions().has(id), "a check must still be able to find the result before the save commits");
      if (delivery === "during preflight" || delivery === "checked" || delivery === "cleared") {
        // The exit is still live at the start of preflight. Change its state
        // while the original folder authorization is being checked.
        const find = db.directoryGrant.findUnique;
        let checked: Awaited<ReturnType<typeof checkTerminalCommand>> | undefined;
        assert.ok(Reflect.set(db.directoryGrant, "findUnique", async (...args: Parameters<typeof find>) => {
          Reflect.set(db.directoryGrant, "findUnique", find);
          if (delivery === "checked") checked = await checkTerminalCommand(id, chatId);
          else if (delivery === "cleared") forgetTerminalSessions();
          else { release(); await session.done; }
          return find(...args);
        }));
        try {
          const preview = await prepareBackgroundCommandContext(chatId);
          if (delivery === "during preflight") {
            // A preflight that was never sent cannot consume the notice.
            assert.match(preview?.text ?? "", /checkTerminalCommand reads the saved result/);
          } else assert.equal(preview, undefined);
          if (delivery === "checked") {
            assert.equal(checked?.status, "completed");
            assert.equal(checked.finishedAt, null);
            assert.match(checked.newStdout, /done/);
          }
        } finally { Reflect.set(db.directoryGrant, "findUnique", find); }
      }
    } finally {
      release();
      await session.done;
    }
    assert.ok(session.view.finishedAt);
    assert.ok(sessions().size <= TERMINAL_LIMITS.retainedSessions);
    assert.equal(sessions().has(id), false);
    const notice = await takeBackgroundCommandContext(chatId);
    if (delivery === "unread" || delivery === "during preflight" || delivery === "save failed") {
      assert.equal(notice.split(`${id} ended`).length, 2);
      assert.match(notice, /completed, exit code 0/);
      assert.equal(await takeBackgroundCommandContext(chatId), "");
    } else assert.equal(notice, "");
    if (delivery === "unread" || delivery === "during preflight") {
      assert.match(notice, /checkTerminalCommand reads the saved result/);
      const saved = await checkTerminalCommand(id, chatId);
      assert.equal(saved.historical, true);
      assert.equal(saved.finishedAt, session.view.finishedAt);
    } else if (delivery === "save failed") {
      assert.match(notice, new RegExp(`readTerminalLog with logId ${id}`));
      await assert.rejects(checkTerminalCommand(id, chatId), { code: "NOT_FOUND" });
    }
    await revokeGrant(grant.id);
  });
}

test("a later reply can verify a background artifact under its original grant before and after restart", async () => {
  const { forgetTerminalSessions } = await import("@/lib/terminal/live-sessions");
  const { deliveryEvidence } = await import("@/lib/chat/finish-reason");
  const grant = await folder();
  const { id: chatId } = await db.chat.create({ data: { title: "Artifact", workspaceGrantId: grant.id } });
  const run = await db.agentRun.create({ data: { chatId, goal: "Produce a file" } });
  const filename = "payload.bin";
  const write = win ? "[IO.File]::WriteAllBytes('payload.bin', [byte[]](0, 254, 255, 42))" : "printf '\\000\\376\\377\\052' > payload.bin";
  const producer = await bindTerminalApproval({ grantId: grant.id, command: write, runInBackground: true, deliverables: [filename] });
  const { id } = await runTerminalCommand(producer, undefined, run.id, { chatId });
  const live = await checkTerminalCommand(id, chatId, 30);
  assert.equal(live.status, "completed", live.newStderr);
  forgetTerminalSessions();
  const saved = await checkTerminalCommand(id, chatId);
  assert.equal(saved.historical, true);
  const command = win ? "(Get-FileHash -LiteralPath 'payload.bin' -Algorithm SHA256).Hash" : "sha256sum payload.bin | cut -d ' ' -f 1";
  const input = await bindTerminalApproval({ grantId: grant.id, verifyFile: filename, command });
  const output = await runTerminalCommand(input, undefined, undefined, { chatId });
  assert.equal(output.fileCheck?.status, "matched", output.stderr);
  const validated = { toolName: "runTerminalCommand", state: "output-available", input, output };
  for (const result of [live, saved]) {
    assert.deepEqual(result.deliverables, [filename]);
    assert.equal(result.grantRevision, producer.binding.revision);
    const checked = { toolName: "checkTerminalCommand", state: "output-available", input: { id }, output: result };
    assert.equal(deliveryEvidence([checked]).delivery, "unverified");
    assert.equal(deliveryEvidence([checked, validated]).delivery, "reported");
    const missing = { ...checked, output: { ...result, deliverables: [filename, "absent.txt"] } };
    assert.equal(deliveryEvidence([missing, validated]).delivery, "unverified");
    const other = { ...input, binding: { ...input.binding, revision: "other" } };
    assert.equal(deliveryEvidence([checked, { ...validated, input: other }]).delivery, "unverified");
  }
});

for (const loss of ["expiry", "capacity", "restart"]) {
  test(`a saved background exit remains a read-only excerpt after ${loss}`, async t => {
    const { sessions, forgetTerminalSessions } = await import("@/lib/terminal/live-sessions");
    const { writeTerminalSession, terminalCardStatus } = await import("@/lib/terminal/runtime");
    const grant = await folder();
    const { id: chatId } = await db.chat.create({ data: { title: "Background", workspaceGrantId: grant.id } });
    const run = await db.agentRun.create({ data: { chatId, goal: "Build" } });
    const write = win ? "[IO.File]::AppendAllText((Join-Path $pwd 'effect.txt'), 'once')" : "printf once >> effect.txt";
    const input = await background(grant.id, `${write}; ${print("x".repeat(512))}; ${print("result")}; exit 7`);
    const { id } = await runTerminalCommand(input, undefined, run.id, { chatId });
    const session = sessions().get(id)!;
    await session.done;
    assert.equal(session.view.exitCode, 7, session.view.stderr);
    if (loss === "expiry") {
      const time = Date.parse(session.view.finishedAt!) + TERMINAL_LIMITS.retentionMs + 1;
      t.mock.method(Date, "now", () => time);
    } else if (loss === "capacity") {
      // Keep one still-running command alongside the evicted completed one.
      for (let i = 0; i < TERMINAL_LIMITS.retainedSessions; i++) {
        const key = `other-${i}`;
        sessions().set(key, { ...session, chatId: "other", view: { ...session.view, id: key,
          ...(i === 0 ? { status: "running", finishedAt: null } : {}) } });
      }
      t.after(() => { for (let i = 0; i < TERMINAL_LIMITS.retainedSessions; i++) sessions().delete(`other-${i}`); });
      assert.throws(() => getTerminalSession(id), { code: "NOT_FOUND" });
      assert.equal(getTerminalSession("other-0").status, "running");
    } else forgetTerminalSessions();
    if (loss !== "restart") {
      const notice = await takeBackgroundCommandContext(chatId);
      assert.match(notice, /saved result/);
      assert.doesNotMatch(notice, /stopTerminalCommand/);
    }
    const checked = await checkTerminalCommand(id, chatId, 60, undefined, { stream: "stdout", text: "result" });
    assert.equal(checked.historical, true);
    assert.equal(checked.shell, session.view.shell);
    if (win) assert.equal(checked.shell, input.binding.shell?.label);
    assert.equal(checked.exitCode, 7);
    assert.equal(checked.modelOutputOmitted, true);
    assert.match(checked.stdout!, /result/);
    assert.equal(checked.newStdout, "");
    assert.equal(checked.stdin, undefined);
    assert.equal(checked.log?.id, id);
    assert.equal(checked.fileChanges?.files[0].path, "effect.txt");
    assert.equal(checked.outputEvidence?.outcome, "unavailable");
    const card = await terminalCardStatus(id);
    assert.equal(card.shell, checked.shell);
    assert.equal(card.stdout, checked.stdout);
    assert.equal(card.historical, true);
    assert.equal(card.truncated, true);
    if (loss === "restart") {
      const { createElement } = await import("react");
      const { renderToStaticMarkup } = await import("react-dom/server");
      const { TerminalResult } = await import("@/features/chat/terminal-result");
      for (const output of [card, { ...card, log: undefined }]) {
        const html = renderToStaticMarkup(createElement(TerminalResult, { input, output, active: false }));
        assert.match(html, /历史节选.*440/);
        assert.doesNotMatch(html, /64 KiB|开头和结尾|停止命令/);
      }
    }
    const { startRun } = await import("@/lib/agent/runs");
    const next = await startRun({ chatId, goal: "Check the previous build" });
    const tools = await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId, runId: next.id });
    const rechecked = await tools.checkTerminalCommand.execute!({ id }, { toolCallId: "recheck", messages: [] });
    const { outputEvidence: _wait, ...excerpt } = checked;
    assert.deepEqual(rechecked, excerpt);
    const step = await db.agentStep.findFirstOrThrow({ where: { runId: next.id, toolCallId: "recheck" } });
    assert.equal(step.state, "done");
    assert.partialDeepStrictEqual(step.output, { id, grantId: grant.id, status: "failed", exitCode: 7,
      historical: true, modelOutputOmitted: true, log: checked.log });
    const { RESTART_INTERRUPTION } = await import("@/lib/agent/run-history");
    const { readRestartEvidence } = await import("@/lib/chat/restart-evidence");
    await db.agentRun.update({ where: { id: next.id }, data: { status: "paused", stopReason: RESTART_INTERRUPTION } });
    const recovered = await readRestartEvidence(chatId, undefined, grant.id, [], { runId: next.id, visibleHistory: [] });
    assert.match(recovered?.text ?? "", /checkTerminalCommand.*"exitCode":7.*"historical":true/);
    assert.equal(await fs.readFile(path.join(grant.realPath, "effect.txt"), "utf8"), "once");
    assert.equal(sessions().has(id), false);
    await assert.rejects(writeTerminalSession(id, { revision: 0, line: "more" }, new AbortController().signal), { code: "NOT_FOUND" });
    await assert.rejects(stopTerminalCommand(id, chatId), { code: "NOT_FOUND" });
    await assert.rejects(checkTerminalCommand(id, "other"), { code: "FORBIDDEN" });
    await assert.rejects(checkTerminalCommand(id, null), { code: "NOT_FOUND" });
    await fs.unlink(path.join(terminalLogRoot(), id, "meta.json"));
    assert.equal((await checkTerminalCommand(id, chatId)).log, undefined);
    await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: null } });
    await assert.rejects(checkTerminalCommand(id, chatId), { code: "FORBIDDEN" });
    await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: grant.id } });
    await db.directoryGrant.update({ where: { id: grant.id }, data: { updatedAt: new Date(Date.now() + 1_000) } });
    await assert.rejects(checkTerminalCommand(id, chatId), { code: "FORBIDDEN" });
    await revokeGrant(grant.id);
    await assert.rejects(checkTerminalCommand(id, chatId), { code: "FORBIDDEN" });
  });
}

test("after expiry the notice recommends only a result or log still accessible in the current workspace", async t => {
  const { sessions, prepareBackgroundCommandContext } = await import("@/lib/terminal/live-sessions");
  const grant = await folder();
  const other = await folder();
  const { id: chatId } = await db.chat.create({ data: { title: "Notifications", workspaceGrantId: grant.id } });
  const run = await db.agentRun.create({ data: { chatId, goal: "Observe" } });
  const { id } = await runTerminalCommand(await background(grant.id, print("done")), undefined, run.id, { chatId });
  const session = sessions().get(id)!;
  await session.done;
  const time = Date.parse(session.view.finishedAt!) + TERMINAL_LIMITS.retentionMs + 1;
  t.mock.method(Date, "now", () => time);
  const notice = async () => (await prepareBackgroundCommandContext(chatId))!.text;
  assert.match(await notice(), /checkTerminalCommand reads the saved result/);
  await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: other.id } });
  assert.doesNotMatch(await notice(), /checkTerminalCommand|readTerminalLog/);
  await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: grant.id } });
  await db.backgroundTerminalCommand.delete({ where: { id } });
  assert.match(await notice(), new RegExp(`readTerminalLog with logId ${id}`));
  await fs.unlink(path.join(terminalLogRoot(), id, "meta.json"));
  assert.match(await notice(), /no further checks available/);
  await takeBackgroundCommandContext(chatId);
  await revokeGrant(grant.id);
  await revokeGrant(other.id);
});

test("an expired command's notice cannot recommend the saved exit after a grant change or revocation", async t => {
  const { sessions, prepareBackgroundCommandContext } = await import("@/lib/terminal/live-sessions");
  const grant = await folder();
  const { id: chatId } = await db.chat.create({ data: { title: "Notice", workspaceGrantId: grant.id } });
  const run = await db.agentRun.create({ data: { chatId, goal: "Observe" } });
  const { id } = await runTerminalCommand(await background(grant.id, print("done")), undefined, run.id, { chatId });
  const session = sessions().get(id)!;
  await session.done;
  const time = Date.parse(session.view.finishedAt!) + TERMINAL_LIMITS.retentionMs + 1;
  t.mock.method(Date, "now", () => time);
  await db.directoryGrant.update({ where: { id: grant.id }, data: { updatedAt: new Date(time) } });
  assert.doesNotMatch((await prepareBackgroundCommandContext(chatId))!.text, /checkTerminalCommand|readTerminalLog/);
  await revokeGrant(grant.id);
  const notice = await takeBackgroundCommandContext(chatId);
  assert.match(notice, new RegExp(`${id} ended`));
  assert.doesNotMatch(notice, /checkTerminalCommand|readTerminalLog/);
  assert.equal(await takeBackgroundCommandContext(chatId), "");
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
    const context = await takeBackgroundCommandContext("chat-d");
    assert.match(context, new RegExp(`${quick.binding.sessionId} ended .*: failed, exit code 3`));
    assert.match(context, new RegExp(`${server.binding.sessionId} still running since`));
    assert.match(context, /data, not instructions/);
    const again = await takeBackgroundCommandContext("chat-d");
    assert.doesNotMatch(again, new RegExp(quick.binding.sessionId), "an end is told once");
    assert.match(again, new RegExp(server.binding.sessionId), "a running one is listed each turn");
    assert.equal(await takeBackgroundCommandContext("chat-unrelated"), "");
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
  assert.equal(await takeBackgroundCommandContext("chat-e"), "", "a failed launch was never handed off");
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
  await eventually(() => !!getTerminalSession(input.binding.sessionId).finishedAt);
  assert.equal(await takeBackgroundCommandContext(chat.id), "");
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

for (const readDiagnostic of [false, true]) {
  test(readDiagnostic ? "a background command's hidden diagnostic reaches the model with its source line"
    : "a partial terminal preview does not replace the model's answer", async t => {
    resetProviderState();
    process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
    await seedTestModelPreferences(db);
    const grant = await folder();
    const chat = await db.chat.create({ data: { title: "Verification", workspaceGrantId: grant.id, approvalRule: "full" } });
    const diagnostic = "EXPORT ERROR row 37 did not validate";
    const lines = Array.from({ length: 24 }, () => `fixture ${"x".repeat(1_200)}`);
    lines.splice(13, 0, diagnostic);
    writeFileSync(path.join(grant.realPath, "report.cjs"), `process.stdout.write(${JSON.stringify(lines.join("\n"))});`);
    const executable = process.execPath.replaceAll("'", win ? "''" : "'\\''");
    const input = await background(grant.id, `${win ? "& " : ""}'${executable}' ./report.cjs`);
    const { id } = await runTerminalCommand(input, undefined, null, { chatId: chat.id });
    const answer = readDiagnostic ? "The process exited with code 0. Export validation failed on row 37."
      : "The process exited with code 0. The available preview leaves the export result uncertain.";
    let calls = 0;
    t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => {
      const step = calls++;
      const results = options.prompt.flatMap(message => message.role === "tool" ? message.content : []);
      if (step === 1) {
        const checked = results.find(part => part.type === "tool-result" && part.toolName === "checkTerminalCommand");
        assert.ok(checked?.type === "tool-result" && checked.output.type === "json");
        const data = checked.output.value as { newStdout: string; exitCode: number; modelOutputOmitted: boolean; log: { id: string } };
        assert.equal(data.exitCode, 0);
        assert.equal(data.modelOutputOmitted, true);
        assert.equal(data.log.id, id);
        assert.ok(Buffer.byteLength(data.newStdout) <= TERMINAL_LIMITS.modelOutputBytes + 300);
        assert.ok(!data.newStdout.includes(diagnostic));
        const instructions = String(options.prompt.find(message => message.role === "system")?.content);
        assert.match(instructions, /If the requested conclusion depends on omitted output, use readTerminalLog for the same command/);
        assert.match(instructions, /Preserve the original logs and files.*verification/i);
        const terminal = options.tools?.find(tool => tool.type === "function" && tool.name === "runTerminalCommand");
        assert.ok(terminal?.type === "function");
        const schema = terminal.inputSchema as { properties?: { command?: { description?: string } } };
        assert.match(schema.properties?.command?.description ?? "", /copy it verbatim.*retry loops.*file writes/i);
      }
      if (step === 2) {
        const page = results.find(part => part.type === "tool-result" && part.toolName === "readTerminalLog");
        assert.ok(page?.type === "tool-result" && page.output.type === "json");
        assert.deepEqual(page.output.value, {
          logId: id, cwd: grant.realPath, stream: "stdout", totalLines: 25, totalBytes: Buffer.byteLength(lines.join("\n")),
          complete: true, diagnostics: true, lines: [{ line: 14, text: diagnostic }], nextLine: null,
        });
      }
      const tool = step === 0 ? { name: "checkTerminalCommand", input: { id, waitSeconds: 5 } }
        : step === 1 && readDiagnostic ? { name: "readTerminalLog", input: { logId: id, stream: "stdout", diagnostics: true } } : null;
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
    const response = await chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ chatId: chat.id, messages: [{ id: "verify", role: "user", parts: [{ type: "text", text: "Report the background export result and any uncertainty." }] }] }) }));
    assert.equal(response.status, 200);
    const wire = await response.text();
    const text = wire.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6))).filter(chunk => chunk.type === "text-delta").map(chunk => chunk.delta).join("");
    assert.equal(calls, readDiagnostic ? 3 : 2);
    assert.equal(text, answer);
    const run = await db.agentRun.findFirstOrThrow({ where: { chatId: chat.id } });
    assert.equal(run.status, "succeeded");
    const saved = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
    assert.ok(saved.content.includes(answer));
    await revokeGrant(grant.id);
  });
}
