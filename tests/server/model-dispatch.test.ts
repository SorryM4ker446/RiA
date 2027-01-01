import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { LanguageModelV3FinishReason, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { generateText, streamText, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { skipRetryWaits } from "../helpers/retry-waits";
import { createTestDatabase } from "../helpers/database";
import { seedTestModelPreferences, CHAT_MODEL_REF } from "../helpers/model-library";

const cleanup = createTestDatabase();
process.env.OPENROUTER_API_KEY = "offline-router";
process.env.DEEPSEEK_API_KEY = "offline-deepseek";
const { db } = await import("@/db");
const { observeLanguageModel } = await import("@/lib/models/observe-language");
const { getModelProvider } = await import("@/lib/models/providers");
const { createDeepSeekChatModel } = await import("@/lib/models/providers/deepseek-chat");
const { slotUsage } = await import("@/lib/models/call-slots");
const DEEPSEEK_REF = { providerId: "deepseek", modelId: "deepseek-v4-pro" } as const;
const connections = (["chat-completions", "responses"] as const).map((protocol, i) => ({
  id: `gateway-00000000-0000-0000-0000-00000000000${i}` as const, modelId: "example",
  protocol, name: "Fixture", apiKey: "offline-fixture", baseURL: "https://example.invalid/v1", revision: "initial",
  checks: { basic: true, stream: true, tools: true, result: true, image: false },
}));
const gatewayRefs = connections.map(({ id: providerId, modelId }) => ({ providerId, modelId }));
before(async () => {
  process.env.RIA_MODEL_GATEWAYS = JSON.stringify(connections);
  const settings = await seedTestModelPreferences(db);
  settings.library = [...settings.library, ...[DEEPSEEK_REF, ...gatewayRefs].map(ref => ({
    ...settings.library[0], ...ref, modes: ["chat" as const], supportsTools: true,
  }))];
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
});
after(async () => { await db.$disconnect(); cleanup(); });

const usage = {
  inputTokens: { total: 11, noCache: 11, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const calls = [1, 2].map(n => ({ type: "tool-call" as const, toolName: "write", input: JSON.stringify({ n }), toolCallId: "write_" + n }));
const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "Write the two values." }] }];
const finish = (unified: LanguageModelV3FinishReason["unified"], raw?: string) => ({
  type: "finish" as const, finishReason: { unified, raw }, usage,
});

function request(provider: Parameters<typeof observeLanguageModel>[0], ref = CHAT_MODEL_REF) {
  const reviewed: number[] = [], written: number[] = [], active: number[] = [];
  const model = observeLanguageModel(provider, ref, () => provider);
  const tools = { write: tool({
    inputSchema: z.object({ n: z.number() }),
    needsApproval(input) { reviewed.push(input.n); return false; },
    execute: async input => { active.push(slotUsage().inUse); written.push(input.n); return input.n; },
  }) };
  return { reviewed, written, active, options: { model, tools, prompt: "Write the two values.", maxRetries: 0 } };
}

for (const mode of ["stream", "generate"]) {
  test(mode + " only dispatches client tools on a complete provider response", async () => {
    for (const end of [finish("length", "length"), finish("content-filter", "content_filter"), finish("error", "error"),
      finish("other"), finish("tool-calls", "error"), finish("tool-calls"), finish("stop", "stop"), finish("tool-calls", "tool_calls")]) {
      const provider = new MockLanguageModelV3({
        provider: "openrouter",
        doGenerate: async () => ({ content: calls, finishReason: end.finishReason, usage, warnings: [] }),
        doStream: async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            for (const part of calls) controller.enqueue(part);
            controller.enqueue(end);
            controller.close();
          },
        }) }),
      });
      const { reviewed, written, active, options } = request(provider);
      const completed = end.finishReason.raw === "stop" || end.finishReason.raw === "tool_calls";
      if (mode === "stream") {
        const result = streamText(options);
        await result.consumeStream();
        assert.equal(provider.doStreamCalls.length, 1);
      } else {
        await generateText(options);
        assert.equal(provider.doGenerateCalls.length, 1);
      }
      const expected = completed ? [1, 2] : [];
      assert.deepEqual(reviewed, expected, JSON.stringify(end.finishReason));
      assert.deepEqual(written, expected, JSON.stringify(end.finishReason));
      assert.ok(active.every(count => count === 0), "tool dispatch cannot be blocked behind its own provider slot");
    }
  });
}

for (const mode of ["stream", "generate"]) {
  test(mode + " rejects a torn argument batch before approval while leaving complete inputs to schema validation", async () => {
    for (const [input, expected] of [['{"n":', []], ['{"other":1}', [1]], ['{"n":2}', [1, 2]]] as const) {
      const content = [calls[0], { ...calls[1], input }];
      const end = finish("tool-calls", "tool_calls");
      const provider = new MockLanguageModelV3({
        doGenerate: async () => ({ content, finishReason: end.finishReason, usage, warnings: [] }),
        doStream: async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({
          start(controller) {
            for (const call of content) controller.enqueue(call);
            controller.enqueue(end);
            controller.close();
          },
        }) }),
      });
      const { reviewed, written, options } = request(provider);
      if (mode === "stream") await streamText(options).consumeStream();
      else await generateText(options);
      assert.deepEqual(reviewed, expected);
      assert.deepEqual(written, expected);
    }
  });
}

test("previews stay live but malformed or interrupted tool batches cannot execute or continue as text", async () => {
  for (const tail of [
    [], [finish("length", "length")],
    [{ type: "error" as const, error: new Error("Stream invalid") }, finish("tool-calls", "tool_calls")],
    [finish("tool-calls", "tool_calls"), { type: "error" as const, error: new Error("Late failure") }],
  ]) {
    let source!: ReadableStreamDefaultController<LanguageModelV3StreamPart>;
    const provider = new MockLanguageModelV3({ doStream: async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        source = controller;
        controller.enqueue({ type: "text-start", id: "t" });
        controller.enqueue({ type: "text-delta", id: "t", delta: "Starting" });
        controller.enqueue({ type: "text-end", id: "t" });
        controller.enqueue({ type: "tool-input-start", toolName: "write", id: "write_1" });
        controller.enqueue({ type: "tool-input-delta", id: "write_1", delta: calls[0].input });
        controller.enqueue({ type: "tool-input-end", id: "write_1" });
        controller.enqueue(calls[0]);
      },
    }) }) });
    const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
    const parts: LanguageModelV3StreamPart[] = [];
    for await (const part of (await model.doStream({ prompt })).stream) {
      parts.push(part);
      if (part.type === "tool-input-end") {
        for (const item of tail) source.enqueue(item);
        source.close();
      }
    }
    assert.ok(parts.some(item => item.type === "tool-input-delta"));
    assert.equal(parts.some(item => item.type === "tool-call"), false);
    assert.equal(provider.doStreamCalls.length, 1);
  }
});

for (const terminal of ["error", "finish-error"] as const) {
  test(`a fatal ${terminal} cancels an open transport before publishing pending actions`, async () => {
    let cancels = 0;
    let waitedForEof = false;
    const parts: LanguageModelV3StreamPart[] = [
      { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Partial" },
      { type: "text-end", id: "t" }, calls[0],
      terminal === "error" ? { type: "error", error: new Error("Broken stream") } : finish("error", "error"),
    ];
    const provider = new MockLanguageModelV3({ doStream: async () => ({
      stream: new ReadableStream<LanguageModelV3StreamPart>({
        pull(controller) {
          const part = parts.shift();
          if (part) controller.enqueue(part);
          // A non-blocking check for an already queued usage receipt is
          // allowed. Waiting for the provider's next event would hang.
          else queueMicrotask(() => {
            if (!cancels) { waitedForEof = true; controller.close(); }
          });
        },
        cancel() { cancels++; },
      }, { highWaterMark: 0 }),
    }) });
    const { reviewed, written, options } = request(provider);
    const result = streamText({ ...options, onError: () => {} });
    await result.consumeStream();
    assert.equal(waitedForEof, false);
    assert.equal(cancels, 1);
    assert.equal(provider.doStreamCalls.length, 1);
    assert.deepEqual(reviewed, []);
    assert.deepEqual(written, []);
    assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
  });
}

function gateway(deltas: unknown[], reason: string | null = "tool_calls", onSubmit?: () => void, text?: string) {
  return streamGateway([
    ...deltas.map((tool_calls, index) => ({ delta: { tool_calls, content: index === 0 ? text : undefined }, finish_reason: null })),
    { delta: { tool_calls: [] }, finish_reason: reason },
  ], onSubmit);
}

function streamGateway(events: object[], onSubmit?: () => void) {
  return createOpenRouter({
    apiKey: "offline-fixture-placeholder",
    fetch: async () => {
      onSubmit?.();
      return eventStream(events.map(choice => ({ id: "fixture", model: "example/model", choices: [{ ...choice, index: 0 }] })));
    },
  })("example/model");
}

function eventStream(events: object[]) {
  const body = events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

const delta = (index: number, input: string, start = true) => start
  ? { index, id: "same-id", type: "function", function: { name: "write", arguments: input } }
  : { index, function: { arguments: input } };

function refusedOutput(id: string, responses: boolean, streaming: boolean, action: boolean) {
  const head = { id: "r1", model: id, created_at: 1234567890 };
  const refusal = "Declined.";
  if (!responses) {
    const message = { role: "assistant", content: "Intro. ", refusal, ...(action && { tool_calls: [delta(0, '{"n":1}')] }) };
    const response = { ...head, choices: [{ index: 0, ...(streaming ? { delta: message } : { message }),
      finish_reason: action ? "tool_calls" : "length" }], usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 } };
    return streaming ? eventStream([response]) : Response.json(response);
  }
  const output = [
    ...(action ? [{ type: "function_call", id: "fc_a", call_id: "call_a", name: "write", arguments: '{"n":1}', status: "completed" }] : []),
    { type: "message", id: "msg_a", role: "assistant", status: "completed", content: [{ type: "refusal", refusal }] },
  ];
  const response = { ...head, output, status: action ? "completed" : "incomplete", usage: { input_tokens: 11, output_tokens: 5 },
    ...(!action && { incomplete_details: { reason: "max_output_tokens" } }) };
  if (!streaming) return Response.json(response);
  return eventStream([
    { type: "response.created", response: { ...head, status: "in_progress", output: [] } },
    ...output.flatMap((item, output_index) => [
      { type: "response.output_item.added", output_index, item: { ...item, status: "in_progress",
        ...(item.type === "message" ? { content: [] } : { arguments: "" }) } },
      { type: "response.output_item.done", output_index, item },
    ]),
    { type: "response." + response.status, response },
  ]);
}

for (const ref of [CHAT_MODEL_REF, DEEPSEEK_REF, ...gatewayRefs]) for (const streaming of [true, false]) {
  for (const action of [true, false]) {
    test(ref.providerId + (streaming ? " stream" : " generation") + " honors a structured refusal over " + (action ? "an action" : "a length stop"), async t => {
      const adapter = getModelProvider(ref.providerId);
      await db.modelRequest.deleteMany();
      const fetch = t.mock.method(globalThis, "fetch", async () => refusedOutput(ref.modelId, adapter.protocol === "responses", streaming, action));
      const { reviewed, written, options } = request(adapter.createChatModel(ref.modelId), ref);
      const result = streaming ? streamText(options) : await generateText(options);
      if ("consumeStream" in result) await result.consumeStream();
      assert.deepEqual(reviewed, []);
      assert.deepEqual(written, []);
      assert.equal(fetch.mock.callCount(), 1);
      assert.equal(await result.finishReason, "content-filter");
      assert.equal(await result.text, adapter.protocol === "responses" ? "Declined." : "Intro. Declined.");
      assert.equal(await db.modelRequest.count({ where: { inputTokens: 11, outputTokens: 5 } }), 1);
    });
  }
}

test("a refusal first reported in an incomplete Responses receipt prevents automatic continuation", async t => {
  const ref = gatewayRefs.find(item => getModelProvider(item.providerId).protocol === "responses")!;
  const adapter = getModelProvider(ref.providerId);
  await db.modelRequest.deleteMany();
  const head = { id: "r1", model: ref.modelId, created_at: 1234567890 };
  const message = { type: "message", id: "msg_a", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "Intro. ", annotations: [] }] };
  const refusal = { ...message, id: "msg_b", status: "incomplete", content: [{ type: "refusal", refusal: "Declined." }] };
  const fetch = t.mock.method(globalThis, "fetch", async () => eventStream([
    { type: "response.created", response: { ...head, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.incomplete", response: { ...head, status: "incomplete", output: [message, refusal],
      incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 11, output_tokens: 5 } } },
  ]));
  const { reviewed, written, options } = request(adapter.createChatModel(ref.modelId), ref);
  const result = streamText(options);
  await result.consumeStream();
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(await result.finishReason, "content-filter");
  assert.match(await result.text, /^Intro\. /);
  assert.deepEqual(reviewed, []);
  assert.deepEqual(written, []);
  assert.equal(await db.modelRequest.count({ where: { inputTokens: 11, outputTokens: 5 } }), 1);
});

for (const ref of [CHAT_MODEL_REF, DEEPSEEK_REF]) for (const streaming of [true, false]) {
  test(ref.providerId + (streaming ? " stream" : " generation") + " requires a name for every action before releasing the batch", async () => {
    for (const name of ["", "  ", "write"]) {
      await db.modelRequest.deleteMany();
      const tool_calls = calls.map((call, index) => ({
        index, id: call.toolCallId, type: "function", function: { name: index ? name : call.toolName, arguments: call.input },
      }));
      const message = { role: "assistant", content: "Working.", tool_calls };
      const valid = !!name.trim();
      const response = {
        id: "fixture", model: ref.modelId, usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16, cost: 0.01 },
        choices: [{ index: 0, ...(streaming ? { delta: message } : { message }), finish_reason: valid ? "stop" : "tool_calls" }],
      };
      const fetch = async () => streaming ? eventStream([response]) : Response.json(response);
      const provider = ref.providerId === "deepseek"
        ? createDeepSeekChatModel({ modelId: ref.modelId, getApiKey: () => "offline-test", fetch })
        : createOpenRouter({ apiKey: "offline-test", fetch })(ref.modelId);
      const { reviewed, written, options } = request(provider, ref);
      const result = streaming ? streamText(options) : await generateText(options);
      if ("consumeStream" in result) await result.consumeStream();
      assert.deepEqual(reviewed, valid ? [1, 2] : []);
      assert.deepEqual(written, reviewed);
      assert.equal(await result.finishReason, valid ? "tool-calls" : "error");
      const receipts = await db.modelRequest.findMany();
      assert.deepEqual(receipts.map(row => [row.status, row.inputTokens, row.outputTokens]), [[valid ? "success" : "error", 11, 5]]);
      if (ref.providerId === "openrouter") assert.equal(receipts[0].costUsd, 0.01);
      assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
    }
  });
}

test("a provider-executed call does not turn a completed text answer into a local tool batch", async () => {
  const call = { ...calls[0], providerExecuted: true };
  const ending = finish("stop", "stop");
  const provider = new MockLanguageModelV3({
    doGenerate: async () => ({ content: [call], finishReason: ending.finishReason, usage, warnings: [] }),
    doStream: async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) { controller.enqueue(call); controller.enqueue(ending); controller.close(); },
    }) }),
  });
  const { options: { model } } = request(provider);
  const generated = await model.doGenerate({ prompt });
  assert.equal(generated.content[0].type, "tool-call");
  assert.equal(generated.finishReason.unified, "stop");
  const streamed = [];
  for await (const part of (await model.doStream({ prompt })).stream) streamed.push(part);
  assert.deepEqual(streamed.map(part => part.type), ["tool-call", "finish"]);
  assert.deepEqual(streamed.at(-1), ending);
});

test("encrypted reasoning ends retry eligibility and still permits a text continuation", async t => {
  skipRetryWaits(t);
  const detail = { type: "reasoning.encrypted", data: "opaque" };
  const chunk = (delta: object, finish_reason: string | null = null) => ({
    id: "fixture", model: CHAT_MODEL_REF.modelId, choices: [{ index: 0, delta, finish_reason }],
  });
  for (const interrupted of [true, false]) {
    let requests = 0;
    const provider = createOpenRouter({
      apiKey: "offline-test",
      fetch: async () => ++requests === 1 ? eventStream([
        chunk({ reasoning_details: [detail] }),
        interrupted ? { error: { message: "Interrupted", code: 503 } } : chunk({ content: "First" }, "length"),
      ]) : eventStream([chunk({ content: " last" }, "stop")]),
    })(CHAT_MODEL_REF.modelId);
    const { options: { model } } = request(provider);
    if (interrupted) {
      await assert.rejects(async () => model.doStream({ prompt }), error => {
        assert.equal((error as { statusCode?: number }).statusCode, 503);
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, /Interrupted|opaque/);
        return true;
      });
      assert.equal(requests, 1);
    } else {
      let text = "";
      for await (const part of (await model.doStream({ prompt })).stream) if (part.type === "text-delta") text += part.delta;
      assert.equal(text, "First last");
      assert.equal(requests, 2);
    }
    assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
  }
});

test("OpenRouter keeps split tool names, interleaved calls and the SDK reasoning receipt together", async () => {
  const details = [{ type: "reasoning.encrypted", data: "opaque-sample", id: "rs_a", format: "openai-responses-v1", index: 0 }];
  const provider = streamGateway([
    { delta: { reasoning_details: details, tool_calls: [
      { index: 0, id: "same-id", type: "function", function: { name: "wr", arguments: '{"n":' } },
      delta(1, '{"n":2}'),
    ] }, finish_reason: null },
    { delta: { tool_calls: [{ index: 0, function: { name: "ite", arguments: '1}' } }] }, finish_reason: "tool_calls" },
  ]);
  const { reviewed, written, options } = request(provider);
  const result = streamText(options);
  const previews: string[] = [];
  for await (const part of result.fullStream) if (part.type === "tool-input-start") previews.push(part.toolName);
  assert.equal(await result.finishReason, "tool-calls");
  assert.deepEqual(previews, ["write", "write"]);
  assert.deepEqual(reviewed, [1, 2]);
  assert.deepEqual(written, [1, 2]);
  const batch = await result.toolCalls;
  assert.equal(new Set(batch.map(call => call.toolCallId)).size, 2);
  assert.deepEqual(batch.flatMap(call => call.providerMetadata?.openrouter?.reasoning_details ?? []), details);
});

test("a single unnumbered gateway call retains one identity across fragments", async () => {
  const start = { id: "single", type: "function", function: { name: "write", arguments: '{"n":' } };
  const { reviewed, written, options } = request(gateway([[start], [{ function: { arguments: '1}' } }]]));
  await streamText(options).consumeStream();
  assert.deepEqual(reviewed, [1]);
  assert.deepEqual(written, [1]);
});

test("a gateway truncation before its first visible preview cannot trigger another request", async t => {
  skipRetryWaits(t);
  for (const text of [undefined, "Preparing the write"]) {
    let submissions = 0;
    const { options, reviewed, written } = request(gateway([[delta(0, '{"n":')]], "length", () => { submissions++; }, text));
    const result = streamText({ ...options, onError() {} });
    await result.consumeStream();
    assert.equal(submissions, 1);
    assert.deepEqual(reviewed, []);
    assert.deepEqual(written, []);
    assert.equal(await result.finishReason, "length");
    assert.equal(await result.text, text ?? "");
  }
});

test("a transient stream failure after a raw tool argument cannot replay the request", async t => {
  skipRetryWaits(t);
  const error = Object.assign(new Error("transport failed"), { statusCode: 503 });
  const provider = new MockLanguageModelV3({ provider: "openrouter", doStream: async () => ({
    stream: new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        controller.enqueue({ type: "raw", rawValue: { choices: [{ delta: { tool_calls: [delta(0, '{"n":')] } }] } });
        controller.enqueue({ type: "error", error });
        controller.close();
      },
    }),
  }) });
  const observed = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
  await assert.rejects(async () => observed.doStream({ prompt }), error);
  assert.equal(provider.doStreamCalls.length, 1);
  assert.deepEqual(slotUsage(), { waiting: 0, inUse: 0 });
});

test("a partial DeepSeek action cannot be replayed before a name or preview arrives", async t => {
  skipRetryWaits(t);
  const chunk = (delta: unknown, finish_reason: string | null = null) =>
    "data: " + JSON.stringify({ id: "fixture", choices: [{ delta, finish_reason, index: 0 }] }) + "\n\n";
  for (const end of ["length", "with-text", "eof", "broken"] as const) {
    let submissions = 0;
    const provider = createDeepSeekChatModel({
      modelId: "deepseek-v4-pro", getApiKey: () => "offline-test", fetch: async () => {
        submissions++;
        const first = chunk({ content: end === "with-text" ? "Saving" : undefined, tool_calls: [{ index: 0, id: "partial", function: { arguments: '{"n":' } }] });
        const last = end === "length" || end === "with-text" ? chunk({}, "length") : end === "broken" ? "data: {\n\n" : "";
        return new Response(first + last, { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    const { options, reviewed, written } = request(provider, DEEPSEEK_REF);
    const errors: unknown[] = [];
    const result = streamText({ ...options, onError({ error }) { errors.push(error); } });
    await result.consumeStream();
    assert.equal(submissions, 1, end);
    assert.deepEqual(reviewed, []);
    assert.deepEqual(written, []);
    if (end === "broken") {
      assert.equal(errors.length, 1);
      await assert.rejects(async () => result.finishReason, { name: "AI_NoOutputGeneratedError" });
    } else {
      assert.equal(await result.finishReason, end === "eof" ? "error" : "length", end);
      assert.equal(await result.text, end === "with-text" ? "Saving" : "");
    }
    assert.deepEqual(slotUsage(), { waiting: 0, inUse: 0 });
  }
});

test("streamed approval and execution follow the declared order even when a later argument completes first", async () => {
  for (const provider of [
    gateway([[delta(0, '{"n":'), delta(1, '{"n":1}')], [delta(0, '0}', false)]]),
    gateway([[delta(1, '{"n":1}'), delta(0, '{"n":0}')]]),
  ]) {
    const { options, reviewed, written } = request(provider);
    const result = streamText(options);
    await result.consumeStream();
    assert.equal(await result.finishReason, "tool-calls");
    assert.deepEqual(reviewed, [0, 1]);
    assert.deepEqual(written, [0, 1]);
  }
});

test("a faster dependent write still waits for the preceding approval in the same SDK step", async () => {
  const { createModelSchedule } = await import("@/tools/model-schedule");
  const descriptor = { id: "write", access: { write: true, resource: "document" } } as import("@/tools/types").AnyToolDescriptor;
  const dispatch = createModelSchedule([descriptor]);
  const reviewed: number[] = [], blocked: number[] = [], written: number[] = [];
  const write = tool({
    inputSchema: z.object({ n: z.number() }),
    needsApproval(input, call) {
      const operation = dispatch.prepare(descriptor, input, call);
      reviewed.push(input.n);
      if (input.n === 0) dispatch.schedule.refused(operation, call.toolCallId);
      return input.n === 0;
    },
    execute: async (input, call) => dispatch.schedule.run(dispatch.operation(descriptor, input, call), call.abortSignal, async skip => {
      (skip ? blocked : written).push(input.n);
      return !skip;
    }, Boolean),
  });
  const { options } = request(gateway([[delta(0, '{"n":'), delta(1, '{"n":1}')], [delta(0, '0}', false)]]));
  const result = streamText({ ...options, ...dispatch.bind({ write }).sdk });
  await result.consumeStream();
  assert.deepEqual(reviewed, [0, 1]);
  assert.deepEqual(blocked, [1]);
  assert.deepEqual(written, []);
});

test("changing the upstream identity of an initially unidentified call invalidates the whole batch", async () => {
  const provider = gateway([
    [{ ...delta(0, '{"n":'), id: null }],
    [{ ...delta(0, '1', false), id: "first" }],
    [{ ...delta(0, '}', false), id: "other" }],
  ]);
  const { options, reviewed, written } = request(provider);
  const result = streamText(options);
  await result.consumeStream();
  assert.equal(await result.finishReason, "error");
  assert.deepEqual(reviewed, []);
  assert.deepEqual(written, []);
});

test("usage and signature trailers are accepted but late reasoning cannot authorize a gateway action", async () => {
  for (const [trailer, valid] of [
    [{}, true],
    [{ reasoning_details: [{ type: "reasoning.text", signature: "trailer" }] }, true],
    [{ reasoning_details: [{ type: "reasoning.text", text: "Late" }] }, false],
    [{ reasoning_details: [{ type: "reasoning.summary", summary: "Late" }] }, false],
    [{ reasoning: "Late" }, false],
    [{ content: "Late" }, false],
  ] as const) {
    const provider = streamGateway([
      { delta: { tool_calls: [delta(0, '{"n":1}')] }, finish_reason: "tool_calls" },
      { delta: trailer, finish_reason: null },
    ]);
    const { options, reviewed, written } = request(provider);
    const result = streamText(options);
    await result.consumeStream();
    assert.deepEqual(reviewed, valid ? [1] : [], JSON.stringify(trailer));
    assert.deepEqual(written, reviewed);
    assert.equal(await result.finishReason, valid ? "tool-calls" : "error");
  }
});

test("gateway text with an absent or failed ending has a failed attempt receipt", async () => {
  for (const [finish_reason, status] of [["stop", "success"], ["aborted", "aborted"], ["error", "error"], [null, "error"]] as const) {
    for (const streaming of [true, false]) {
      await db.modelRequest.deleteMany();
      const message = { role: "assistant", content: "Partial text" };
      const provider = streaming ? streamGateway([{ delta: message, finish_reason }]) : createOpenRouter({
        apiKey: "offline-fixture-placeholder",
        fetch: async () => Response.json({ id: "reply", model: "example/model", choices: [{ index: 0, message, finish_reason }] }),
      })("example/model");
      const { options } = request(provider);
      if (streaming) await streamText(options).consumeStream();
      else await generateText(options);
      const attempts = await db.modelRequest.findMany();
      assert.deepEqual(attempts.map(item => item.status), [status], JSON.stringify({ streaming, finish_reason }));
    }
  }
});

test("an unknown DeepSeek finish does not record a partial answer as a successful request", async () => {
  for (const finish_reason of ["error", "unknown"]) {
    for (const streaming of [true, false]) {
      await db.modelRequest.deleteMany();
      const message = { role: "assistant", content: "Partial" };
      const provider = createDeepSeekChatModel({
        modelId: DEEPSEEK_REF.modelId, getApiKey: () => "offline-test", fetch: async () => streaming
          ? new Response("data: " + JSON.stringify({ choices: [{ index: 0, delta: message, finish_reason }] }) + "\n\n", {
            headers: { "Content-Type": "text/event-stream" },
          })
          : Response.json({ choices: [{ index: 0, message, finish_reason }] }),
      });
      const { options } = request(provider, DEEPSEEK_REF);
      if (streaming) await streamText(options).consumeStream();
      else await generateText(options);
      const attempts = await db.modelRequest.findMany();
      assert.deepEqual(attempts.map(item => [item.modelProvider, item.status]), [["deepseek", "error"]]);
    }
  }
});

test("a gateway's trailing argument fragments cannot dispatch an action a second time", async () => {
  for (const trailing of ["", " ", "\n"]) {
    // Two different indexes sharing a provider ID are independent actions.
    // A repeated end on just one of those indexes is still the same action.
    const provider = gateway([[delta(0, '{"n":1}'), delta(1, '{"n":')], [delta(0, trailing, false), delta(1, '2}', false)]]);
    const { reviewed, written, options } = request(provider);
    const result = streamText(options);
    await result.consumeStream();
    assert.equal(await result.finishReason, "tool-calls");
    assert.deepEqual(reviewed, [1, 2]);
    assert.deepEqual(written, [1, 2]);
  }
});

test("a malformed or unconfirmed gateway batch cannot dispatch an earlier complete action", async () => {
  for (const provider of [
    gateway([[delta(0, '{"n":1}')], [delta(0, 'oops', false)]]),
    gateway([[delta(0, '{"n":1}'), delta(1, '{"n":')]]),
    ...["length", "content_filter", null, "unknown"].map(reason => gateway([[delta(0, '{"n":1}')]], reason)),
  ]) {
    const { reviewed, written, options } = request(provider);
    const result = streamText(options);
    await result.consumeStream();
    assert.deepEqual(reviewed, []);
    assert.deepEqual(written, []);
    assert.ok(!["stop", "tool-calls"].includes(await result.finishReason));
  }
});

test("conflicting stream endings cannot trigger a continuation or release queued tools", async () => {
  for (const ending of [
    [finish("length"), finish("error")],
    [calls[0], finish("tool-calls"), { type: "text-delta" as const, id: "t", delta: "late" }],
    [calls[0], finish("tool-calls"), finish("stop")],
  ]) {
    const provider = new MockLanguageModelV3({ doStream: async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        controller.enqueue({ type: "text-start", id: "t" });
        controller.enqueue({ type: "text-delta", id: "t", delta: "Starting" });
        controller.enqueue({ type: "text-end", id: "t" });
        for (const part of ending) controller.enqueue(part);
        controller.close();
      },
    }) }) });
    const { reviewed, options } = request(provider);
    const result = streamText(options);
    await result.consumeStream();
    assert.equal(provider.doStreamCalls.length, 1);
    assert.deepEqual(reviewed, []);
    assert.equal(await result.finishReason, "error");
  }
});

test("a provider abort before any output is recorded without resending the request", async t => {
  skipRetryWaits(t);
  const provider = new MockLanguageModelV3({ provider: "deepseek", doStream: async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) { controller.enqueue(finish("error", "aborted")); controller.close(); },
  }) }) });
  const model = observeLanguageModel(provider, CHAT_MODEL_REF, () => provider);
  await assert.rejects(async () => model.doStream({ prompt }), { name: "AbortError" });
  assert.equal(provider.doStreamCalls.length, 1);
  const row = await db.modelRequest.findFirstOrThrow({ orderBy: { createdAt: "desc" } });
  assert.equal(row.errorCode, "ABORTED");
  assert.equal(slotUsage().inUse, 0);
});
