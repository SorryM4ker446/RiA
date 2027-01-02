import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isGatewayId, modelProviders, providerIds } from "../../electron/model-providers.ts";
import { configuredRealKey, realProvider } from "../helpers/real-provider.ts";

const gateway = {
  RIA_REAL_PROVIDER: "gateway", RIA_REAL_MODEL: "local-chat",
  RIA_REAL_PROTOCOL: "responses", RIA_REAL_BASE_URL: "https://example.invalid/v1/",
};
const prices = { RIA_REAL_INPUT_PER_MILLION: "1", RIA_REAL_OUTPUT_PER_MILLION: "2" };

test("real runs use only the selected preset's key, with an explicit run override", t => {
  const root = mkdtempSync(join(tmpdir(), "ria-provider-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const env = Object.fromEntries(providerIds.map(id => [modelProviders[id].apiKeyEnv, "session-" + id]));
  writeFileSync(join(root, ".env"), [
    "RIA_REAL_API_KEY=unscoped", ...providerIds.map(id => modelProviders[id].apiKeyEnv + '="file-' + id + '" # local'),
  ].join("\r\n"));
  for (const id of providerIds) {
    const { provider } = realProvider({ RIA_REAL_PROVIDER: id, RIA_REAL_MODEL: "chat" });
    assert.equal(provider, id);
    assert.equal(configuredRealKey(provider, {}, root), "file-" + id);
    assert.equal(configuredRealKey(provider, env, root), "session-" + id);
    assert.equal(configuredRealKey(provider, { ...env, RIA_REAL_API_KEY: "override" }, root), "override");
  }
  writeFileSync(join(root, ".env.local"), "OPENAI_API_KEY=local\nANTHROPIC_API_KEY=\n");
  assert.equal(configuredRealKey("openai", {}, root), "local");
  assert.equal(configuredRealKey("anthropic", {}, root), undefined);
  assert.equal(configuredRealKey("deepseek", {}, root), "file-deepseek");
  assert.throws(() => configuredRealKey("openai", { OPENAI_API_KEY: "bad key" }, root), /configured key/);
  const { provider } = realProvider(gateway);
  assert.equal(configuredRealKey(provider, env, root), undefined);
  assert.equal(configuredRealKey(provider, { RIA_REAL_API_KEY: "dedicated" }, root), "dedicated");
});

test("gateway resume identity includes the normalized API root and protocol, without a key or URL", () => {
  const ids = new Set();
  for (const protocol of ["responses", "messages", "chat-completions"]) {
    const settings = { ...gateway, RIA_REAL_PROTOCOL: protocol };
    const { provider, gateway: connection } = realProvider(settings);
    assert.ok(isGatewayId(provider));
    assert.equal(connection.baseURL, "https://example.invalid/v1");
    assert.equal(connection.protocol, protocol);
    assert.equal(realProvider({ ...settings, RIA_REAL_PROVIDER: provider, RIA_REAL_BASE_URL: connection.baseURL }).provider, provider);
    assert.throws(() => realProvider({ ...settings, RIA_REAL_PROVIDER: provider, RIA_REAL_BASE_URL: "https://example.invalid/other" }), /changed/);
    ids.add(provider);
  }
  assert.equal(ids.size, 3);
  for (const url of ["http://example.invalid", "https://user@example.invalid", "https://example.invalid/v1/messages", "https://example.invalid/?x"]) {
    assert.throws(() => realProvider({ ...gateway, RIA_REAL_BASE_URL: url }), /Invalid gateway/);
  }
  for (const name of ["openai", "unknown"]) assert.throws(() => realProvider({ ...gateway, RIA_REAL_PROVIDER: name }));
  assert.throws(() => realProvider({ ...gateway, RIA_REAL_PROTOCOL: "unsupported" }));
  assert.throws(() => realProvider({ ...gateway, RIA_REAL_MODEL: " " }));
});

test("image modes and optional gateway observations follow RiA registration rules", () => {
  const image = { RIA_REAL_MODEL: "chat", RIA_REAL_IMAGE_MODEL: "draw" };
  for (const provider of providerIds) {
    const select = () => realProvider({ ...image, RIA_REAL_PROVIDER: provider });
    if (provider === "openai" || provider === "openrouter") assert.equal(select().imageModelId, "draw");
    else assert.throws(select, /image generation/);
  }
  const checks = { basic: true, stream: true, tools: true, result: true, image: null, toolImage: false };
  const selected = realProvider({ ...gateway, ...image, RIA_REAL_IMAGE_EDITING: "true",
    RIA_REAL_GATEWAY_CHECKS: JSON.stringify(checks), RIA_REAL_IMAGE_PER_REQUEST: "0.03", ...prices });
  assert.deepEqual(selected.gateway.modelChecks, [{ modelId: "chat", checks }]);
  assert.equal(selected.gateway.imageEditing, true);
  assert.equal(selected.imageRate, 0.03);
  assert.deepEqual(selected.rates, { inputPerMillion: 1, outputPerMillion: 2, perRequest: null });
  assert.equal(realProvider(gateway).gateway.modelChecks, undefined);
  assert.throws(() => realProvider({ ...gateway, ...image, RIA_REAL_PROTOCOL: "messages" }));
  assert.throws(() => realProvider({ ...gateway, RIA_REAL_IMAGE_EDITING: "true" }));
  for (const json of ["{", "null", '{"image":true}']) assert.throws(() => realProvider({ ...gateway, RIA_REAL_GATEWAY_CHECKS: json }));
});

test("incomplete or invalid prices fail before dispatch and cannot override OpenRouter billing", () => {
  assert.throws(() => realProvider({ ...gateway, RIA_REAL_INPUT_PER_MILLION: "1" }), /both/);
  for (const price of ["Infinity", "0", "-1", "1e99", "invalid"]) {
    assert.throws(() => realProvider({ ...gateway, ...prices, RIA_REAL_OUTPUT_PER_MILLION: price }));
    assert.throws(() => realProvider({ ...gateway, RIA_REAL_IMAGE_MODEL: "draw", RIA_REAL_IMAGE_PER_REQUEST: price }));
  }
  const router = { RIA_REAL_PROVIDER: "openrouter", RIA_REAL_MODEL: "chat" };
  assert.throws(() => realProvider({ ...router, ...prices }), /OpenRouter/);
  assert.throws(() => realProvider({ ...router, RIA_REAL_IMAGE_MODEL: "draw", RIA_REAL_IMAGE_PER_REQUEST: "1" }), /OpenRouter/);
});
