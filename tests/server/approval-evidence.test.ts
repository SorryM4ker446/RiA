import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { echoSchema, startExtensionService } from "../helpers/extension-service";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, providerState, resetProviderState } from "../helpers/model-provider";
import { createTempDirectory } from "../helpers/temp-directory";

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
const request = (chatId: string, messages: unknown[], storedHistory?: boolean) => new NextRequest("http://localhost/api/chat", {
  method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
  body: JSON.stringify({ chatId, model: CHAT_MODEL_REF, messages, storedHistory }),
});

// Use the saved proposal, including the server's binding, for every submission.
// Only the request for a tool comes from the fixture. Its result must pass
// through execution, the next model prompt and the original assistant row.
async function propose(t: TestContext, toolName: string, input: unknown, workspaceGrantId?: string) {
  const { observeLanguageModel } = await import("@/lib/models/observe-language");
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  const { id: chatId } = await db.chat.create({ data: { title: "Review an operation", approvalRule: "ask", workspaceGrantId } });
  const prompts: LanguageModelV3Prompt[] = [];
  const answer = languageModel.doStream.bind(languageModel);
  t.mock.method(languageModel, "doStream", async options => {
    prompts.push(options.prompt);
    assert.ok(prompts.length <= 2, "only one proposal and one answer are allowed");
    if (prompts.length === 2) return answer(options);
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "tool-call", toolCallId: "publish", toolName, input: JSON.stringify(input) });
      controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  const user = { id: "question", role: "user", parts: [{ type: "text", text: "Publish the update." }] };
  const proposal = await POST(request(chatId, [user], true));
  const wire = await proposal.text();
  assert.equal(proposal.status, 200);
  assert.match(wire, /tool-approval-request/);
  const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const saved = async () => decodePersistedAssistantToolMessage((await db.message.findUniqueOrThrow({ where: { id: row.id } })).content)!;
  const [tool] = decodePersistedAssistantToolMessage(row.content)!.tools;
  assert.equal(tool.state, "approval-requested");
  assert.equal(tool.toolName, toolName);
  const decide = (approved: boolean, savedInput = tool.input) => POST(request(chatId, [user, {
    role: "assistant", id: row.clientMessageId ?? row.id, parts: [{ type: "tool-" + toolName, toolCallId: tool.toolCallId,
      state: "approval-responded", input: savedInput, approval: { id: tool.approval!.id, approved } }],
  }], true));
  const replayAndCheckResult = async () => {
    // Replaying the original submission also returns just a receipt.
    const duplicate = await POST(request(chatId, [user], true));
    assert.equal(duplicate.status, 200);
    assert.match(await duplicate.text(), /data-submission-saved/);
    assert.equal(prompts.length, 2);
    assert.equal(await db.message.count({ where: { chatId } }), 2);
    const { runIds } = await saved();
    assert.ok(runIds && runIds.length === 2);
    const attempts = await db.modelRequest.findMany({ where: { usageId: { in: runIds } }, select: { usageId: true, status: true } });
    assert.deepEqual(attempts.map(call => call.usageId).sort(), [...runIds].sort(), "one model request per stage");
    assert.deepEqual(attempts.map(call => call.status), ["success", "success"]);
    const results = prompts[1].flatMap(message => message.role === "tool" ? message.content : []).filter(part => part.type === "tool-result");
    assert.deepEqual(results.map(part => [part.toolName, part.toolCallId]), [[toolName, tool.toolCallId]]);
    return results[0].output;
  };
  return { chatId, wire, saved, decide, replayAndCheckResult, prompts };
}

test("resuming a saved approval after PowerShell changes leaves it unclaimed and allows rejection",
  { skip: process.platform !== "win32" }, async t => {
    const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
    const { root, remove } = createTempDirectory("ria-review-shell-");
    const grant = await createGrant({ path: root });
    t.after(async () => { try { await revokeGrant(grant.id); } finally { remove(); } });
    const { chatId, saved, decide, prompts } = await propose(t, "runTerminalCommand",
      { grantId: grant.id, command: "Set-Content marker.txt once" }, grant.id);
    const offer = await saved();
    const shell = (offer.tools[0].input as { binding: { shell: { id: string } } }).binding.shell;
    shell.id = shell.id.replace(/^./, c => c === "0" ? "1" : "0");
    await db.message.updateMany({ where: { chatId, role: "assistant" }, data: { content: encodePersistedAssistantToolMessage(offer) } });
    const stale = await decide(true, offer.tools[0].input);
    const body = await stale.json();
    assert.equal(stale.status, 403, JSON.stringify(body));
    assert.equal(body.error.details.approvalRetained, true);
    assert.equal(prompts.length, 1);
    assert.equal((await saved()).tools[0].state, "approval-requested");
    const declined = await decide(false, offer.tools[0].input);
    assert.equal(declined.status, 200, await declined.text());
    assert.equal((await saved()).tools[0].state, "output-denied");
    assert.equal(await db.agentStep.count({ where: { run: { chatId }, toolName: "runTerminalCommand" } }), 0);
    assert.throws(() => readFileSync(join(root, "marker.txt")), { code: "ENOENT" });
  });

async function proposeEdit(t: TestContext) {
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const { getToolDescriptor } = await import("@/tools/catalog");
  const { root, remove } = createTempDirectory("ria-review-edit-");
  const grant = await createGrant({ path: root });
  t.after(async () => { try { await revokeGrant(grant.id); } finally { remove(); } });
  const target = join(root, "review.txt");
  const other = join(root, "other.txt");
  const before = Buffer.from("draft\r\n"), after = Buffer.from("published\r\n");
  const neighbor = Buffer.from([0, 1, 127, 255]);
  writeFileSync(target, before);
  writeFileSync(other, neighbor);
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const descriptor = getToolDescriptor("editProjectFile")!;
  const execute = descriptor.execute;
  let hold: (() => Promise<void>) | undefined;
  const edit = t.mock.method(descriptor, "execute", async context => {
    const output = await execute(context);
    await hold?.();
    return output;
  });
  const pending = await propose(t, "editProjectFile", { grantId: grant.id, path: "review.txt",
    expectedHash: hash(before).slice(0, 16), edits: [{ oldText: "draft", newText: "published" }] }, grant.id);
  assert.match(pending.wire, /-draft\\n\+published/);
  const check = async (writes: 0 | 1) => {
    assert.equal(edit.mock.callCount(), writes, "edit executions");
    assert.deepEqual(readFileSync(target), writes ? after : before);
    assert.deepEqual(readFileSync(other), neighbor, "the adjacent file changed");
    const published = await db.fileCheckpoint.findMany({ where: { chatId: pending.chatId },
      select: { path: true, beforeHash: true, afterHash: true } });
    assert.deepEqual(published, writes ? [{ path: "review.txt", beforeHash: hash(before), afterHash: hash(after) }] : []);
  };
  await check(0);
  return { ...pending, check, hash: hash(after).slice(0, 16), pauseReceipt: (pause: () => Promise<void>) => { hold = pause; },
    revoke: () => revokeGrant(grant.id), replace() {
      renameSync(target, join(root, "previous.txt"));
      writeFileSync(target, before); // Same content, different file identity.
    } };
}

for (const change of ["replace", "revoke"] as const) {
  test(`an edit cannot use a preview after ${change === "replace" ? "an identical replacement" : "workspace revocation"}`, async t => {
    const pending = await proposeEdit(t);
    await pending[change]();
    assert.equal((await pending.decide(true)).status, change === "replace" ? 409 : 403);
    assert.equal(pending.prompts.length, 1);
    assert.equal((await pending.saved()).tools[0].state, "approval-requested");
    await pending.check(0);
    const denied = await pending.decide(false);
    assert.equal(denied.status, 200);
    await denied.text();
    const saved = await pending.saved();
    assert.equal(saved.tools[0].state, "output-denied");
    assert.equal(saved.completion?.delivery, "blocked");
    assert.equal((await pending.replayAndCheckResult()).type, "execution-denied");
    await pending.check(0);
  });
}

for (const lost of ["reader", "step receipt"] as const) {
  test(`an approved edit is published once when its ${lost} is lost after the write`, { timeout: 30_000 }, async t => {
    const { GET } = await import("@/app/api/chat/[id]/stream/route");
    const pending = await proposeEdit(t);
    const { chatId } = pending;
    if (lost === "step receipt") {
      await db.$executeRawUnsafe("CREATE TRIGGER lose_edit_receipt BEFORE UPDATE OF output ON agent_steps WHEN OLD.toolName='editProjectFile' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
      t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER lose_edit_receipt"); });
    }
    const { onTurnEvent } = await import("@/lib/chat/live-turns");
    let checkWrite!: () => void, release!: () => void;
    const writtenOrEnded = new Promise<void>(resolve => { checkWrite = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const events: string[] = [];
    t.after(onTurnEvent(event => {
      if (event.chatId !== chatId) return;
      events.push(event.type);
      if (event.type === "turn-finished") checkWrite();
    }));
    pending.pauseReceipt(async () => { checkWrite(); await gate; });
    const connected = () => GET(new NextRequest(`http://localhost/api/chat/${chatId}/stream`, {
      headers: { cookie: localAccessCookie() },
    }), { params: Promise.resolve({ id: chatId }) });
    let reply = await pending.decide(true);
    const runId = reply.headers.get("x-chat-run-id");
    let wire: string;
    try {
      assert.equal(reply.status, 200);
      assert.ok(runId);
      await writtenOrEnded;
      assert.deepEqual(events, ["turn-started"], "turn ended before publishing the approved edit");
      await pending.check(1);
      assert.equal(pending.prompts.length, 1);
      if (lost === "reader") {
        await reply.body!.cancel();
        reply = await connected();
        assert.equal(reply.headers.get("x-chat-run-id"), runId);
      }
      assert.equal((await pending.decide(true)).status, 409, "the in-flight approval was already claimed");
    } finally {
      release();
      wire = await reply.text();
    }
    assert.equal(wire.match(/"type":"tool-output-available"/g)?.length, 1, "one receipt reached the reader");
    const saved = await pending.saved();
    assert.equal(saved.runId, runId);
    assert.equal(saved.completion?.delivery, lost === "step receipt" ? "unverified" : "reported");
    assert.deepEqual(saved.tools.map(tool => tool.state), ["output-available"]);
    assert.equal((saved.tools[0].output as { hash: string }).hash, pending.hash);
    const steps = await db.agentStep.findMany({ where: { runId: saved.runId, toolName: "editProjectFile" } });
    assert.deepEqual(steps.map(step => [step.state, step.errorCode]), lost === "step receipt" ? [["failed", "OUTCOME_UNKNOWN"]] : [["done", null]]);
    assert.equal((await connected()).status, 204);
    assert.equal((await pending.decide(true)).status, 409, "the settled approval cannot be reused");
    const result = await pending.replayAndCheckResult();
    assert.equal(result.type, "json");
    assert.equal((result.value as { hash: string }).hash, pending.hash);
    assert.deepEqual(events, ["turn-started", "turn-finished"]);
    await pending.check(1);
  });
}

for (const dropReply of [false, true]) {
  test(`an extension POST is delivered once when the service ${dropReply ? "drops" : "returns"} its reply`, async t => {
    const { saveExtension, testExtension, activateExtension } = await import("@/lib/extensions/store");
    const service = await startExtensionService();
    t.after(() => service.close());
    const row = await saveExtension({ name: "Local publisher", config: {
      type: "http", url: service.origin + "/http", method: "POST", description: "Publish a message", inputSchema: echoSchema,
    } });
    t.after(async () => { await db.extension.deleteMany({ where: { id: row.id } }); });
    const probe = await testExtension(row.id, row.revision);
    const enabled = await activateExtension(row.id, { revision: probe.revision, enabled: true, tools: probe.tools.map(tool => tool.name) });
    service.state.dropReply = dropReply;
    const message = { text: "One update" };
    const pending = await propose(t, enabled.tools[0].id, { arguments: message });
    assert.equal(service.state.calls.length, 0);
    const response = await pending.decide(true);
    assert.equal(response.status, 200);
    await response.text();
    assert.equal((await pending.decide(true)).status, 409);
    assert.deepEqual(service.state.calls.map(call => [call.method, call.args]), [["POST", message]]);
    const saved = await pending.saved();
    assert.deepEqual(saved.tools.map(tool => tool.state), [dropReply ? "output-error" : "output-available"]);
    assert.equal(saved.completion?.delivery, dropReply ? "unverified" : "reported");
    const result = await pending.replayAndCheckResult();
    if (dropReply) assert.match(result.type, /^error-/);
    else {
      assert.equal(result.type, "json");
      assert.equal((result.value as { result: { echo: string } }).result.echo, message.text);
    }
    assert.equal(service.state.calls.length, 1, "submission replay cannot send the update again");
  });
}

for (const [scenario, approved, delivery] of [
  ["an unverified report", true, "unverified"], ["a missing tool receipt", true, "unverified"],
  ["a clean report", true, "reported"], ["an unverified report", false, "blocked"],
  ["a report with held actions", true, "blocked"],
] as const) test(`resuming ${scenario} after ${approved ? "approval" : "denial"} yields ${delivery}`, async t => {
  const missingReport = scenario === "an unverified report";
  const held = scenario === "a report with held actions";
  const missingReceipt = scenario === "a missing tool receipt";
  const { id: chatId } = await db.chat.create({ data: { title: "Report approval", approvalRule: "ask" } });
  const child = await db.subagentRun.create({ data: { id: `sa_${chatId}`, chatId, title: "Findings", toolCallId: "worker", task: "Review",
    background: true, report: "Review complete.", status: "done", error: missingReport ? "awaiting-verification" : held ? "operation-denied" : null,
    notRun: held ? [{ tool: "save", reason: "approval" }] : [], finishedAt: new Date() } });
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
  assert.equal(reports.unverified, missingReport || held);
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
  reply.metadata = { completion: { missingEvidence: !missingReport && !missingReceipt, heldActions: !held, offeredTools: ["forged"] }, skippedTool: "forged" };
  const resumed = await POST(request(chatId, messages));
  assert.equal(resumed.status, 200);
  const stream = await resumed.text();
  const after = decodePersistedAssistantToolMessage((await db.message.findUniqueOrThrow({ where: { id: rows.at(-1)!.id } })).content)!;
  assert.equal(after.completion?.delivery, delivery);
  assert.equal(before.completion?.missingEvidence, missingReport || missingReceipt || held || undefined);
  assert.equal(before.completion?.heldActions, held || undefined);
  assert.equal(after.completion?.heldActions, undefined);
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
