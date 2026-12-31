import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV3GenerateResult } from "@ai-sdk/provider";
import { createTestDatabase } from "../helpers/database";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, providerState, resetProviderState } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { startSubagent, stopSubagent, listSubagents } = await import("@/lib/agents/subagents");
const { startRun, finishRun, cancelRun, reserveRunStep, UNKNOWN_STEP_OUTCOME } = await import("@/lib/agent/runs");
const { listRuns } = await import("@/lib/agent/run-history");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { withUsageStage } = await import("@/lib/models/call-context");
const { observeLanguageModel } = await import("@/lib/models/observe-language");

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "info", () => {});
  process.env.APP_RUNTIME = "test";
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  resetProviderState();
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

// Pause inside the provider until the test has settled (or cancelled) the
// parent. The tool, database, grant checks, usage accounting and shell are real.
async function fixture(t: TestContext, maxCostUsd?: number) {
  const path = await mkdtemp(join(tmpdir(), "ria-child-"));
  const grant = await createGrant({ path });
  t.after(async () => { await revokeGrant(grant.id); await rm(path, { recursive: true, force: true }); });
  const { id: chatId } = await db.chat.create({ data: { title: "Child", workspaceGrantId: grant.id, approvalRule: "full" } });
  const { id: runId } = await startRun({ chatId, goal: "Calculate", budget: { maxCostUsd } });
  const entered = gate(), resume = gate();
  let calls = 0;
  t.mock.method(languageModel, "doGenerate", async (): Promise<LanguageModelV3GenerateResult> => {
    const first = calls++ === 0;
    if (first) { entered.release(); await resume.promise; }
    const command = process.platform === "win32" ? "[Console]::WriteLine(13 * 37)" : "echo $((13 * 37))";
    return {
      content: first ? [{ type: "tool-call", toolCallId: "calculate", toolName: "runTerminalCommand",
        input: JSON.stringify({ grantId: grant.id, command }) }] : [{ type: "text", text: "Calculation checked." }],
      finishReason: { unified: first ? "tool-calls" : "stop", raw: first ? "tool_calls" : "stop" }, warnings: [],
      usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
      providerMetadata: { openrouter: { usage: { cost: 0.002 } } },
    };
  });
  const child = await withUsageStage({ id: runId, chatId }, () => startSubagent({
    chatId, runId, parentToolCallId: "delegate", title: "Check", task: "Calculate", background: true, access: "inherit", userText: ["Calculate"], modelRef: CHAT_MODEL_REF,
  }));
  await Promise.race([entered.promise, child.outcome.then(result => { throw new Error(JSON.stringify(result)); })]);
  t.after(async () => { resume.release(); await child.outcome; });
  return { chatId, runId, child, grant, resume: resume.release, calls: () => calls };
}

for (const parentFirst of [true, false]) {
  test(`a child starts its command ${parentFirst ? "after" : "before"} its parent's reply ends and charges that turn once`, async t => {
    const { chatId, runId, child, resume } = await fixture(t);
    if (parentFirst) {
      await finishRun(runId, "succeeded");
      assert.equal((await reserveRunStep({ runId, toolName: "late-parent" })).step, null);
      assert.equal((await reserveRunStep({ runId, toolName: "wrong-child", parentToolCallId: "other", subagentId: child.id })).step, null);
      const resumed = await startRun({ chatId, goal: "Respond to an approval" });
      assert.equal((await reserveRunStep({ runId: resumed.id, toolName: "wrong-run", parentToolCallId: "delegate", subagentId: child.id })).step, null);
      await cancelRun(resumed.id, "user");
    }
    resume();
    const result = await child.outcome;
    assert.equal(result.status, "done", result.error);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.notRun, []);
    if (!parentFirst) await finishRun(runId, "succeeded");
    assert.equal((await reserveRunStep({ runId, toolName: "late-child", parentToolCallId: "delegate", subagentId: child.id })).step, null);
    const run = await db.agentRun.findUniqueOrThrow({ where: { id: runId }, include: { steps: true } });
    assert.deepEqual([run.status, run.spentCostUsd, run.steps.length], ["succeeded", 0.004, 1]);
    const [step] = run.steps;
    const output = step.output as { stdout: string; exitCode: number; status: string };
    assert.deepEqual([step.parentToolCallId, step.state, output.status, output.exitCode, output.stdout.trim()], ["delegate", "done", "completed", 0, "481"]);
    const usage = await db.turnUsage.findUniqueOrThrow({ where: { id: runId } });
    assert.deepEqual([usage.calls, usage.providerUsd], [2, 0.004]);
  });
}

test("a child cannot exceed the cost limit of a settled parent", async t => {
  const { runId, child, resume, calls } = await fixture(t, 0.002);
  await finishRun(runId, "succeeded");
  resume();
  assert.equal((await child.outcome).status, "failed");
  assert.equal(calls(), 1);
  assert.equal(await db.agentStep.count({ where: { runId } }), 0);
});

test("a late command still requires approval when the conversation's rule changes", async t => {
  const { chatId, runId, child, resume } = await fixture(t);
  await finishRun(runId, "succeeded");
  await db.chat.update({ where: { id: chatId }, data: { approvalRule: "ask" } });
  resume();
  const result = await child.outcome;
  assert.equal(result.notRun.length, 1);
  const steps = await db.agentStep.findMany({ where: { runId } });
  assert.deepEqual(steps.map(step => [step.toolName, step.state, step.parentToolCallId]), [["runTerminalCommand", "skipped", "delegate"]]);
});

for (const stop of ["run", "child", "grant"]) {
  test(`a pending child cannot start its command after revoking the ${stop}`, async t => {
    const { chatId, runId, child, grant, resume } = await fixture(t);
    if (stop === "run") await cancelRun(runId, "user");
    else {
      await finishRun(runId, "succeeded");
      if (stop === "child") assert.ok(stopSubagent(chatId, child.id));
      else await revokeGrant(grant.id);
    }
    resume();
    const outcome = await child.outcome;
    assert.equal(outcome.status, stop === "grant" ? "failed" : "stopped");
    assert.equal(await db.agentStep.count({ where: { runId, state: "done" } }), 0);
  });
}

test("a restart preserves the completed parent and marks a child's unfinished operation unknown", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Interrupted child" } });
  const { id: runId } = await db.agentRun.create({ data: { chatId, goal: "Start a child", status: "succeeded", startedAt: new Date(0), finishedAt: new Date(1) } });
  await db.subagentRun.create({ data: { id: "orphan", runId, chatId, title: "Check", task: "Calculate", background: true, toolCallId: "delegate" } });
  await db.agentStep.create({ data: { runId, position: 1, kind: "tool", parentToolCallId: "delegate", toolName: "runTerminalCommand", state: "running" } });
  assert.equal((await reserveRunStep({ runId, subagentId: "orphan", toolName: "duplicate" })).step, null);
  const [run] = await listRuns(chatId);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.steps.map(step => [step.state, step.errorCode]), [["cancelled", UNKNOWN_STEP_OUTCOME]]);
  assert.equal((await listSubagents(chatId))[0].status, "interrupted");
});
