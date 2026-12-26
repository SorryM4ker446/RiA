import assert from "node:assert/strict";
import { after, test } from "node:test";
import { tool } from "ai";
import { z } from "zod";
import { createTestDatabase } from "../helpers/database";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, providerState, resetProviderState } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
process.env.APP_RUNTIME = "test";
process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
const { db } = await import("@/db");
const { contextBudget } = await import("@/lib/models/context-budget");
const { createCompactionAllowance, summarizeWithInternalAgent, summaryCapacity } = await import("@/lib/chat/task-summary");
after(async () => { await db.$disconnect(); cleanup(); });

test("losing access to a conversation stops the record summary fallback too", async t => {
  await seedTestModelPreferences(db);
  const { observeLanguageModel } = await import("@/lib/models/observe-language");
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  t.after(resetProviderState);
  const stopped = new Error("Lost access to the conversation");
  const allowance = createCompactionAllowance(3);
  let checks = 0;
  await assert.rejects(summarizeWithInternalAgent({
    main: CHAT_MODEL_REF, records: ["record evidence"], allowance,
    conversation: { system: "system", messages: [{ role: "user", content: "conversation evidence" }], tools: {} },
    beforeSubmit: async () => { checks++; throw stopped; },
  }), stopped);
  assert.equal(checks, 1);
  assert.equal(allowance.remaining, 2);
});

test("summary inputs reserve only the extra output space the handoff needs", () => {
  for (const contextLength of [4096, 12_000, 1_000_000]) {
    const budget = contextBudget({ contextLength });
    const capacity = summaryCapacity(budget);
    assert.equal(capacity.inputTokens + Math.max(budget.outputTokens, capacity.outputTokens) + budget.safetyTokens, contextLength);
  }
});

test("a small window can summarize records when the conversation's tool schema would overflow", async t => {
  const settings = await seedTestModelPreferences(db);
  settings.contextLimits = { [`openrouter:${CHAT_MODEL_REF.modelId}`]: { contextLength: 4096, maxOutputTokens: 2048 } };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  const prompts: string[] = [];
  t.mock.method(languageModel, "doGenerate", async options => {
    prompts.push(JSON.stringify(options.prompt));
    return { content: [{ type: "text", text: "Handoff." }], finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 20, text: 20, reasoning: 0 } }, warnings: [] };
  });
  const identifier = "item-0123456789".repeat(14);
  for (const repeats of [1, 1000]) {
    const allowance = createCompactionAllowance(1);
    await summarizeWithInternalAgent({ main: CHAT_MODEL_REF, records: ["record evidence", identifier], allowance,
      conversation: { system: "system", messages: [{ role: "user", content: "conversation evidence" }],
        tools: { lookup: tool({ inputSchema: z.object({ query: z.string().describe("example ".repeat(repeats)) }) }) } } });
    assert.equal(allowance.remaining, 0);
    assert.equal(allowance.exhausted, false);
  }
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /conversation evidence/);
  assert.match(prompts[1], /record evidence/);
  assert.ok(prompts[1].includes(identifier), "a long identifier survives internal sizing boundaries intact");
});
