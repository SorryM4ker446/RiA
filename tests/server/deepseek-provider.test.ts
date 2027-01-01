import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { LanguageModelV3FunctionTool, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider";
import { after, before, beforeEach, test } from "node:test";

// The adapter is exercised against a local server that speaks DeepSeek's wire
// format, not against a mock of this application's own types. Everything the
// adapter is trusted to do — the tool loop, the reasoning hand-back, the
// thinking-mode rules — is a claim about the protocol, and a test written
// against a same-shape mock would agree with the adapter by construction.

const deepseek = await import("@/lib/models/providers/deepseek");
const { createDeepSeekChatModel, deepSeekBaseURL } = await import("@/lib/models/providers/deepseek-chat");

let baseUrl = "";
let requests = [];
type StubResponse = { sse: unknown[]; truncate?: boolean } | { status: number; json: unknown };
type StubHandler = (request: unknown, entry: unknown) => StubResponse | Promise<StubResponse>;
let handler: StubHandler = () => ({ status: 200, json: {} });

const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  requests.push({ url: request.url, method: request.method, authorization: request.headers.authorization, body: raw ? JSON.parse(raw) : null });
  const result = await handler(request, requests.at(-1));
  if ("sse" in result) {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of result.sse) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    if (!result.truncate) response.write("data: [DONE]\n\n");
    response.end();
    return;
  }
  response.writeHead(result.status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(result.json));
});

before(async () => {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.DEEPSEEK_BASE_URL = baseUrl;
  process.env.DEEPSEEK_API_KEY = "test-key";
  delete process.env.DEEPSEEK_THINKING;
  delete process.env.DEEPSEEK_REASONING_EFFORT;
});

after(() => server.close());

beforeEach(() => {
  requests = [];
  handler = () => ({ status: 200, json: {} });
});

function textStream(text) {
  return {
    sse: [
      { id: "chat-1", model: "deepseek-v4-pro", choices: [{ index: 0, delta: { role: "assistant", content: text } }] },
      { id: "chat-1", model: "deepseek-v4-pro", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 4, prompt_cache_hit_tokens: 3, prompt_cache_miss_tokens: 8 } },
    ],
  };
}

async function collect(stream) {
  const parts = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

test("the official model list maps to library rows without inventing capability", async () => {
  handler = () => ({
    status: 200,
    json: {
      object: "list",
      data: [
        { id: "deepseek-v4-pro", object: "model", owned_by: "deepseek", name: "DeepSeek V4 Pro", context_window: 393216, max_output_tokens: 65536, input_modalities: ["text", "image"], output_modalities: ["text"] },
        { id: "deepseek-flash", object: "model", owned_by: "deepseek", input_modalities: ["text"], output_modalities: ["text"], effort: { supported_levels: ["low", "high", "max"], default_level: "high" } },
        { id: "deepseek-vision-legacy", object: "model", input_modalities: ["text"], output_modalities: ["image"] },
        { id: "not a model id", object: "model" },
      ],
    },
  });

  const { models, invalidRows } = await deepseek.deepseekProvider.fetchCatalog("chat", new AbortController().signal);
  assert.equal(requests[0].url, "/models");
  assert.equal(requests[0].authorization, "Bearer test-key");
  // A model that cannot answer in text is dropped rather than offered and then
  // failing at send time, and an id the provider would never use is not trusted.
  assert.deepEqual(models.map(model => model.modelId), ["deepseek-v4-pro", "deepseek-flash"]);
  assert.equal(invalidRows, 2);
  const pro = models[0];
  assert.equal(pro.providerId, "deepseek");
  // The context window is the provider's own number, read from the list.
  assert.equal(pro.contextLength, 393216);
  // Image input is read from the list's own modality field, and the adapter
  // implements the documented block shape, so the claim the library makes is
  // one this application can actually honour.
  assert.equal(pro.providerSupportsImageInput, true);
  assert.equal(pro.supportsImageInput, true);
  assert.equal(models[1].supportsImageInput, false);
  // The list carries no price, so none is invented.
  assert.deepEqual(pro.pricing, {});
  // Tool support is not in the list; it comes from a rule that names its source.
  assert.equal(pro.supportsTools, true);
  assert.ok(deepseek.DEEPSEEK_CAPABILITY_RULES.tools.source.startsWith("https://"));
  assert.match(deepseek.DEEPSEEK_CAPABILITY_RULES.tools.reviewedAt, /^\d{4}-\d{2}-\d{2}$/);
});

test("the provider offers chat only, so the other selectors stay empty", () => {
  assert.deepEqual(deepseek.deepseekProvider.offeredModes, ["chat"]);
  assert.equal("createImageModel" in deepseek.deepseekProvider, false);
  assert.equal("createEmbeddingModel" in deepseek.deepseekProvider, false);
  assert.equal(deepseek.deepseekProvider.isTrustedModelId("deepseek-v4-pro"), true);
  assert.equal(deepseek.deepseekProvider.isTrustedModelId("author/name"), false);
  assert.equal(deepseek.deepseekProvider.isTrustedModelId(""), false);
});

test("a rejected credential is reported as a rejected credential", async () => {
  handler = () => ({ status: 401, json: { error: { message: "Authentication Fails" } } });
  await assert.rejects(
    () => deepseek.deepseekProvider.fetchCatalog("chat", new AbortController().signal),
    (error: { reason?: string; message: string }) => error.reason === "unauthorized" && /Authentication Fails/.test(error.message) === false,
  );
});

test("a streamed answer carries reasoning, text, usage and the cache split", async () => {
  handler = () => ({
    sse: [
      { id: "chat-1", model: "deepseek-v4-pro", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "先想想" } }] },
      { id: "chat-1", model: "deepseek-v4-pro", choices: [{ index: 0, delta: { reasoning_content: " 再答" } }] },
      { id: "chat-1", model: "deepseek-v4-pro", choices: [{ index: 0, delta: { content: "答案" } }] },
      { id: "chat-1", model: "deepseek-v4-pro", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 4, prompt_cache_hit_tokens: 3, prompt_cache_miss_tokens: 8 } },
    ],
  });

  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  const result = await model.doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }],
  });
  const parts = await collect(result.stream);
  const types = parts.map(part => part.type);

  assert.deepEqual(types, ["stream-start", "response-metadata", "reasoning-start", "reasoning-delta", "reasoning-delta", "reasoning-end", "text-start", "text-delta", "text-end", "finish"]);
  assert.equal(parts.filter(part => part.type === "reasoning-delta").map(part => part.delta).join(""), "先想想 再答");
  const finish = parts.at(-1);
  assert.equal(finish.finishReason.unified, "stop");
  assert.equal(finish.usage.inputTokens.total, 11);
  // A cache hit is not the same as fresh input, and reporting them as one total
  // would misstate what the request cost.
  assert.equal(finish.usage.inputTokens.cacheRead, 3);
  assert.equal(finish.usage.inputTokens.noCache, 8);
  assert.equal(finish.usage.outputTokens.total, 4);
  assert.equal(requests[0].body.stream, true);
  assert.deepEqual(requests[0].body.stream_options, { include_usage: true });
});

test("DeepSeek usage separates reasoning from text and keeps valid cost in both response modes", async () => {
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  const allText = { total: 16, text: 16, reasoning: undefined };
  for (const [fields, outputTokens, expectedCost] of [
    [{ completion_tokens_details: { reasoning_tokens: 7 }, cost: 0.03 }, { total: 16, text: 9, reasoning: 7 }, 0.03],
    [{ completion_tokens_details: { reasoning_tokens: 0 }, cost: 0 }, { ...allText, reasoning: 0 }, 0],
    [{}, allText, undefined],
    [{ completion_tokens_details: { reasoning_tokens: 17 }, cost: -1 }, allText, undefined],
    [{ completion_tokens_details: { reasoning_tokens: 1.5 }, cost: "0.03" }, allText, undefined],
    [{ completion_tokens_details: { reasoning_tokens: -1 }, cost: null }, allText, undefined],
    [{ completion_tokens_details: "bad details", cost: 0.04 }, allText, 0.04],
    [{ completion_tokens: undefined, completion_tokens_details: { reasoning_tokens: 3 } },
      { total: undefined, text: undefined, reasoning: 3 }, undefined],
    [{ completion_tokens: -1 }, { total: undefined, text: undefined, reasoning: undefined }, undefined],
  ] as const) {
    const usage = { prompt_tokens: 11, prompt_cache_hit_tokens: 3, completion_tokens: 16, ...fields };
    const message = { role: "assistant", content: "Answer." };
    handler = () => ({ status: 200, json: { choices: [{ index: 0, message, finish_reason: "stop" }], usage } });
    const generated = await model.doGenerate({ prompt: [] });
    handler = () => ({ sse: [{ choices: [{ index: 0, delta: message, finish_reason: "stop" }], usage }] });
    const streamed = (await collect((await model.doStream({ prompt: [] })).stream)).at(-1);
    for (const result of [generated, streamed]) {
      assert.equal(result.finishReason.unified, "stop");
      assert.deepEqual(result.usage.inputTokens, { total: 11, noCache: 8, cacheRead: 3, cacheWrite: undefined });
      assert.deepEqual(result.usage.outputTokens, outputTokens);
      assert.equal(result.usage.raw?.cost, expectedCost);
    }
  }
});

test("DeepSeek usage trailers complement the same completion without adding counts twice", async () => {
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  const counts = { prompt_tokens: 11, prompt_cache_hit_tokens: 3, prompt_cache_miss_tokens: 8, completion_tokens: 16 };
  handler = () => ({ sse: [
    { id: "chat-1", choices: [{ index: 0, delta: { content: "Answer." }, finish_reason: "stop" }], usage: counts },
    { id: "chat-1", choices: [], usage: { ...counts, completion_tokens_details: { reasoning_tokens: 7 } } },
    { id: "chat-1", choices: [], usage: { cost: 0.03 } },
    { id: "chat-1", choices: [], usage: {} },
    { id: "other", choices: [], usage: { cost: 0.98, completion_tokens: 99 } },
  ] });
  const finish = (await collect((await model.doStream({ prompt: [] })).stream)).at(-1);
  assert.equal(finish.finishReason.unified, "stop");
  assert.deepEqual(finish.usage.inputTokens, { total: 11, noCache: 8, cacheRead: 3, cacheWrite: undefined });
  assert.deepEqual(finish.usage.outputTokens, { total: 16, text: 9, reasoning: 7 });
  assert.equal(finish.usage.raw.cost, 0.03);
});

test("the request names the model the library entry was created for", async () => {
  handler = () => textStream("答案");
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }] });
  // The field has to carry the id string DeepSeek knows. It once carried a
  // schema object instead, which serialised into the body as a nested JSON
  // blob and came back as a bare 400 — and the rest of the adapter was tested
  // only through fields other than this one, so nothing noticed.
  assert.equal(typeof requests[0].body.model, "string");
  assert.equal(requests[0].body.model, "deepseek-v4-pro");

  requests = [];
  handler = () => ({ status: 200, json: { id: "chat-1", model: "deepseek-v4-pro", choices: [{ index: 0, message: { role: "assistant", content: "答案" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } } });
  await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }] });
  // Both call paths build the body the same way, so both are checked.
  assert.equal(requests[0].body.model, "deepseek-v4-pro");
});

test("thinking mode is declared, and sampling parameters are not sent while it is on", async () => {
  handler = () => textStream("答案");
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  await collect((await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }], temperature: 0.3, topP: 0.9 })).stream);
  assert.deepEqual(requests[0].body.thinking, { type: "enabled" });
  assert.equal(requests[0].body.temperature, undefined);
  assert.equal(requests[0].body.top_p, undefined);

  requests = [];
  const off = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL(), defaultThinking: { enabled: false } });
  await collect((await off.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }], temperature: 0.3, topP: 0.9 })).stream);
  assert.deepEqual(requests[0].body.thinking, { type: "disabled" });
  assert.equal(requests[0].body.temperature, 0.3);
  assert.equal(requests[0].body.top_p, 0.9);
  // Disabled thinking and an effort are two different settings; sending both
  // would be asking the provider to contradict itself.
  assert.equal(requests[0].body.reasoning_effort, undefined);
});

test("a required tool choice is downgraded while thinking is on, and honoured when it is off", async () => {
  handler = () => textStream("答案");
  const tools: LanguageModelV3FunctionTool[] = [{ type: "function", name: "lookup", description: "look something up", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }];

  const thinking = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  await collect((await thinking.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }], tools, toolChoice: { type: "required" } })).stream);
  assert.equal(requests[0].body.tool_choice, "auto");
  assert.equal(requests[0].body.tools[0].function.name, "lookup");
  assert.deepEqual(requests[0].body.tools[0].function.parameters, { type: "object", properties: { q: { type: "string" } }, required: ["q"] });

  requests = [];
  const off = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL(), defaultThinking: { enabled: false } });
  await collect((await off.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }], tools, toolChoice: { type: "required" } })).stream);
  assert.equal(requests[0].body.tool_choice, "required");
});

test("a text-only turn can retain tool definitions while disabling calls in either thinking mode", async () => {
  const model = createDeepSeekChatModel({ modelId: "deepseek-flash", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  for (const enabled of [true, false]) {
    const options: Parameters<typeof model.doGenerate>[0] = {
      prompt: [{ role: "user", content: [{ type: "text", text: "Summarize the results." }] }],
      tools: [{ type: "function", name: "lookup", inputSchema: { type: "object", properties: {} } }],
      toolChoice: { type: "none" },
      providerOptions: { deepseek: { thinking: { enabled } } },
    };
    handler = () => ({ status: 200, json: { choices: [{ index: 0, message: { content: "Summary" }, finish_reason: "stop" }] } });
    await model.doGenerate(options);
    handler = () => textStream("Summary");
    await collect((await model.doStream(options)).stream);
    for (const { body } of requests.slice(-2)) {
      assert.equal(body.thinking.type, enabled ? "enabled" : "disabled");
      assert.equal(body.tools[0].function.name, "lookup");
      assert.equal(body.tool_choice, "none");
    }
  }
});

test("a tool call is streamed as tool input and reported as a tool finish", async () => {
  handler = () => ({
    sse: [
      { id: "chat-2", model: "deepseek-v4-pro", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{\"q\":" } }] } }] },
      { id: "chat-2", model: "deepseek-v4-pro", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"天气\"}" } }] } }] },
      { id: "chat-2", model: "deepseek-v4-pro", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 20, completion_tokens: 6 } },
    ],
  });
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  const parts = await collect((await model.doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }],
    tools: [{ type: "function", name: "lookup", description: "d", inputSchema: { type: "object", properties: {} } }],
  })).stream);

  const start = parts.find(part => part.type === "tool-input-start");
  assert.deepEqual({ id: start.id, toolName: start.toolName }, { id: "call_1", toolName: "lookup" });
  assert.equal(parts.filter(part => part.type === "tool-input-delta").map(part => part.delta).join(""), '{"q":"天气"}');
  assert.deepEqual(parts.find(part => part.type === "tool-call"), { type: "tool-call", toolCallId: "call_1", toolName: "lookup", input: '{"q":"天气"}' });
  assert.equal(parts.at(-1).finishReason.unified, "tool-calls");
});

test("interleaved tool previews follow arrival while complete calls follow the provider index", async () => {
  handler = () => ({ sse: [
    { choices: [{ index: 0, delta: { tool_calls: [
      { index: 2, id: "call_b", function: { name: "second", arguments: '{"b":' } },
      { index: 0, id: "call_a", function: { name: "first", arguments: '{"a":' } },
    ] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, function: { arguments: '1}' } },
      { index: 2, function: { arguments: '2}' } },
    ] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ] });
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  const parts = await collect((await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "two tools" }] }] })).stream);
  assert.deepEqual(parts.filter(part => part.type === "tool-input-start").map(part => part.id), ["call_b", "call_a"]);
  assert.deepEqual(parts.filter(part => part.type === "tool-call"), [
    { type: "tool-call", toolCallId: "call_a", toolName: "first", input: '{"a":1}' },
    { type: "tool-call", toolCallId: "call_b", toolName: "second", input: '{"b":2}' },
  ]);
  assert.equal(parts.filter(part => part.type === "tool-input-end").length, 2);
});

test("reused provider IDs keep interleaved input previews paired with their own calls", async () => {
  handler = () => ({ sse: [
    { choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: "same", function: { name: "lookup", arguments: '{"a":' } },
      { index: 1, id: "same", function: { name: "lookup", arguments: '{"b":' } },
    ] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [
      { index: 1, function: { arguments: '2}' } },
      { index: 0, function: { arguments: '1}' } },
    ] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ] });
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  const parts = await collect((await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "look up both" }] }] })).stream);
  const calls = parts.filter(part => part.type === "tool-call");
  assert.equal(new Set(calls.map(call => call.toolCallId)).size, 2);
  for (const call of calls) {
    const input = parts.filter(part => part.id === call.toolCallId);
    assert.deepEqual(input.map(part => part.type), ["tool-input-start", "tool-input-delta", "tool-input-delta", "tool-input-end"]);
    assert.equal(input.map(part => part.delta).join(""), call.input);
  }
});

test("a truncated tool stream emits no executable call even if its arguments parse", async () => {
  handler = () => ({ sse: [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_incomplete", function: { name: "createTask", arguments: '{"title":"Do not create"}' } }] } }] }] });
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  const parts = await collect((await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "create task" }] }] })).stream);
  assert.equal(parts.filter(part => part.type === "tool-call").length, 0);
  assert.equal(parts.at(-1).finishReason.unified, "error");
});

function toolResponse(reason: string | null) {
  const tool_calls = ["a", "b"].map((id, index) => ({
    index, id, type: "function", function: { name: "save", arguments: JSON.stringify({ id }) },
  }));
  const usage = { prompt_tokens: 12, completion_tokens: 7 };
  const message = { role: "assistant", reasoning_content: "Checking", content: "Working", tool_calls };
  handler = (_request, entry) => (entry as { body: { stream: boolean } }).body.stream ? { sse: [
    { choices: [{ index: 0, delta: message }] },
    { choices: [{ index: 0, delta: {}, finish_reason: reason }], usage },
  ] } : { status: 200, json: { choices: [{ index: 0, message, finish_reason: reason }], usage } };
}

for (const [reason, expected] of [
  ["length", "length"], ["content_filter", "content-filter"], ["insufficient_system_resource", "error"],
  ["aborted", "error"], [null, "error"], ["unknown-end", "other"],
  ["tool_calls", "tool-calls"], ["stop", "tool-calls"],
] as const) {
  test(`DeepSeek tool execution requires a completed reply when the finish reason is ${reason}`, async () => {
    toolResponse(reason);
    const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key" });
    const generated = await model.doGenerate({ prompt: [] });
    const parts = await collect((await model.doStream({ prompt: [] })).stream);
    const allowed = expected === "tool-calls" ? ["a", "b"] : [];
    assert.deepEqual(generated.content.filter(part => part.type === "tool-call").map(part => part.toolCallId), allowed);
    assert.deepEqual(parts.filter(part => part.type === "tool-call").map(part => part.toolCallId), allowed);
    assert.deepEqual(parts.filter(part => part.type === "tool-input-end").map(part => part.id), ["a", "b"]);
    assert.deepEqual(generated.content.slice(0, 2).map(part => part.type), ["reasoning", "text"]);
    assert.equal(parts.find(part => part.type === "reasoning-delta").delta, "Checking");
    for (const result of [generated, parts.at(-1)]) {
      assert.equal(result.finishReason.unified, expected);
      assert.equal(result.usage.outputTokens.total, 7);
    }
    assert.equal(requests.length, 2);
  });
}

test("a conflicting trailer cannot turn a cut-off tool request into a completed one", async () => {
  handler = () => ({ sse: [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "save", arguments: "{}" } }] }, finish_reason: "length" }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ] });
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key" });
  const parts = await collect((await model.doStream({ prompt: [] })).stream);
  assert.equal(parts.some(part => part.type === "tool-call"), false);
  assert.equal(parts.at(-1).finishReason.unified, "error");
});

test("raw chunks expose a truncated action before the tool name without fabricating a preview", async () => {
  handler = () => ({ sse: [
    { choices: [{ index: 0, delta: { content: "Saving", tool_calls: [{ index: 0, id: "partial" }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
  ] });
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key" });
  const { stream } = await model.doStream({ prompt: [], includeRawChunks: true });
  const parts = await collect(stream);
  assert.equal(requests.length, 1);
  assert.equal(parts.some(part => part.type === "tool-call" || part.type === "tool-input-start"), false);
  assert.equal(parts.find(part => part.type === "raw").rawValue.choices[0].delta.tool_calls[0].id, "partial");
  assert.equal(parts.at(-1).finishReason.unified, "length");
});

test("an index cannot concatenate argument fragments from different upstream call ids", async () => {
  handler = () => ({ sse: [
    { choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: "other", function: { name: "save", arguments: "{}" } },
      { index: 1, id: "first", function: { name: "save", arguments: '{"n":' } },
    ] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "second", function: { arguments: "2}" } }] }, finish_reason: "tool_calls" }] },
  ] });
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key" });
  const parts = await collect((await model.doStream({ prompt: [] })).stream);
  assert.equal(parts.some(part => part.type === "tool-call" || part.type === "raw"), false);
  assert.equal(parts.at(-1).finishReason.unified, "error");
});

test("an HTTP refusal closes an unread body before returning its status and retry headers", async () => {
  for (const status of [401, 429, 503]) {
    let cancelled = 0;
    const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key",
      fetch: async () => new Response(new ReadableStream({ cancel() { cancelled++; } }), {
        status, headers: { "Retry-After": "2" },
      }),
    });
    await assert.rejects(async () => model.doStream({ prompt: [] }), { statusCode: status, responseHeaders: { "retry-after": "2" } });
    assert.equal(cancelled, 1);
    await assert.rejects(async () => model.doGenerate({ prompt: [] }), { statusCode: status, responseHeaders: { "retry-after": "2" } });
    assert.equal(cancelled, 2);
  }
});

test("a length limit cannot make the SDK run a complete-looking write or start another step", async () => {
  const { generateText, stepCountIs, streamText, tool } = await import("ai");
  const { z } = await import("zod");
  toolResponse("length");
  const writes: string[] = [];
  const save = tool({ inputSchema: z.object({ id: z.string() }), execute: async ({ id }) => writes.push(id) });
  const options = {
    model: createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key" }),
    prompt: "Save both records", tools: { save }, maxRetries: 0, stopWhen: stepCountIs(2),
  };
  const generated = await generateText(options);
  const streamed = streamText(options);
  await streamed.consumeStream();
  assert.equal(generated.finishReason, "length");
  assert.equal(await streamed.finishReason, "length");
  assert.deepEqual(writes, []);
  assert.equal(requests.length, 2);
});

async function openEventStream(tools?: LanguageModelV3FunctionTool[]) {
  const cancelled: unknown[] = [];
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { source = controller; },
    cancel(reason) { cancelled.push(reason); },
  });
  const model = createDeepSeekChatModel({
    modelId: "deepseek-v4-pro", getApiKey: () => "test-key",
    fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
  });
  const reader = (await model.doStream({ prompt: [], tools })).stream.getReader();
  assert.equal((await reader.read()).value.type, "stream-start");
  const send = (data: string) => source.enqueue(new TextEncoder().encode(`data: ${data}\n\n`));
  return { body, reader, source, send, cancelled };
}

test("one fragmented tool name cannot delay a sibling preview or rename a published call", async () => {
  const tools = ["read", "readFile"].map(name => ({ type: "function" as const, name, inputSchema: { type: "object" as const } }));
  const { reader, source, send } = await openEventStream(tools);
  send(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [
    { index: 0, id: "first", function: { name: "read", arguments: '{"path":' } },
    { index: 1, id: "next", function: { name: "readFile", arguments: '{"path":"second"}' } },
  ] } }] }));
  assert.deepEqual((await reader.read()).value, { type: "tool-input-start", id: "next", toolName: "readFile" });
  assert.deepEqual((await reader.read()).value, { type: "tool-input-delta", id: "next", delta: '{"path":"second"}' });
  send(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [
    { index: 0, function: { name: "File", arguments: '"first"}' } },
  ] } }] }));
  assert.deepEqual((await reader.read()).value, { type: "tool-input-start", id: "first", toolName: "readFile" });
  assert.deepEqual((await reader.read()).value, { type: "tool-input-delta", id: "first", delta: '{"path":' });
  assert.deepEqual((await reader.read()).value, { type: "tool-input-delta", id: "first", delta: '"first"}' });
  send(JSON.stringify({ choices: [{ index: 0, finish_reason: "tool_calls",
    delta: { tool_calls: [{ index: 1, function: { name: "Changed" } }] } }] }));
  source.close();
  const tail = [];
  for (;;) {
    const item = await reader.read();
    if (item.done) break;
    tail.push(item.value);
  }
  assert.deepEqual(tail.map(part => part.type), ["tool-input-end", "tool-input-end", "finish"]);
  const end = tail.at(-1);
  assert.ok(end?.type === "finish" && end.finishReason.unified === "error");
});

test("cancelling a pending DeepSeek read closes its response body exactly once", async () => {
  const { body, reader, cancelled } = await openEventStream();
  const pending = reader.read();
  const reason = new DOMException("Stop", "AbortError");
  await Promise.all([reader.cancel(reason), reader.cancel()]);
  assert.equal((await pending).done, true);
  await nextTurn(); // Let the SDK's SSE pipe propagate cancellation to the HTTP body.
  assert.deepEqual(cancelled, [reason]);
  assert.equal(body.locked, false);
});

test("an invalid event closes the HTTP body and preserves the parsing error", async () => {
  const { body, reader, send, cancelled } = await openEventStream();
  send("{not valid JSON}");
  const failure = await reader.read().then(() => assert.fail("Malformed event accepted"), error => error);
  assert.equal(failure.name, "AI_JSONParseError");
  await nextTurn();
  assert.deepEqual(cancelled, [failure]);
  assert.equal(body.locked, false);
});

test("a normally completed DeepSeek response releases the body without cancelling it", async () => {
  const { body, reader, source, send, cancelled } = await openEventStream();
  send(JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
  send("[DONE]");
  source.close();
  const { value } = await reader.read();
  assert.ok(value?.type === "finish");
  assert.equal(value.finishReason.unified, "stop");
  assert.equal((await reader.read()).done, true);
  await reader.cancel();
  assert.deepEqual(cancelled, []);
  assert.equal(body.locked, false);
});

test("reasoning produced in a turn is sent back with the next request that carries tools", async () => {
  handler = () => textStream("答案");
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  await collect((await model.doStream({
    prompt: [
      { role: "user", content: [{ type: "text", text: "第一问" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "先查工具" },
          { type: "tool-call", toolCallId: "call_1", toolName: "lookup", input: '{"q":"天气"}' },
        ],
      },
      // The adapter reads a bare string output, which the V3 output type no longer models.
      { role: "tool", content: [{ type: "tool-result", toolCallId: "call_1", toolName: "lookup", output: { type: "text", value: "晴" } satisfies LanguageModelV3ToolResultOutput }] },
    ],
    tools: [{ type: "function", name: "lookup", description: "d", inputSchema: { type: "object", properties: {} } }],
  })).stream);

  const assistant = requests[0].body.messages.find(message => message.role === "assistant");
  // The provider requires the chain of thought of a tool turn to come back;
  // dropping it is what turns the second step into a 400.
  assert.equal(assistant.reasoning_content, "先查工具");
  assert.deepEqual(assistant.tool_calls, [{ id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":"天气"}' } }]);
  const toolMessage = requests[0].body.messages.find(message => message.role === "tool");
  assert.equal(toolMessage.tool_call_id, "call_1");
  // The tagged form is unwrapped: the provider reads this as the tool's text,
  // not as a JSON object it would have to reason about.
  assert.equal(toolMessage.content, "晴");
  assert.equal(JSON.parse(JSON.stringify(toolMessage)).content.includes("type"), false);
});

test("an upstream failure keeps its status so the fallback rules can read it", async () => {
  handler = () => ({ status: 429, json: { error: { message: "Rate limit reached, please try again later." } } });
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  await assert.rejects(
    async () => model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }] }),
    (error: { statusCode: number; isRetryable: boolean; responseBody: unknown }) => {
      assert.equal(error.statusCode, 429);
      assert.equal(error.isRetryable, true);
      // The provider can echo the request in an error body. Diagnostics here
      // carry the status, not its text.
      assert.equal(error.responseBody, undefined);
      return true;
    },
  );
});

test("a missing key is refused before any request is made", async () => {
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "", baseURL: deepSeekBaseURL() });
  await assert.rejects(
    async () => model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }] }),
    /not configured/,
  );
  assert.equal(requests.length, 0);
});

test("cancellation stops the request instead of waiting for the answer", async () => {
  const controller = new AbortController();
  handler = async () => {
    controller.abort();
    return textStream("答案");
  };
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  await assert.rejects(
    async () => model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }], abortSignal: controller.signal }),
    (error: { name: string }) => error.name === "AbortError",
  );
});

// --- Acceptance cases the first pass had not covered -------------------------

test("a model unavailable upstream keeps its status so the fallback rule can act on it", async () => {
  handler = () => ({ status: 404, json: { error: { message: "Model Not Exist" } } });
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  await assert.rejects(
    async () => model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }] }),
    (error: { statusCode: number; isRetryable: boolean }) => error.statusCode === 404 && error.isRetryable === false,
  );
});

test("a successful status with an unusable body is not read as an answer", async () => {
  handler = () => ({ status: 200, json: { object: "list", data: [] } });
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  await assert.rejects(
    async () => model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }] }),
    /cannot read/,
  );

  const empty = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  const parts = await collect((await empty.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }] })).stream);
  // Nothing came back at all: that is not a completed answer.
  assert.equal(parts.at(-1).type, "finish");
  assert.equal(parts.at(-1).finishReason.unified, "error");
});

test("a stream cut off before the finish reason is reported as a failure, not a stop", async () => {
  handler = () => ({
    sse: [
      { id: "chat-9", model: "deepseek-v4-pro", choices: [{ index: 0, delta: { content: "半句" } }] },
      // The connection drops here: no finish reason, no usage, no [DONE].
    ],
    truncate: true,
  });
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  const parts = await collect((await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }] })).stream);
  const finish = parts.at(-1);
  assert.equal(finish.type, "finish");
  // Storing half an answer as a successful one is the failure this prevents.
  assert.equal(finish.finishReason.unified, "error");
  assert.equal(finish.finishReason.raw, "stream-ended-without-finish");
  // The text that did arrive is still delivered, so the user sees the fragment
  // instead of an empty turn.
  assert.equal(parts.filter(part => part.type === "text-delta").map(part => part.delta).join(""), "半句");
});

test("a turn without tools sends no tool fields and no reasoning to hand back", async () => {
  handler = () => textStream("答案");
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  await collect((await model.doStream({
    prompt: [
      { role: "user", content: [{ type: "text", text: "第一问" }] },
      { role: "assistant", content: [{ type: "text", text: "上一轮回答" }] },
      { role: "user", content: [{ type: "text", text: "追问" }] },
    ],
  })).stream);

  assert.equal(requests[0].body.tools, undefined);
  assert.equal(requests[0].body.tool_choice, undefined);
  const assistant = requests[0].body.messages.find(message => message.role === "assistant");
  // Without tools the provider ignores the field, so nothing is invented for it.
  assert.equal(assistant.reasoning_content, undefined);
  assert.equal(assistant.content, "上一轮回答");
});

test("an image is inlined as the documented block shape", async () => {
  handler = () => textStream("图里是一张截图");
  const model = createDeepSeekChatModel({ modelId: "deepseek-flash", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  const png = "iVBORw0KGgo=";
  await collect((await model.doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "这是什么" }, { type: "file", data: png, mediaType: "image/png" }] }],
  })).stream);

  const content = requests[0].body.messages[0].content;
  assert.deepEqual(content, [
    { type: "text", text: "这是什么" },
    { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
  ]);

  // A message with no attachment stays a plain string, which is what the
  // provider expects and what every previous turn has been.
  await collect((await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "只有文字" }] }] })).stream);
  assert.equal(requests[1].body.messages[0].content, "只有文字");
});

test("a tool image uses DeepSeek's multimodal tool content while preserving the call identity", async () => {
  handler = () => textStream("已查看图片");
  const model = createDeepSeekChatModel({ modelId: "deepseek-flash", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  await collect((await model.doStream({
    prompt: [
      { role: "user", content: [{ type: "text", text: "看前面的图" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "read-image", toolName: "readConversationHistory", input: { imageIds: ["saved-image"] } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "read-image", toolName: "readConversationHistory", output: { type: "content", value: [
        { type: "text", text: "Saved image" }, { type: "image-data", data: "iVBORw0KGgo=", mediaType: "image/png" },
      ] } }] },
    ],
  })).stream);
  assert.deepEqual(requests[0].body.messages.at(-1), { role: "tool", tool_call_id: "read-image", content: [
    { type: "text", text: "Saved image" }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
  ] });
});

test("an image in an assistant message is dropped instead of failing the request", async () => {
  handler = () => textStream("好");
  const model = createDeepSeekChatModel({ modelId: "deepseek-flash", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  await collect((await model.doStream({
    prompt: [
      { role: "user", content: [{ type: "text", text: "看图" }] },
      // The provider answers 400 for an image in an assistant turn, so the
      // image is left out and the turn's text is kept.
      { role: "assistant", content: [{ type: "file", data: "iVBORw0KGgo=", mediaType: "image/png" }, { type: "text", text: "这是一张图" }] },
      { role: "user", content: [{ type: "text", text: "再说" }] },
    ],
  })).stream);

  const assistant = requests[0].body.messages.find(message => message.role === "assistant");
  assert.equal(assistant.content, "这是一张图");
  assert.equal(JSON.stringify(assistant).includes("image_url"), false);
});

test("a context-window refusal is classified for recovery without keeping the provider's text", async () => {
  const { isContextOverflow } = await import("@/lib/models/context-overflow");
  handler = () => ({ status: 400, json: { error: { message: "This model's maximum context length is 131072 tokens. However, you requested 140000 tokens. Please reduce the length of the messages.", type: "invalid_request_error" } } });
  const model = createDeepSeekChatModel({ modelId: "deepseek-v4-pro", getApiKey: () => "test-key", baseURL: deepSeekBaseURL() });
  await assert.rejects(
    async () => model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }] }),
    (error: { statusCode: number; message: string; responseBody: unknown; data: unknown }) => {
      assert.equal(error.statusCode, 400);
      assert.equal(isContextOverflow(error), true);
      assert.doesNotMatch(error.message, /maximum context length/);
      assert.equal(error.responseBody, undefined);
      return true;
    },
  );
  for (const [error, expected] of [
    [{ message: "Invalid tool schema", type: "invalid_request_error" }, false],
    [{ message: "Unsupported parameter context_window", type: "invalid_request_error" }, false],
    [{ message: "The input is too long", type: "unsupported_parameter" }, false],
    [{ message: "Prompt is too long", param: "tools[0].description" }, false],
    [{ message: "Bad tool", metadata: { description: "Maximum context length exceeded" } }, false],
    [{ message: "Bad request", code: "context_length_exceeded" }, true],
  ] as const) {
    handler = () => ({ status: 400, json: { error } });
    await assert.rejects(
      async () => model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "问题" }] }] }),
      (failure: { message: string; responseBody: unknown }) => {
        assert.equal(isContextOverflow(failure), expected);
        assert.equal(failure.responseBody, undefined);
        assert.ok(!failure.message.includes(error.message));
        return true;
      },
    );
  }
});
