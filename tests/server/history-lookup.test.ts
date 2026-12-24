import assert from "node:assert/strict";
import { after, test } from "node:test";
import { encodePersistedAssistantToolMessage } from "@/lib/ai/ui-message";
import type { SteeringRecord } from "@/lib/chat/steering";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { lookupConversationHistory } = await import("@/lib/chat/history-lookup");
after(async () => { await db.$disconnect(); cleanup(); });

async function saveReply(text: string, updates: [SteeringRecord["state"], string][]) {
  const { id: chatId } = await db.chat.create({ data: { title: "History" } });
  const question = await db.message.create({ data: { chatId, role: "user", content: "Write a brief.", createdAt: new Date(1000) } });
  const reply = await db.message.create({ data: {
    chatId, role: "assistant", clientMessageId: crypto.randomUUID(), createdAt: new Date(2000),
    content: encodePersistedAssistantToolMessage({
      type: "assistant-tool-message", text, tools: [],
      steering: updates.map(([state, text]) => ({ id: crypto.randomUUID(), state, text, started: [] })),
    }),
  } });
  return { chatId, question, reply };
}

test("history search identifies applied user updates on the saved reply and respects the visible branch", async () => {
  const text = 'Keep "Original"\n' + "a".repeat(1200);
  const { chatId, question, reply } = await saveReply("Done.", [
    ["applied", text], ["expired", "Expired wording"], ["received", "Pending wording"],
  ]);
  const input = { query: 'keep "original"\n' };
  const found = await lookupConversationHistory(chatId, input);
  assert.ok("matches" in found && found.matches);
  assert.equal(found.matches.length, 1);
  const match = found.matches[0];
  assert.equal(match.messageId, reply.id);
  assert.equal(match.role, "user");
  assert.equal(match.appliedUserUpdate, 1);
  assert.ok(match.snippet.startsWith('Keep "Original"\n') && match.snippet.length < 500);
  assert.equal((await lookupConversationHistory(chatId, { query: "wording" })).found, false);
  assert.equal((await lookupConversationHistory(chatId, input, question)).found, false);
  assert.equal((await lookupConversationHistory(chatId, { messageId: reply.id }, question)).found, false);
});

test("reading a reply returns only applied updates in order and keeps the original answer pagination", async () => {
  const answer = "x".repeat(20_000) + "End.";
  const updates = ["Keep the draft.", "Name it " + "y".repeat(3900)];
  const { chatId, reply } = await saveReply(answer, [
    ["applied", updates[0]], ["received", "Pending"], ["expired", "Expired"], ["applied", updates[1]],
  ]);
  const first = await lookupConversationHistory(chatId, { messageId: reply.clientMessageId! });
  assert.ok("appliedUserUpdates" in first && first.appliedUserUpdates);
  assert.deepEqual(first.appliedUserUpdates, updates);
  assert.equal(first.totalCharacters, answer.length);
  assert.equal(first.nextOffset, 20_000);
  const rest = await lookupConversationHistory(chatId, { messageId: reply.id, offset: first.nextOffset });
  assert.ok("text" in rest);
  assert.equal(first.text + rest.text, answer);
  assert.equal(rest.nextOffset, null);
  assert.ok(!("appliedUserUpdates" in rest));
});
