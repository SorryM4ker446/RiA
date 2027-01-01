import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import type { ModelRef } from "@/lib/models/preferences-schema";
import { createTestDatabase } from "../helpers/database";
import { seedTestModelPreferences, SEARCH_MODEL_REF } from "../helpers/model-library";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createChatToolSet } = await import("@/tools/catalog");
const { runInTurn } = await import("@/lib/agent/turn-context");
const { acquireSlot, setSlotCapacity, slotUsage } = await import("@/lib/models/call-slots");
const { getModelPreferences } = await import("@/lib/models/preferences");
const { startRun } = await import("@/lib/agent/runs");
const primary = { providerId: "deepseek", modelId: "deepseek-v4-pro" } as const;
const other = { providerId: "openai", modelId: "gpt-5.4" } as const;
const query = { query: "current release", maxResults: 3 };

beforeEach(async () => {
  process.env.DEEPSEEK_API_KEY = "offline-deepseek";
  process.env.OPENAI_API_KEY = "offline-openai";
  process.env.DEEPSEEK_BASE_URL = "";
  const prefs = await seedTestModelPreferences(db);
  prefs.library = [...prefs.library, ...[primary, other, SEARCH_MODEL_REF].map(ref => ({
    ...prefs.library[0], ...ref, modes: ["chat" as const],
  }))];
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
  await db.modelRequest.deleteMany();
});
after(async () => { await db.$disconnect(); cleanup(); });

test("a fallback cannot spend the original search key or silently select another provider", async t => {
  const submissions = t.mock.method(globalThis, "fetch", async () => Response.json({ results: [] }));
  const run = await startRun({ chatId: null, goal: "Compare releases" });
  let active: ModelRef = primary;
  const tools = await createChatToolSet({ modelRef: primary, activeModel: () => active, toolIds: ["webSearch"], runId: run.id });
  active = { providerId: "gateway-00000000-0000-0000-0000-000000000000", modelId: primary.modelId };
  assert.deepEqual(await tools.webSearch.execute!(query, {} as never), { query: query.query, results: [], skipped: "notConfigured" });
  active = other;
  // A missing count would normally require a paid planning call.
  assert.deepEqual(await tools.webSearch.execute!({ query: query.query }, {} as never),
    { query: query.query, results: [], skipped: "temporarilyUnavailable" });
  assert.equal(submissions.mock.callCount(), 0);
  assert.equal(await db.modelRequest.count(), 0);
  assert.equal(await db.agentStep.count({ where: { runId: run.id, state: "skipped" } }), 2);
  const restricted = await createChatToolSet({ modelRef: primary, activeModel: () => active, toolIds: [] });
  assert.equal(restricted.webSearch, undefined);
});

test("failover within a provider uses the active model's route and records that model", async t => {
  let active: ModelRef = primary;
  const { webSearch } = await createChatToolSet({ modelRef: primary, activeModel: () => active, toolIds: ["webSearch"] });
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
    requests.push(String(url));
    return Response.json({ results: [] });
  });
  active = SEARCH_MODEL_REF;
  const output = await webSearch.execute!(query, {} as never);
  assert.deepEqual(requests, ["https://api.deepseek.com/v1/tools/search"]);
  assert.equal((output as { provider: string }).provider, "deepseek-search");
  const rows = await db.modelRequest.findMany();
  assert.deepEqual(rows.map(row => [row.modelProvider, row.modelId, row.status]), [["deepseek", SEARCH_MODEL_REF.modelId, "success"]]);
});

test("a queued lookup is discarded if the active model changes before provider submission", async t => {
  const submissions = t.mock.method(globalThis, "fetch", async () => Response.json({ results: [] }));
  let active: ModelRef = SEARCH_MODEL_REF;
  const { webSearch } = await createChatToolSet({ modelRef: primary, activeModel: () => active, toolIds: ["webSearch"] });
  setSlotCapacity(async () => 1);
  t.after(() => setSlotCapacity(async () => (await getModelPreferences()).callLimits.maxConcurrent));
  const release = await acquireSlot({ priority: "foreground" });
  t.after(release);
  const result = await runInTurn({ ended: false, notify(notice) {
    if (notice.state === "queued") {
      active = primary;
      release();
    }
  } }, async () => webSearch.execute!(query, {} as never));
  assert.deepEqual(result, { query: query.query, results: [], skipped: "temporarilyUnavailable" });
  assert.equal(submissions.mock.callCount(), 0);
  assert.equal((await db.modelRequest.findFirstOrThrow()).status, "error");
  assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
});
