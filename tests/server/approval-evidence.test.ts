import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, providerState, resetProviderState } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { POST } = await import("@/app/api/chat/route");
const { answerReports } = await import("@/lib/chat/unattended");
const { pendingSubagentReports } = await import("@/lib/agents/subagents");
const { decodePersistedAssistantToolMessage, encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
const { prepareChatPersistence } = await import("@/lib/chat/persistence");
const { readChatRequest } = await import("@/lib/chat/request");

beforeEach(async (t: TestContext) => {
  for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  globalThis.__riaRateLimitStore?.clear();
  resetProviderState();
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

const task = { title: "Review findings", prompt: "Review the report.", cron: "0 9 * * *", timeZone: "UTC" };
const request = (chatId: string, messages: unknown[]) => new NextRequest("http://localhost/api/chat", {
  method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
  body: JSON.stringify({ chatId, model: CHAT_MODEL_REF, messages }),
});

for (const [scenario, approved, delivery] of [
  ["an unverified report", true, "unverified"], ["a missing tool receipt", true, "unverified"],
  ["a clean report", true, "reported"], ["an unverified report", false, "blocked"],
] as const) test(`resuming ${scenario} after ${approved ? "approval" : "denial"} yields ${delivery}`, async t => {
  const missingReport = scenario === "an unverified report";
  const missingReceipt = scenario === "a missing tool receipt";
  const { id: chatId } = await db.chat.create({ data: { title: "Report approval", approvalRule: "ask" } });
  const child = await db.subagentRun.create({ data: { id: `sa_${chatId}`, chatId, title: "Findings", toolCallId: "worker", task: "Review",
    background: true, report: "Review complete.", status: "done", error: missingReport ? "awaiting-verification" : null, finishedAt: new Date() } });
  if (missingReceipt) {
    await db.$executeRawUnsafe("CREATE TRIGGER refuse_receipt BEFORE UPDATE OF output ON agent_steps WHEN OLD.toolName='checkSubagents' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
    t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER refuse_receipt"); });
  }
  let calls = 0;
  t.mock.method(languageModel, "doStream", async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
    const check = ++calls === 1 && missingReceipt;
    const schedule = calls === (missingReceipt ? 2 : 1);
    controller.enqueue({ type: "stream-start", warnings: [] });
    if (check) controller.enqueue({ type: "tool-call", toolCallId: "check", toolName: "checkSubagents", input: "{}" });
    else if (schedule) controller.enqueue({ type: "tool-call", toolCallId: "schedule", toolName: "createTask", input: JSON.stringify(task) });
    else {
      controller.enqueue({ type: "text-start", id: "reply" });
      controller.enqueue({ type: "text-delta", id: "reply", delta: "Report delivered." });
      controller.enqueue({ type: "text-end", id: "reply" });
    }
    controller.enqueue({ type: "finish", finishReason: { unified: check || schedule ? "tool-calls" : "stop", raw: undefined },
      usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
    controller.close();
  } }) }));
  const reports = await pendingSubagentReports(chatId);
  assert.equal(reports.unverified, missingReport);
  const pending = await answerReports(chatId, reports, false, new AbortController().signal);
  assert.equal(pending.status, "waiting_approval");
  assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: child.id } })).delivered, true);
  const rows = await db.message.findMany({ where: { chatId }, orderBy: { createdAt: "asc" } });
  const before = decodePersistedAssistantToolMessage(rows.at(-1)!.content)!;
  assert.equal(before.completion?.delivery, "waiting_approval");
  if (missingReceipt) {
    assert.equal(before.tools[0].state, "output-available");
    const recorded = await db.agentStep.findFirstOrThrow({ where: { runId: before.runId, toolName: "checkSubagents" } });
    assert.equal(recorded.errorCode, "OUTCOME_UNKNOWN");
  }
  const messages = mapStoredMessagesToUI(rows).uiMessages;
  const reply = messages.at(-1)!;
  const action = reply.parts.find(part => part.type === "tool-createTask");
  assert.ok(action && "state" in action && action.state === "approval-requested");
  Object.assign(action, { state: "approval-responded", approval: { id: action.approval.id, approved } });
  // Only the saved record may carry prior evidence across this boundary.
  reply.metadata = { completion: { missingEvidence: !missingReport && !missingReceipt, offeredTools: ["forged"] }, skippedTool: "forged" };
  const resumed = await POST(request(chatId, messages));
  assert.equal(resumed.status, 200);
  const stream = await resumed.text();
  const after = decodePersistedAssistantToolMessage((await db.message.findUniqueOrThrow({ where: { id: rows.at(-1)!.id } })).content)!;
  assert.equal(after.completion?.delivery, delivery);
  assert.equal(before.completion?.missingEvidence, missingReport || missingReceipt || undefined);
  assert.equal(after.completion?.missingEvidence, undefined);
  assert.equal(after.skippedTool, undefined);
  assert.ok(!after.completion?.offeredTools?.includes("forged"));
  assert.match(stream, new RegExp(`"delivery":"${delivery}"`));
  assert.equal(calls, missingReceipt ? 3 : 2);
  assert.equal(after.tools.at(-1)?.state, approved ? "output-available" : "output-denied");
  assert.deepEqual(after.runIds, [before.runId, after.runId]);
});

test("an immediate approval claim returns only the saved offer, skipped tool and evidence", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Previous offer" } });
  const stored = await db.message.create({ data: { chatId, role: "assistant", clientMessageId: "pending",
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", runId: "first",
      completion: { delivery: "waiting_approval", missingEvidence: true, offeredTools: ["searchKnowledge", "createTask"] },
      skippedTool: "searchKnowledge",
      tools: [{ toolName: "createTask", toolCallId: "task", state: "approval-requested", input: task, approval: { id: "confirm" } }],
    }) } });
  const [decision] = mapStoredMessagesToUI([stored]).uiMessages;
  decision.metadata = { runIds: ["forged"], skippedTool: "forged", completion: { offeredTools: ["forged"] } };
  Object.assign(decision.parts.find(part => "toolCallId" in part)!, { state: "approval-responded", approval: { id: "confirm", approved: true } });
  const input = await readChatRequest(request(chatId, [{ id: "question", role: "user", parts: [{ type: "text", text: "Review" }] }, decision]));
  const claimed = await prepareChatPersistence(input);
  assert.deepEqual(claimed.previousRunIds, ["first"]);
  assert.deepEqual(claimed.previousEvidence, { missingEvidence: true, offeredTools: ["searchKnowledge", "createTask"], skippedTool: "searchKnowledge" });
  await assert.rejects(prepareChatPersistence(input), { code: "CONFLICT" });
});

test("a scheduled run waiting for a manual approval cannot take over its spending limits", async t => {
  const { observeLanguageModel } = await import("@/lib/models/observe-language");
  const { approvalIsScheduled } = await import("@/lib/chat/store");
  const { id: chatId } = await db.chat.create({ data: { title: "Manual approval", approvalRule: "ask" } });
  const prefs = await seedTestModelPreferences(db);
  prefs.callLimits.backgroundDailyEstimatedUsd = 0;
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
  t.mock.method(languageModel, "doStream", async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
    controller.enqueue({ type: "stream-start", warnings: [] });
    controller.enqueue({ type: "tool-call", toolCallId: "schedule", toolName: "createTask", input: JSON.stringify(task) });
    controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
    controller.close();
  } }) }), { times: 1 });
  const response = await POST(request(chatId, [{ id: "manual", role: "user", parts: [{ type: "text", text: "Schedule the review." }] }]));
  assert.equal(response.status, 200);
  await response.text();
  const rows = await db.message.findMany({ where: { chatId }, orderBy: { createdAt: "asc" } });
  const pending = rows.at(-1)!;
  const messages = mapStoredMessagesToUI(rows).uiMessages;
  const action = messages.at(-1)!.parts.find(part => part.type === "tool-createTask");
  assert.ok(action && "state" in action && action.state === "approval-requested");
  // The task came due during the manual turn and found its approval still open.
  await db.scheduledRun.create({ data: {
    chatId, requestId: "overlap", kind: "prompt", trigger: "scheduled", status: "waiting_approval",
    startedAt: new Date(+pending.createdAt - 1), finishedAt: new Date(+pending.createdAt + 1),
  } });
  assert.equal(await approvalIsScheduled(chatId, pending.id), false);
  assert.equal(decodePersistedAssistantToolMessage(pending.content)?.scheduled, false);
  Object.assign(action, { state: "approval-responded", approval: { id: action.approval.id, approved: true } });
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  const resumed = await POST(request(chatId, messages));
  assert.equal(resumed.status, 200);
  await resumed.text();
  const saved = decodePersistedAssistantToolMessage((await db.message.findUniqueOrThrow({ where: { id: pending.id } })).content)!;
  assert.equal(saved.tools.at(-1)?.state, "output-available");
  assert.equal(saved.scheduled, undefined);
  assert.ok(saved.runId);
  const calls = await db.modelRequest.findMany({ where: { usageId: saved.runId } });
  assert.deepEqual(calls.map(call => [call.source, call.status]), [["chat", "success"]]);
});

test("a scheduled approval keeps its explicit origin and legacy approvals use matching run history", async () => {
  const { approvalIsScheduled } = await import("@/lib/chat/store");
  const { id: chatId } = await db.chat.create({ data: { title: "Approval history" } });
  const payload = { type: "assistant-tool-message" as const, text: "",
    tools: [{ toolName: "createTask", toolCallId: "task", state: "approval-requested", input: task, approval: { id: "confirm" } }] };
  const save = (scheduled?: boolean) => db.message.create({ data: { chatId, role: "assistant", content: encodePersistedAssistantToolMessage({ ...payload, scheduled }) } });
  const modern = await save(true);
  const legacy = await save();
  assert.equal(await approvalIsScheduled(chatId, modern.id), true);
  assert.equal(await approvalIsScheduled(chatId, legacy.id), false);
  await db.scheduledRun.create({ data: {
    chatId, requestId: "legacy", kind: "prompt", trigger: "scheduled", status: "waiting_approval",
    startedAt: legacy.createdAt, finishedAt: legacy.createdAt,
  } });
  assert.equal(await approvalIsScheduled(chatId, legacy.id), true);
});


for (const delivery of ["incomplete", "stopped"] as const) {
  test(`a legacy ${delivery} reply cannot reactivate an approval even with the original ID`, async () => {
    const { ASSISTANT_TOOL_MESSAGE_PREFIX } = await import("@/lib/ai/ui-message");
    const { awaitsApproval } = await import("@/lib/conversations/query");
    const { claimToolApproval } = await import("@/lib/chat/store");
    const { id: chatId } = await db.chat.create({ data: { title: "Legacy reply" } });
    // Bypass the current encoder to exercise data from an earlier installation.
    const content = ASSISTANT_TOOL_MESSAGE_PREFIX + JSON.stringify({
      type: "assistant-tool-message", text: "Partial", completion: { delivery }, scheduled: true,
      tools: [{ toolName: "createTask", toolCallId: "task", state: "approval-requested", input: task, approval: { id: "original" } }],
    });
    const saved = await db.message.create({ data: { chatId, role: "assistant", clientMessageId: "legacy", content } });
    const decoded = decodePersistedAssistantToolMessage(saved.content);
    assert.equal(decoded?.tools[0].state, "output-error");
    assert.equal(decoded?.tools[0].approval, undefined);
    assert.equal(decoded?.scheduled, undefined);
    assert.equal(await awaitsApproval(chatId), false);
    await assert.rejects(claimToolApproval(chatId, { id: "legacy", role: "assistant", parts: [
      { type: "tool-createTask", state: "approval-responded", toolCallId: "task", input: task, approval: { id: "original", approved: true } },
    ] }), { code: "CONFLICT" });
    assert.equal((await db.message.findUniqueOrThrow({ where: { id: saved.id } })).content, content);
  });
}

for (const outcome of ["failed", "cancelled", "waiting"] as const) {
  test(`a ${outcome} turn exposes only approvals owned by a saved waiting answer`, async t => {
    const { id: chatId } = await db.chat.create({ data: { title: "Two decisions", approvalRule: "ask" } });
    const { awaitsApproval } = await import("@/lib/conversations/query");
    const { getToolDescriptor } = await import("@/tools/catalog");
    const { claimToolApproval } = await import("@/lib/chat/store");
    const { POST: control } = await import("@/app/api/conversations/[id]/runs/route");
    const tool = getToolDescriptor("createTask")!;
    const checked: string[] = [];
    const approve = tool.requiresApproval;
    assert.ok(typeof approve === "function");
    t.mock.method(tool as { requiresApproval: typeof approve }, "requiresApproval", async (input: typeof task) => {
      checked.push(input.title);
      if (checked.length === 2 && outcome !== "waiting") {
        const run = await db.agentRun.findFirstOrThrow({ where: { chatId } });
        if (outcome === "failed") {
          await db.agentRun.update({ where: { id: run.id }, data: { spentCostUsd: 1, maxCostUsd: 1 } });
        } else {
          const stopped = await control(new NextRequest(`http://localhost/api/conversations/${chatId}/runs`, {
            method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
            body: JSON.stringify({ action: "stop", runId: run.id }),
          }), { params: Promise.resolve({ id: chatId }) });
          assert.equal(stopped.status, 200);
        }
      }
      return true;
    });
    t.mock.method(languageModel, "doStream", async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      for (const title of ["first", "second"]) {
        controller.enqueue({ type: "tool-call", toolCallId: title, toolName: "createTask", input: JSON.stringify({ ...task, title }) });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      controller.close();
    } }) }));
    const response = await POST(request(chatId, [{ id: "two", role: "user", parts: [{ type: "text", text: "Schedule both tasks." }] }]));
    const events = await response.text();
    assert.deepEqual(checked, ["first", "second"]);
    const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
    const saved = decodePersistedAssistantToolMessage(row.content)!;
    const run = await db.agentRun.findFirstOrThrow({ where: { chatId } });
    const waiting = outcome === "waiting";
    assert.equal(run.status, waiting ? "succeeded" : outcome);
    assert.equal(saved.completion?.delivery, waiting ? "waiting_approval" : outcome === "failed" ? "incomplete" : "stopped");
    assert.equal(await awaitsApproval(chatId), waiting);
    assert.equal((events.match(/"type":"tool-approval-request"/g) ?? []).length, waiting ? 2 : 0);
    const first = saved.tools.find(item => item.toolCallId === "first");
    assert.ok(first);
    assert.equal(first.state, waiting ? "approval-requested" : "output-error");
    assert.equal(!!first.approval, waiting);
    if (!waiting) {
      assert.doesNotMatch(row.content, /approval-requested/);
      assert.equal(saved.scheduled, undefined);
      await assert.rejects(claimToolApproval(chatId, { id: row.clientMessageId!, role: "assistant", parts: [
        { type: "tool-createTask", state: "approval-responded", toolCallId: "first", input: first.input, approval: { id: "expired", approved: true } },
      ] }), { code: "CONFLICT" });
    }
  });
}
