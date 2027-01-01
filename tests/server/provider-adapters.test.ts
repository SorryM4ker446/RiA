import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { modelChoiceLabels } from "@/features/models/model-label";
import { credentialName, inheritedName, reservedName } from "@/lib/terminal/environment-policy";
import { credentialRevisionEnv, providerCredentials, supportsDirectProbe } from "../../electron/model-providers";
import { getModelProvider } from "@/lib/models/providers";
import { canReplayReasoning, projectReasoning, readReasoningReplay, reasoningOrigin, reasoningReplayMetadata, reasoningReplaySchema, tagReasoningPart } from "@/lib/models/reasoning-replay";
import { describeProviderError, describeProviderStatus, providerStatusOf } from "@/lib/models/provider-errors";

const provider = getModelProvider("openai");
const signal = new AbortController().signal;
const ref = { providerId: "openai", modelId: "gpt-5.4" } as const;
const env = process.env;
beforeEach(() => {
  process.env = { ...env, OPENAI_API_KEY: " offline-fixture ", OPENAI_BASE_URL: "https://elsewhere.invalid", ANTHROPIC_API_KEY: "other-fixture" };
});
afterEach(() => { process.env = env; });

test("every registered adapter matches the desktop preset, including all supported probe modes", () => {
  for (const preset of providerCredentials) {
    const adapter = getModelProvider(preset.id);
    assert.equal(adapter.id, preset.id);
    assert.equal(adapter.protocol, preset.protocol);
    assert.equal(adapter.displayName, preset.displayName);
    assert.deepEqual(adapter.offeredModes, preset.modes);
    assert.equal(typeof adapter.createProbe === "function", supportsDirectProbe(preset.id));
    const probe = adapter.createProbe?.("offline-fixture");
    for (const mode of adapter.offeredModes) {
      const make = mode === "embedding" ? "createEmbeddingModel" : mode === "image" ? "createImageModel" : "createChatModel";
      assert.equal(typeof adapter[make], "function");
      if (probe) assert.equal(typeof probe[make], "function");
    }
  }
});

test("provider credentials have unique storage and never qualify for terminal inheritance", () => {
  const envNames = providerCredentials.flatMap(preset => [preset.apiKeyEnv.toUpperCase(), credentialRevisionEnv(preset.id)]);
  assert.equal(new Set(envNames).size, envNames.length, "key and revision variables must be distinct even on Windows");
  for (const field of ["apiKeyEnv", "input", "clear", "stored", "configured"] as const) {
    const names = providerCredentials.map(provider => provider[field].toLowerCase());
    assert.equal(new Set(names).size, names.length, field);
  }
  for (const { apiKeyEnv } of providerCredentials) {
    assert.doesNotMatch(apiKeyEnv, inheritedName);
    assert.ok(credentialName.test(apiKeyEnv) || reservedName.test(apiKeyEnv));
  }
});

test("OpenAI requires its own key and does not read the catalog without it", async t => {
  const sent = t.mock.method(globalThis, "fetch", () => assert.fail());
  process.env.OPENAI_API_KEY = " ";
  assert.equal(provider.isConfigured(), false);
  assert.throws(() => provider.createChatModel(ref.modelId), { code: "CONFIGURATION_ERROR", details: { fix: "apiKeys" } });
  await assert.rejects(provider.fetchCatalog("chat", signal), { reason: "unauthorized" });
  assert.equal(sent.mock.callCount(), 0);
});

test("OpenAI intersects account access with supported Responses families and snapshots", async t => {
  const ids = ["gpt-4.1-mini", "gpt-5", "gpt-5.4-2026-03-05", "gpt-6-luna", "gpt-6-luna-2026-09-01", "gpt-5.4-audio",
    "gpt-image-1", "text-embedding-3-small", "gpt-unlisted", "gpt-6-luna"];
  const sent = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/models");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), "Bearer offline-fixture");
    assert.equal(headers.has("x-api-key"), false);
    assert.equal(init.redirect, "error");
    assert.equal(init.signal, signal);
    return Response.json({ data: [...ids.map(id => ({ id, object: "model" })), {}] });
  });
  const { models, invalidRows } = await provider.fetchCatalog("chat", signal);
  assert.equal(invalidRows, 2);
  assert.deepEqual(models.map(model => model.modelId), ids.slice(0, 5));
  assert.ok(models.every(model => model.supportsTools && model.supportsImageInput && !model.providerSearch));
  const off = { enabled: false, effort: null };
  const max = { enabled: true, effort: "max" } as const;
  assert.equal(provider.reasoningOptions!(max, models[0]), undefined);
  assert.equal(provider.reasoningOptions!(off, models[1]), undefined);
  assert.deepEqual(provider.reasoningOptions!(max, models[1]), { openai: { reasoningEffort: "high" } });
  assert.deepEqual(provider.reasoningOptions!(off, models[2]), { openai: { reasoningEffort: "none" } });
  assert.equal(provider.reasoningOptions!({ enabled: true, effort: null }, models[3]), undefined);
  assert.deepEqual(provider.reasoningOptions!(max, models[3]), { openai: { reasoningEffort: "max" } });
  assert.deepEqual(provider.reasoningOptions!(off, models[3]), { openai: { reasoningEffort: "none" } });
  assert.equal(provider.reasoningOptions!(off, models[4]), undefined);
  sent.mock.mockImplementation(async () => Response.json({ data: [{ id: "gpt-image-1" }] }));
  await assert.rejects(provider.fetchCatalog("chat", signal), { reason: "emptyCatalog" });
  sent.mock.mockImplementation(async () => Response.json({ error: "private error details" }, { status: 401 }));
  await assert.rejects(provider.fetchCatalog("chat", signal), { reason: "unauthorized", message: "401" });
});

test("only the originating Responses model may replay encrypted reasoning, never a provider without a protocol", () => {
  const snapshot = "gpt-5.4-2026-03-05";
  const origin = reasoningOrigin(ref, snapshot, randomUUID())!;
  const openai = { itemId: "rs_test", reasoningEncryptedContent: "opaque" };
  const replay = reasoningReplaySchema.parse({ origin, openai });
  assert.deepEqual(readReasoningReplay(reasoningReplayMetadata(replay)), replay);
  assert.equal(readReasoningReplay({ openai }), undefined);
  assert.equal(canReplayReasoning(replay, ref), true);
  assert.equal(canReplayReasoning(replay, { ...ref, modelId: "gpt-5.4-2026-03-06" }), false);
  const other = { ...ref, providerId: "anthropic" } as const;
  assert.equal(reasoningOrigin(other, other.modelId, randomUUID()), undefined);
  assert.equal(canReplayReasoning(replay, other), false);
  const providerOptions = reasoningReplayMetadata(replay);
  const projected = projectReasoning([{ role: "assistant", content: [
    { type: "reasoning", text: "", providerOptions }, { type: "text", text: "visible", providerOptions },
  ] }], other, true);
  assert.deepEqual(JSON.parse(JSON.stringify(projected)), [{ role: "assistant", content: [{ type: "text", text: "visible" }] }]);
});

test("compatible adapters can label visible reasoning without enabling native replay or overriding hidden work", () => {
  for (const protocol of ["responses", "messages"] as const) {
    const part = { type: "reasoning" as const, text: "Visible", providerMetadata: {
      riaDisplay: { reasoning: "full" }, ...(protocol === "responses"
        ? { openai: { reasoningEncryptedContent: "opaque" } } : { anthropic: { signature: "private" } }),
    } };
    const result = tagReasoningPart(part, undefined, protocol);
    assert.deepEqual(result.providerMetadata, { riaDisplay: { reasoning: "full", ...(protocol === "responses" && { hidden: true }) } });
    assert.equal(readReasoningReplay(result.providerMetadata), undefined);
  }
});

test("an orphaned Responses summary cannot borrow ciphertext from a different response or connection", () => {
  const itemId = "rs_reused";
  const id = randomUUID();
  const origin = reasoningOrigin(ref, ref.modelId, id, "a".repeat(43))!;
  const part = (text: string, source: typeof origin, cipher?: string) => ({
    type: "reasoning" as const, text, providerOptions: reasoningReplayMetadata({ origin: source,
      openai: { itemId, ...(cipher && { reasoningEncryptedContent: cipher }) } }),
  });
  const projected = projectReasoning([{ role: "assistant", content: [
    part("different", { ...origin, responseId: randomUUID() }),
    part("stale", { ...origin, connectionTag: "b".repeat(43) }),
    part("first", origin), part("last", origin, "cipher"),
  ] }], ref, true, () => "a".repeat(43));
  assert.deepEqual(projected[0].content.map(part => part.text), ["first", "last"]);
  assert.deepEqual(projectReasoning([{ role: "assistant", content: [part("alone", origin)] }], ref, true), []);
});

test("duplicate names in selectors include the gateway and, when necessary, the snapshot ID", () => {
  const entries = [
    { ...ref, name: "Shared" }, { ...ref, name: "Shared", modelId: "snapshot" },
    { providerId: "openrouter", modelId: "openai/shared", name: "Shared" },
    { providerId: "deepseek", modelId: "own", name: "Distinct" },
  ] as const;
  assert.deepEqual(entries.map(modelChoiceLabels(entries)), ["Shared · OpenAI · gpt-5.4", "Shared · OpenAI · snapshot", "Shared · OpenRouter", "Distinct"]);
});

test("quota exhaustion retains the actual HTTP status but explains the billing refusal", () => {
  const error = { lastError: { statusCode: 429, data: { error: { code: "insufficient_quota" } } } };
  assert.equal(providerStatusOf(error), 429);
  assert.equal(describeProviderError(error, "OpenAI").message, describeProviderStatus(402, "OpenAI").message);
  assert.equal(describeProviderError({ statusCode: 429 }, "OpenAI").message, describeProviderStatus(429, "OpenAI").message);
});
