import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { continueTruncated } from "@/lib/models/continuation";
import { anthropicProvider as provider } from "@/lib/models/providers/anthropic";
import { projectReasoning } from "@/lib/models/reasoning-replay";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";

const modelId = "claude-test";
const signal = new AbortController().signal;

const env = process.env;
beforeEach(() => {
  process.env = { ...env, ANTHROPIC_API_KEY: "  test-anthropic  ", ANTHROPIC_AUTH_TOKEN: "other-token",
    ANTHROPIC_BASE_URL: "https://elsewhere.invalid", OPENAI_API_KEY: "other-key" };
});
afterEach(() => { process.env = env; });

function checkRequest(url: string, init: RequestInit, path: string) {
  assert.equal(url, `https://api.anthropic.com/v1/${path}`);
  const headers = new Headers(init.headers);
  assert.equal(headers.get("x-api-key"), "test-anthropic");
  assert.equal(headers.get("anthropic-version"), "2023-06-01");
  assert.equal(headers.has("authorization"), false);
  assert.equal(init.redirect, "error");
  assert.equal(init.cache, "no-store");
  assert.equal(init.signal, signal);
}

test("Anthropic requires its own key for the model list and Messages", async t => {
  const sent = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  assert.equal(provider.isConfigured(), true);
  process.env.ANTHROPIC_API_KEY = "  ";
  assert.equal(provider.isConfigured(), false);
  await assert.rejects(provider.fetchCatalog("chat", signal), { reason: "unauthorized" });
  assert.throws(() => provider.createChatModel(modelId), { code: "CONFIGURATION_ERROR", details: { fix: "apiKeys" } });
  assert.equal(sent.mock.callCount(), 0);
});

test("Anthropic maps the full model list and keeps unknown capabilities distinct", async t => {
  const row = {
    type: "model", id: modelId, display_name: "Claude Test", max_input_tokens: 200000, max_tokens: 8192,
    capabilities: { server_tools: { supported: false }, image_input: { supported: true },
      thinking: { supported: true, types: { disabled: { supported: false } } } },
  };
  const requests = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (String(url).includes("after_id")) {
      checkRequest(url, init, `models?limit=1000&after_id=${modelId}`);
      return Response.json({ has_more: false, data: [row, { type: "model", id: "claude-other" }] });
    }
    checkRequest(url, init, "models?limit=1000");
    return Response.json({ has_more: true, last_id: modelId, data: [
      { ...row, id: "author/model" }, { ...row, id: "old", lifecycle: "retired" }, row,
    ] });
  });
  const { models, invalidRows } = await provider.fetchCatalog("chat", signal);
  assert.equal(requests.mock.callCount(), 2);
  assert.equal(invalidRows, 3);
  assert.deepEqual(models.map(model => model.modelId), [modelId, "claude-other"]);
  assert.deepEqual(models[0], {
    providerId: "anthropic", modelId, name: "Claude Test", description: "", modes: ["chat"], outputs: ["text"],
    supportsTools: true, supportsImageInput: true, providerSupportsImageInput: true, endpointImageInput: null,
    providerSearch: false, supportsWebSearch: false, reasoning: { mandatory: true }, contextLength: 200000, maxOutputTokens: 8192, pricing: {},
  });
  assert.equal(models[1].contextLength, null);
  assert.equal(models[1].supportsImageInput, false);
  assert.equal(models[1].providerSupportsImageInput, undefined);
  assert.equal(models[1].supportsWebSearch, undefined);
  const off = { enabled: false, effort: null };
  assert.equal(provider.reasoningOptions(off, models[0]), undefined);
  assert.equal(provider.reasoningOptions(off, models[1]), undefined);
  assert.deepEqual(provider.reasoningOptions(off, { reasoning: { mandatory: false } }), { anthropic: { thinking: { type: "disabled" } } });
});

test("Anthropic distinguishes a hosted search denial from client tools, implicit search and a missing capability", async t => {
  const server = { supported: true };
  const cases = [{ ...server, web_search: { supported: false } }, server, { ...server, web_search: { supported: true } }];
  t.mock.method(globalThis, "fetch", async () => Response.json({ has_more: false, data: cases.map((server_tools, index) => ({
    type: "model", id: "claude-" + index, capabilities: { server_tools },
  })) }));
  const { models } = await provider.fetchCatalog("chat", signal);
  assert.deepEqual(models.map(model => model.supportsWebSearch), [false, undefined, true]);
  assert.ok(models.every(model => model.supportsTools && !model.providerSearch));
});

test("Anthropic sends only supported effort levels and preserves the model default", async t => {
  let request: { output_config?: { effort?: string } } | undefined;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "GET") return Response.json({ has_more: false, data: [{
      id: modelId, type: "model", capabilities: {
        thinking: { supported: true, types: { disabled: { supported: false } } },
        effort: { supported: true, low: { supported: true }, xhigh: { supported: true }, max: { supported: false } },
      },
    }] });
    request = JSON.parse(String(init.body));
    return Response.json({ type: "message", id: "msg_2", model: modelId, stop_reason: "end_turn",
      content: [{ type: "text", text: "Done" }], usage: { input_tokens: 3, output_tokens: 2 } });
  });
  const [model] = (await provider.fetchCatalog("chat", signal)).models;
  assert.deepEqual(model.reasoning, { mandatory: true, efforts: ["low", "xhigh"] });
  assert.equal(provider.reasoningOptions({ enabled: true, effort: null }, model), undefined);
  assert.equal(provider.reasoningOptions({ enabled: false, effort: "max" }, model), undefined);
  await provider.createChatModel(modelId).doGenerate({
    prompt: [{ role: "user", content: [{ type: "text", text: "Inspect" }] }],
    providerOptions: provider.reasoningOptions({ enabled: true, effort: "max" }, model),
  });
  assert.equal(request?.output_config?.effort, "xhigh");
});

test("an incomplete Anthropic catalog never replaces the saved list", async t => {
  const page = { has_more: true, data: [{ type: "model", id: modelId }], last_id: modelId };
  const sent = t.mock.method(globalThis, "fetch", async () => Response.json(page));
  await assert.rejects(provider.fetchCatalog("chat", signal), { reason: "invalidShape" });
  assert.equal(sent.mock.callCount(), 2);
  sent.mock.mockImplementation(async () => Response.json({ error: "sensitive" }, { status: 403 }));
  sent.mock.mockImplementationOnce(async () => Response.json(page));
  await assert.rejects(provider.fetchCatalog("chat", signal), { reason: "unauthorized", message: "403" });
});

const tool = { type: "function", name: "inspect", inputSchema: { type: "object", properties: { page: { type: "integer" } } } } as const;
const toolUse = { type: "tool_use", id: "call_1", name: tool.name, input: { page: 3 } };

test("explicit effort enables supported adaptive thinking across tool steps without replaying partial signed blocks", async t => {
  const id = "claude-sonnet-4-6";
  let turns = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "GET") return Response.json({ has_more: false, data: [{
      id, type: "model", capabilities: {
        thinking: { supported: true, types: { disabled: { supported: true }, adaptive: { supported: true } } },
        effort: { supported: true, high: { supported: true } },
      },
    }] });
    const body = JSON.parse(String(init.body));
    assert.deepEqual(body.thinking, { type: "adaptive" });
    assert.equal(body.output_config.effort, "high");
    if (!turns++) return Response.json({ type: "message", id: "msg_1", model: id, stop_reason: "tool_use",
      content: [{ type: "thinking", thinking: "private-block", signature: "signed-value" }, toolUse],
      usage: { input_tokens: 5, output_tokens: 8 } });
    assert.deepEqual(body.messages[1].content, [toolUse]);
    assert.equal(body.messages[2].content[0].tool_use_id, toolUse.id);
    assert.doesNotMatch(String(init.body), /private-block|signed-value/);
    return Response.json({ type: "message", id: "msg_2", model: id, stop_reason: "end_turn",
      content: [{ type: "text", text: "Done" }], usage: { input_tokens: 3, output_tokens: 2 } });
  });
  const [row] = (await provider.fetchCatalog("chat", signal)).models;
  assert.deepEqual(row.reasoning, { mandatory: false, adaptive: true, efforts: ["high"] });
  assert.equal(provider.reasoningOptions({ enabled: true, effort: null }, row), undefined);
  assert.deepEqual(provider.reasoningOptions({ enabled: false, effort: "max" }, row), { anthropic: { thinking: { type: "disabled" } } });
  const model = provider.createChatModel(id);
  const providerOptions = provider.reasoningOptions({ enabled: true, effort: "max" }, row);
  const prompt: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "Inspect" }] }];
  const { content: [reasoning, call] } = await model.doGenerate({ prompt, tools: [tool], providerOptions });
  assert.ok(reasoning.type === "reasoning" && call.type === "tool-call");
  assert.equal(reasoning.providerMetadata?.anthropic?.signature, "signed-value");
  prompt.push({ role: "assistant", content: [
    { type: "reasoning", text: reasoning.text, providerOptions: reasoning.providerMetadata },
    { type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) },
  ] }, { role: "tool", content: [{ type: "tool-result", toolCallId: toolUse.id, toolName: tool.name,
    output: { type: "text", value: "Inspected" } }] });
  await model.doGenerate({ prompt: projectReasoning(prompt, row, true), tools: [tool], providerOptions });
  assert.equal(turns, 2);
});

const events = [
  { type: "message_start", message: { type: "message", id: "msg_1", role: "assistant", model: modelId,
    usage: { input_tokens: 12, cache_read_input_tokens: 4, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { ...toolUse, input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"page":' } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '3}' } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
  { type: "message_stop" },
];
function streamResponse(parts: typeof events) {
  return new Response(parts.map(part => `event: ${part.type}\ndata: ${JSON.stringify(part)}\n\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

async function streamTool() {
  const model = provider.createChatModel(modelId);
  const params: Parameters<typeof model.doStream>[0] = {
    prompt: [{ role: "user", content: [{ type: "text", text: "Inspect" }, { type: "file", mediaType: "image/png", data: "AQID" }] }],
    tools: [tool], abortSignal: signal, maxOutputTokens: 200,
  };
  const { stream } = await model.doStream(params);
  // The SDK can emit tool-call at content_block_stop, before final usage and
  // message_stop. Check the stream that RiA passes to its tool executor.
  const parts = [];
  const reader = continueTruncated(stream, params, () => assert.fail("unexpected continuation")).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return parts;
    parts.push(value);
  }
}

test("Anthropic Messages streams one local tool call and accepts an inline image in its result", async t => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    checkRequest(url, init, "messages");
    assert.equal(init.method, "POST");
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, modelId);
    assert.equal(body.thinking, undefined);
    assert.equal(body.tools[0].name, tool.name);
    if (body.stream) {
      assert.equal(body.max_tokens, 200);
      assert.deepEqual(body.messages[0].content[1], image);
      return streamResponse(events);
    }
    assert.deepEqual(body.messages[1].content, [toolUse]);
    assert.deepEqual(body.messages[2], { role: "user", content: [{ type: "tool_result", tool_use_id: toolUse.id, content: [image] }] });
    return Response.json({ type: "message", id: "msg_2", model: modelId, stop_reason: "end_turn",
      content: [{ type: "text", text: "Done" }], usage: { input_tokens: 31, output_tokens: 2 } });
  });
  const parts = await streamTool();
  const calls = parts.filter(part => part.type === "tool-call");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolName, tool.name);
  assert.equal(calls[0].toolCallId, toolUse.id);
  assert.deepEqual(JSON.parse(calls[0].input), toolUse.input);
  const finish = parts.at(-1);
  assert.ok(finish?.type === "finish");
  assert.equal(finish.finishReason.unified, "tool-calls");
  assert.equal(finish.usage.inputTokens.total, 16);
  assert.equal(finish.usage.outputTokens.total, 9);

  const result = await provider.createChatModel(modelId).doGenerate({
    prompt: [
      { role: "user", content: [{ type: "text", text: "Inspect" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: toolUse.id, toolName: tool.name, input: toolUse.input }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: toolUse.id, toolName: tool.name,
        output: { type: "content", value: [{ type: "image-data", data: "AQID", mediaType: "image/png" }] } }] },
    ],
    tools: [tool], abortSignal: signal,
  });
  assert.equal(result.finishReason.unified, "stop");
  assert.deepEqual(result.content, [{ type: "text", text: "Done" }]);
});

test("an Anthropic stream ending before message_stop cannot dispatch a pending tool", async t => {
  t.mock.method(globalThis, "fetch", async () => streamResponse(events.slice(0, -1)));
  const parts = await streamTool();
  assert.ok(parts.some(part => part.type === "tool-input-start"));
  assert.equal(parts.some(part => part.type === "tool-call" || part.type === "finish"), false);
});
