import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, beforeEach, test } from "node:test";
import type { TestContext } from "node:test";
import type { LanguageModelV3TextPart } from "@ai-sdk/provider";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { languageModel, providerState } from "../helpers/model-provider";
import { seedTestModelPreferences } from "../helpers/model-library";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";

const { db } = await import("@/db");

const { saveKnowledgeEntry } = await import("@/lib/knowledge/entries");
const { getRegenerationSnapshot, saveRegeneratedResponse, saveChatMessage } = await import("@/lib/chat/store");
const { ApiError } = await import("@/lib/server/api-error");
const { encodePersistedAssistantToolMessage, decodePersistedAssistantToolMessage, encodePersistedUserMessage } = await import("@/lib/ai/ui-message");
const { executeRegisteredTool, getToolDescriptor } = await import("@/tools/catalog");
const chat = await import("@/app/api/chat/route");
const tools = await import("@/app/api/tools/run/route");
const conversations = await import("@/app/api/conversations/route");
const conversation = await import("@/app/api/conversations/[id]/route");
const messages = await import("@/app/api/conversations/[id]/messages/route");
const messageRoute = await import("@/app/api/conversations/[id]/messages/[messageId]/route");
const taskRoute = await import("@/app/api/tasks/[id]/route");
const knowledge = await import("@/app/api/knowledge/route");
const knowledgeEntry = await import("@/app/api/knowledge/[id]/route");

function request(path, method = "GET", body, cookie) {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
const context = (id, messageId?: string) => ({ params: Promise.resolve({ id, messageId }) });
const uiMessage = (id, role, text) => ({ id, role, parts: [{ type: "text", text }] });
// A prompt message body is either plain text or a list of parts; the
// assertions below only inspect the leading text part of an assistant turn.
const textPart = (part: unknown) => part as LanguageModelV3TextPart;
type ToolLog = { arguments: [string, { state?: string; errorCode?: string }] };
// node:test swaps console.info for a mock function whose call log it exposes
// on `mock`; the property is read at each use because the mock is installed
// and restored around every test.
const infoCalls = () => (console.info as unknown as { mock: { calls: ToolLog[] } }).mock.calls;

let user;
let cookie;
beforeEach(async (t: TestContext) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  process.env.OPENROUTER_API_KEY = "";
  providerState.streamError = false;
  providerState.streamGate = undefined;
  cookie = localAccessCookie();
  // One workspace means one shared database, so each test starts from empty.
  await db.message.deleteMany({});
  await db.chat.deleteMany({});
  await db.memory.deleteMany({});
  await db.scheduledJob.deleteMany({});
  await db.knowledgeDocument.deleteMany({});
  await db.mediaAsset.deleteMany({});
  await db.workspacePreference.deleteMany({});
  await seedTestModelPreferences(db);
  await db.modelRequest.deleteMany({});
});
after(async () => { await db.$disconnect(); cleanup(); });

test("chat authenticates before exposing configuration or parsing a body", async () => {
  const response = await chat.POST(new NextRequest("http://localhost/api/chat", { method: "POST", body: "invalid-json" }));
  assert.equal(response.status, 401);
  const payload = await response.json();
  assert.equal(payload.error.code, "UNAUTHORIZED");
  assert.equal(JSON.stringify(payload).includes("OPENROUTER"), false);
});

test("local workspace access is required before any business route responds", async () => {
  const models = await import("@/app/api/models/route");
  for (const response of [
    await chat.POST(new NextRequest("http://localhost/api/chat", { method: "POST", body: "invalid-json" })),
    await models.GET(new NextRequest("http://localhost/api/models")),
    await conversations.GET(new NextRequest("http://localhost/api/conversations")),
  ]) {
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, "UNAUTHORIZED");
  }
});

const runCreateTask = (input: unknown) => executeRegisteredTool(getToolDescriptor("createTask")!, input, { trigger: "manual" });

test("a task tool run persists data and emits one success log", async () => {
  const { output } = await runCreateTask({ title: "Integration task", prompt: "Do it.", cron: "0 9 * * *", timeZone: "UTC" });
  assert.ok(await db.scheduledJob.findUnique({ where: { id: output.taskId } }));
  const logs = infoCalls().filter((call) => call.arguments[0] === "tool.execution");
  assert.deepEqual(logs.map((call) => call.arguments[1].state), ["output-available"]);
});

test("tools the conversation runs are not reachable through the direct route", async () => {
  const response = await tools.POST(request("/api/tools/run", "POST", { tool: "createTask", input: { title: "Must not exist", prompt: "Do it.", cron: "0 9 * * *", timeZone: "UTC" } }, cookie));
  assert.equal(response.status, 400);
  assert.equal(await db.scheduledJob.count({ where: { title: "Must not exist" } }), 0);
});

for (const code of ["TIMEOUT", "UPSTREAM_FAILED"] as const) {
  test(`a tool ${code} emits only one failure log`, async (t) => {
    t.mock.method(getToolDescriptor("createTask")!, "execute", async () => { throw new ApiError({ code, message: "Simulated failure" }); });
    await assert.rejects(runCreateTask({ title: "Must not exist", prompt: "Do it.", cron: "0 9 * * *", timeZone: "UTC" }), { code });
    assert.equal(await db.scheduledJob.count({ where: {} }), 0);
    const logs = infoCalls().filter((call) => call.arguments[0] === "tool.execution");
    assert.equal(logs.length, 1);
    assert.equal(logs[0].arguments[1].state, "output-error");
    assert.equal(logs[0].arguments[1].errorCode, code);
  });
}

test("invalid tool input never emits a success record", async () => {
  await assert.rejects(runCreateTask({ title: "", prompt: "Do it.", cron: "0 9 * * *", timeZone: "UTC" }), { code: "VALIDATION_ERROR" });
  const logs = infoCalls().filter((call) => call.arguments[0] === "tool.execution");
  assert.deepEqual(logs.map((call) => call.arguments[1].state), ["output-error"]);
});

test("conversation, message, task and knowledge APIs enforce user ownership", async () => {
  const response = await conversations.POST(request("/api/conversations", "POST", { title: "Private" }, cookie));
  const ownedChat = (await response.json()).data;
  const savedMessage = await messages.POST(request("/api/messages", "POST", { role: "user", content: "Private text", clientMessageId: "client-1" }, cookie), context(ownedChat.id));
  assert.equal(savedMessage.status, 201);
  const row = (await savedMessage.json()).data;
  const task = await db.scheduledJob.create({ data: { title: "Private task", kind: "prompt", prompt: "Do it.", timeZone: "UTC", nextRunAt: new Date(Date.now() + 86_400_000) } });
  const entry = await knowledge.POST(request("/api/knowledge", "POST", { key: "Private", value: "Private fact" }, cookie));
  const entryId = (await entry.json()).data.id;
  // The local workspace credential is the only access boundary left: a request
  // without it must not reach any of these resources.
  assert.equal((await conversation.GET(request("/api/conversations", "GET", undefined, ""), context(ownedChat.id))).status, 401);
  assert.equal((await messageRoute.PATCH(request("/api/messages", "PATCH", { content: "stolen" }, ""), context(ownedChat.id, row.id))).status, 401);
  assert.equal((await taskRoute.DELETE(request("/api/tasks", "DELETE", undefined, ""), context(task.id))).status, 401);
  assert.equal((await knowledgeEntry.DELETE(request("/api/knowledge", "DELETE", undefined, ""), context(entryId))).status, 401);
  process.env.OPENROUTER_API_KEY = "test-provider-placeholder";
  const forbidden = await chat.POST(request("/api/chat", "POST", { chatId: ownedChat.id, messages: [uiMessage("x", "user", "hello")] }, ""));
  assert.equal(forbidden.status, 401);
  assert.equal(await db.message.count({ where: { chatId: ownedChat.id } }), 1);
});

test("concurrent memory saves share one row and clear stale embeddings", async () => {
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, index) => saveKnowledgeEntry({ key: "preference", value: `value ${index}`, score: 0.9 })));
  // A failed write must not leave the remaining writes running into the next test.
  for (const result of results) if (result.status === "rejected") throw result.reason;
  assert.equal(await db.memory.count({ where: { key: "preference" } }), 1);
  await db.memory.update({ where: { key: "preference" }, data: { embedding: [1, 2] } });
  const updated = await saveKnowledgeEntry({ key: "preference", value: "updated without embeddings" });
  assert.equal(updated.embedding, null);
  assert.equal(updated.score, 0.9);
});

test("assistant persistence updates the approval row instead of duplicating it", async () => {
  const owned = await db.chat.create({ data: { title: "Approval" } });
  const pending = await saveChatMessage({ chatId: owned.id, role: "assistant", content: "Pending", clientMessageId: "approval-response" });
  const completed = await saveChatMessage({ chatId: owned.id, role: "assistant", content: "Completed", clientMessageId: "approval-response", updateExisting: true });
  assert.equal(completed.id, pending.id);
  assert.equal(completed.content, "Completed");
  assert.equal(await db.message.count({ where: { chatId: owned.id } }), 1);
});

async function seedConversation() {
  const owned = await db.chat.create({ data: { title: "Regeneration" } });
  await saveChatMessage({ chatId: owned.id, role: "user", content: "Original question", clientMessageId: "u1" });
  await saveChatMessage({ chatId: owned.id, role: "assistant", content: "Original answer", clientMessageId: "a1" });
  return owned;
}

test("chat sends assistant history to the model and persists the streamed answer", async () => {
  const owned = await seedConversation();
  process.env.OPENROUTER_API_KEY = "test-provider-placeholder";
  const response = await chat.POST(request("/api/chat", "POST", { chatId: owned.id, manualToolsOnly: true, messages: [uiMessage("u1", "user", "Original question"), uiMessage("a1", "assistant", "Original answer"), uiMessage("u2", "user", "Explain that answer")] }, cookie));
  assert.equal(response.status, 200);
  await response.text();
  assert.ok(languageModel.doStreamCalls.at(-1).prompt.some((item) => item.role === "assistant" && textPart(item.content[0]).text === "Original answer"));
  const answers = await db.message.findMany({ where: { chatId: owned.id, role: "assistant" } });
  assert.equal(answers.filter(row => decodePersistedAssistantToolMessage(row.content)?.text === "Generated answer").length, 1);
});

test("failed regeneration leaves the original answer intact", async () => {
  const owned = await seedConversation();
  providerState.streamError = true;
  process.env.OPENROUTER_API_KEY = "test-provider-placeholder";
  const response = await chat.POST(request("/api/chat", "POST", { chatId: owned.id, manualToolsOnly: true, trigger: "regenerate-message", messages: [uiMessage("u1", "user", "Original question")] }, cookie));
  await response.text();
  const rows = await db.message.findMany({ where: { chatId: owned.id } });
  assert.equal(rows.length, 2);
  assert.ok(rows.some((row) => row.content === "Original answer"));
});

test("successful regeneration replaces old history only after the stream finishes", async () => {
  const owned = await seedConversation();
  let release;
  providerState.streamGate = new Promise((resolve) => { release = resolve; });
  process.env.OPENROUTER_API_KEY = "test-provider-placeholder";
  const response = await chat.POST(request("/api/chat", "POST", { chatId: owned.id, manualToolsOnly: true, trigger: "regenerate-message", messages: [uiMessage("u1", "user", "Original question")] }, cookie));
  assert.equal(await db.message.count({ where: { chatId: owned.id, content: "Original answer" } }), 1);
  release();
  await response.text();
  const rows = await db.message.findMany({ where: { chatId: owned.id } });
  assert.equal(rows.length, 2);
  assert.ok(rows.some((row) => decodePersistedAssistantToolMessage(row.content)?.text === "Generated answer"));
  assert.equal(rows.some((row) => row.content === "Original answer"), false);
});

test("regeneration rejects concurrent edits without deleting any messages", async () => {
  const owned = await seedConversation();
  const snapshot = await getRegenerationSnapshot(owned.id, "u1");
  await saveChatMessage({ chatId: owned.id, role: "user", content: "Concurrent follow-up", clientMessageId: "u2" });
  await assert.rejects(saveRegeneratedResponse({ snapshot, userMessageId: "u1", clientMessageId: "replacement", content: "Replacement" }), (error: any) => error.code === "CONFLICT");
  assert.equal(await db.message.count({ where: { chatId: owned.id } }), 3);
});

async function editLastQuestion(chatId: string, content = "Edited question", expectedTailId = "a1") {
  return messageRoute.PATCH(request("/api/messages", "PATCH", { content, expectedTailId }, cookie), context(chatId, "u1"));
}

test("edit preconditions require an update and regeneration of that stored question", async () => {
  const { id: chatId } = await seedConversation();
  const empty = await messageRoute.PATCH(request("/api/messages", "PATCH", { expectedTailId: "a1" }, cookie), context(chatId, "u1"));
  assert.equal(empty.status, 400);
  const noTail = await messageRoute.PATCH(request("/api/messages", "PATCH", { content: "Rejected", expectedTextHash: "a".repeat(64) }, cookie), context(chatId, "u1"));
  assert.equal(noTail.status, 400);
  for (const invalid of [{ storedHistory: false }, { messageId: "a1" }, { trigger: "submit-message" }]) {
    const response = await chat.POST(request("/api/chat", "POST", {
      chatId, storedHistory: true, trigger: "regenerate-message", messageId: "u1", expectedEdit: { historyRevision: 0, tailId: "a1" },
      messages: [uiMessage("u1", "user", "Original question")], ...invalid,
    }, cookie));
    assert.equal(response.status, 400);
  }
});

test("editing an outdated last question preserves the later turn and history revision", async () => {
  const { id, historyRevision } = await seedConversation();
  await saveChatMessage({ chatId: id, role: "user", content: "Later question", clientMessageId: "u2" });
  for (const tail of ["a1", "u2"]) assert.equal((await editLastQuestion(id, "Stale", tail)).status, 409);
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id } })).historyRevision, historyRevision);
  assert.equal((await db.message.findFirstOrThrow({ where: { chatId: id, clientMessageId: "u1" } })).content, "Original question");
});

test("two editors of the same last question cannot overwrite one another while the tail ID stays the same", async () => {
  const { id } = await seedConversation();
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const patch = (content: string, original: string) => messageRoute.PATCH(request("/api/messages", "PATCH", {
    content, expectedTailId: "a1", expectedTextHash: digest(original),
  }, cookie), context(id, "u1"));
  const encoded = encodePersistedUserMessage({ type: "user-message", text: "  已编辑 🐦  ", files: [] });
  const saved = await patch(encoded, "Original question");
  assert.equal(saved.status, 200);
  const { historyRevision } = await saved.json();
  const stale = await patch("Old editor", "Original question");
  assert.equal(stale.status, 409);
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id } })).historyRevision, historyRevision);
  assert.equal((await db.message.findFirstOrThrow({ where: { chatId: id, clientMessageId: "u1" } })).content, encoded);
  assert.equal((await patch("Updated after refresh", "已编辑 🐦")).status, 200);
  // A text-only edit cannot drop an attachment added to the same question.
  const attached = encodePersistedUserMessage({ type: "user-message", text: "Updated after refresh", files: [
    { mediaType: "image/png", url: "data:image/png;base64,AAAA" },
  ] });
  const where = { chatId_clientMessageId: { chatId: id, clientMessageId: "u1" } };
  await db.message.update({ where, data: { content: attached } });
  assert.equal((await patch("Drop the file", "Updated after refresh")).status, 409);
  assert.equal((await db.message.findUniqueOrThrow({ where })).content, attached);
});

for (const change of ["question", "reply", "edit", "none"]) {
  test(`regenerating immediately after an edit checks the saved version and tail (intervening change: ${change})`, async (t) => {
    process.env.OPENROUTER_API_KEY = "test-provider-placeholder";
    const { id: chatId } = await seedConversation();
    const saved = await editLastQuestion(chatId);
    assert.equal(saved.status, 200);
    const { historyRevision } = await saved.json();
    assert.equal(historyRevision, 1);
    if (change === "question") await saveChatMessage({ chatId, role: "user", content: "Later question", clientMessageId: "u2" });
    if (change === "reply") await saveChatMessage({ chatId, role: "assistant", content: "Later reply", clientMessageId: "a2" });
    if (change === "edit") assert.equal((await editLastQuestion(chatId, "Newer edit")).status, 200);
    const rows = () => db.message.findMany({ where: { chatId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    const before = await rows();
    const model = t.mock.method(languageModel, "doStream");
    const requestBody = { chatId, storedHistory: true, trigger: "regenerate-message", messages: [uiMessage("u1", "user", "Edited question")] };
    const response = await chat.POST(request("/api/chat", "POST", {
      ...requestBody, messageId: "u1", expectedEdit: { historyRevision, tailId: "a1" },
    }, cookie));
    await response.text();
    if (change !== "none") {
      assert.equal(response.status, 409);
      assert.equal(model.mock.callCount(), 0);
      assert.deepEqual(await rows(), before);
      if (change !== "question") return;
      // A deliberate branch replacement still accepts an earlier assistant.
      const explicit = await chat.POST(request("/api/chat", "POST", { ...requestBody, messageId: "a1" }, cookie));
      assert.equal(explicit.status, 200);
      await explicit.text();
    } else assert.equal(response.status, 200);
    assert.equal(model.mock.callCount(), 1);
    assert.deepEqual((await rows()).map(row => decodePersistedAssistantToolMessage(row.content)?.text ?? row.content), ["Edited question", "Generated answer"]);
  });
}

for (const approved of [true, false]) {
  test(`tool approval ${approved ? "acceptance" : "denial"} survives persistence and cannot be replayed`, async () => {
    const owned = await seedConversation();
    const input = { title: "Approved task", prompt: "Do it.", cron: "0 9 * * *", timeZone: "UTC" };
    const content = encodePersistedAssistantToolMessage({
      type: "assistant-tool-message", text: "Please approve",
      tools: [{ toolName: "createTask", toolCallId: "call-1", state: "approval-requested", input, approval: { id: "approval-1" } }],
    });
    await saveChatMessage({ chatId: owned.id, role: "assistant", content, clientMessageId: "pending-1" });
    const payload = { chatId: owned.id, messages: [
      uiMessage("u1", "user", "Original question"),
      uiMessage("a1", "assistant", "Original answer"),
      { id: "pending-1", role: "assistant", parts: [{ type: "tool-createTask", toolCallId: "call-1", state: "approval-responded", input, approval: { id: "approval-1", approved } }] },
    ] };
    process.env.OPENROUTER_API_KEY = "test-provider-placeholder";
    const response = await chat.POST(request("/api/chat", "POST", payload, cookie));
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(await db.scheduledJob.count({ where: {} }), approved ? 1 : 0);
    const rows = await db.message.findMany({ where: { chatId: owned.id } });
    assert.equal(rows.length, 3);
    assert.ok(rows.some((row) => row.content === "Original answer"));
    const persisted = decodePersistedAssistantToolMessage(rows.find((row) => row.clientMessageId === "pending-1").content);
    assert.equal(persisted.tools[0].state, approved ? "output-available" : "output-denied");
    assert.equal(persisted.tools[0].approval.approved, approved);
    const replay = await chat.POST(request("/api/chat", "POST", payload, cookie));
    assert.equal(replay.status, 409);
    assert.equal(await db.scheduledJob.count({ where: {} }), approved ? 1 : 0);
  });
}

test("approval rejects changed tool arguments without executing the task", async () => {
  const owned = await seedConversation();
  const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [{ toolName: "createTask", toolCallId: "call-1", state: "approval-requested", input: { title: "Original", prompt: "Do it.", cron: "0 9 * * *", timeZone: "UTC" }, approval: { id: "approval-1" } }] });
  await saveChatMessage({ chatId: owned.id, role: "assistant", content, clientMessageId: "pending-1" });
  process.env.OPENROUTER_API_KEY = "test-provider-placeholder";
  const response = await chat.POST(request("/api/chat", "POST", { chatId: owned.id, messages: [uiMessage("u1", "user", "Original question"), { id: "pending-1", role: "assistant", parts: [{ type: "tool-createTask", toolCallId: "call-1", state: "approval-responded", input: { title: "Tampered" }, approval: { id: "approval-1", approved: true } }] }] }, cookie));
  assert.equal(response.status, 400);
  assert.equal(await db.scheduledJob.count({ where: {} }), 0);
});
