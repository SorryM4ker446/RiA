import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ApiError, apiErrorPayload } from "@/lib/server/api-error";
import { ImageResponseError, type LanguageModelV3 } from "@/lib/models/providers/types";
import { createDeepSeekChatModel } from "@/lib/models/providers/deepseek-chat";
import { gatewayChatModel } from "@/lib/models/providers/gateway";
import { openAIEmbedding, openAIImage } from "@/lib/models/providers/openai-media";
import type { ChatTransport } from "@/lib/models/providers/types";
import { toolStreamGuard } from "@/lib/models/providers/tool-stream";

const original = process.env;
process.env = { ...original, OPENROUTER_API_KEY: "startup-fixture" };
const { openRouterProvider } = await import("@/lib/models/providers/openrouter");
const { getModelProvider } = await import("@/lib/models/providers");
const { describeProviderError, describeProviderFailure, modelAccessError, providerAccessFailure } = await import("@/lib/models/provider-errors");
process.env = original;
beforeEach(() => { process.env = { ...original, OPENROUTER_API_KEY: "replacement-fixture" }; });
afterEach(() => { process.env = original; });

test("only explicit authentication and model access failures establish unavailability", () => {
  for (const error of [
    { statusCode: 401 },
    { cause: { lastError: { statusCode: 400, data: { error: { code: "invalid_api_key" } } } } },
    { type: "authentication_error" },
    { statusCode: 200, data: { code: 401 } },
    { type: "error", code: "api_key_revoked" },
    Object.assign(new ApiError({ code: "CONFIGURATION_ERROR", message: "Search failed" }), { accessFailure: "key" }),
  ]) assert.equal(providerAccessFailure(error), "key");
  for (const error of [
    { statusCode: 404, data: { error: { code: "model_not_found" } } },
    { statusCode: 400, responseBody: JSON.stringify({ error: { code: "model_does_not_exist" } }) },
    { statusCode: 403, data: { error: { type: "model_permission_denied" } } },
    { statusCode: 403, data: { error: { type: "permission_error", param: "model" } } },
    { type: "response.failed", data: { response: { error: { code: "model_access_denied" } } } },
  ]) assert.equal(providerAccessFailure(error), "model");
});

test("policy, endpoint, account, request and local errors cannot disable a key or model", () => {
  const loop: { cause?: unknown } = {};
  loop.cause = loop;
  for (const error of [
    null, "model_not_found", loop, { statusCode: 403 }, { statusCode: 404 }, { code: 404 },
    { statusCode: 403, data: { error: { type: "permission_error", message: "model_access_denied" } } },
    { statusCode: 403, data: { error: { code: "content_policy_violation", param: "model" } } },
    { statusCode: 403, data: { error: { code: "content_policy_violation", type: "permission_error", param: "model" } } },
    { statusCode: 403, data: { error: { code: "insufficient_quota", type: "permission_error", param: "model" } } },
    { statusCode: 404, data: { error: { type: "not_found_error", message: "model: unavailable" } } },
    { statusCode: 404, responseBody: JSON.stringify({ error: { code: "endpoint_not_found" } }) },
    { statusCode: 400, data: { error: { type: "invalid_request_error", param: "model" } } },
    { statusCode: 400, data: { error: { code: "unsupported_parameter" }, input: { code: "model_not_found" } } },
    { statusCode: 429, data: { error: { code: "insufficient_quota" } } },
    { statusCode: 402, message: "invalid_api_key" },
    { statusCode: 502, data: { error: { code: 502, metadata: { raw: { code: "invalid_api_key" } } } } },
    { statusCode: 200, data: { output: [{ error: { code: "invalid_api_key" } }] } },
    { accessFailure: "model" }, { name: "AbortError", cause: { statusCode: 401 } },
    { name: "TimeoutError", code: "model_not_found" },
    new ApiError({ code: "UNAUTHORIZED", message: "invalid_api_key" }),
    new ApiError({ code: "CONFIGURATION_ERROR", message: "Unavailable", details: { fix: "apiKeys" } }),
  ]) assert.equal(providerAccessFailure(error), undefined);
});

test("access errors point at the affected setting and do not expose the upstream diagnostic", () => {
  const ref = { providerId: "openai" as const, modelId: "gpt-4.1" };
  for (const [reason, code, fix] of [["key", "invalid_api_key", "apiKeys"], ["model", "model_access_denied", "models"]] as const) {
    const blocked = modelAccessError(reason, ref);
    assert.equal(blocked.code, "CONFIGURATION_ERROR");
    assert.deepEqual(blocked.details, { fix });
    assert.equal(providerAccessFailure(blocked), reason);
    const error = { statusCode: 403, data: { error: { code, message: "private diagnostic" } } };
    for (const describe of [describeProviderError, describeProviderFailure]) {
      const failure = describe(error, "Example");
      assert.ok(failure instanceof ApiError);
      assert.deepEqual(failure.details, { fix });
      assert.equal(providerAccessFailure(failure), reason);
      assert.equal(providerAccessFailure(describeProviderFailure(failure)), reason);
      assert.match(failure.message, /Example/);
      assert.doesNotMatch(JSON.stringify(apiErrorPayload(failure)), /private diagnostic|accessFailure/);
    }
  }
  for (const error of [
    { statusCode: 404 }, { statusCode: 403, data: { error: { type: "permission_error" } } },
    new ApiError({ code: "CONFIGURATION_ERROR", message: "Missing key", details: { fix: "apiKeys" } }),
  ]) {
    assert.equal(providerAccessFailure(describeProviderError(error)), undefined);
    assert.equal(providerAccessFailure(describeProviderFailure(error)), undefined);
  }
});

const api = { name: "Fixture", apiKey: "offline-fixture", baseURL: "https://gateway.invalid/v1" };
const image = { prompt: "Draw", n: 1, size: undefined, aspectRatio: undefined, seed: undefined, files: undefined, mask: undefined, providerOptions: {} };
const denial = { error: { code: "model_access_denied", type: "permission_error", message: "private diagnostic" } };
function events(...frames: object[]) {
  return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } });
}

async function readStream(model: LanguageModelV3, transport: ChatTransport) {
  const { stream } = await model.doStream({ prompt: [], includeRawChunks: true });
  const reader = toolStreamGuard(transport).transform(stream).getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return;
      if (part.value.type === "error") throw part.value.error;
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

test("DeepSeek keeps the refusal without echoing the provider body in HTTP, generated and streamed errors", async () => {
  for (const mode of ["http", "generate", "stream"] as const) {
    const model = createDeepSeekChatModel({
      modelId: "deepseek-example", getApiKey: () => api.apiKey,
      fetch: async () => mode === "stream" ? events(denial) : Response.json(denial, { status: mode === "http" ? 403 : 200 }),
    });
    await assert.rejects(async () => mode === "stream" ? readStream(model, { protocol: "chat-completions", sdkFormat: "normalized" }) : model.doGenerate({ prompt: [] }), error => {
      assert.equal(providerAccessFailure(error), "model", mode);
      assert.doesNotMatch(JSON.stringify(error), /private diagnostic/);
      return true;
    });
  }
});

test("OpenRouter chat and vector requests use the selected key after replacement", async t => {
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("authorization") ?? "");
    return Response.json(denial, { status: 403 });
  });
  for (const submit of [
    async () => openRouterProvider.createChatModel("example/chat").doGenerate({ prompt: [] }),
    async () => openRouterProvider.createEmbeddingModel!("example/embed").doEmbed({ values: ["example"] }),
  ]) await assert.rejects(submit, error => providerAccessFailure(error) === "model");
  assert.deepEqual(seen, ["Bearer replacement-fixture", "Bearer replacement-fixture"]);
});

test("image adapters keep the access evidence and the charge even on ambiguous billing", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...denial, usage: { cost: 0.01 } }, { status: 403 }));
  for (const model of [openRouterProvider.createImageModel!("example/image"), openAIImage(api, "image")]) {
    await assert.rejects(async () => model.doGenerate(image), error => {
      assert.ok(error instanceof ImageResponseError);
      assert.equal(error.billingUncertain, true);
      assert.ok(error.measurement.providerMetadata);
      assert.equal(providerAccessFailure(error), "model");
      assert.doesNotMatch(JSON.stringify(error), /private diagnostic/);
      return true;
    });
  }
});

test("a missing OpenRouter key is local configuration and sends no request in any mode", async t => {
  process.env.OPENROUTER_API_KEY = "  ";
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected request"));
  for (const submit of [
    async () => openRouterProvider.createImageModel!("example/image").doGenerate(image),
    async () => openRouterProvider.createChatModel("example/chat").doGenerate({ prompt: [] }),
    async () => openRouterProvider.createEmbeddingModel!("example/embed").doEmbed({ values: ["example"] }),
  ]) await assert.rejects(submit, error => error instanceof ApiError && providerAccessFailure(error) === undefined);
  assert.equal(fetch.mock.callCount(), 0);
});

test("direct clients follow each configured account while a compatible draft uses only its own key", async t => {
  const sent: [string, string | null, string | null][] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push([new URL(String(input)).hostname, headers.get("authorization"), headers.get("x-api-key")]);
    return Response.json({ error: { message: "Rejected" } }, { status: 401 });
  });
  delete process.env.DEEPSEEK_BASE_URL;
  for (const account of ["first", "second"]) {
    process.env.OPENAI_API_KEY = " openai-" + account + " ";
    process.env.ANTHROPIC_API_KEY = "anthropic-" + account;
    process.env.DEEPSEEK_API_KEY = "deepseek-" + account;
    process.env.OPENROUTER_API_KEY = "router-" + account;
    for (const model of [
      getModelProvider("openai").createChatModel("gpt-4.1"),
      getModelProvider("anthropic").createChatModel("claude-example"),
      getModelProvider("deepseek").createChatModel("deepseek-example"),
      openRouterProvider.createChatModel("example/chat"),
      gatewayChatModel({ ...api, protocol: "messages" }, "example"),
      gatewayChatModel({ ...api, protocol: "responses" }, "example"),
    ]) await assert.rejects(async () => model.doGenerate({ prompt: [] }), error => providerAccessFailure(error) === "key");
    assert.deepEqual(sent.splice(0), [
      ["api.openai.com", "Bearer openai-" + account, null],
      ["api.anthropic.com", null, "anthropic-" + account],
      ["api.deepseek.com", "Bearer deepseek-" + account, null],
      ["openrouter.ai", "Bearer router-" + account, null],
      ["gateway.invalid", null, api.apiKey],
      ["gateway.invalid", "Bearer " + api.apiKey, null],
    ]);
  }
});

test("a compatible embeddings endpoint can reject a model with an HTTP 200 error envelope", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json(denial));
  await assert.rejects(async () => openAIEmbedding(api, "embed").doEmbed({ values: ["example"] }),
    error => providerAccessFailure(error) === "model");
});

test("SSE refusals keep their meaning across protocols before output or after the stream starts", async t => {
  let frames: object[] = [];
  t.mock.method(globalThis, "fetch", async () => events(...frames));
  const messages = gatewayChatModel({ ...api, protocol: "messages" }, "example");
  const chat = gatewayChatModel({ ...api, protocol: "chat-completions" }, "example");
  const responses = gatewayChatModel({ ...api, protocol: "responses" }, "example");
  const router = openRouterProvider.createChatModel("example/chat");
  const text = { id: "chat-1", model: "example", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] };
  for (const start of [false, true]) {
    for (const model of [chat, router]) {
      frames = [...(start ? [text] : []), denial];
      await assert.rejects(() => readStream(model, model === router ? openRouterProvider : { protocol: "chat-completions" }), error => providerAccessFailure(error) === "model");
    }
    frames = [
      ...(start ? [{ type: "message_start", message: { id: "msg", type: "message", role: "assistant", model: "example",
        content: [], usage: { input_tokens: 2, output_tokens: 1 } } }] : []),
      { type: "error", error: { type: "authentication_error", message: "Rejected" } },
    ];
    await assert.rejects(() => readStream(messages, { protocol: "messages" }), error => providerAccessFailure(error) === "key");
    frames[frames.length - 1] = { type: "error", error: { type: "model_access_denied", message: "Rejected" } };
    await assert.rejects(() => readStream(messages, { protocol: "messages" }), error => providerAccessFailure(error) === "model");
    frames = [
      { type: "response.created", response: { id: "res", created_at: 123, model: "example" } },
      ...(start ? [{ type: "response.output_text.delta", item_id: "item", output_index: 0, content_index: 0, delta: "hi", sequence_number: 1 }] : []),
      { type: "response.failed", sequence_number: 2, response: { id: "res", status: "failed", ...denial } },
    ];
    await assert.rejects(() => readStream(responses, { protocol: "responses" }), error => providerAccessFailure(error) === "model");
    frames[frames.length - 1] = { type: "error", sequence_number: 2, code: "model_access_denied", message: "Rejected" };
    await assert.rejects(() => readStream(responses, { protocol: "responses" }), error => providerAccessFailure(error) === "model");
  }
});

test("a late Responses failure belonging to another completion cannot disable this account", async t => {
  const model = gatewayChatModel({ ...api, protocol: "responses" }, "example");
  t.mock.method(globalThis, "fetch", async () => events(
    { type: "response.created", response: { id: "res", created_at: 123, model: "example" } },
    { type: "response.output_text.delta", item_id: "item", output_index: 0, delta: "hi" },
    { type: "response.failed", sequence_number: 2, response: { id: "different", status: "failed",
      error: { code: "invalid_api_key", message: "Rejected" } } },
  ));
  await assert.rejects(() => readStream(model, { protocol: "responses" }), error => providerAccessFailure(error) === undefined);
});
