import assert from "node:assert/strict";
import { test } from "node:test";
import { generateText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { usageCost } from "@/lib/models/usage";

const rate = { inputPerMillion: 1, outputPerMillion: 3, perRequest: null, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2 };
const usage = {
  inputTokens: { total: 100, noCache: 80, cacheRead: 20, cacheWrite: 30 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
};

test("absent OpenRouter usage stays unknown in provider and SDK records, while explicit zeros survive", async () => {
  for (const reported of [
    undefined,
    { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
    { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: 0 },
  ]) {
    const model = createOpenRouter({
      apiKey: "offline-fixture-placeholder",
      fetch: async () => Response.json({ id: "fixture", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "answer" } }], usage: reported }),
    })("example/model");
    const direct = await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] });
    const result = await generateText({ model, prompt: "hello", maxRetries: 0 });
    for (const sample of [direct, result.steps[0], result]) {
      const priced = usageCost("chat", sample.usage, sample.providerMetadata, rate);
      assert.equal(priced.inputTokens, reported?.prompt_tokens ?? null);
      assert.equal(priced.outputTokens, reported?.completion_tokens ?? null);
      assert.equal(priced.costUsd, reported ? reported.cost ?? 10 / 1_000_000 : null);
      assert.equal(priced.costSource, reported ? reported.cost === 0 ? "provider" : "configured" : "unknown");
    }
  }
});

test("cache writes are billed once in both provider usage and SDK step usage", async () => {
  const model = new MockLanguageModelV3({ doGenerate: async () => ({
    content: [{ type: "text", text: "answer" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
  }) });
  const result = await generateText({ model, prompt: "hello" });
  for (const sample of [usage, result.steps[0].usage, result.usage]) {
    const priced = usageCost("chat", sample, {}, rate);
    assert.equal(priced.cacheReadTokens, 20);
    assert.equal(priced.cacheWriteTokens, 30);
    assert.equal(priced.costUsd, (50 + 2 + 60 + 30) / 1_000_000);
    assert.equal(priced.costSource, "configured");
  }
});

test("cache pricing uses the same total whether fresh input includes writes or excludes them", () => {
  for (const noCache of [undefined, 50, 80]) {
    const sample = { ...usage, inputTokens: { ...usage.inputTokens, noCache } };
    assert.equal(usageCost("chat", sample, {}, { inputPerMillion: 1, outputPerMillion: 3, perRequest: null }).costUsd, 130 / 1_000_000);
    assert.equal(usageCost("chat", sample, {}, { ...rate, cacheWritePerMillion: 0 }).costUsd, 82 / 1_000_000);
  }
});

test("missing totals and impossible cache splits leave configured cost unknown while honoring provider cost", () => {
  for (const total of [undefined, 49]) {
    const sample = { ...usage, inputTokens: { ...usage.inputTokens, total } };
    const estimate = usageCost("chat", sample, {}, rate);
    assert.equal(estimate.costUsd, null);
    assert.equal(estimate.costSource, "unknown");
    const measured = usageCost("chat", sample, { openrouter: { usage: { cost: 0 } } }, rate);
    assert.equal(measured.costUsd, 0);
    assert.equal(measured.costSource, "provider");
  }
});
