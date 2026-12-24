import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, beforeEach, test } from "node:test";
import type { UIMessage } from "ai";
import { NextRequest } from "next/server";
import { localAccessCookie } from "../helpers/local-access";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { saveChatMessage, claimToolApproval, declineToolApprovals } = await import("@/lib/chat/store");
const { encodePersistedAssistantToolMessage, decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

beforeEach(async () => { await db.chat.deleteMany({}); await db.mediaAsset.deleteMany({}); });
after(async () => { await db.$disconnect(); cleanup(); });

test("large terminal results and the next pending approval persist intact and each approval is claimed once", async () => {
  const chat = await db.chat.create({ data: { title: "Long scripts" } });
  const command = "# 长脚本🙂\n".repeat(720_000) + "Write-Output 'complete-script'";
  const input = { command };
  const initial = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [
    { toolName: "runTerminalCommand", toolCallId: "first", state: "approval-requested", input, approval: { id: "first-approval" } },
  ] });
  const pending = await saveChatMessage({ chatId: chat.id, role: "assistant", content: initial, clientMessageId: "answer", updateExisting: true });
  const approve = (call: string): UIMessage => ({ id: "answer", role: "assistant", parts: [
    { type: "tool-runTerminalCommand", toolCallId: call, state: "approval-responded", input, approval: { id: `${call}-approval`, approved: true } },
  ] });
  await claimToolApproval(chat.id, approve("first"));
  const continued = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "First command completed", tools: [
    { toolName: "runTerminalCommand", toolCallId: "first", state: "output-available", input, output: { command, status: "exited", stdout: "complete-script" } },
    { toolName: "runTerminalCommand", toolCallId: "second", state: "approval-requested", input, approval: { id: "second-approval" } },
  ] });
  assert.ok(Buffer.byteLength(continued) > 32 * 1024 * 1024);
  const saved = await saveChatMessage({ chatId: chat.id, role: "assistant", content: continued, clientMessageId: "answer", updateExisting: true });
  assert.equal(saved.id, pending.id);
  assert.equal(digest(saved.content), digest(continued));
  await db.$disconnect();
  const restored = await db.message.findUniqueOrThrow({ where: { id: saved.id } });
  assert.equal(digest(restored.content), digest(continued));
  const payload = decodePersistedAssistantToolMessage(restored.content)!;
  assert.deepEqual(payload.tools.map(tool => [tool.toolCallId, tool.state]), [["first", "output-available"], ["second", "approval-requested"]]);
  assert.equal(digest((payload.tools[1].input as typeof input).command), digest(command));
  await claimToolApproval(chat.id, approve("second"));
  await assert.rejects(claimToolApproval(chat.id, approve("second")), { code: "CONFLICT" });
  assert.equal(await db.message.count({ where: { chatId: chat.id } }), 1);
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).historyRevision, 1, "only the rewrite changed history; the first save added to it");
});

test("a failed answer replacement rolls back content, media retention and summary invalidation and can be retried", async () => {
  const chat = await db.chat.create({ data: { title: "Atomic replacement", summary: "Existing summary", summaryRevision: 0, summaryUpToMessageId: "answer", summaryModelId: "test-model" } });
  const asset = await db.mediaAsset.create({ data: { id: randomUUID(), relativePath: "fixture/image.png", mediaType: "image/png", byteSize: 1, kind: "attachment", lastUsedAt: new Date(0) } });
  const original = await db.message.create({ data: { chatId: chat.id, clientMessageId: "answer", role: "assistant", content: "Original answer", media: { create: { assetId: asset.id } } } });
  await db.$executeRawUnsafe("CREATE TRIGGER reject_chat_update BEFORE UPDATE ON chats BEGIN SELECT RAISE(ABORT, 'Synthetic commit refusal'); END");
  try {
    await assert.rejects(saveChatMessage({ chatId: chat.id, role: "assistant", content: "Replacement answer", clientMessageId: "answer", updateExisting: true }));
  } finally { await db.$executeRawUnsafe("DROP TRIGGER reject_chat_update"); }
  assert.equal((await db.message.findUniqueOrThrow({ where: { id: original.id } })).content, "Original answer");
  assert.equal(await db.messageMedia.count({ where: { messageId: original.id, assetId: asset.id } }), 1);
  assert.equal((await db.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } })).lastUsedAt.getTime(), 0);
  const unchanged = await db.chat.findUniqueOrThrow({ where: { id: chat.id } });
  assert.equal(unchanged.summary, "Existing summary"); assert.equal(unchanged.historyRevision, 0);
  const retried = await saveChatMessage({ chatId: chat.id, role: "assistant", content: "Replacement answer", clientMessageId: "answer", updateExisting: true });
  assert.equal(retried.id, original.id); assert.equal(retried.content, "Replacement answer");
  assert.equal(await db.messageMedia.count({ where: { messageId: original.id } }), 0);
  assert.ok((await db.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } })).lastUsedAt.getTime() > 0);
  const updated = await db.chat.findUniqueOrThrow({ where: { id: chat.id } });
  assert.equal(updated.historyRevision, 1);
  for (const field of ["summary", "summaryRevision", "summaryModelId", "summaryUpToMessageId"]) assert.equal(updated[field], null);
});

test("concurrent saves of one message keep its identity, and the one that rewrites it advances the history revision", async () => {
  const chat = await db.chat.create({ data: { title: "Concurrent replacement" } });
  const results = await Promise.allSettled(["First", "Second"].map(content => saveChatMessage({ chatId: chat.id, role: "assistant", content, clientMessageId: "answer", updateExisting: true })));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  const messages = await db.message.findMany({ where: { chatId: chat.id } });
  assert.equal(messages.length, 1);
  assert.ok(["First", "Second"].includes(messages[0].content));
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).historyRevision, 1);
});

test("replacement writes without a client identity create distinct messages", async () => {
  const chat = await db.chat.create({ data: { title: "Unkeyed messages" } });
  const first = await saveChatMessage({ chatId: chat.id, role: "assistant", content: "First", updateExisting: true });
  const second = await saveChatMessage({ chatId: chat.id, role: "assistant", content: "Second", updateExisting: true });
  assert.notEqual(first.id, second.id);
  assert.equal(await db.message.count({ where: { chatId: chat.id } }), 2);
});

test("replacement upserts preserve message identity and creation time while binding text as data", async () => {
  const chat = await db.chat.create({ data: { id: "chat'; --", title: "Bound values" } });
  const clientMessageId = "answer'); DELETE FROM chats; --";
  const first = await saveChatMessage({ chatId: chat.id, clientMessageId, role: "assistant", content: "Initial", updateExisting: true });
  assert.ok(first.createdAt instanceof Date);
  const content = "Write-Output '你好🙂'; -- not database instructions\n' OR 1=1; DROP TABLE messages; --";
  const replaced = await saveChatMessage({ chatId: chat.id, clientMessageId, role: "user", content, status: "error", updateExisting: true });
  assert.equal(replaced.id, first.id);
  assert.equal(replaced.createdAt.getTime(), first.createdAt.getTime());
  assert.equal(replaced.role, "assistant");
  assert.equal(replaced.chatId, chat.id);
  assert.equal(replaced.clientMessageId, clientMessageId);
  assert.equal(replaced.content, content);
  assert.equal(replaced.status, "error");
  assert.equal(await db.message.count(), 1);
  assert.equal(await db.chat.count(), 1);
});

test("a failed initial replacement rolls back the inserted message and history revision", async () => {
  const chat = await db.chat.create({ data: { title: "Initial rollback" } });
  await db.$executeRawUnsafe("CREATE TRIGGER reject_first_answer BEFORE UPDATE ON chats BEGIN SELECT RAISE(ABORT, 'Synthetic commit refusal'); END");
  try {
    await assert.rejects(saveChatMessage({ chatId: chat.id, clientMessageId: "answer", role: "assistant", content: "Must roll back", updateExisting: true }));
  } finally { await db.$executeRawUnsafe("DROP TRIGGER reject_first_answer"); }
  assert.equal(await db.message.count({ where: { chatId: chat.id } }), 0);
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).historyRevision, 0);
  const saved = await saveChatMessage({ chatId: chat.id, clientMessageId: "answer", role: "assistant", content: "Retry", updateExisting: true });
  assert.equal(saved.content, "Retry");
  assert.equal(await db.message.count({ where: { chatId: chat.id } }), 1);
});

test("giving up a pending approval records it as rejected without running it, once", async () => {
  const chat = await db.chat.create({ data: { title: "Tool-less model" } });
  const input = { command: "Get-Date" };
  const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Needs approval", tools: [
    { toolName: "runTerminalCommand", toolCallId: "one", state: "approval-requested", input, approval: { id: "one-approval" } },
    { toolName: "runTerminalCommand", toolCallId: "two", state: "approval-requested", input, approval: { id: "two-approval" } },
  ] });
  await saveChatMessage({ chatId: chat.id, role: "assistant", content, clientMessageId: "answer", updateExisting: true });
  assert.deepEqual(await declineToolApprovals(chat.id, "answer", "Rejected by user"), ["one", "two"]);
  const stored = decodePersistedAssistantToolMessage((await db.message.findFirstOrThrow({ where: { chatId: chat.id } })).content)!;
  assert.deepEqual(stored.tools.map(tool => [tool.state, tool.approval?.approved, tool.approval?.reason]), [["output-denied", false, "Rejected by user"], ["output-denied", false, "Rejected by user"]]);
  assert.equal(stored.tools.some(tool => "output" in tool && tool.output !== undefined), false, "nothing ran");
  await assert.rejects(declineToolApprovals(chat.id, "answer", "Rejected by user"), { code: "CONFLICT" });
  const approve: UIMessage = { id: "answer", role: "assistant", parts: [{ type: "tool-runTerminalCommand", toolCallId: "one", state: "approval-responded", input, approval: { id: "one-approval", approved: true } }] };
  await assert.rejects(claimToolApproval(chat.id, approve), { code: "CONFLICT" }, "a given-up request cannot be approved afterwards");
  await assert.rejects(declineToolApprovals(chat.id, "missing", "Rejected by user"), { code: "NOT_FOUND" });
});

test("legacy decline accepts an empty request stream but never treats invalid input as a blanket decline", async () => {
  const { POST } = await import("@/app/api/conversations/[id]/messages/[messageId]/decline/route");
  const { id } = await db.chat.create({ data: { title: "Waiting" } });
  const content = encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "", tools: [
      { toolName: "createTask", toolCallId: "one", state: "approval-requested", input: {}, approval: { id: "current" } },
    ],
  });
  await saveChatMessage({ chatId: id, role: "assistant", content, clientMessageId: "reply" });
  const decline = (text: string, type?: string) => POST(new NextRequest(`http://localhost/api/conversations/${id}/messages/reply/decline`, {
    method: "POST", headers: { host: "localhost", cookie: localAccessCookie(), ...(type && { "content-type": type }) },
    body: new TextEncoder().encode(text),
  }), { params: Promise.resolve({ id, messageId: "reply" }) });
  assert.equal((await decline("{}")).status, 415);
  assert.equal((await decline("null", "application/json")).status, 400);
  assert.equal((await decline("{", "application/json")).status, 400);
  assert.equal((await decline(" ".repeat(32 * 1024 + 1), "application/json")).status, 413);
  assert.equal((await db.message.findFirstOrThrow({ where: { chatId: id } })).content, content);
  assert.equal((await decline("")).status, 200);
  const saved = await db.message.findFirstOrThrow({ where: { chatId: id } });
  assert.equal(decodePersistedAssistantToolMessage(saved.content)?.tools[0].state, "output-denied");
});

for (const revising of [false, true]) {
  test(`declining only the displayed approvals ${revising ? "stops work when revising" : "leaves unrelated work running"}`, async t => {
    const { POST } = await import("@/app/api/conversations/[id]/messages/[messageId]/decline/route");
    const { liveSubagents } = await import("@/lib/agents/live-subagents");
    const { id } = await db.chat.create({ data: { title: "Waiting" } });
    const runId = randomUUID();
    const content = encodePersistedAssistantToolMessage({
      type: "assistant-tool-message", runId, text: "Please confirm", completion: { delivery: "waiting_approval" },
      tools: ["one", "two"].map(toolCallId => ({
        toolName: "createTask", toolCallId, state: "approval-requested", input: {}, approval: { id: toolCallId + "-new" },
      })),
    });
    await saveChatMessage({ chatId: id, role: "assistant", content, clientMessageId: "reply", updateExisting: true });
    const child = { id: randomUUID(), chatId: id, runId, toolCallId: "other", background: true, controller: new AbortController(), currentStep: null };
    liveSubagents.set(child.id, child);
    t.after(() => { liveSubagents.delete(child.id); });
    const decline = (approvals?: string[]) => POST(new NextRequest(`http://localhost/api/conversations/${id}/messages/reply/decline`, {
      method: "POST", headers: { host: "localhost", cookie: localAccessCookie(), "content-type": "application/json" },
      body: JSON.stringify({ approvals, revising }),
    }), { params: Promise.resolve({ id, messageId: "reply" }) });
    assert.equal((await decline()).status, 400);
    for (const approvals of [["one-old", "two-new"], ["one-new"], ["one-new", "one-new"]])
      assert.equal((await decline(approvals)).status, 409);
    assert.equal(child.controller.signal.aborted, false);
    const result = await decline(["two-new", "one-new"]);
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal(child.controller.signal.aborted, revising);
    const saved = await db.message.findFirstOrThrow({ where: { chatId: id } });
    assert.deepEqual(decodePersistedAssistantToolMessage(saved.content)?.completion, { delivery: "blocked", reason: "operation-denied" });
  });
}
