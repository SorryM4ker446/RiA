import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { providerState, resetProviderState } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { startRun, reserveRunStep, finishRun } = await import("@/lib/agent/runs");
const { onTurnEvent } = await import("@/lib/chat/live-turns");
const chat = await import("@/app/api/chat/route");
const records = await import("@/app/api/conversations/[id]/runs/route");

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  resetProviderState();
  globalThis.__riaRateLimitStore?.clear();
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

const post = (path: string, body: unknown) => new NextRequest(`http://localhost/api/${path}`, {
  method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body),
});
const stop = (id: string, runId?: string) => records.POST(post(`conversations/${id}/runs`, { action: "stop", runId }), { params: Promise.resolve({ id }) });

test("the execution panel must name its own run and cannot cancel a different or newer one", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Records" } });
  const other = await db.chat.create({ data: { title: "Another chat" } });
  const first = await startRun({ chatId, goal: "First" });
  await finishRun(first.id, "succeeded");
  const current = await startRun({ chatId, goal: "Second" });
  await reserveRunStep({ runId: current.id, toolName: "check" });
  assert.equal((await stop(chatId)).status, 400);
  assert.equal((await stop(other.id, current.id)).status, 404);
  assert.equal((await stop(chatId, first.id)).status, 404);
  const read = () => db.agentRun.findUniqueOrThrow({ where: { id: current.id }, include: { steps: true } });
  assert.equal((await read()).status, "running");
  const response = await stop(chatId, current.id);
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.deepEqual([data.id, data.status], [current.id, "cancelled"]);
  assert.equal((await read()).steps[0].state, "cancelled");
  const newer = await startRun({ chatId, goal: "Third" });
  assert.equal((await stop(chatId, current.id)).status, 404);
  assert.equal((await db.agentRun.findUniqueOrThrow({ where: { id: newer.id } })).status, "running");
});

test("stopping from execution records also stops the bound live response and publishes one stopped outcome", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Live response" } });
  const previous = await startRun({ chatId, goal: "Old record" });
  const outcomes: string[] = [];
  t.after(onTurnEvent(event => { if (event.type === "turn-finished" && event.chatId === chatId) outcomes.push(event.outcome); }));
  let release!: () => void;
  providerState.streamGate = new Promise<void>(resolve => { release = resolve; });
  const response = await chat.POST(post("chat", { chatId, model: CHAT_MODEL_REF,
    messages: [{ id: "message", role: "user", parts: [{ type: "text", text: "Answer" }] }] }));
  const runId = response.headers.get("x-chat-run-id");
  const reading = response.text();
  try {
    assert.ok(runId);
    assert.equal((await stop(chatId, previous.id)).status, 409);
    assert.equal((await stop(chatId, runId)).status, 200);
  } finally {
    release();
    await reading;
  }
  assert.deepEqual(outcomes, ["stopped"]);
  assert.equal((await db.agentRun.findUniqueOrThrow({ where: { id: runId } })).status, "cancelled");
});
