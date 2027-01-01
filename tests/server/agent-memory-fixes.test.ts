import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import type { TestContext } from "node:test";
import type { UIMessage } from "ai";
import { createTestDatabase } from "../helpers/database";
import { CHAT_MODEL_REF } from "../helpers/model-library";
import type { ChatRequest } from "@/lib/chat/request";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { encodePersistedAssistantToolMessage, decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { saveChatMessage, claimToolApproval } = await import("@/lib/chat/store");
const { prepareChatPersistence } = await import("@/lib/chat/persistence");
const { startRun, finishRun, checkRunAllowance, recordStep } = await import("@/lib/agent/runs");
const { reconcileInterruptedRuns } = await import("@/lib/agent/run-history");
const { readRestartEvidence } = await import("@/lib/chat/restart-evidence");
const { saveKnowledgeEntry } = await import("@/lib/knowledge/entries");
const { reindexStaleEmbeddings, currentEmbeddingRef } = await import("@/lib/knowledge/entry-reindex");
const { defaultModelPreferences } = await import("@/lib/models/preferences-schema");

const EMBEDDING_REF = { providerId: "openrouter", modelId: "offline-smoke-hash-v1" } as const;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function seedEmbeddingPreference() {
  const settings = defaultModelPreferences();
  settings.embedding = EMBEDDING_REF;
  settings.library = [{
    ...EMBEDDING_REF,
    name: "Test embedding",
    description: "Test model",
    modes: ["embedding"],
    supportsImageInput: false,
    endpointImageInput: null,
    supportsTools: false,
    contextLength: null,
    pricing: {},
    addedAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
  }];
  await db.workspacePreference.upsert({ where: { id: "local" }, create: { id: "local", settings }, update: { settings } });
}

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  globalThis.__riaRateLimitStore?.clear();
  await db.agentStep.deleteMany({});
  await db.agentRun.deleteMany({});
  await db.memory.deleteMany({});
  await db.message.deleteMany({});
  await db.chat.deleteMany({});
  await db.workspacePreference.deleteMany({});
});
after(async () => { await db.$disconnect(); cleanup(); });

test("a claim that lost the race leaves the winner's approval claimed", async () => {
  const chat = await db.chat.create({ data: { title: "Approval race" } });
  const approval = { id: "approval-race", approved: true };
  const input = { title: "Buy milk" };
  await saveChatMessage({
    chatId: chat.id,
    role: "assistant",
    content: encodePersistedAssistantToolMessage({
      type: "assistant-tool-message",
      text: "",
      tools: [{ toolName: "createTask", toolCallId: "call-1", state: "approval-requested", input, approval }],
    }),
    status: "success",
    clientMessageId: "assistant-1",
  });
  const decision: UIMessage = {
    id: "assistant-1",
    role: "assistant",
    parts: [{ type: "tool-createTask", toolCallId: "call-1", state: "approval-responded", input, approval }],
  };
  // Another request claims the same approval first and is executing the tool.
  await claimToolApproval(chat.id, decision);
  const request = {
    body: { messages: [decision] },
    messages: [decision],
    latestUserMessage: undefined,
    isApprovalResume: true,
    conversationPolicy: { historyRevision: chat.historyRevision },
    requestedChatId: chat.id,
    modelRef: CHAT_MODEL_REF,
  } as unknown as ChatRequest;

  await assert.rejects(() => prepareChatPersistence(request), /不再等待处理/);

  const row = await db.message.findFirst({ where: { chatId: chat.id } });
  const persisted = decodePersistedAssistantToolMessage(row.content);
  assert.equal(
    persisted.tools[0].state,
    "approval-responded",
    "a losing claim must not hand the winner's approval back as pending, which would let the user approve and replay the same side effect",
  );
});

test("a refusal before the claim reaches its write still leaves the approval pending", async () => {
  const chat = await db.chat.create({ data: { title: "Approval refused" } });
  const approval = { id: "approval-refused", approved: true };
  const stored = { title: "Buy milk" };
  await saveChatMessage({
    chatId: chat.id,
    role: "assistant",
    content: encodePersistedAssistantToolMessage({
      type: "assistant-tool-message",
      text: "",
      tools: [{ toolName: "createTask", toolCallId: "call-1", state: "approval-requested", input: stored, approval }],
    }),
    status: "success",
    clientMessageId: "assistant-1",
  });
  // The client sends a decision whose input no longer matches the pending request.
  const decision: UIMessage = {
    id: "assistant-1",
    role: "assistant",
    parts: [{ type: "tool-createTask", toolCallId: "call-1", state: "approval-responded", input: { title: "Buy bread" }, approval }],
  };
  const request = {
    body: { messages: [decision] },
    messages: [decision],
    latestUserMessage: undefined,
    isApprovalResume: true,
    conversationPolicy: { historyRevision: chat.historyRevision },
    requestedChatId: chat.id,
    modelRef: CHAT_MODEL_REF,
  } as unknown as ChatRequest;

  await assert.rejects(() => prepareChatPersistence(request));

  const row = await db.message.findFirst({ where: { chatId: chat.id } });
  const persisted = decodePersistedAssistantToolMessage(row.content);
  assert.equal(persisted.tools[0].state, "approval-requested", "the user must still be able to retry the decision");
});

test("a run stopped for running out of time keeps that reason when the turn closes", async () => {
  const run = await startRun({ chatId: null, goal: "over time", budget: { deadlineMs: 1 } });
  await wait(5);
  assert.equal((await checkRunAllowance(run.id)).reason, "deadline-exceeded");

  // The turn then finishes normally and closes the run as a delivered answer.
  await finishRun(run.id, "succeeded");

  const stored = await db.agentRun.findUnique({ where: { id: run.id } });
  assert.equal(stored.status, "failed");
  assert.equal(stored.stopReason, "deadline-exceeded", "the recorded stop must not be rewritten by a later close");
});

test("a run that is still in flight is not reconciled as interrupted", async () => {
  const run = await startRun({ chatId: null, goal: "in flight" });
  await recordStep({ runId: run.id, position: 1, kind: "tool", toolName: "createTask" });

  assert.equal(await reconcileInterruptedRuns(), 0);

  const stored = await db.agentRun.findUnique({ where: { id: run.id } });
  assert.equal(stored.status, "running", "a run started by this process cannot be an orphan of a restart");
  assert.equal((await db.agentStep.findMany({ where: { runId: run.id } }))[0].state, "running");
});

test("a run left behind by an earlier process is still reconciled as interrupted", async () => {
  const run = await startRun({ chatId: null, goal: "left behind" });
  const step = await recordStep({ runId: run.id, position: 1, kind: "tool", toolName: "createTask" });
  await db.agentRun.update({ where: { id: run.id }, data: { startedAt: new Date(Date.now() - 3_600_000) } });

  assert.equal(await reconcileInterruptedRuns(), 1);

  const stored = await db.agentRun.findUnique({ where: { id: run.id } });
  assert.equal(stored.status, "paused");
  assert.equal(stored.stopReason, "interrupted-by-restart");
  assert.equal((await db.agentStep.findUnique({ where: { id: step.id } })).state, "cancelled");
});

test("a submission saved after preflight still identifies its interrupted run on the next turn", async t => {
  const now = Date.now() - 3_600_000;
  const root = realpathSync.native("tests/server");
  await db.directoryGrant.create({ data: { id: "folder", label: "Deferred", path: root, realPath: root, updatedAt: new Date(now) } });
  const chat = await db.chat.create({ data: { title: "Deferred request", workspaceGrantId: "folder" } });
  t.mock.timers.enable({ apis: ["Date"], now });
  const request = {
    body: {}, messages: [], requestedChatId: chat.id, isApprovalResume: false,
    latestUserMessage: { id: "first", files: [], text: "Update the project" },
  } as unknown as ChatRequest;
  const pending = await prepareChatPersistence(request, { deferSubmission: true });
  assert.equal(await db.message.count({ where: { chatId: chat.id } }), 0);
  const run = await db.agentRun.create({ data: { chatId: chat.id, goal: "Update the project", startedAt: new Date(now + 100) } });
  t.mock.timers.tick(200);
  await pending.commitSubmission!();
  t.mock.timers.reset();
  await recordStep({ runId: run.id, position: 1, kind: "tool", toolName: "editProjectFiles", state: "running",
    input: { grantId: "folder", binding: "private-binding" },
    output: { grantId: "folder", status: "partial", items: [
      { path: "one.ts", outcome: "written" }, { path: "two.ts", outcome: "needs-check", detail: "private-detail" },
      { path: "three.ts", outcome: "not-run" },
    ] } });
  const evidence = await readRestartEvidence(chat.id, "next", "folder", []);
  assert.ok(evidence);
  assert.match(evidence.text, /editProjectFiles.*partial.*written.*one\.ts.*needs-check.*two\.ts.*not-run.*three\.ts/);
  assert.doesNotMatch(evidence.text, /private-binding|private-detail/);
  assert.equal(await readRestartEvidence(chat.id, "next", "other-folder", []), undefined);
});

test("restart evidence distinguishes recorded results, unstarted approvals and unknown outcomes within the next turn and workspace", async () => {
  const started = Date.now() - 3_600_000;
  const root = realpathSync.native("tests/helpers");
  await db.directoryGrant.create({ data: { id: "report-folder", label: "Report", path: root, realPath: root, updatedAt: new Date(started) } });
  const chat = await db.chat.create({ data: { title: "Interrupted work", workspaceGrantId: "report-folder" } });
  await db.message.create({ data: { chatId: chat.id, role: "user", content: "Update the report and notify me", createdAt: new Date(started - 1_000) } });
  const run = await db.agentRun.create({ data: { chatId: chat.id, goal: "Update the report and notify me", startedAt: new Date(started) } });
  await recordStep({ runId: run.id, position: 1, kind: "tool", toolName: "editProjectFile", state: "done", finished: true,
    input: { grantId: "report-folder", path: "report.md", binding: "private-binding" }, output: { hash: "saved-hash", path: "report.md" } });
  await db.agentStep.update({ where: { runId_position: { runId: run.id, position: 1 } }, data: { toolCallId: "saved-edit" } });
  await recordStep({ runId: run.id, position: 2, kind: "tool", toolName: "runTerminalCommand", input: { grantId: "report-folder", command: "verify report" } });
  await recordStep({ runId: run.id, position: 3, kind: "tool", toolName: "createTask", state: "waiting_approval", input: { title: "Notify reviewer" } });
  const logId = "8d9c6f0e-4b7a-4c1d-9e2f-3a5b6c7d8e9f";
  await recordStep({ runId: run.id, position: 4, kind: "tool", toolName: "runTerminalCommand", state: "done", finished: true,
    input: { grantId: "report-folder", command: "read report" }, output: {
      id: logId, status: "completed", exitCode: 0, stdout: "Previous run: 1 failed", outputReportsFailure: true,
      testSummary: { counts: { passed: 5, failed: 0 } }, log: { id: logId, stdoutBytes: 17_000, stderrBytes: 0, complete: true, expiresAt: "2100-01-01T00:00:00Z" },
    } });

  const restored = await readRestartEvidence(chat.id, "follow-up", "report-folder", []);
  assert.equal(restored?.workspaceId, "report-folder");
  assert.match(restored!.text, /Step 1 \(editProjectFile\): done.*saved-hash/);
  assert.match(restored!.text, /Step 2 \(runTerminalCommand\): interrupted; outcome unknown/);
  assert.match(restored!.text, /Step 3 \(createTask\): interrupted before execution/);
  assert.match(restored!.text, /Step 4 \(runTerminalCommand\): done.*"exitCode":0.*Previous run: 1 failed.*Saved terminal log:/);
  assert.ok(restored!.text.includes(logId));
  assert.doesNotMatch(restored!.text, /private-binding|testSummary|outputReportsFailure/);

  const elsewhere = await readRestartEvidence(chat.id, "follow-up", "another-folder", []);
  assert.match(elsewhere!.text, /Notify reviewer/);
  assert.doesNotMatch(elsewhere!.text, /report\.md|saved-hash|verify report|Saved terminal log/);
  assert.equal(elsewhere!.workspaceId, undefined);
  const editResult = { role: "tool" as const, content: [{ type: "tool-result" as const, toolCallId: "saved-edit", toolName: "editProjectFile", output: { type: "text" as const, value: "Visible edit result" } }] };
  const originalRequest = { role: "user" as const, content: "Update the report and notify me" };
  const followUp = { role: "user" as const, content: "Continue the report" };
  const alreadyVisible = await readRestartEvidence(chat.id, "follow-up", "report-folder", [originalRequest, editResult, followUp]);
  assert.doesNotMatch(alreadyVisible!.text, /saved-hash/);
  const reusedCallId = await readRestartEvidence(chat.id, "follow-up", "report-folder", [editResult, originalRequest, followUp]);
  assert.match(reusedCallId!.text, /saved-hash/);

  await db.message.create({ data: { chatId: chat.id, role: "user", content: "A new conversation topic", clientMessageId: "follow-up" } });
  assert.equal(await readRestartEvidence(chat.id, "later", "report-folder", []), undefined);
  assert.match((await readRestartEvidence(chat.id, "follow-up", "report-folder", []))!.text, /saved-hash/);
});

test("compacted file operations keep partial outcomes without exposing proposed content", async () => {
  const { EMPTY_SUMMARY_STATE, foldIntoState } = await import("@/lib/chat/compaction-state");
  const state = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: [
    { toolName: "organizeExternalProjectFile", input: { operation: "move", path: "a.txt", destination: "b.txt" },
      output: { status: "partial", items: [{ path: "b.txt", outcome: "written" }, { path: "a.txt", outcome: "not-run" }] } },
    { toolName: "organizeExternalProjectFile", input: { operation: "create", path: "c.txt", content: "private" } },
  ] });
  assert.deepEqual(state.log, ["move (partial): written b.txt, not-run a.txt", "create (outcome unknown): c.txt"]);
});

test("live compaction restores written batch targets without treating image projections as text reads", async () => {
  const { EMPTY_SUMMARY_STATE, foldIntoState, toolCallsIn } = await import("@/lib/chat/compaction-state");
  const { prepareStepImages } = await import("@/lib/chat/step-images");
  const messages = await prepareStepImages([
    { role: "user", content: "Check the logo" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "logo", toolName: "readProjectFile",
      input: { grantId: "g", path: "logo.svg", svgView: "image" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "logo", toolName: "readProjectFile",
      output: { type: "json", value: { kind: "local-file-image", imageId: "image", path: "logo.svg" } } }] },
  ], { chatId: "chat", supportsImages: true, inputTokens: 8000 });
  const state = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: [
    ...toolCallsIn(messages),
    { toolName: "editProjectFiles", input: { grantId: "g", changes: [{ path: "a", content: "private" }, { path: "b" }] },
      output: { status: "partial", runId: "batch-run", items: [
        { path: "a", outcome: "written" }, { path: "b", outcome: "needs-check", detail: "private" },
      ] } },
  ] });
  assert.deepEqual(state.files, [{ grantId: "g", path: "a" }]);
  assert.match(String(state.log[0]), /partial.*batch-run.*written a.*needs-check b/);
  assert.doesNotMatch(JSON.stringify(state), /private/);
});

test("an interrupted single-file edit keeps the outcome without carrying text or folder permission", async () => {
  const chat = await db.chat.create({ data: { title: "Single file" } });
  const run = await db.agentRun.create({ data: { chatId: chat.id, goal: "Edit notes", startedAt: new Date(Date.now() - 3_600_000) } });
  await recordStep({ runId: run.id, position: 1, kind: "tool", toolName: "readExternalProjectFile", state: "done", finished: true,
    input: { scope: "single-file", workspaceId: "old-folder", path: "notes.md" }, output: { fileProof: "private-proof", text: "approved-body" } });
  await recordStep({ runId: run.id, position: 2, kind: "tool", toolName: "editExternalProjectFile",
    input: { scope: "single-file", workspaceId: null, path: "notes.md", content: "proposed-body" } });
  await recordStep({ runId: run.id, position: 3, kind: "tool", toolName: "organizeExternalProjectFile", state: "done", finished: true,
    input: { scope: "single-file", operation: "move", path: "source.md", destination: "target.md", content: "proposed-body" },
    output: { status: "partial", items: [{ path: "target.md", outcome: "written", detail: "private-proof" }, { path: "source.md", outcome: "needs-check" }] } });
  const evidence = await readRestartEvidence(chat.id, "new-turn", undefined, [], { runId: run.id, visibleHistory: [] });
  assert.ok(evidence);
  assert.equal(evidence.workspaceId, undefined);
  assert.match(evidence.text, /organizeExternalProjectFile.*partial.*move.*source.md.*target.md.*written.*needs-check/);
  assert.match(evidence.text, /readExternalProjectFile.*done.*notes.md/);
  assert.match(evidence.text, /editExternalProjectFile.*outcome unknown.*notes.md.*fresh read/);
  assert.doesNotMatch(evidence.text, /approved-body|proposed-body|private-proof|old-folder/);
});

test("explicit restart evidence deduplicates results only against the selected run's saved reply", async () => {
  const chat = await db.chat.create({ data: { title: "Resume one execution" } });
  const startedAt = new Date(Date.now() - 60_000);
  const run = await db.agentRun.create({ data: {
    chatId: chat.id, goal: "Send briefing", status: "paused", stopReason: "interrupted-by-restart", startedAt,
  } });
  const step = await recordStep({ runId: run.id, position: 1, kind: "tool", toolName: "createTask", state: "done", finished: true, output: { id: "briefing-id" } });
  await db.agentStep.update({ where: { id: step.id }, data: { toolCallId: "reused-id" } });
  await recordStep({ runId: run.id, position: 2, kind: "tool", toolName: "createTask", state: "cancelled", errorCode: "OUTCOME_UNKNOWN", finished: true });
  await db.message.create({ data: { chatId: chat.id, role: "assistant", clientMessageId: "original-reply", content: encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "", runId: run.id, tools: [],
  }) } });
  const otherResult: UIMessage = { id: "other-reply", role: "assistant", parts: [{ type: "tool-createTask", state: "output-available", toolCallId: "reused-id", input: {}, output: { id: "other" } }] };
  const select = (visibleHistory: UIMessage[]) => readRestartEvidence(chat.id, "new-message", undefined, [], { runId: run.id, visibleHistory });
  assert.match((await select([otherResult]))!.text, /briefing-id/);
  const original: UIMessage = { ...otherResult, id: "original-reply" };
  const evidence = await select([original, otherResult]);
  assert.equal(evidence?.sourceRunId, run.id);
  assert.doesNotMatch(evidence!.text, /briefing-id/);
  assert.match(evidence!.text, /outcome unknown/);
});

test("restart evidence keeps unknown outcomes when completed background commands fill the excerpt", async () => {
  const startedAt = new Date(Date.now() - 3_600_000);
  const folder = realpathSync.native("tests/fixtures");
  const grant = await db.directoryGrant.create({ data: {
    label: "Restart evidence", path: folder, realPath: folder, updatedAt: startedAt,
  } });
  const chat = await db.chat.create({ data: { title: "Interrupted file edit", workspaceGrantId: grant.id } });
  await db.message.create({ data: {
    chatId: chat.id, role: "user", content: "Update the report", createdAt: new Date(+startedAt - 1_000),
  } });
  const run = await db.agentRun.create({ data: { chatId: chat.id, goal: "Update the report", startedAt } });
  await recordStep({ runId: run.id, position: 9, kind: "tool", toolName: "editProjectFile",
    input: { grantId: grant.id, path: "report.md" } });

  const unfinished = { id: randomUUID(), runId: run.id, grantId: grant.id, grantRevision: grant.updatedAt.toISOString(),
    command: "Write report receipt", startedAt };
  await db.backgroundTerminalCommand.create({ data: unfinished });
  await db.backgroundTerminalCommand.createMany({ data: Array.from({ length: 8 }, (_, index) => ({
    ...unfinished, id: randomUUID(), command: `Read report ${index + 1}`, startedAt: new Date(+startedAt + index + 1),
    result: { status: "completed", exitCode: 0, finishedAt: new Date(+startedAt + 1_000).toISOString(), stdout: "", stderr: "", outputOmitted: false },
  })) });

  for (const source of [undefined, { runId: run.id, visibleHistory: [] }]) {
    const evidence = await readRestartEvidence(chat.id, "follow-up", grant.id, [], source);
    assert.ok(evidence);
    assert.match(evidence.text, /Step 9 \(editProjectFile\): interrupted; outcome unknown.*report\.md/);
    assert.ok(evidence.text.includes(`Background command ${unfinished.id}: interrupted by service restart; outcome unknown.`));
    assert.equal(evidence.text.match(/recorded status: completed/g)?.length, 6);
    assert.match(evidence.text, /Read report 8/);
    assert.doesNotMatch(evidence.text, /Read report 1"/);
  }
});

test("an inference never takes the place of a memory the user accepted", async () => {
  const accepted = await saveKnowledgeEntry({ key: "tool:createTask:milk", value: "the user's own text" });
  assert.equal(accepted.confirmed, true);

  await saveKnowledgeEntry({ key: "tool:createTask:milk", value: "the assistant's summary", source: "assistant" });

  const stored = await db.memory.findUnique({ where: { key: "tool:createTask:milk" } });
  assert.equal(stored.value, "the user's own text", "a confirmed memory is not silently replaced");
  assert.equal(stored.source, "manual");
  assert.equal(stored.confirmed, true, "the entry stays what the user accepted, so the inference never enters the model's context as it");
});

test("a candidate stays a candidate until it is written by hand", async () => {
  const candidate = await saveKnowledgeEntry({ key: "tool:createTask:bread", value: "first inference", source: "assistant" });
  assert.equal(candidate.confirmed, false);

  const later = await saveKnowledgeEntry({ key: "tool:createTask:bread", value: "second inference", source: "assistant" });
  assert.equal(later.value, "second inference", "an unaccepted candidate is still the assistant's to rewrite");
  assert.equal(later.confirmed, false);

  const accepted = await saveKnowledgeEntry({ key: "tool:createTask:bread", value: "what the user typed" });
  assert.equal(accepted.confirmed, true);
  assert.equal(accepted.source, "manual");
});

test("a rebuild reaches a memory older than one pass of rows", async t => {
  const smoke = process.env.DESKTOP_SMOKE_TEST;
  const key = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "";
  const calls = t.mock.method(globalThis, "fetch", () => assert.fail("Offline indexing must stay local"));
  process.env.DESKTOP_SMOKE_TEST = "1";
  try {
    await seedEmbeddingPreference();
    assert.deepEqual(await currentEmbeddingRef(), EMBEDDING_REF);
    // One row written before the embedding model changed, so it is stale.
    const stale = await db.memory.create({
      data: { key: "oldest", value: "written by another model", confirmed: true, embeddingModelId: "previous-model", embeddingModelProvider: "openrouter", embedding: [0.5, 0.5] },
    });
    await wait(20);
    // A thousand newer rows that already carry this model's vector push it out
    // of a recency window, so only selecting stale rows can still reach it.
    await db.memory.createMany({
      data: Array.from({ length: 1000 }, (_, index) => ({
        key: `fresh-${index}`,
        value: `fresh value ${index}`,
        confirmed: true,
        embeddingModelId: EMBEDDING_REF.modelId,
        embeddingModelProvider: EMBEDDING_REF.providerId,
        embedding: [0.1, 0.2],
      })),
    });

    const result = await reindexStaleEmbeddings();
    assert.equal(result.reindexed, 1, "the stale row is reachable regardless of how many fresher rows exist");

    const stored = await db.memory.findUnique({ where: { id: stale.id } });
    assert.equal(stored.embeddingModelId, EMBEDDING_REF.modelId);
    assert.ok(Array.isArray(stored.embedding), "the row is embedded again");
    assert.equal(calls.mock.callCount(), 0);
  } finally {
    if (key === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = key;
    if (smoke === undefined) delete process.env.DESKTOP_SMOKE_TEST;
    else process.env.DESKTOP_SMOKE_TEST = smoke;
  }
});
