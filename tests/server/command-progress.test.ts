import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { mkdtemp, realpath, rmdir } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { LanguageModelV3CallOptions, LanguageModelV3GenerateResult, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
const { db } = await import("@/db");
const { POST } = await import("@/app/api/chat/route");
const { runTaskAgent } = await import("@/lib/agents/task");
const { runUnattendedTurn } = await import("@/lib/chat/unattended");
const { decodePersistedAssistantToolMessage, encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { compactionsSettled } = await import("@/lib/chat/compaction");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { getTerminalSession, forgetTerminalSessions } = await import("@/lib/terminal/runtime");
const root = await realpath(await mkdtemp(join(tmpdir(), "ria-command-progress-")));
const grant = await createGrant({ path: root });
await seedTestModelPreferences(db);
beforeEach(() => { globalThis.__riaRateLimitStore?.clear(); });
after(async () => {
  await compactionsSettled();
  await revokeGrant(grant.id);
  await db.$disconnect();
  await rmdir(root);
  cleanup();
});

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 } };
const task = "Check the exit code.";
const finishReason = { unified: "tool-calls" as const, raw: undefined };
const question = { id: "question", role: "user", parts: [{ type: "text", text: task }] };
const request = (chatId: string, decision?: unknown) => new NextRequest("http://localhost/api/chat", {
  method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
  body: JSON.stringify({ chatId, storedHistory: true, messages: decision ? [question, decision] : [question] }),
});

for (const mode of ["full", "auto", "ask", "scheduled", "child", "ask after report", "ask after full report lookup",
  "ask after mixed reports", "ask after update", "ask after legacy update"] as const) {
  test(`a stable task permits at most four consecutive identical command failures under ${mode}`, async t => {
    t.mock.method(console, "info", () => {});
    const manual = mode.startsWith("ask");
    const lookup = mode === "ask after full report lookup" || mode === "ask after mixed reports";
    const newReport = mode === "ask after report" || mode === "ask after mixed reports";
    const expected = newReport || mode === "ask after legacy update" ? 6 : mode === "ask after update" ? 5 : 4;
    const script = mode === "auto" ? "echo blocked; exit 7" : "exit 7";
    const { id: chatId } = await db.chat.create({ data: { title: task, workspaceGrantId: grant.id,
      approvalRule: manual ? "ask" : mode === "auto" ? mode : "full" } });
    const calls: LanguageModelV3CallOptions[] = [];
    let reviews = 0, launches = 0;
    const launch = spawn;
    const hook = t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
      const child = launch(...args);
      if (args[2]?.cwd === root) child.once("spawn", () => { launches++; });
      return child;
    });
    syncBuiltinESMExports();
    t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
    // Ignore the final text-only offer. Bound the fixture independently.
    const command = (options: LanguageModelV3CallOptions) => {
      const n = calls.push(options);
      assert.ok(n <= expected + 1, "the model loop did not stop");
      return { type: "tool-call" as const, toolName: "runTerminalCommand", toolCallId: "attempt-" + n,
        input: JSON.stringify({ grantId: grant.id, command: script }) };
    };
    t.mock.method(languageModel, "doGenerate", async (options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> => {
      if (mode === "child") return { content: [command(options)], finishReason, usage, warnings: [] };
      reviews++;
      return { content: [{ type: "text", text: JSON.stringify({ verdicts: [{ id: 1, decision: "allow", reason: "Review " + reviews }] }) }],
        finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
    });
    let checked = false;
    t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => ({
      stream: new ReadableStream<LanguageModelV3StreamPart>({ async start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        if (lookup && !checked) {
          // The report finishes after step preparation. The full lookup is its first receipt.
          checked = true;
          const id = "sa_" + chatId;
          await db.subagentRun.create({ data: {
            id, title: "Source", task, chatId, toolCallId: "source",
            background: true, status: "done", finishedAt: new Date(), report: "Already checked",
          } });
          controller.enqueue({ type: "tool-call", toolName: "checkSubagents", toolCallId: "read", input: JSON.stringify({ id }) });
        } else controller.enqueue(command(options));
        controller.enqueue({ type: "finish", finishReason, usage });
        controller.close();
      } }),
    }));
    if (mode === "child") {
      const { startRun } = await import("@/lib/agent/runs");
      const run = await startRun({ chatId, goal: task });
      await runTaskAgent({ task, chatId, modelRef: CHAT_MODEL_REF, parentToolCallId: "parent", runId: run.id,
        userText: [task], access: "inherit", toolIds: ["runTerminalCommand"] });
    } else if (mode === "scheduled") {
      await runUnattendedTurn({ chatId, text: task, signal: new AbortController().signal, callSource: "scheduled" });
    } else {
      const response = await POST(request(chatId));
      assert.equal(response.status, 200);
      await response.text();
      if (manual) for (let i = 0; i < expected; i++) {
        const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
        const saved = decodePersistedAssistantToolMessage(row.content)!;
        const pending = saved.tools.filter(tool => tool.state === "approval-requested");
        assert.equal(pending.length, 1);
        assert.equal(saved.tools.filter(tool => tool.state === "output-available").length, i + Number(lookup));
        assert.equal(launches, i, "an approval is required for every attempt");
        const [tool] = pending;
        if (newReport && i === 1) await db.subagentRun.create({ data: {
          id: "sa_new_" + chatId, title: "Source", task, chatId, toolCallId: "new-source",
          background: true, status: "done", finishedAt: new Date(), report: "New input arrived",
        } });
        if ((mode === "ask after legacy update" || mode === "ask after update") && i === 1) {
          // The second command was proposed after the revision. Older replies lack its position.
          const steering = [{ id: crypto.randomUUID(), state: "applied" as const, started: [], text: "Check again.",
            ...(mode === "ask after update" ? { toolCount: 1 } : {}) }];
          await db.message.update({ where: { id: row.id }, data: { content: encodePersistedAssistantToolMessage({ ...saved, steering }) } });
        }
        const decision = { id: row.clientMessageId ?? row.id, role: "assistant", parts: [{
          type: "tool-runTerminalCommand", toolCallId: tool.toolCallId, input: tool.input,
          state: "approval-responded", approval: { id: tool.approval!.id, approved: true },
        }] };
        // A fresh page sends only the decision. The server supplies the earlier receipts.
        const resumed = await POST(request(chatId, decision));
        assert.equal(resumed.status, 200, await resumed.text());
        if (i === 1) {
          if (mode === "ask") forgetTerminalSessions();
          const duplicate = await POST(request(chatId, decision));
          assert.equal(duplicate.status, 409, await duplicate.text());
          assert.equal(launches, 2);
        }
      }
    }
    assert.equal(launches, expected);
    assert.equal(reviews, mode === "auto" ? 4 : 0);
    assert.equal(calls.length, expected + 1);
    for (const call of calls.slice(0, -2)) assert.doesNotMatch(JSON.stringify(call.prompt), /three times|Finish now/);
    if (newReport) assert.match(JSON.stringify(calls[2].prompt), /New input arrived/);
    if (lookup) {
      assert.match(JSON.stringify(calls[0].prompt.filter(part => part.role === "tool")), /Already checked/);
      assert.match(JSON.stringify(calls[1].prompt), /Automatic notice from RiA.*Already checked/);
      if (newReport) assert.match(JSON.stringify(calls[2].prompt), /Automatic notice from RiA.*Already checked.*New input arrived/);
    }
    assert.match(JSON.stringify(calls.at(-2)!.prompt), /three times/);
    assert.ok(calls.at(-2)!.tools?.some(tool => tool.name === "runTerminalCommand"));
    assert.match(JSON.stringify(calls.at(-1)!.prompt), /Finish now/);
    assert.equal(calls.at(-1)!.tools?.length ?? 0, 0);
    const steps = await db.agentStep.findMany({ where: { run: { chatId }, toolName: "runTerminalCommand" } });
    assert.equal(steps.length, expected);
    const saved = manual ? decodePersistedAssistantToolMessage((await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } })).content)! : undefined;
    if (saved) {
      assert.equal(saved.progressBoundary, undefined);
      if (mode === "ask after legacy update" || mode === "ask after update") {
        assert.equal(saved.steering?.[0]?.text, "Check again.");
        assert.equal(saved.steering?.[0]?.toolCount, mode === "ask after update" ? 1 : undefined);
      }
      assert.ok(!saved.tools.some(tool => tool.state === "approval-requested"));
    }
    const sessions = new Set<string>();
    const terminal = calls[0].tools?.find(tool => tool.name === "runTerminalCommand");
    for (const step of steps) {
      assert.equal(step.state, "failed");
      const result = step.output as { id: string; exitCode: number };
      assert.equal(result.exitCode, 7);
      const session = saved ? saved.tools.find(tool => tool.toolCallId === step.toolCallId)!.output as ReturnType<typeof getTerminalSession>
        : getTerminalSession(result.id);
      assert.equal(session.id, result.id);
      if (process.platform === "win32") {
        assert.match(session.shell, /^(?:Windows )?PowerShell \d+\.\d+\.\d+/);
        assert.ok(terminal?.type === "function" && terminal.description?.includes(session.shell));
      }
      assert.ok(session.startedAt && session.finishedAt);
      assert.equal(session.exitCode, 7);
      assert.deepEqual(session.fileChanges, { complete: true, files: [] });
      sessions.add(result.id);
    }
    assert.equal(sessions.size, expected);
  });
}

test("correcting a failed command after the warning keeps tools available and a later refusal runs nothing", async t => {
  t.mock.method(console, "info", () => {});
  const { id: chatId } = await db.chat.create({ data: { title: task, workspaceGrantId: grant.id, approvalRule: "ask" } });
  const scripts = ["exit 11", "exit 11", "exit 11", "exit 0", "exit 11"];
  const calls: LanguageModelV3CallOptions[] = [];
  t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => ({
    stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      const n = calls.push(options);
      const command = scripts[n - 1];
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (command) controller.enqueue({ type: "tool-call", toolName: "runTerminalCommand", toolCallId: "request-" + n,
        input: JSON.stringify({ grantId: grant.id, command }) });
      else {
        controller.enqueue({ type: "text-start", id: "end" });
        controller.enqueue({ type: "text-delta", id: "end", delta: "The last command was declined." });
        controller.enqueue({ type: "text-end", id: "end" });
      }
      controller.enqueue({ type: "finish", finishReason: command ? finishReason : { unified: "stop", raw: "stop" }, usage });
      controller.close();
    } }),
  }));
  const initial = await POST(request(chatId));
  assert.equal(initial.status, 200, await initial.text());
  const reply = () => db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  for (const [i, command] of scripts.entries()) {
    const row = await reply();
    const tool = decodePersistedAssistantToolMessage(row.content)!.tools.at(-1)!;
    assert.equal(tool.state, "approval-requested");
    assert.equal((tool.input as { command: string }).command, command);
    const response = await POST(request(chatId, { id: row.clientMessageId ?? row.id, role: "assistant", parts: [{
      type: "tool-runTerminalCommand", toolCallId: tool.toolCallId, input: tool.input,
      state: "approval-responded", approval: { id: tool.approval!.id, approved: i < 4 },
    }] }));
    assert.equal(response.status, 200, await response.text());
  }
  assert.equal(calls.length, 6);
  assert.match(JSON.stringify(calls[3].prompt), /three times/);
  assert.doesNotMatch(JSON.stringify(calls[4].prompt), /three times|Finish now/);
  assert.ok(calls[4].tools?.some(tool => tool.name === "runTerminalCommand"));
  const saved = decodePersistedAssistantToolMessage((await reply()).content)!;
  assert.deepEqual(saved.tools.map(tool => (tool.output as { exitCode?: number })?.exitCode ?? tool.state), [11, 11, 11, 0, "output-denied"]);
  assert.equal(await db.agentStep.count({ where: { run: { chatId }, toolName: "runTerminalCommand" } }), 4);
});
