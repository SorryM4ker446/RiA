import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { createTestDatabase } from "../helpers/database";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import type { ModelRef } from "@/lib/models/preferences-schema";

const cleanup = createTestDatabase();
delete process.env.RIA_TEST_PROVIDER;
const gateway = {
  id: "gateway-00000000-1111-2222-3333-0123456789ab", name: "Studio", revision: "test", apiKey: "offline",
  modelId: "chat", baseURL: "https://example.invalid/v1", protocol: "chat-completions",
  checks: { basic: true, stream: true, tools: true, result: true, image: true },
} as const;
process.env.RIA_MODEL_GATEWAYS = JSON.stringify([gateway]);
for (const key of ["OPENROUTER", "DEEPSEEK", "OPENAI", "ANTHROPIC"]) process.env[key + "_API_KEY"] = "offline";
const { db } = await import("@/db");
const { getChatModel } = await import("@/lib/ai/client");
const { getModelPreferences } = await import("@/lib/models/preferences");
const { canFallback } = await import("@/lib/models/usage");
const { retryDelay } = await import("@/lib/models/model-retry");
const { providerAccessFailure } = await import("@/lib/models/provider-errors");
const chat = { providerId: gateway.id, modelId: gateway.modelId } as const;
const deep = { providerId: "deepseek", modelId: "deepseek-v4-flash" } as const;
const responses = { providerId: "openai", modelId: "gpt-5.4" } as const;
const messages = { providerId: "anthropic", modelId: "claude-example" } as const;
const completions = [chat, deep, CHAT_MODEL_REF];

beforeEach(async () => {
  await db.workspacePreference.deleteMany();
  await db.modelRequest.deleteMany();
  const settings = await seedTestModelPreferences(db);
  const sample = settings.library.find(item => item.modelId === CHAT_MODEL_REF.modelId)!;
  settings.library = [...settings.library, ...[chat, deep, responses, messages].map(ref => ({ ...sample, ...ref }))];
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
});
after(async () => { await db.$disconnect(); cleanup(); });

const request = { prompt: [], tools: [{ type: "function" as const, name: "save", inputSchema: { type: "object" as const } }] };
const denial = { code: 403, message: "Rejected" };
const action = { type: "function", id: "call_1", function: { name: "save", arguments: '{"n":1}' } };
const chunk = (delta: object, finish_reason?: string, id = "first") =>
  ({ id, model: "chat", created: 123, choices: [{ index: 0, delta, finish_reason }] });
const receipt = (id: string, cost: number) => ({ id, choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20, cost } });
const start = { type: "response.created", response: { id: "first", created_at: 123, model: responses.modelId, status: "in_progress", output: [] } };
const item = { ...action.function, type: "function_call", id: "fc_1", status: "completed", call_id: action.id };
const message = { id: "msg", type: "message", role: "assistant", model: messages.modelId,
  content: [{ type: "tool_use", name: "save", id: "call_1", input: { n: 1 } }],
  usage: { input_tokens: 12, output_tokens: 8 }, stop_reason: "tool_use" };
const events = (frames: object[]) => new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join(""),
  { headers: { "content-type": "text/event-stream" } });

async function read(ref: ModelRef) {
  const parts: LanguageModelV3StreamPart[] = [];
  const { stream } = await getChatModel(ref, { singleAttempt: true }).doStream(request);
  const reader = stream.getReader();
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) return parts;
      if (item.value.type === "error") throw item.value.error;
      if (item.value.type === "tool-call") assert.fail("Unexpected dispatch of " + item.value.toolName);
      parts.push(item.value);
    }
  } finally { await reader.cancel(); }
}

const recorded = () => db.modelRequest.findMany({ select: { status: true, inputTokens: true, outputTokens: true, costUsd: true } });
const rejected = (error: unknown) => {
  assert.equal(providerAccessFailure(error), undefined);
  assert.equal(canFallback(error), false);
  assert.equal(retryDelay(error, 0), null);
  assert.equal((error as { statusCode: number }).statusCode, 403);
  return true;
};

for (const streaming of [false, true]) test("gateway cache writes stay separate from fresh input, streaming=" + streaming, async t => {
  const settings = await getModelPreferences();
  settings.rates[chat.providerId + ":" + chat.modelId] = {
    inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 1, cacheWritePerMillion: 4, perRequest: null,
  };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  const usage = { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130,
    prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 70 }, completion_tokens_details: { reasoning_tokens: 3 } };
  const send = t.mock.method(globalThis, "fetch", async () => streaming
    ? events([chunk({ content: "answer" }, "stop"), { id: "first", choices: [], usage }])
    : Response.json({ id: "first", choices: [{ message: { role: "assistant", content: "answer" }, finish_reason: "stop" }], usage }));
  const measured = streaming ? (await read(chat)).find(part => part.type === "finish")?.usage
    : (await getChatModel(chat, { singleAttempt: true }).doGenerate(request)).usage;
  assert.deepEqual(measured?.inputTokens, { total: 120, noCache: 10, cacheRead: 40, cacheWrite: 70 });
  assert.deepEqual(measured?.outputTokens, { total: 10, text: 7, reasoning: 3 });
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(await db.modelRequest.findMany({ select: { inputTokens: true, outputTokens: true, costSource: true, costUsd: true } }),
    [{ inputTokens: 120, outputTokens: 10, costSource: "configured", costUsd: (10 * 2 + 40 + 70 * 4 + 10 * 6) / 1_000_000 }]);
});

for (const streaming of [false, true]) test("gateway missing token counts remain unknown, streaming=" + streaming, async t => {
  const usage = { cost: 0.08 };
  t.mock.method(globalThis, "fetch", async () => streaming
    ? events([chunk({ content: "answer" }, "stop"), { id: "first", choices: [], usage }])
    : Response.json({ id: "first", choices: [{ message: { role: "assistant", content: "answer" }, finish_reason: "stop" }], usage }));
  if (streaming) await read(chat);
  else await getChatModel(chat, { singleAttempt: true }).doGenerate(request);
  assert.deepEqual(await recorded(), [{ status: "success", inputTokens: null, outputTokens: null, costUsd: 0.08 }]);
});

for (const ref of completions) {
  test(ref.providerId + " keeps split usage for one completion even with an unrelated trailer", async t => {
    const first = receipt("first", 0.05);
    const details = { completion_tokens_details: { reasoning_tokens: 3 } };
    const frames = [
      { ...chunk({ content: "answer" }, "stop"), usage: { ...first.usage, ...details } },
      first,
      ...(ref === CHAT_MODEL_REF ? [] : [
        { id: "first", choices: [], usage: { cost: 0.05 } }, { id: "first", choices: [], usage: {} },
      ]),
      receipt("other", 9),
    ];
    t.mock.method(globalThis, "fetch", async () => events(frames));
    const end = (await read(ref)).find(part => part.type === "finish");
    assert.deepEqual(end?.usage.outputTokens, { total: 8, text: 5, reasoning: 3 });
    assert.deepEqual(await recorded(), [{ status: "success", inputTokens: 12, outputTokens: 8, costUsd: 0.05 }]);
  });

  test(ref.providerId + " accepts a null error alongside valid choices but rejects malformed error fields", async t => {
    const delta = { role: "assistant", reasoning_content: "checking", content: '正文 {"error":null}' };
    let streaming = true;
    let error: unknown = null;
    const send = t.mock.method(globalThis, "fetch", async () => streaming
      ? events([{ ...chunk(delta, "stop"), error }, { ...receipt("first", 0.07), error }])
      : Response.json({ ...receipt("first", 0.07), model: ref.modelId, created: 123, error,
        choices: [{ index: 0, finish_reason: "stop", message: delta }] }));
    const parts = await read(ref);
    assert.deepEqual(parts.flatMap(p => p.type === "text-delta" || p.type === "reasoning-delta" ? [p.delta] : []), [delta.reasoning_content, delta.content]);
    assert.equal(parts.find(p => p.type === "finish")?.finishReason.unified, "stop");
    assert.deepEqual(await recorded(), [{ status: "success", inputTokens: 12, outputTokens: 8, costUsd: 0.07 }]);
    const generate = async () => getChatModel(ref, { singleAttempt: true }).doGenerate(request);
    streaming = false;
    const result = await generate();
    assert.deepEqual(result.content.flatMap(p => p.type === "text" || p.type === "reasoning" ? [p.text] : []), [delta.reasoning_content, delta.content]);
    error = false;
    const malformed = (reason: unknown) => !!reason && !canFallback(reason) && retryDelay(reason, 0) === null;
    await assert.rejects(generate(), malformed);
    streaming = true;
    await assert.rejects(read(ref), malformed);
    assert.equal(send.mock.callCount(), 4);
  });

  test(ref.providerId + " retains its matching usage on a subsequent parse failure", async t => {
    t.mock.method(globalThis, "fetch", async () => events([
      chunk({ content: "partial" }), receipt("first", 0.04), receipt("other", 8), { invalid: true },
    ]));
    await assert.rejects(read(ref));
    assert.deepEqual(await recorded(), [{ status: "error", inputTokens: 12, outputTokens: 8, costUsd: 0.04 }]);
  });

  test(ref.providerId + " preserves a receipt on a transport reset after a split multiline event", async t => {
    const frame = { ...chunk({ content: "中" }), error: null, usage: receipt("first", 0.06).usage };
    const lines = JSON.stringify(frame, null, 2).split("\n").map(line => "data: " + line);
    const wire = new TextEncoder().encode([": keep-alive", "id: 1", "event: message", ...lines, "", ""].join("\r\n"));
    const index = wire.indexOf(0xe4);
    assert.ok(index > 0);
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        upstream = controller;
        controller.enqueue(wire.slice(0, index + 1));
        controller.enqueue(wire.slice(index + 1));
      },
    }), { headers: { "content-type": "text/event-stream; charset=utf-8" } }));
    const reader = (await getChatModel(ref, { singleAttempt: true }).doStream(request)).stream.getReader();
    for (;;) {
      const part = await reader.read();
      assert.ok(!part.done);
      if (part.value.type === "text-delta") {
        assert.equal(part.value.delta, "中");
        break;
      }
    }
    const reset = new TypeError("transport reset");
    upstream.error(reset);
    await assert.rejects(async () => {
      for (;;) {
        const part = await reader.read();
        if (part.done) return;
        if (part.value.type === "error") {
          // OpenRouter reports a transport reset as an error part. A
          // consumer stopping there still owns the reader until cancelled.
          await reader.cancel();
          throw part.value.error;
        }
      }
    }, error => (error === reset || error instanceof Error && error.cause === reset) && !providerAccessFailure(error));
    assert.deepEqual(await recorded(), [{ status: "error", inputTokens: 12, outputTokens: 8, costUsd: 0.06 }]);
  });

  test(ref.providerId + " never treats a null error without a usable choice as a transient outage", async t => {
    let streaming = true;
    const invalid = { error: null, choices: [] };
    t.mock.method(globalThis, "fetch", async () => streaming ? events([invalid]) : Response.json(invalid));
    const permanent = (reason: unknown) => !!reason && !canFallback(reason) && retryDelay(reason, 0) === null;
    await assert.rejects(read(ref), permanent);
    streaming = false;
    await assert.rejects(async () => getChatModel(ref, { singleAttempt: true }).doGenerate(request), permanent);
  });

  test(ref.providerId + " keeps a policy refusal in a successful HTTP envelope out of retries and fallback", async t => {
    const error = ref === chat ? { code: "content_policy_violation", message: "Rejected" } : denial;
    let streaming = true;
    t.mock.method(globalThis, "fetch", async () => streaming ? events([{ error }]) : Response.json({ error }));
    await assert.rejects(read(ref), rejected);
    streaming = false;
    await assert.rejects(async () => getChatModel(ref, { singleAttempt: true }).doGenerate(request), rejected);
  });

  test(ref.providerId + " ignores a receipt for another completion, including SDK cost and token counts", async t => {
    t.mock.method(globalThis, "fetch", async () => events([chunk({ content: "A" }, "stop"), receipt("another", 9)]));
    const parts = await read(ref);
    assert.equal(parts.find(p => p.type === "finish")?.finishReason.unified, "stop");
    assert.deepEqual(await recorded(), [{ status: "success", inputTokens: null, outputTokens: null, costUsd: null }]);
  });

  test(ref.providerId + " keeps a matching receipt when another completion's usage arrives later", async t => {
    const earlier = receipt("first", 0.05);
    t.mock.method(globalThis, "fetch", async () => events([
      chunk({ content: "A" }, "stop"), { ...earlier, usage: { ...earlier.usage, prompt_tokens: 4, total_tokens: 12 } }, receipt("other", 9),
    ]));
    await read(ref);
    assert.deepEqual(await recorded(), [{ status: "success", inputTokens: 4, outputTokens: 8, costUsd: 0.05 }]);
  });

  test(ref.providerId + " cannot merge another completion's text or count its receipt", async t => {
    t.mock.method(globalThis, "fetch", async () => events([chunk({ content: "A" }), chunk({ content: "B" }, "stop", "other"), receipt("other", 9)]));
    const parts = await read(ref);
    assert.deepEqual(parts.flatMap(p => p.type === "text-delta" ? [p.delta] : []), ["A"]);
    assert.equal(parts.find(p => p.type === "finish")?.finishReason.unified, "error");
    assert.deepEqual(await recorded(), [{ status: "error", inputTokens: null, outputTokens: null, costUsd: null }]);
  });

  test(ref.providerId + " withholds tools on a late error with a matching usage receipt", async t => {
    t.mock.method(globalThis, "fetch", async () => events([
      chunk({ tool_calls: [{ index: 0, ...action }] }, "tool_calls"), { ...receipt("first", 0.03), error: denial },
    ]));
    await assert.rejects(read(ref), rejected);
    assert.deepEqual(await recorded(), [{ status: "error", inputTokens: 12, outputTokens: 8, costUsd: 0.03 }]);
  });

  test(ref.providerId + " binds a late credential failure to the originating completion even when the reader stops", async t => {
    const refusal = { error: { code: "invalid_api_key", message: "Rejected" } };
    let id = "other";
    let first = chunk({ role: "assistant" });
    const send = t.mock.method(globalThis, "fetch", async () => events([first, { id, ...refusal }]));
    await assert.rejects(read(ref), error => providerAccessFailure(error) === undefined && !canFallback(error));
    first = chunk({ content: "A" });
    await assert.rejects(read(ref), error => providerAccessFailure(error) === undefined && !canFallback(error));
    id = "first";
    await assert.rejects(read(ref), error => providerAccessFailure(error) === "key");
    await assert.rejects(read(ref), { code: "CONFIGURATION_ERROR" });
    assert.equal(send.mock.callCount(), 3);
    assert.deepEqual((await recorded()).map(row => row.status), ["error", "error", "error"]);
  });
}

for (const ref of [chat, CHAT_MODEL_REF]) test(ref.providerId + " honors cancellation and backpressure on long compatible streams", async t => {
  let produced = 0;
  let close!: () => void;
  const cancelled = new Promise<void>(resolve => { close = resolve; });
  const frame = new TextEncoder().encode("data: " + JSON.stringify({ ...chunk({ content: "ok" }), error: null }) + "\n\n");
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++produced <= 1024) controller.enqueue(frame);
      else controller.close();
    },
    cancel() { close(); },
  }), { headers: { "content-type": "text/event-stream" } }));
  const reader = (await getChatModel(ref, { singleAttempt: true }).doStream(request)).stream.getReader();
  for (;;) {
    const item = await reader.read();
    assert.ok(!item.done);
    if (item.value.type === "text-delta") break;
  }
  await reader.cancel();
  assert.ok(produced < 1024);
  await cancelled;
  assert.equal((await recorded())[0].status, "aborted");
});

for (const ref of [...completions, messages]) test(ref.providerId + " rejects generated tools alongside an explicit error", async t => {
  const body = ref === messages ? message : {
    ...receipt("first", 0.03), model: ref.modelId, created: 123,
    choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [action] } }],
  };
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...body, error: denial }));
  await assert.rejects(async () => getChatModel(ref, { singleAttempt: true }).doGenerate(request), rejected);
  assert.deepEqual(await recorded(), [{ status: "error", inputTokens: 12, outputTokens: 8, costUsd: ref === messages ? null : 0.03 }]);
});

test("OpenRouter does not bill metadata on a rejection without a generated completion", async t => {
  const send = t.mock.method(globalThis, "fetch", async () => Response.json({ ...receipt("unrelated", 9), error: denial }));
  await assert.rejects(async () => getChatModel(CHAT_MODEL_REF, { singleAttempt: true }).doGenerate(request), rejected);
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(await recorded(), [{ status: "error", inputTokens: null, outputTokens: null, costUsd: null }]);
});

test("Responses cannot use an early failure belonging to a different response as an access or usage receipt", async t => {
  t.mock.method(globalThis, "fetch", async () => events([start, { type: "response.failed", sequence_number: 2,
    response: { id: "other", status: "failed", error: { code: "invalid_api_key", message: "Rejected" },
      usage: { input_tokens: 8, output_tokens: 1, cost: 5 } } }]));
  await assert.rejects(read(responses), error => providerAccessFailure(error) === undefined && !canFallback(error));
  assert.deepEqual(await recorded(), [{ status: "error", inputTokens: null, outputTokens: null, costUsd: null }]);
});

for (const failed of [true, false]) test("Responses keeps only the original receipt when another terminal event follows, failed=" + failed, async t => {
  const done = { type: "response.completed", response: { ...start.response, status: "completed", output: [item],
    usage: { input_tokens: 12, output_tokens: 8, cost: 0.04 } } };
  const trailer = {
    type: failed ? "response.failed" : "response.completed", sequence_number: 5,
    response: { ...done.response, id: "other", status: failed ? "failed" : "completed",
      error: failed ? { code: "invalid_api_key", message: "Rejected" } : null,
      usage: { input_tokens: 111, output_tokens: 222, cost: 9 } },
  };
  t.mock.method(globalThis, "fetch", async () => events([
    start, { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item }, done, trailer,
  ]));
  if (failed) await assert.rejects(read(responses), error => providerAccessFailure(error) === undefined && !canFallback(error));
  else assert.equal((await read(responses)).find(part => part.type === "finish")?.finishReason.unified, "error");
  assert.deepEqual(await recorded(), [{ status: "error", inputTokens: 12, outputTokens: 8, costUsd: 0.04 }]);
});

test("Responses withholds tools when the terminal snapshot includes an explicit error", async t => {
  t.mock.method(globalThis, "fetch", async () => events([
    start, { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...start.response, status: "completed", output: [item],
      error: { code: "permission_denied", message: "Rejected" }, usage: { input_tokens: 12, output_tokens: 8 } } },
  ]));
  await assert.rejects(read(responses), rejected);
  assert.deepEqual(await recorded(), [{ status: "error", inputTokens: 12, outputTokens: 8, costUsd: null }]);
});

test("Responses keeps usage and rejects a generated action even if the SDK parses the error before the result", async t => {
  const body = { ...start.response, status: "completed", output: [item], usage: { input_tokens: 12, output_tokens: 8, cost: 0.04 } };
  let error: object | null = null;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...body, error }));
  const generate = async () => getChatModel(responses, { singleAttempt: true }).doGenerate(request);
  assert.equal((await generate()).finishReason.unified, "tool-calls");
  // Missing fields take the SDK's schema-validation path. A complete error
  // takes the SDK's distinct synthetic HTTP 400 path.
  for (const reason of [denial, { code: "permission_denied", type: "invalid_request_error", message: "Rejected" }]) {
    error = reason;
    await assert.rejects(generate(), rejected);
  }
  const rows = await recorded();
  assert.equal(rows.filter(row => row.status === "error").length, 2);
  assert.deepEqual(rows.map(row => [row.inputTokens, row.outputTokens, row.costUsd]), Array(3).fill([12, 8, 0.04]));
});

for (const early of [true, false]) test("a terminal Responses failure needs no error details or EOF, early=" + early, async t => {
  const frames = [
    start, ...(early ? [] : [{ type: "response.output_text.delta", item_id: "item", output_index: 0, delta: "partial" }]),
    { type: "response.failed", sequence_number: 2, response: { id: "first", status: "failed", error: null,
      usage: { input_tokens: 12, output_tokens: 8, cost: 0.06 } } },
  ];
  let close!: () => void;
  const cancelled = new Promise<void>(resolve => { close = resolve; });
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("")));
    },
    cancel() { close(); },
  }), { headers: { "content-type": "text/event-stream" } }));
  await assert.rejects(read(responses), error => providerAccessFailure(error) === undefined);
  await cancelled;
  assert.deepEqual(await recorded(), [{ status: "error", inputTokens: 12, outputTokens: 8, costUsd: 0.06 }]);
});

test("Messages withholds a completed tool when the stop reason carries an explicit error", async t => {
  t.mock.method(globalThis, "fetch", async () => events([
    { type: "message_start", message: { ...message, content: [], stop_reason: null } },
    { type: "content_block_start", index: 0, content_block: message.content[0] },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, error: denial, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ]));
  await assert.rejects(read(messages), rejected);
  assert.deepEqual(await recorded(), [{ status: "error", inputTokens: 12, outputTokens: 8, costUsd: null }]);
});

for (const early of [true, false]) test("Messages keeps explicit model denial codes inside permission errors, early=" + early, async t => {
  t.mock.method(globalThis, "fetch", async () => events([
    ...(early ? [] : [{ type: "message_start", message: { ...message, content: [], stop_reason: null } }]),
    { type: "error", error: { type: "permission_error", code: "model_access_denied", message: "Rejected" } },
  ]));
  await assert.rejects(read(messages), error => providerAccessFailure(error) === "model");
});

for (const ref of [...completions, responses, messages]) for (const stream of [true, false]) {
  test(ref.providerId + " output delivered with a context error prevents refitting, stream=" + stream, async t => {
    const { createModelRuntime } = await import("@/lib/agent/model-runtime");
    const { isContextOverflow } = await import("@/lib/models/context-overflow");
    const error = { code: "context_length_exceeded", message: "Rejected" };
    const body = ref === responses ? { ...start.response, status: "failed", output: [item], error,
      usage: { input_tokens: 12, output_tokens: 8 } }
      : ref === messages ? { ...message, error } : {
        id: "first", model: ref.modelId, created: 123, error, usage: receipt("first", 0.03).usage,
        choices: [{ index: 0, [stream ? "delta" : "message"]: { role: "assistant", content: "Partial" }, finish_reason: "stop" }],
      };
    const frame = ref === responses ? { type: "response.failed", sequence_number: 1, response: body }
      : ref === messages ? { type: "message_start", message: body } : body;
    const send = t.mock.method(globalThis, "fetch", async () => stream ? events([frame]) : Response.json(body));
    const runtime = createModelRuntime({});
    const submit = async () => stream ? read(ref) : getChatModel(ref, { singleAttempt: true }).doGenerate(request);
    let refits = 0;
    await assert.rejects(runtime.recover(submit, async () => { refits++; }, submit), cause => !isContextOverflow(cause));
    assert.equal(refits, 0);
    assert.equal(send.mock.callCount(), 1);
    assert.deepEqual((await recorded()).map(row => [row.status, row.inputTokens, row.outputTokens]), [["error", 12, 8]]);
  });
}

test("temporary service failures and ordinary connection failures remain eligible for retry", async t => {
  let unavailable = true;
  t.mock.method(globalThis, "fetch", async () => {
    if (!unavailable) throw new TypeError("fetch failed");
    return events([{ error: { code: 503, message: "Unavailable" } }]);
  });
  for (const ref of completions) {
    for (const httpFailure of [true, false]) {
      unavailable = httpFailure;
      await assert.rejects(read(ref), error => providerAccessFailure(error) === undefined
        && canFallback(error) && retryDelay(error, 0) !== null);
    }
  }
});
