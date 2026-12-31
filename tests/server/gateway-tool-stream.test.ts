import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import type { LanguageModelV3, LanguageModelV3StreamPart as Part } from "@ai-sdk/provider";
import { continueTruncated } from "@/lib/models/continuation";
import { responseFinish } from "@/lib/models/response-finish";
import { distinguishToolCalls, inspectToolBatch, type LocalToolBatch } from "@/lib/models/response-tools";
import { toolStreamGuard } from "@/lib/models/providers/tool-stream";

const tools = ["read", "readPage", "save"].map(name => ({
  type: "function" as const, name, inputSchema: { type: "object" as const },
}));
const call = (index: number, name: string | undefined, args: string, id?: string) =>
  ({ index, id, type: "function", function: { name, arguments: args } });
const chunk = (tool_calls?: unknown[], finish_reason?: string) =>
  ({ id: "response", choices: [{ index: 0, delta: { tool_calls }, finish_reason }] });
const receipt = { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } };

async function chat(events: unknown[], includeRawChunks = false) {
  const model = createOpenAI({ name: "ria-gateway", apiKey: "offline",
    fetch: async () => new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } }),
  }).chat("example");
  return collect(model, includeRawChunks);
}

async function collect(model: LanguageModelV3, includeRawChunks = false) {
  const { stream } = await model.doStream({ prompt: [], tools, includeRawChunks: true });
  const guard = toolStreamGuard(model.provider, includeRawChunks)!;
  const distinguish = distinguishToolCalls(new Set());
  let batch: LocalToolBatch = "none";
  const checked = guard.transform(stream, tools).pipeThrough(new TransformStream<Part, Part>({
    transform(part, controller) {
      batch = inspectToolBatch(batch, part);
      controller.enqueue(part.type === "finish"
        ? { ...part, finishReason: responseFinish(model.provider, part.finishReason, batch) } : distinguish(part));
    },
  }));
  const reader = continueTruncated(checked, { prompt: [] }, async () => assert.fail("Unexpected continuation"), undefined, guard).getReader();
  const parts: Part[] = [];
  let error: unknown;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      parts.push(item.value);
    }
  } catch (cause) { error = cause; }
  return { guard, parts, error, calls: parts.filter(part => part.type === "tool-call"), end: parts.find(part => part.type === "finish") };
}

function transport(events: { type: string; [key: string]: unknown }[]) {
  return { apiKey: "offline", fetch: async () => new Response(
    events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } },
  ) };
}

test("only a valid price from the matching completion makes it through the SDK usage trailer", async () => {
  for (const [id, cost, expected] of [
    ["response", 0, 0], ["response", 0.01, 0.01], ["other", 9, undefined],
    ["response", -1, undefined], ["response", "0.07", undefined],
  ] as const) {
    const { end, error } = await chat([chunk(undefined, "stop"), { ...receipt, id, usage: { ...receipt.usage, cost } }]);
    assert.ifError(error);
    assert.equal(end?.finishReason.unified, "stop");
    assert.equal(end?.usage.raw?.cost, expected);
  }
});

test("Responses preserves the SDK's expanded parallel calls when another item finishes first", async () => {
  const response = { model: "gpt-5.4", id: "resp_1", created_at: 1234567890 };
  const wrapper = { type: "function_call", id: "fc_0", call_id: "batch", name: "parallel", status: "completed",
    arguments: JSON.stringify({ tool_uses: [
      { recipient_name: "functions.read", parameters: { n: 1 } },
      { recipient_name: "functions.save", parameters: { n: 2 } },
    ] }) };
  const last = { type: "function_call", id: "fc_1", call_id: "last", name: "save", status: "completed", arguments: '{"n":3}' };
  const output = [wrapper, last];
  const { parts, calls, end, error } = await collect(createOpenAI(transport([
    { type: "response.created", response: { ...response, status: "in_progress", output: [], usage: null } },
    ...output.map((item, output_index) => ({ type: "response.output_item.added", output_index, item: { ...item, arguments: "", status: "in_progress" } })),
    ...[1, 0].flatMap(output_index => [
      { type: "response.function_call_arguments.delta", output_index, item_id: output[output_index].id, delta: output[output_index].arguments },
      { type: "response.output_item.done", output_index, item: output[output_index] },
    ]),
    { type: "response.completed", response: { ...response, output, status: "completed", usage: { input_tokens: 10, output_tokens: 8, cost: 0.01 } } },
  ])).responses(response.model));
  assert.ifError(error);
  assert.equal(end?.finishReason.unified, "tool-calls");
  assert.equal(end?.usage.raw?.cost, 0.01);
  assert.deepEqual(calls.map(part => [part.toolName, part.input]), [["read", '{"n":1}'], ["save", '{"n":2}'], ["save", '{"n":3}']]);
  for (const call of calls) {
    assert.equal(parts.flatMap(p => p.type === "tool-input-delta" && p.id === call.toolCallId ? [p.delta] : []).join(""), call.input);
  }
});

test("Messages accepts tools included in the opening message and subsequent ordered ID reuse", async () => {
  const tool = { type: "tool_use", id: "shared", name: "save", input: { n: 1 } };
  const { calls, end, error } = await collect(createAnthropic(transport([
    { type: "message_start", message: { id: "msg_1", model: "claude", role: "assistant", content: [tool], usage: { input_tokens: 8, output_tokens: 1 } } },
    { type: "content_block_start", index: 1, content_block: { ...tool, input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"n":2}' } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
    { type: "ping" },
  ])).messages("claude"));
  assert.ifError(error);
  assert.equal(end?.finishReason.unified, "tool-calls");
  assert.deepEqual(calls.map(call => call.input), ['{"n":1}', '{"n":2}']);
  assert.equal(new Set(calls.map(call => call.toolCallId)).size, 2);
});

for (const protocol of ["Messages", "Responses"] as const) {
  const messages = protocol === "Messages";
  const response = { model: "gpt-5.4", id: "resp_blocks", created_at: 1234567890 };
  const start = messages
    ? { type: "message_start", message: { id: "msg_blocks", model: "claude", role: "assistant", content: [], usage: { input_tokens: 10 } } }
    : { type: "response.created", response: { ...response, status: "in_progress", output: [], usage: null } };
  const complete = (output?: unknown[]) => ({ type: "response.completed",
    response: { ...response, status: "completed", output, usage: { input_tokens: 10, output_tokens: 8 } } });
  const end = messages
    ? [{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } }, { type: "message_stop" }]
    : [complete()];
  const item = (index: number) => ({ type: "function_call", name: "save", id: "fc_" + index,
    call_id: "call_" + index, arguments: JSON.stringify({ n: index }), status: "completed" });
  const action = (index: number) => messages ? [
    { type: "content_block_start", index, content_block: { type: "tool_use", id: "call_" + index, name: "save", input: {} } },
    { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: item(index).arguments } },
    { type: "content_block_stop", index },
  ] : [
    { type: "response.output_item.added", output_index: index, item: { ...item(index), arguments: "", status: "in_progress" } },
    { type: "response.function_call_arguments.delta", output_index: index, item_id: item(index).id, delta: item(index).arguments },
    { type: "response.output_item.done", output_index: index, item: item(index) },
  ];
  const read = (events: Parameters<typeof transport>[0]) => collect(messages
    ? createAnthropic(transport(events)).messages("claude") : createOpenAI(transport(events)).responses(response.model));

  test(protocol + " withholds all sibling calls if an entire output block is missing", async () => {
    for (const events of [
      [start, ...action(0), ...action(2), ...end],
      [start, ...action(1), ...end],
      [start, ...action(0), ...action(Number.MAX_SAFE_INTEGER), ...end],
      [...action(5), ...action(3), ...end],
    ]) {
      const { calls, parts, error, end: finish, guard } = await read(events);
      assert.ifError(error);
      assert.ok(parts.some(part => part.type === "tool-input-start"));
      assert.equal(guard.preventsRetry, true);
      assert.deepEqual(calls, []);
      assert.equal(finish?.finishReason.unified, "error");
    }
  });

  test(protocol + " counts non-tool blocks, accepts late lower indexes and supports relative indexes without an opening event", async () => {
    const reasoning = { type: "reasoning", id: "rs_0", summary: [] };
    const prefix = messages ? [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_stop", index: 0 },
    ] : [
      { type: "response.output_item.added", output_index: 0, item: reasoning },
      { type: "response.output_item.done", output_index: 0, item: reasoning },
    ];
    for (const events of [
      [start, ...prefix, ...action(2), ...action(1), ...end],
      [...action(2), ...action(1), ...end],
      ...(!messages ? [[start, ...action(1), ...action(2), complete([reasoning, item(1), item(2)])]] : []),
    ]) {
      const { calls, error, end: finish } = await read(events);
      assert.ifError(error);
      assert.equal(finish?.finishReason.unified, "tool-calls");
      assert.deepEqual(calls.map(call => call.input), ['{"n":1}', '{"n":2}']);
    }
  });
}

test("Chat Completions keeps split names and interleaved arguments paired by index through SDK normalization", async () => {
  for (const finish of ["tool_calls", "stop"]) {
    const events = [
      chunk([call(1, "read", '{"page":', "shared"), call(0, "save", '{"value":', "shared")]),
      chunk([call(1, "Page", "2}")]),
      chunk([call(0, undefined, '"ok"}'), call(1, undefined, " ")]),
      chunk(undefined, finish), receipt,
    ];
    const raw = finish === "stop";
    const { parts, error, end, calls, guard } = await chat(events, raw);
    assert.ifError(error);
    assert.equal(guard.preventsRetry, true);
    assert.equal(parts.filter(part => part.type === "raw").length, raw ? events.length : 0);
    assert.deepEqual(calls.map(part => [part.toolName, part.input]), [["save", '{"value":"ok"}'], ["readPage", '{"page":2} ']]);
    assert.equal(new Set(calls.map(part => part.toolCallId)).size, 2);
    const previews = parts.filter(part => part.type === "tool-input-start");
    assert.deepEqual(previews.map(part => part.toolName), ["save", "readPage"]);
    for (const { toolCallId, toolName, input } of calls) {
      assert.equal(previews.find(part => part.id === toolCallId)?.toolName, toolName);
      assert.equal(parts.flatMap(part => part.type === "tool-input-delta" && part.id === toolCallId ? [part.delta] : []).join(""), input);
      assert.equal(parts.filter(part => part.type === "tool-input-end" && part.id === toolCallId).length, 1);
    }
    assert.equal(end?.finishReason.unified, "tool-calls");
    assert.equal(end?.usage.inputTokens.total, 12);
    assert.equal(end?.usage.outputTokens.total, 3);
  }
});

test("Chat Completions withholds even complete siblings on conflicts, late fragments, truncation or an orphan", async () => {
  const first = chunk([call(0, "save", "{}", "A"), call(1, "save", '{"a":', "B")]);
  const last = chunk([call(1, undefined, "1}")], "tool_calls");
  for (const tail of [
    [], [chunk([call(1, undefined, "1}")])], [chunk(undefined, "tool_calls")],
    [chunk([call(1, undefined, "1}", "C")], "tool_calls")],
    [chunk([call(1, "More", "1}")], "tool_calls")],
    [{ ...last, id: "unrelated" }], [{ ...last, choices: [{ ...last.choices[0], index: 1 }] }],
    [chunk([call(1, undefined, "1}")], "length")],
    [chunk(undefined, "length"), last], [last, last], [last, chunk(undefined, "tool_calls")],
    [last, chunk([call(1, undefined, " ")])], [last, chunk(undefined, "stop")],
  ]) {
    const { guard, calls, end, error } = await chat([first, ...tail, receipt]);
    assert.ifError(error);
    assert.equal(guard.preventsRetry, true);
    assert.deepEqual(calls, [], JSON.stringify(tail));
    assert.ok(end && ["length", "error"].includes(end.finishReason.unified));
  }
  const orphan = await chat([chunk([call(0, undefined, '{"a":', "unidentified")])]);
  assert.ok(orphan.error);
  assert.deepEqual(orphan.calls, []);
  assert.equal(orphan.guard.preventsRetry, true);
});

test("protocol selection takes precedence over SDK names and preserves aliases and normalized inputs", () => {
  const finish: Part = { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" },
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } };
  const start = { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "A" } };
  const arg = { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{}" } };
  const close = { type: "content_block_stop", index: 2 };
  const stop = { type: "message_delta", delta: { stop_reason: "tool_use" } };
  const text = { ...start, content_block: { type: "text", text: "" } };
  const done = { type: "message_stop" };
  const accept = (guard: NonNullable<ReturnType<typeof toolStreamGuard>>, ...events: unknown[]) => {
    for (const rawValue of events) assert.equal(guard.accept({ type: "raw", rawValue }), null);
    const end = guard.accept(finish);
    assert.ok(end?.type === "finish");
    return end.finishReason.unified;
  };
  assert.equal(accept(toolStreamGuard("openai.responses", false, "messages")!, start, arg, close, stop, done), "tool-calls");
  assert.equal(accept(toolStreamGuard("anthropic.messages")!, start, arg, close, stop, done), "tool-calls");
  assert.equal(accept(toolStreamGuard("normalized", false, "messages")!), "tool-calls");
  assert.equal(accept(toolStreamGuard("anthropic.messages")!, start, arg, close, { ...stop, delta: { stop_reason: "end_turn" } }, done), "error");
  for (const events of [[arg, stop, done], [start, arg, stop, done], [start, arg, close, stop], [start, arg, close, done],
    [text, start, arg, close, stop, done], [start, arg, close, { ...text, index: 3 }, stop, done],
    [start, arg, close, { ...close, index: 3 }, stop, done],
    [start, arg, close, close, stop, done], [start, arg, close, stop, done, arg], [start, arg, close, stop, done, done]]) {
    assert.equal(accept(toolStreamGuard("custom", false, "messages")!, ...events), "error");
  }
  const item = { type: "function_call", id: "fc_a", name: "save", call_id: "A" };
  const added = { type: "response.output_item.added", output_index: 0, item };
  const delta = { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: "{}" };
  const closed = { type: "response.output_item.done", output_index: 0, item: { ...item, arguments: "{}", status: "completed" } };
  const completed = { type: "response.completed", response: { status: "completed" } };
  assert.equal(accept(toolStreamGuard("custom", false, "responses")!, added, delta, closed, completed), "tool-calls");
  assert.equal(accept(toolStreamGuard("openai.responses")!, added, { ...delta, delta: '{"n":1}' }, closed, completed), "error");
  assert.equal(accept(toolStreamGuard("openai.responses")!, added, delta, closed, completed, completed), "error");
  const message = { ...added, item: { id: "msg_1", type: "message" } };
  assert.equal(accept(toolStreamGuard("openai.responses")!, message, added, delta, closed, completed), "error");
  for (const output of [[], [{ ...closed.item, call_id: "other" }], [{ ...closed.item, arguments: '{"n":1}' }]]) {
    assert.equal(accept(toolStreamGuard("openai.responses")!, added, delta, closed,
      { ...completed, response: { status: "completed", output } }), "error");
  }
  assert.equal(responseFinish("custom", { unified: "stop", raw: "end_turn" }, "complete", "messages").unified, "error");
  assert.equal(responseFinish("custom", { unified: "tool-calls", raw: undefined }, "complete", "chat-completions").unified, "error");
});

test("cancelling a guarded stream cancels the upstream reader", async () => {
  const reasons: unknown[] = [];
  const source = new ReadableStream<Part>({ cancel(reason) { reasons.push(reason); } });
  const reader = toolStreamGuard("ria-gateway.chat")!.transform(source, tools).getReader();
  const reason = new DOMException("Stop", "AbortError");
  const pending = reader.read();
  await reader.cancel(reason);
  assert.equal((await pending).done, true);
  assert.deepEqual(reasons, [reason]);
});
