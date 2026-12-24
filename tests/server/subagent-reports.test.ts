import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3GenerateResult } from "@ai-sdk/provider";
import type { SubagentOutcome } from "@/lib/agents/subagents";
import { createTestDatabase } from "../helpers/database";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, resetProviderState } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { startRun } = await import("@/lib/agent/runs");
const { createChatToolSet } = await import("@/tools/execution");
const { onSubagentEvent, onSubagentFinished, readSubagent, startSubagent, stopSubagent, formatReports } = await import("@/lib/agents/subagents");

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "info", () => {});
  process.env.APP_RUNTIME = "test";
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  resetProviderState();
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

test("a task cannot claim a manual background report through a follow-up before delivery", async () => {
  const { runInTurn } = await import("@/lib/models/call-slots");
  const { settleHeldSubagentReports } = await import("@/lib/agents/subagents");
  const { id: chatId } = await db.chat.create({ data: { title: "Background" } });
  const params = { chatId, title: "Review", task: "Check", background: true,
    modelRef: CHAT_MODEL_REF, parentToolCallId: "delegate", userText: [] };
  const child = await startSubagent(params);
  assert.equal((await child.outcome).status, "done");
  const resume = () => runInTurn({ ended: false, notify() {}, taskRunId: "another-task" }, () =>
    startSubagent({ ...params, previousId: child.id, background: false, parentToolCallId: "follow" }));
  await assert.rejects(resume(), { code: "CONFLICT" });
  await settleHeldSubagentReports([child.id]);
  assert.equal((await (await resume()).outcome).status, "done");
});

test("a cancelled task keeps its report isolated when retirement fails", async t => {
  t.mock.method(console, "error", () => {});
  const { runInTurn } = await import("@/lib/models/call-slots");
  const { releaseTaskReports, hasReportToContinue, pendingSubagentReports } = await import("@/lib/agents/subagents");
  const { id: chatId } = await db.chat.create({ data: { title: "Cancelled report" } });
  const taskRunId = "retiring-task";
  const child = await runInTurn({ ended: false, notify() {}, taskRunId }, () =>
    startSubagent({ chatId, title: "Review", task: "Check", background: true,
      modelRef: CHAT_MODEL_REF, parentToolCallId: "delegate", userText: [] }));
  assert.equal((await child.outcome).status, "done");
  await db.$executeRawUnsafe("CREATE TRIGGER reject_retirement BEFORE UPDATE OF delivered ON subagent_runs BEGIN SELECT RAISE(ABORT, 'failure'); END");
  try {
    await assert.rejects(releaseTaskReports(taskRunId, true));
    assert.equal(await hasReportToContinue(chatId), false);
    assert.deepEqual((await pendingSubagentReports(chatId)).ids, []);
  } finally { await db.$executeRawUnsafe("DROP TRIGGER reject_retirement"); }
  assert.deepEqual((await pendingSubagentReports(chatId)).ids, []);
  assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: child.id } })).delivered, true);
});

test("a stop delivered during report persistence cannot claim it cancelled the child", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Settling" } });
  const update = db.subagentRun.update;
  const stops: boolean[] = [];
  // Inject the stop at the exact handoff to the real database write.
  db.subagentRun.update = args => {
    stops.push(stopSubagent(chatId, args.where.id!));
    return update(args);
  };
  t.after(() => { db.subagentRun.update = update; });
  const child = await startSubagent({ chatId, title: "Review", task: "Check", background: false,
    modelRef: CHAT_MODEL_REF, parentToolCallId: "delegate", userText: [] });
  assert.equal((await child.outcome).status, "done");
  assert.deepEqual(stops, [false]);
  assert.equal((await readSubagent(chatId, child.id))?.status, "done");
});

for (const [reason, text, error] of [
  ["length", "The first part", "output-limit"],
  ["content-filter", "Visible excerpt", "content-filter"],
  ["stop", " \n ", "empty-report"],
  ["stop", "All checks passed", undefined],
  ["stop", "Storage refused this report", "persistence-error"],
] as const) {
  test(`sub-agent report, event, execution step and stored outcome agree on ${error ?? "a complete report"}`, async t => {
    if (error === "persistence-error") {
      t.mock.method(console, "error", () => {});
      await db.$executeRawUnsafe("CREATE TRIGGER reject_report BEFORE UPDATE OF report ON subagent_runs BEGIN SELECT RAISE(ABORT, 'Synthetic report refusal'); END");
      t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER reject_report"); });
    }
    let calls = 0;
    t.mock.method(languageModel, "doGenerate", async (): Promise<LanguageModelV3GenerateResult> => {
      calls++;
      return {
        content: [{ type: "text", text }], finishReason: { unified: reason, raw: undefined }, warnings: [],
        usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
      };
    });
    const { id: chatId } = await db.chat.create({ data: { title: "Report" } });
    const { id: runId } = await startRun({ chatId, goal: "Check" });
    const events: string[] = [];
    const finished: SubagentOutcome[] = [];
    t.after(onSubagentEvent(event => { if (event.chatId === chatId) events.push(event.status); }));
    t.after(onSubagentFinished((id, result) => { if (id === chatId) finished.push(result); }));
    const tools = await createChatToolSet({ runId, chatId, modelRef: CHAT_MODEL_REF });
    const brief = { title: "Review", task: "Check", background: false };
    const outcome = await tools.runSubagent.execute!(brief, { toolCallId: "delegate", messages: [] }) as SubagentOutcome & { id: string };
    const status = error ? "failed" : "done";
    assert.deepEqual(events, ["running", status]);
    assert.deepEqual([outcome.status, outcome.error, outcome.report], [status, error, text.trim()]);
    assert.deepEqual(finished.map(result => [result.status, result.error, result.report]), [[status, error, outcome.report]]);
    const view = await readSubagent(chatId, outcome.id);
    assert.ok(view?.finishedAt);
    assert.deepEqual([view.status, view.error, view.report], [status, error ?? null, error === "persistence-error" ? null : text.trim() || null]);
    const steps = await db.agentStep.findMany({ where: { runId } });
    assert.deepEqual(steps.map(step => [step.toolName, step.state]), [["runSubagent", status]]);
    if (error) {
      assert.ok(formatReports([view]).includes(error));
      await assert.rejects(startSubagent({ ...brief, previousId: view.id, chatId, runId, modelRef: CHAT_MODEL_REF, parentToolCallId: "follow", userText: [] }),
        { code: "CONFLICT" });
    }
    assert.equal(calls, 1);
  });
}
