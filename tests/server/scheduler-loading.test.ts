import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createTestDatabase } from "../helpers/database";
import { seedTestModelPreferences } from "../helpers/model-library";

test("polling and pending approvals leave the prompt executor unloaded, and stopping its first load creates no chat", async t => {
  const cleanup = createTestDatabase();
  process.env.RIA_TEST_PROVIDER = "1";
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  const { db } = await import("@/db");
  t.after(async () => {
    const { compactionsSettled } = await import("@/lib/chat/compaction");
    await compactionsSettled();
    await db.$disconnect();
    cleanup();
  });
  const promptModules = new Set(["lib/chat/unattended", "lib/chat/store", "lib/chat/turn", "lib/agents/subagent-continuation", "tools/execution"]
    .map(name => new URL(`../../src/${name}.ts`, import.meta.url).href));
  const runner = new URL("../../src/lib/scheduler/runner.ts", import.meta.url).href;
  let runnerLoaded = false;
  const loaded: string[] = [];
  let onFirstLoad: (() => void) | undefined;
  const observer = registerHooks({
    load(url, context, nextLoad) {
      if (url === runner) runnerLoaded = true;
      if (promptModules.has(url)) {
        loaded.push(url);
        if (loaded.length === 1) onFirstLoad?.();
      }
      return nextLoad(url, context);
    },
  });
  t.after(() => observer.deregister());

  const { settleAnsweredApprovals } = await import("@/lib/scheduler/approvals");
  await import("@/app/api/tasks/route");
  await settleAnsweredApprovals();
  assert.equal(runnerLoaded, false);
  const { startScheduler, startTaskNow, stopTask } = await import("@/lib/scheduler/runner");
  assert.equal(runnerLoaded, true);
  const { createTask } = await import("@/lib/scheduler/jobs");
  const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  await seedTestModelPreferences(db);
  await startScheduler().tick();
  const reminder = await createTask({ kind: "backupReminder", title: "Reminder", timeZone: "UTC" });
  assert.equal((await (await startTaskNow(reminder.id)).finished).status, "succeeded");

  const prompt = { kind: "prompt", title: "Brief", prompt: "Write a brief.", timeZone: "UTC" } as const;
  const waiting = await createTask(prompt);
  const chat = await db.chat.create({ data: { title: waiting.title } });
  await db.scheduledJob.update({ where: { id: waiting.id }, data: { chatId: chat.id } });
  const createdAt = new Date();
  const content = encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "",
    tools: [{ toolCallId: "check", toolName: "askUser", state: "approval-requested", approval: { id: "pending" } }],
  });
  await db.message.create({ data: { id: "a", chatId: chat.id, role: "assistant", content, createdAt } });
  const blocked = await startTaskNow(waiting.id);
  assert.equal((await blocked.finished).status, "waiting_approval");
  await db.message.create({ data: { id: "b", chatId: chat.id, role: "user", content: "Move on", createdAt } });
  await settleAnsweredApprovals(chat.id);
  assert.equal((await db.scheduledRun.findUniqueOrThrow({ where: { id: blocked.task.runId } })).status, "approval_closed");
  assert.deepEqual(loaded, []);

  const fresh = await createTask(prompt);
  const first = await startTaskNow(fresh.id);
  let stopped: ReturnType<typeof stopTask> | undefined;
  onFirstLoad = () => { stopped = stopTask(fresh.id, first.task.runId); };
  const cancelled = await first.finished;
  assert.equal(stopped, true);
  assert.equal(cancelled.error, "ABORTED");
  assert.equal(await db.chat.count(), 1);
  assert.equal((await db.scheduledJob.findUniqueOrThrow({ where: { id: fresh.id } })).chatId, null);
  const next = await startTaskNow(fresh.id);
  const outcome = await next.finished;
  assert.equal(outcome.status, "succeeded");
  assert.ok(outcome.chatId);
  assert.equal(await db.message.count({ where: { chatId: outcome.chatId, role: "user" } }), 1);
});
