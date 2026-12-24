import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, providerState } from "../helpers/model-provider";
import { wireText } from "../helpers/wire-text";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
const { db } = await import("@/db");
const chat = await import("@/app/api/chat/route");
const conversations = await import("@/app/api/conversations/route");
const single = await import("@/app/api/conversations/[id]/route");
const bulk = await import("@/app/api/conversations/bulk-delete/route");
const { readChatRequest } = await import("@/lib/chat/request");
const { prepareChatPersistence } = await import("@/lib/chat/persistence");
const { runUnattendedTurn } = await import("@/lib/chat/unattended");
const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { saveChatMessage } = await import("@/lib/chat/store");
const { holdTurn, liveTurnIds } = await import("@/lib/chat/live-turns");
const { onConversationsChanged } = await import("@/lib/conversations/events");
const { deleteConversations } = await import("@/lib/conversations/mutations");
const { compactionsSettled } = await import("@/lib/chat/compaction");
const { startSubagent } = await import("@/lib/agents/subagents");

beforeEach(async (t: TestContext) => {
  globalThis.__riaRateLimitStore?.clear();
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  await db.chat.deleteMany();
  await seedTestModelPreferences(db);
});
afterEach(compactionsSettled);
after(async () => { await db.$disconnect(); cleanup(); });

function request(path: string, body?: unknown) {
  return new NextRequest(`http://localhost/api/${path}`, {
    method: body ? "POST" : "DELETE",
    headers: { cookie: localAccessCookie(), "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

const user = { id: "question", role: "user", parts: [{ type: "text", text: "Explain this file" }] };
const send = (id: string) => request("chat", { id, chatId: id, storedHistory: true, messages: [user] });
const remove = (id: string) => single.DELETE(request(`conversations/${id}`), { params: Promise.resolve({ id }) });
const removeMany = (...ids: string[]) => bulk.POST(request("conversations/bulk-delete", { ids, confirm: true }));
const create = async () => (await db.chat.create({ data: { title: "Temporary", ephemeral: true } })).id;

test("a request resolved before deletion cannot recreate its conversation when persistence begins", async () => {
  const id = await create();
  const input = await readChatRequest(send(id));
  assert.equal(input.conversationPolicy?.ephemeral, true);
  assert.equal((await remove(id)).status, 200);
  await assert.rejects(prepareChatPersistence(input, { deferSubmission: true }), { code: "NOT_FOUND" });
  assert.equal(await db.chat.count(), 0);
});

test("bulk deletion leaves no destination for a delayed desktop submission or an unattended turn", async t => {
  const first = await create(), second = await create();
  const stream = t.mock.method(languageModel, "doStream");
  const queued = send(first);
  assert.equal((await removeMany(first, second)).status, 200);
  const response = await chat.POST(queued);
  await response.text();
  const task = await runUnattendedTurn({ chatId: second, text: "Run a scheduled task", signal: new AbortController().signal });
  assert.equal(response.status, 404);
  assert.deepEqual(task, { status: "failed", errorCode: "NOT_FOUND" });
  assert.equal(stream.mock.callCount(), 0);
  assert.equal(await db.chat.count(), 0);
  assert.equal(await db.message.count(), 0);
});

test("a pending decision cannot recreate its deleted conversation after approval preflight", async () => {
  const id = await create();
  await saveChatMessage({ chatId: id, role: "user", clientMessageId: user.id, content: user.parts[0].text });
  const call = { toolCallId: "plan", input: { title: "Plan", prompt: "Explain this file", cron: "0 9 * * *", timeZone: "UTC" }, approval: { id: "confirm" } };
  await saveChatMessage({ chatId: id, role: "assistant", clientMessageId: "reply",
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [
      { ...call, toolName: "createTask", state: "approval-requested" },
    ] }) });
  const decision = { id: "reply", role: "assistant", parts: [{ ...call, type: "tool-createTask",
    state: "approval-responded", approval: { id: call.approval.id, approved: true } }] };
  const body = { chatId: id, storedHistory: true, messages: [user, decision] };
  const input = await readChatRequest(request("chat", body));
  assert.equal(input.isApprovalResume, true);
  assert.equal((await remove(id)).status, 200);
  await assert.rejects(prepareChatPersistence(input, { deferApproval: true }), { code: "NOT_FOUND" });
  assert.equal((await chat.POST(request("chat", body))).status, 404);
  assert.equal(await db.chat.count(), 0);
  assert.equal(await db.scheduledJob.count(), 0);
});

test("a new conversation can receive its first message and replay the original receipt", async t => {
  const created = await conversations.POST(request("conversations", { title: "First message" }));
  assert.equal(created.status, 201);
  const { data: { id } } = await created.json();
  const stream = t.mock.method(languageModel, "doStream");
  assert.match(await wireText(await chat.POST(send(id))), /Generated answer/);
  assert.match(await wireText(await chat.POST(send(id))), /"type":"data-submission-saved","data":"question"/);
  assert.equal(stream.mock.callCount(), 1);
  assert.equal(await db.message.count({ where: { chatId: id, role: "user" } }), 1);
  assert.equal(await db.message.count({ where: { chatId: id, role: "assistant" } }), 1);
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

test("a turn in preflight protects its conversation and prevents partial bulk deletion", async () => {
  const id = await create(), other = await create();
  const barrier = gate();
  const pending = holdTurn(id, async () => {
    await barrier.wait;
    return new Response("");
  }, { source: "task" });
  try {
    assert.equal((await removeMany(other, id)).status, 409);
    assert.equal((await remove(id)).status, 409);
    assert.equal(await db.chat.count(), 2);
    assert.equal((await remove(other)).status, 200);
  } finally {
    barrier.release();
    await (await pending).text();
  }
  assert.equal((await remove(id)).status, 200);
});

test("a background agent still protects its conversation when there is no parent stream", async t => {
  const chatId = await create();
  const barrier = gate();
  const generate = languageModel.doGenerate.bind(languageModel);
  t.mock.method(languageModel, "doGenerate", async options => {
    await barrier.wait;
    return generate(options);
  });
  const child = await startSubagent({ chatId, title: "Inspect", task: "Inspect the file", background: true,
    parentToolCallId: "inspect", modelRef: CHAT_MODEL_REF, userText: [] });
  try {
    assert.equal((await remove(chatId)).status, 409);
  } finally {
    barrier.release();
    await child.outcome;
  }
  assert.equal((await child.outcome).status, "done");
  assert.equal((await remove(chatId)).status, 200);
});

test("deletion cannot orphan an open reply stream or cancel its final write", async () => {
  const id = await create();
  const barrier = gate();
  providerState.streamGate = barrier.wait;
  let finished: Promise<string> | undefined;
  try {
    const response = await chat.POST(send(id));
    assert.equal(response.status, 200);
    finished = wireText(response);
    assert.equal((await remove(id)).status, 409);
    assert.equal(await db.chat.count({ where: { id, ephemeral: true } }), 1);
  } finally {
    barrier.release();
    providerState.streamGate = undefined;
    await finished;
  }
  assert.match(await finished, /Generated answer/);
  assert.equal(await db.message.count({ where: { chatId: id, role: "assistant" } }), 1);
  assert.equal((await remove(id)).status, 200);
});

test("deletion excludes late turns for all selected conversations and releases them on commit or rollback", async () => {
  const first = await create(), second = await create();
  await assert.rejects(deleteConversations([first, "missing"]), { code: "NOT_FOUND" });
  const deleting = deleteConversations([first, second]);
  const late = [first, second].map(id => holdTurn(id, async () => {
    assert.fail("a turn started during deletion");
  }, { source: "chat" }));
  await Promise.all(late.map(turn => assert.rejects(turn, { code: "CONFLICT" })));
  assert.equal(await deleting, 2);
  for (const id of [first, second]) assert.equal((await chat.POST(send(id))).status, 404);
  assert.equal(await db.chat.count(), 0);
});

test("conflicting conversation identifiers cannot redirect a desktop submission", async t => {
  const first = await create(), second = await create();
  const stream = t.mock.method(languageModel, "doStream");
  for (const other of [{ chatId: second }, { conversationId: second }]) {
    const response = await chat.POST(request("chat", { id: first, ...other, storedHistory: true, messages: [user] }));
    await response.text();
    assert.equal(response.status, 400);
  }
  assert.equal(stream.mock.callCount(), 0);
  assert.equal(await db.message.count(), 0);
});

test("a request for stored history or regeneration without a target cannot create a new conversation", async () => {
  for (const mode of [{ storedHistory: true }, { trigger: "regenerate-message" }]) {
    const response = await chat.POST(request("chat", { ...mode, messages: [user] }));
    await response.text();
    assert.equal(response.status, 400);
  }
  assert.equal(await db.chat.count(), 0);
});

test("an untargeted first message already owns the new conversation when it first appears", async t => {
  let reserved: string[] | undefined;
  t.after(onConversationsChanged(() => { reserved ??= liveTurnIds(); }));
  const response = await chat.POST(request("chat", { messages: [user] }));
  assert.match(await wireText(response), /Generated answer/);
  const id = response.headers.get("x-chat-id");
  assert.ok(id);
  assert.deepEqual(reserved, [id]);
  assert.equal(await db.chat.count(), 1);
  assert.equal(await db.message.count({ where: { chatId: id } }), 2);
});
