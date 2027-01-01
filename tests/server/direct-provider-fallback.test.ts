import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { createTestDatabase } from "../helpers/database";

// Only HTTP is simulated. Both providers run through the catalog, saved
// library, real SDK adapters, admission, stream checks and usage ledger.
const cleanup = createTestDatabase();
delete process.env.RIA_TEST_PROVIDER;
process.env.OPENAI_API_KEY = "offline-responses";
process.env.ANTHROPIC_API_KEY = "offline-messages";
const { db } = await import("@/db");
const { MODEL_ACCESS_ID } = await import("@/lib/models/access");
const { getCatalog, readCachedCatalog, readCachedCatalogs } = await import("@/lib/models/catalog");
const { addModel, getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { clearChatDegradations } = await import("@/lib/models/observe-language");
const { getChatModel } = await import("@/lib/ai/client");
after(async () => { await db.$disconnect(); cleanup(); });

const primary = { providerId: "openai", modelId: "gpt-5.4" } as const;
const fallback = { providerId: "anthropic", modelId: "claude-test" } as const;
type Ending = "tool_use" | "end_turn" | "disconnect" | "disconnect-before-usage" | "early-stop" | "orphan-input";

function toolStream(ending: Ending) {
  const events: { type: string; [key: string]: unknown }[] = [
    { type: "message_start", message: { id: "msg_1", model: fallback.modelId, role: "assistant", content: [],
      usage: { input_tokens: 10, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "inspect", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"page":' } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "2}" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: ending === "end_turn" ? ending : "tool_use" }, usage: { output_tokens: 8 } },
    ...(ending === "disconnect" ? [] : [{ type: "message_stop" }]),
  ];
  if (ending === "early-stop") events.splice(1, 0, ...events.splice(5, 1));
  if (ending === "disconnect-before-usage") events.splice(5);
  if (ending === "orphan-input") events.splice(5, 0, { ...events[2], index: 8 });
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } });
}

const responses = "https://api.openai.com/v1/responses";
const messages = "https://api.anthropic.com/v1/messages";

async function configure(t: TestContext, outcome: Ending | "unauthorized") {
  clearChatDegradations();
  // These independent HTTP fixtures reuse the same simulated credentials.
  await db.workspacePreference.deleteMany({ where: { id: MODEL_ACCESS_ID } });
  await db.modelRequest.deleteMany();
  const requests: { url: string; authorization: string | null; key: string | null; model: string }[] = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = String(input);
    if (url === "https://api.openai.com/v1/models") return Response.json({ data: [{ id: primary.modelId, object: "model" }] });
    if (url === "https://api.anthropic.com/v1/models?limit=1000") return Response.json({
      data: [{ type: "model", id: fallback.modelId, max_input_tokens: 200000, max_tokens: 4096,
        capabilities: { image_input: { supported: true } } }], has_more: false,
    });
    const headers = new Headers(init.headers);
    const body = JSON.parse(init.body);
    requests.push({ url, authorization: headers.get("authorization"), key: headers.get("x-api-key"), model: body.model });
    if (url === responses && outcome !== "unauthorized") {
      return Response.json({ error: { message: "No credit", type: "insufficient_quota", code: "insufficient_quota" } }, { status: 429 });
    }
    if (url === messages && outcome !== "unauthorized") return toolStream(outcome);
    return Response.json({ error: { message: "Invalid key", code: "invalid_api_key" } }, { status: 401 });
  });
  for (const ref of [primary, fallback]) {
    assert.equal((await getCatalog(ref.providerId, "chat", true)).source, "live");
    await addModel(ref);
  }
  await saveModelPreferences({
    ...await getModelPreferences(), chat: { model: primary, fallback },
    rates: { [`anthropic:${fallback.modelId}`]: { inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 1, cacheWritePerMillion: 4, perRequest: null } },
  });
  return requests;
}

async function stream() {
  const { stream } = await getChatModel(primary).doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "Inspect page two" }] }],
    tools: [{ type: "function", name: "inspect", inputSchema: { type: "object", properties: { page: { type: "integer" } } } }],
  });
  const parts: LanguageModelV3StreamPart[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return parts;
    parts.push(value);
  }
}

function attempts() {
  return db.modelRequest.findMany({ orderBy: { fallback: "asc" }, select: {
    modelProvider: true, modelId: true, status: true, fallback: true, inputTokens: true, outputTokens: true, costSource: true, costUsd: true,
  } });
}
const primaryRequest = { url: responses, authorization: "Bearer offline-responses", key: null, model: primary.modelId };
const fallbackRequest = { url: messages, authorization: null, key: "offline-messages", model: fallback.modelId };
const refused = { modelProvider: "openai", modelId: primary.modelId, status: "error", fallback: false,
  inputTokens: null, outputTokens: null, costSource: "unknown", costUsd: null };

test("OpenAI insufficient_quota moves directly to Anthropic with separate credentials and accounting", async t => {
  const requests = await configure(t, "tool_use");
  const parts = await stream();
  assert.deepEqual(requests, [primaryRequest, fallbackRequest]);
  const calls = parts.filter(part => part.type === "tool-call");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolName, "inspect");
  assert.equal(calls[0].toolCallId, "toolu_1");
  assert.deepEqual(JSON.parse(calls[0].input), { page: 2 });
  assert.equal(parts.find(part => part.type === "finish")?.finishReason.unified, "tool-calls");
  assert.deepEqual(await attempts(), [
    refused,
    { modelProvider: "anthropic", modelId: fallback.modelId, status: "success", fallback: true,
      inputTokens: 15, outputTokens: 8, costSource: "configured", costUsd: (10 * 2 + 3 + 2 * 4 + 8 * 6) / 1_000_000 },
  ]);
});

test("OpenAI rejecting the key never sends the prompt to the fallback", async t => {
  const requests = await configure(t, "unauthorized");
  await assert.rejects(stream(), { statusCode: 401 });
  assert.deepEqual(requests, [primaryRequest]);
  assert.deepEqual(await attempts(), [refused]);
});

for (const [code, httpStatus, expected] of [
  ["insufficient_quota", 200, "fallback"],
  ["invalid_api_key", 200, 401],
  ["permission_denied", 200, 403],
  ["insufficient_quota", 403, 403],
] as const) {
  test(`Responses generation respects ${code} on HTTP ${httpStatus} and keeps the failed usage separate`, async t => {
    await configure(t, "tool_use");
    const targets: string[] = [];
    t.mock.method(globalThis, "fetch", async input => {
      const url = String(input);
      targets.push(url);
      if (url === messages) return signedReply(false, false);
      assert.equal(url, responses);
      return Response.json({
        id: "resp_failed", model: primary.modelId, status: "failed", output: [],
        error: { type: "invalid_request_error", code, message: "Rejected" },
        usage: { input_tokens: 19, output_tokens: 0 },
      }, { status: httpStatus });
    });
    const result = getChatModel(primary).doGenerate({ prompt: [] });
    if (expected === "fallback") {
      assert.equal((await result).finishReason.unified, "stop");
      assert.deepEqual(targets, [responses, messages]);
    } else {
      await assert.rejects(async () => result, { statusCode: expected });
      assert.deepEqual(targets, [responses]);
    }
    const rows = await attempts();
    assert.deepEqual(rows[0], { ...refused, inputTokens: 19, outputTokens: 0 });
    assert.equal(rows.length, targets.length);
    if (expected === "fallback") assert.deepEqual([rows[1].modelProvider, rows[1].status, rows[1].inputTokens, rows[1].outputTokens],
      ["anthropic", "success", 13, 6]);
  });
}

test("a saved fallback whose key was cleared cannot displace the primary", async t => {
  const requests = await configure(t, "tool_use");
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "";
  try {
    await assert.rejects(stream(), { statusCode: 429 });
    await assert.rejects(stream(), { statusCode: 429 });
    assert.deepEqual(requests, [primaryRequest, primaryRequest]);
    assert.deepEqual(await attempts(), [refused, refused]);
  } finally { process.env.ANTHROPIC_API_KEY = saved; }
});

for (const ending of ["disconnect-before-usage", "disconnect", "end_turn", "early-stop", "orphan-input"] as const) {
  test(`Anthropic ${ending} after a tool preview cannot authorize a local call or a retry`, async t => {
    const requests = await configure(t, ending);
    const parts = await stream();
    assert.deepEqual(requests, [primaryRequest, fallbackRequest]);
    assert.ok(parts.some(part => part.type === "tool-input-start"));
    assert.equal(parts.some(part => part.type === "tool-call"), false);
    // A message_delta can report final counts even when the connection
    // breaks before the message_stop required to dispatch a tool.
    const measured = ending !== "disconnect-before-usage";
    assert.deepEqual(await attempts(), [
      refused,
      { modelProvider: "anthropic", modelId: fallback.modelId, status: "error", fallback: true,
        inputTokens: measured ? 15 : null, outputTokens: measured ? 8 : null, costSource: "unknown", costUsd: null },
    ]);
  });
}

const signedBlocks = [
  { type: "thinking", thinking: "", signature: "opaque-first" },
  { type: "redacted_thinking", data: "opaque-redacted" },
  { type: "thinking", thinking: "summary", signature: "opaque-last" },
  { type: "text", text: "Checking" },
  { type: "tool_use", id: "toolu_check", name: "inspect", input: { page: 3 } },
];

function signedReply(stream: boolean, first: boolean) {
  const content: typeof signedBlocks = first ? signedBlocks : [{ type: "text", text: "Done" }];
  const message = { type: "message", id: first ? "msg_first" : "msg_next", role: "assistant", model: fallback.modelId,
    usage: { input_tokens: 13, output_tokens: 6 }, stop_reason: first ? "tool_use" : "end_turn", content };
  if (!stream) return Response.json(message);
  const events = [{ type: "message_start", message: { ...message, stop_reason: null, content: [] } }] as Record<string, unknown>[];
  for (const [index, block] of content.entries()) {
    const start = block.type === "thinking" ? { type: "thinking", thinking: "", signature: "" }
      : block.type === "tool_use" ? { ...block, input: {} } : block.type === "text" ? { type: "text", text: "" } : block;
    events.push({ type: "content_block_start", index, content_block: start });
    const delta = (value: unknown) => events.push({ type: "content_block_delta", index, delta: value });
    if (block.type === "thinking") {
      if (block.thinking) delta({ type: "thinking_delta", thinking: block.thinking });
      delta({ type: "signature_delta", signature: block.signature });
    }
    if (block.type === "tool_use") delta({ type: "input_json_delta", partial_json: JSON.stringify(block.input) });
    if (block.type === "text") delta({ type: "text_delta", text: block.text });
    events.push({ type: "content_block_stop", index });
  }
  events.push({ type: "message_delta", delta: { stop_reason: message.stop_reason }, usage: { output_tokens: 6 } }, { type: "message_stop" });
  return new Response(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } });
}

for (const mode of ["generate", "stream", "changed prefix", "changed tool", "changed result name", "same image", "changed image"] as const) {
  test("Messages replays an intact signed tool turn only with matching inputs: " + mode, async t => {
    await configure(t, "tool_use");
    const { generateText, streamText, stepCountIs, tool } = await import("ai");
    const { z } = await import("zod");
    const { projectReasoning } = await import("@/lib/models/reasoning-replay");
    const sent: string[] = [];
    t.mock.method(globalThis, "fetch", async (input, init) => {
      assert.equal(String(input), messages);
      sent.push(String(init.body));
      return signedReply(mode === "stream" && sent.length <= 2, sent.length === 1);
    });
    const options = {
      model: getChatModel(fallback), prompt: "Check page three",
      tools: { inspect: tool({ inputSchema: z.object({ page: z.number() }), execute: async () => "clear" }) },
      maxRetries: 0, stopWhen: stepCountIs(2),
      prepareStep: ({ messages, stepNumber }: { messages: import("ai").ModelMessage[]; stepNumber: number }) => {
        const projected = projectReasoning(messages, fallback);
        if (mode === "same image" || mode === "changed image") {
          const bytes = stepNumber ? new Uint8Array([1, 2, mode === "same image" ? 3 : 4]) : Buffer.from([1, 2, 3]);
          projected.unshift({ role: "user", content: [{ type: "image", image: bytes, mediaType: "image/png" }] });
        }
        if (stepNumber && mode === "changed prefix") projected.unshift({ role: "system", content: "New constraints" });
        if (stepNumber && mode === "changed result name") for (const message of projected) {
          if (message.role === "tool") for (const part of message.content) {
            if (part.type === "tool-result") part.toolName = "differentTool";
          }
        }
        if (stepNumber && mode === "changed tool") for (const message of projected) {
          if (message.role === "assistant" && Array.isArray(message.content)) for (const part of message.content) {
            if (part.type === "tool-call") part.input = { page: 4 };
          }
        }
        return { messages: projected };
      },
    };
    const result = mode === "stream" ? streamText(options) : await generateText(options);
    assert.equal(await result.text, "Done");
    assert.doesNotMatch(JSON.stringify((await result.steps)[0].content), /opaque-/);
    assert.equal(sent.length, 2);
    const body = JSON.parse(sent[1]);
    const replay = body.messages.find(row => row.role === "assistant");
    if (mode === "generate" || mode === "stream" || mode === "same image") assert.deepEqual(replay.content, signedBlocks);
    else assert.doesNotMatch(sent[1], /opaque-|thinking/);
    assert.equal(body.messages.at(-1).content[0].tool_use_id, "toolu_check");
    const next = getChatModel(fallback);
    await next.doGenerate({ prompt: [
      { role: "user", content: [{ type: "text", text: "Check page three" }] },
      { role: "assistant", content: [{ type: "text", text: "Checking" }, { type: "tool-call", toolName: "inspect", toolCallId: "toolu_check", input: { page: 3 } }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "inspect", toolCallId: "toolu_check", output: { type: "text", value: "clear" } }] },
    ] });
    assert.doesNotMatch(sent[2], /opaque-/);
  });
}

test("successive tool steps keep the complete signed history in order without publishing opaque metadata", async t => {
  await configure(t, "tool_use");
  const { generateText, stepCountIs, tool } = await import("ai");
  const { z } = await import("zod");
  const { projectReasoning } = await import("@/lib/models/reasoning-replay");
  const second = signedBlocks.map(block => block.type === "tool_use" ? { ...block, id: "toolu_next", input: { page: 4 } }
    : block.type === "thinking" ? { ...block, signature: block.signature + "-second" } : block);
  const requests: unknown[][] = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(JSON.parse(init.body).messages.filter(item => item.role === "assistant").map(item => item.content));
    if (requests.length !== 2) return signedReply(false, requests.length === 1);
    const message = await signedReply(false, true).json();
    return Response.json({ ...message, id: "msg_second", content: second });
  });
  const result = await generateText({
    model: getChatModel(fallback), prompt: "Check both pages",
    tools: { inspect: tool({ inputSchema: z.object({ page: z.number() }), execute: async () => "clear" }) },
    maxRetries: 0, stopWhen: stepCountIs(3),
    prepareStep: ({ messages }) => ({ messages: projectReasoning(messages, fallback) }),
  });
  assert.equal(result.text, "Done");
  assert.deepEqual(requests, [[], [signedBlocks], [signedBlocks, second]]);
  assert.doesNotMatch(JSON.stringify(result.steps.map(step => step.content)), /opaque-/);
});

test("Messages stream refusals keep the same retry and fallback policy before and after message_start", async t => {
  const { skipRetryWaits } = await import("../helpers/retry-waits");
  skipRetryWaits(t);
  await configure(t, "tool_use");
  await saveModelPreferences({ ...await getModelPreferences(), chat: { model: fallback, fallback: primary } });
  const start = { type: "message_start", message: { id: "msg_1", model: fallback.modelId, role: "assistant", content: [],
    usage: { input_tokens: 10, output_tokens: 1 } } };
  let events: object[] = [];
  const targets: string[] = [];
  t.mock.method(globalThis, "fetch", async input => {
    targets.push(String(input));
    if (String(input) !== messages) return Response.json({ error: { message: "unexpected backup" } }, { status: 403 });
    return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
      { headers: { "Content-Type": "text/event-stream" } });
  });
  const run = async () => getChatModel(fallback).doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "Inspect" }] }] });
  const original = process.env.ANTHROPIC_API_KEY!;
  t.after(() => { process.env.ANTHROPIC_API_KEY = original; });
  for (const [type, statusCode] of [["authentication_error", 401], ["permission_error", 403], ["invalid_request_error", 400]] as const) {
    for (const prefix of [[], [start]]) {
      events = [...prefix, { type: "error", error: { type, message: "request refused" } }];
      await assert.rejects(run(), { statusCode });
      assert.deepEqual(targets.splice(0), [messages]);
      if (statusCode === 401) {
        await assert.rejects(run(), { code: "CONFIGURATION_ERROR" });
        assert.deepEqual(targets, []);
        process.env.ANTHROPIC_API_KEY = original + "-next-" + prefix.length;
      }
    }
  }
  events = [{ type: "error", error: { type: "overloaded_error", message: "busy" } }];
  await assert.rejects(run(), { statusCode: 403 });
  assert.deepEqual(targets, [messages, messages, messages, messages, responses]);
});

for (const providerId of ["openai", "anthropic"] as const) test(providerId + " directory and failures only apply to the credential that fetched them", async t => {
  const field = providerId === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
  const original = process.env[field];
  t.after(() => { process.env[field] = original; });
  const ids = providerId === "openai" ? ["gpt-4.1", "gpt-4.1-mini"] : ["claude-first", "claude-next"];
  const old = { providerId, modelId: ids[0] };
  let status = 200;
  const sent = t.mock.method(globalThis, "fetch", async () => Response.json({
    has_more: false, data: [{ type: "model", id: process.env[field] === original ? ids[0] : ids[1] }],
  }, { status }));
  assert.equal((await getCatalog(providerId, "chat", true)).source, "live");
  assert.equal((await getCatalog(providerId, "chat")).source, "cache");
  status = 401;
  assert.equal((await getCatalog(providerId, "chat", true)).failure, "unauthorized");
  assert.equal((await readCachedCatalog(providerId, "chat")).failure, "unauthorized");
  process.env[field] = "offline-replacement";
  assert.equal((await readCachedCatalogs())[providerId].chat.source, "empty");
  await assert.rejects(addModel(old), { code: "NOT_FOUND" });
  status = 200;
  const fresh = await getCatalog(providerId, "chat");
  assert.equal(fresh.source, "live");
  assert.equal(fresh.failure, null);
  assert.deepEqual(fresh.models.map(row => row.modelId), [ids[1]]);
  assert.equal(sent.mock.callCount(), 3);
  assert.equal((await addModel({ providerId, modelId: ids[1] })).data.modelId, ids[1]);
});

for (const status of [200, 401]) test("a late catalog from a replaced account cannot undo the current refresh, status=" + status, async t => {
  const original = process.env.OPENAI_API_KEY;
  t.after(() => { process.env.OPENAI_API_KEY = original; });
  let markSent!: () => void, release!: (value: Response) => void;
  const sent = new Promise<void>(resolve => { markSent = resolve; });
  const delayed = new Promise<Response>(resolve => { release = resolve; });
  const old = () => Response.json({ data: [{ id: "gpt-4.1" }] });
  const request = t.mock.method(globalThis, "fetch", async () => {
    if (process.env.OPENAI_API_KEY === original) { markSent(); return delayed; }
    return Response.json({ data: [{ id: "gpt-4.1-mini" }] });
  });
  // A failed refresh normally annotates the previous snapshot.
  request.mock.mockImplementationOnce(async () => old());
  assert.equal((await getCatalog("openai", "chat", true)).source, "live");
  const pending = getCatalog("openai", "chat", true);
  await sent;
  process.env.OPENAI_API_KEY = "offline-later";
  const current = await getCatalog("openai", "chat", true);
  release(status === 200 ? old() : Response.json({}, { status }));
  const late = await pending;
  assert.deepEqual(current.models.map(row => row.modelId), ["gpt-4.1-mini"]);
  for (const result of [late, await readCachedCatalog("openai", "chat")]) {
    assert.deepEqual(result.models, current.models);
    assert.equal(result.failure, null);
  }
});
