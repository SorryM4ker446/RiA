import assert from "node:assert/strict";
import { test } from "node:test";
import type { LanguageModelV3, LanguageModelV3StreamPart as Part } from "@ai-sdk/provider";
import { finalStepText } from "@/lib/ai/answer-text";
import { displayReasoningMetadata, reasoningKindOf } from "@/lib/chat/thinking";
import { gatewayChatModel } from "@/lib/models/providers/gateway";
import { getModelProvider, type ChatTransport } from "@/lib/models/providers";
import { toolStreamGuard } from "@/lib/models/providers/tool-stream";
import { projectReasoning, readTextPhase, reasoningOrigin, tagGeneratedReasoning, tagReasoningPart } from "@/lib/models/reasoning-replay";

delete process.env.RIA_TEST_PROVIDER;
process.env.OPENROUTER_API_KEY = "offline-router";
process.env.DEEPSEEK_API_KEY = "offline-deepseek";
const modelId = "sample/chat";
const gateway = (protocol: "chat-completions" | "responses" | "messages", id = modelId) =>
  gatewayChatModel({ name: "Local", protocol, baseURL: "https://example.invalid/v1", apiKey: "offline" }, id);

const request = { prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "sample" }] }] };
const info = { id: "chat-test", model: modelId, created: 1234567890 };
const usage = { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 };

function sse(events: unknown[]) {
  const utf8 = new TextEncoder();
  const wire = utf8.encode(events.map(value => "data: " + JSON.stringify(value) + "\r\n\r\n").join("") + "data: [DONE]\r\n\r\n");
  // Include split UTF-8 sequences, SSE records and multiple records in one read.
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (let pos = 0; pos < wire.length; pos += 89) controller.enqueue(wire.slice(pos, pos + 89));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}
const chunks = (...deltas: unknown[]) => [
  ...deltas.map(delta => ({ ...info, choices: [{ index: 0, delta, finish_reason: null }] })),
  { ...info, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  { ...info, choices: [], usage },
];

test("Chat Completions preserves the request role and output cap for native and custom model IDs", async t => {
  const requests: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { model, messages, max_tokens, max_completion_tokens } = JSON.parse(init.body);
    requests.push([model, messages[0].role, max_tokens, max_completion_tokens]);
    return Response.json({ ...info, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage });
  });
  const cases = ["gpt-5.2", "o3-mini", "gpt-5-chat-latest", "gpt-4o-mini", "vendor/o3-custom"];
  for (const id of cases) {
    await gateway("chat-completions", id).doGenerate({ ...request, maxOutputTokens: 321,
      prompt: [{ role: "system", content: "Follow these rules." }, ...request.prompt] });
  }
  assert.deepEqual(requests, [
    ["gpt-5.2", "developer", undefined, 321], ["o3-mini", "developer", undefined, 321],
    ["gpt-5-chat-latest", "system", 321, undefined], ["gpt-4o-mini", "system", 321, undefined],
    ["vendor/o3-custom", "system", 321, undefined],
  ]);
});

test("Chat Completions replays rejected calls with object-shaped arguments while preserving valid input", async t => {
  let submitted: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { messages } = JSON.parse(init.body);
    submitted = messages[1].tool_calls.map((call: { function: { arguments: string } }) => call.function.arguments);
    return Response.json({ ...info, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage });
  });
  const inputs = [null, [1, 2], "null", "no", { id: "invalid" }, ' {"name":"valid"}'];
  await gateway("chat-completions").doGenerate({ prompt: [
    ...request.prompt,
    { role: "assistant", content: inputs.map((input, i) => ({ type: "tool-call", toolName: "test", toolCallId: "a" + i, input })) },
    { role: "tool", content: inputs.map((_, i) => ({ type: "tool-result", toolName: "test", toolCallId: "a" + i,
      output: { type: "error-text", value: "Input rejected." } })) },
  ] });
  assert.deepEqual(submitted.map(value => JSON.parse(value)), [{}, {}, {}, {}, { id: "invalid" }, { name: "valid" }]);
});

for (const extra of [{ reasoning: "one" }, { reasoning_details: [{ type: "reasoning.text", text: "one" }] }]) {
  test("gateway keeps independent thinking blocks beside a top-level " + Object.keys(extra)[0], async t => {
    const message = { role: "assistant", ...extra, content: [
      { type: "text", text: "A" },
      { type: "thinking", thinking: [{ type: "text", text: "two" }] },
      { type: "text", text: "B" },
    ] };
    t.mock.method(globalThis, "fetch", async (_url, init) => JSON.parse(init.body).stream ? sse(chunks(message))
      : Response.json({ ...info, choices: [{ index: 0, message, finish_reason: "stop" }], usage }));
    const model = gateway("chat-completions");
    const expected = [{ type: "reasoning", text: "one" }, { type: "text", text: "A" },
      { type: "reasoning", text: "two" }, { type: "text", text: "B" }];
    const generated = await model.doGenerate(request);
    assert.deepEqual(generated.content.map(part => ({ type: part.type, text: "text" in part ? part.text : null })), expected);
    assert.deepEqual((await output(model, { protocol: "chat-completions" })).deltas, expected);
  });
}

for (const stream of [false, true]) {
  test("Chat Completions preserves visible typed content in array order " + (stream ? "while streaming" : "on generation"), async t => {
    const message = { role: "assistant", content: [
      { type: "thinking", thinking: "先核对", signature: "private" },
      { type: "text", text: "A" },
      { type: "redacted_thinking", data: "private", text: "private" },
      { type: "reasoning", text: "再计算" },
      { type: "output_text", text: "B" },
      { type: "thinking", thinking: [{ type: "text", text: "检验" }, { type: "signature", text: "private" }] },
      { type: "text", text: "C" },
    ] };
    t.mock.method(globalThis, "fetch", async () => stream ? sse(chunks(message))
      : Response.json({ ...info, choices: [{ index: 0, message, finish_reason: "stop" }], usage }));
    const model = gateway("chat-completions");
    const parts = stream ? (await output(model, { protocol: "chat-completions" })).deltas : (await model.doGenerate(request)).content;
    assert.deepEqual(parts.map(part => [part.type, "text" in part && part.text]), [
      ["reasoning", "先核对"], ["text", "A"], ["reasoning", "再计算"], ["text", "B"], ["reasoning", "检验"], ["text", "C"],
    ]);
  });
}

async function output(model: LanguageModelV3, transport: ChatTransport, expectedFinish = "stop") {
  const tools = expectedFinish === "tool-calls"
    ? [{ type: "function" as const, name: "inspect", inputSchema: { type: "object" as const, properties: {} } }] : undefined;
  const { stream } = await model.doStream({ ...request, tools, includeRawChunks: true });
  const checked = toolStreamGuard(transport).transform(stream, tools);
  const reader = checked.getReader();
  const parts: Part[] = [];
  const open = new Set<string>();
  const emitted = new Set<string>();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    const part = next.value;
    if (part.type === "error") throw part.error;
    if (part.type === "reasoning-start" || part.type === "text-start") {
      assert.equal(open.size, 0, "switching channels finishes the previous UI part");
      assert.ok(!emitted.has(part.id), "a new stretch cannot overwrite a prior part");
      emitted.add(part.id);
      open.add(part.id);
    } else if (part.type === "reasoning-end" || part.type === "text-end") {
      assert.ok(open.delete(part.id), "each part has one matching start and end");
    } else if (part.type === "reasoning-delta" || part.type === "text-delta") assert.ok(open.has(part.id));
    parts.push(part);
  }
  assert.equal(open.size, 0);
  const finish = parts.filter(part => part.type === "finish");
  assert.equal(finish.length, 1);
  assert.equal(finish[0].finishReason.unified, expectedFinish);
  const deltas = parts.flatMap(part => part.type === "text-delta" || part.type === "reasoning-delta"
    ? [{ type: part.type === "text-delta" ? "text" : "reasoning", text: part.delta }] : []);
  return { parts, finish: finish[0], deltas };
}

const responseHead = { id: "resp_1", model: modelId, created_at: info.created };
const startResponse = { type: "response.created", response: { ...responseHead, output: [], status: "in_progress" } };
function completed(output: unknown[]) {
  return { type: "response.completed", response: { ...responseHead, status: "completed", output,
    usage: { input_tokens: 10, output_tokens: 5 } } };
}
const item = { id: "msg_1", role: "assistant", type: "message", status: "completed",
  content: [{ type: "output_text", text: "Hello", annotations: [] }] };
const location = { output_index: 0, item_id: item.id, content_index: 0 };
const open = { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } };
const close = { type: "response.output_item.done", output_index: 0, item };
const partial = { type: "response.output_text.delta", ...location, delta: "He" };

test("Responses completes a partial output once at its first matching snapshot, including refusals", async t => {
  let events: unknown[];
  t.mock.method(globalThis, "fetch", async () => sse(events));
  for (const refusal of [false, true]) for (const deltas of [false, true]) {
    const kind = refusal ? "refusal" : "output_text";
    const block = refusal ? { type: "refusal", refusal: "Hello" } : item.content[0];
    const message = { ...item, content: [block] };
    events = [startResponse, open, ...(deltas ? [
      { ...partial, type: "response." + kind + ".delta" },
      { type: "response." + kind + ".done", ...location, ...refusal ? { refusal: "Hello" } : { text: "Hello" } },
      { type: "response.content_part.done", ...location, part: block },
    ] : []), { ...close, item: message }, completed([message])];
    const result = await output(gateway("responses"), { protocol: "responses" }, refusal ? "content-filter" : "stop");
    assert.deepEqual(result.deltas.map(part => part.text), deltas ? ["He", "llo"] : ["Hello"]);
    assert.ok(result.deltas.every(part => part.type === "text"));
  }
});

test("Responses matches late or omitted phases to overlapping output items by id", async t => {
  const second = { ...item, id: "msg_2" };
  let events: unknown[];
  t.mock.method(globalThis, "fetch", async () => sse(events));
  for (const phase of ["commentary", undefined]) {
    const first = { ...item, phase };
    events = [startResponse, { ...open, item: { ...open.item, phase } },
      { ...open, output_index: 1, item: { ...open.item, id: second.id, phase: "final_answer" } },
      partial, close, { ...close, output_index: 1, item: second }, completed([first, second])];
    const { stream } = await gateway("responses").doStream({ ...request, includeRawChunks: true });
    const parts: Part[] = [];
    await toolStreamGuard({ protocol: "responses" }).transform(stream).pipeTo(new WritableStream({
      write(part) { parts.push(part); },
    }));
    assert.deepEqual(parts.flatMap(p => p.type === "finish" ? [p.finishReason.unified] : []), ["stop"]);
    assert.deepEqual(parts.flatMap(p => p.type === "text-start" ? [p.id] : []), [item.id, second.id]);
    assert.deepEqual(parts.flatMap(p => p.type === "text-end" ? [[p.id, p.providerMetadata?.openai?.phase]] : []),
      [[item.id, phase], [second.id, "final_answer"]]);
    assert.deepEqual(parts.flatMap(p => p.type === "text-delta" ? [[p.id, p.delta]] : []),
      [[item.id, "He"], [item.id, "llo"], [second.id, "Hello"]]);
  }
  const final = { ...item, phase: "final_answer" };
  events = [startResponse, open, partial, { ...close, item: final }, completed([final])];
  const result = await output(gateway("responses"), { protocol: "responses" });
  assert.equal(result.parts.find(p => p.type === "text-start")?.providerMetadata?.openai?.phase, undefined);
  assert.equal(result.parts.find(p => p.type === "text-end")?.providerMetadata?.openai?.phase, "final_answer");
  assert.equal(result.deltas.map(part => part.text).join(""), "Hello");
});

test("Responses cannot authenticate a message phase for another role", async t => {
  let events: unknown[];
  t.mock.method(globalThis, "fetch", async () => sse(events));
  for (const role of ["user", "developer", "tool", undefined]) for (const first of [true, false]) {
    const start = first ? { ...open, item: { ...open.item, role, phase: "commentary" } } : open;
    const message = first ? item : { ...item, role, phase: "final_answer" };
    events = [startResponse, start, partial, { ...close, item: message }, completed([message])];
    const { deltas, parts } = await output(gateway("responses"), { protocol: "responses" }, role ? "error" : "stop");
    assert.equal(deltas.map(part => part.text).join(""), !role ? "Hello" : first ? "" : "He");
    if (role) assert.doesNotMatch(JSON.stringify(parts.filter(p => p.type.startsWith("text-"))), /"phase"/);
  }
});

test("Responses rejects a contradictory text phase at either completion snapshot", async t => {
  const commentary = { ...item, phase: "commentary" }, final = { ...item, phase: "final_answer" };
  let events: unknown[];
  t.mock.method(globalThis, "fetch", async () => sse(events));
  for (const done of [commentary, final]) {
    events = [startResponse, { ...open, item: { ...open.item, phase: "commentary" } },
      partial, { ...close, item: done }, completed([final])];
    const result = await output(gateway("responses"), { protocol: "responses" }, "error");
    assert.equal(result.deltas.map(part => part.text).join(""), done === final ? "He" : "Hello");
  }
});

test("a Responses completion can label matching text for display only after a valid finish", async t => {
  const commentary = { ...item, phase: "commentary" };
  const receipt = completed([commentary]);
  const ref = { providerId: "openai", modelId } as const;
  const origin = reasoningOrigin(ref, modelId, crypto.randomUUID())!;
  let events: unknown[];
  t.mock.method(globalThis, "fetch", async () => sse(events));
  for (const [trailer, finish, phase] of [
    [[receipt], "stop", "commentary"],
    [[completed([{ ...item, phase: "final_answer" }])], "stop", "final_answer"],
    [[completed([{ ...item, phase: "unknown" }])], "stop"],
    [[completed([{ ...commentary, role: "user" }])], "stop"],
    [[completed([{ ...commentary, content: undefined }])], "stop"],
    [[completed([{ ...commentary, id: "foreign" }])], "error"],
    [[completed([{ ...commentary, content: [{ ...item.content[0], text: "other" }] }])], "error"],
    [[receipt, receipt], "error"],
    [[close, receipt], "error"],
    [[{ ...open, output_index: 1 }, { ...close, output_index: 1 }, completed([commentary, item])], "error"],
    [[partial, receipt], "error"],
  ] as const) {
    events = [startResponse, open, partial, close, ...trailer];
    const result = await output(gateway("responses"), { protocol: "responses" }, finish);
    assert.equal(result.deltas.map(part => part.text).join(""), "Hello");
    const end = result.parts.find(p => p.type === "text-end")!;
    for (const source of [origin, undefined]) {
      const metadata = tagReasoningPart(end, source, "responses").providerMetadata;
      assert.deepEqual(metadata, phase ? { riaDisplay: { phase } } : undefined);
      assert.equal(readTextPhase(metadata), undefined);
      const prompt = projectReasoning([{ role: "assistant", content: [{ type: "text", text: "Hello", providerOptions: metadata }] }], ref, true);
      assert.doesNotMatch(JSON.stringify(prompt), /phase|riaDisplay|openai/);
    }
  }
});

for (const [count, hasAnswer] of [[33, false], [70, true]] as const) test(`Responses streams ${count} identical items immediately and checks every late phase`, async t => {
  const citation = { type: "url_citation", start_index: 0, end_index: 5, url: "https://example.org", title: "Example" };
  const items = Array.from({ length: count }, (_, index) => ({ ...item, id: "msg_" + index,
    content: [{ ...item.content[0], annotations: hasAnswer && index === count - 1 ? [citation] : [] }] }));
  let send!: (part: unknown) => void, closeWire!: () => void;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      send = event => controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n"));
      closeWire = () => controller.close();
      send(startResponse);
      send({ ...open, item: { ...open.item, id: items[0].id } });
    },
  }), { headers: { "content-type": "text/event-stream" } }));
  const { stream } = await gateway("responses").doStream({ ...request, includeRawChunks: true });
  const deltas: string[] = [];
  const ends: Extract<Part, { type: "text-end" }>[] = [];
  const sources: string[] = [];
  const finished = toolStreamGuard({ protocol: "responses" }).transform(stream).pipeTo(new WritableStream({
    write(part) {
      if (part.type === "error") throw part.error;
      if (part.type === "text-end") ends.push(part);
      if (part.type === "source" && part.sourceType === "url") sources.push(part.url);
      if (part.type === "text-delta") deltas.push(part.id);
    },
  }));
  for (const [output_index, entry] of items.entries()) {
    if (output_index) send({ ...open, output_index, item: { ...open.item, id: entry.id } });
    send({ ...partial, output_index, item_id: entry.id, delta: "Hello" });
    if (!output_index) {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(deltas, [entry.id]);
    }
    for (const annotation of entry.content[0].annotations) send({ type: "response.output_text.annotation.added",
      item_id: entry.id, output_index, content_index: 0, annotation_index: 0, annotation });
    send({ ...close, output_index, item: entry });
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(deltas, items.map(entry => entry.id));
  assert.deepEqual(sources, hasAnswer ? [citation.url] : []);
  const receipt = items.map((entry, i) => ({ ...entry, phase: hasAnswer && i === count - 1 ? "final_answer" : "commentary" }));
  send(completed(receipt));
  closeWire();
  await finished;
  assert.deepEqual(ends.map(end => end.id), items.map(entry => entry.id));
  const content = ends.map(end => ({ type: "text", text: "Hello", providerMetadata: tagReasoningPart(end, undefined, "responses").providerMetadata }));
  assert.equal(finalStepText(content), hasAnswer ? "Hello" : "");
  assert.deepEqual(content.map(part => part.providerMetadata), receipt.map(({ phase }) => ({ riaDisplay: { phase } })));
});

for (const cancel of [true, false]) test(`a Responses end awaiting a receipt handles ${cancel ? "reader cancellation" : "connection loss"}`, async () => {
  const failure = new TypeError("Connection lost");
  const metadata = { openai: { itemId: item.id } };
  let cut!: () => void, waiting!: () => void, cancelled = false;
  const reading = new Promise<void>(resolve => { waiting = resolve; });
  const source = new ReadableStream<Part>({
    start(controller) {
      cut = () => controller.error(failure);
      controller.enqueue({ type: "raw", rawValue: startResponse });
      controller.enqueue({ type: "raw", rawValue: open });
      controller.enqueue({ type: "text-start", id: item.id, providerMetadata: metadata });
      controller.enqueue({ type: "raw", rawValue: close });
      controller.enqueue({ type: "text-end", id: item.id, providerMetadata: metadata });
    },
    pull() { waiting(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const reader = toolStreamGuard({ protocol: "responses" }).transform(source).getReader();
  assert.equal((await reader.read()).value?.type, "text-start");
  assert.deepEqual((await reader.read()).value, { type: "text-delta", id: item.id, delta: "Hello" });
  const next = reader.read();
  await reading;
  if (cancel) {
    await reader.cancel();
    assert.equal((await next).done, true);
    assert.ok(cancelled);
  } else {
    cut();
    assert.deepEqual((await next).value, { type: "text-end", id: item.id, providerMetadata: metadata });
    await assert.rejects(reader.read(), error => error === failure);
  }
  assert.equal(source.locked, false);
});

test("a compatible Responses gateway generates display phases and retains SDK errors for unsupported values", async t => {
  let phase = "commentary";
  const model = gateway("responses");
  const calls = t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
    const message = { ...item, phase };
    const receipt = completed([message]);
    if (!JSON.parse(String(init?.body)).stream) return Response.json(receipt.response);
    return sse([startResponse, open, partial, { ...close, item: message }, receipt]);
  });
  for (phase of ["commentary", "final_answer"]) {
    const result = tagGeneratedReasoning(await model.doGenerate(request), undefined, "responses");
    assert.deepEqual(result, [{ type: "text", text: "Hello", providerMetadata: { riaDisplay: { phase } } }]);
  }
  for (phase of ["partial_answer", "unrecognized"]) {
    await assert.rejects(async () => model.doGenerate(request));
    const { stream } = await model.doStream({ ...request, includeRawChunks: true });
    const parts: Part[] = [];
    await toolStreamGuard({ protocol: "responses" }).transform(stream).pipeTo(new WritableStream({
      write(part) { parts.push(part); },
    }));
    assert.ok(parts.some(part => part.type === "error"));
    assert.ok(parts.some(part => part.type === "finish" && part.finishReason.unified === "error"));
    assert.equal(parts.some(part => part.type === "tool-call"), false);
    assert.equal(parts.filter(part => part.type === "text-delta").map(part => part.delta).join(""), partial.delta);
  }
  assert.equal(calls.mock.callCount(), 6);
});

test("Responses rejects conflicting, foreign and unclosed output without displaying a foreign delta", async t => {
  let events: unknown[];
  t.mock.method(globalThis, "fetch", async () => sse(events));
  for (const middle of [
    [{ ...partial, item_id: "another", delta: "foreign" }, close],
    [{ ...partial, output_index: 1, delta: "foreign" }, close],
    [partial, { ...close, item: { ...item, id: "another" } }],
    [partial, { ...close, item: { ...item, content: [{ ...item.content[0], text: "conflict" }] } }],
    [partial],
  ]) {
    events = [startResponse, open, ...middle, completed([item])];
    const result = await output(gateway("responses"), { protocol: "responses" }, "error");
    assert.doesNotMatch(JSON.stringify(result.deltas), /foreign|conflict/);
  }
});

test("Responses keeps indexed summary parts distinct and completes a missing suffix before closing", async t => {
  const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque",
    summary: ["First.", "Second."].map(text => ({ type: "summary_text", text })) };
  const at = (summary_index: number) => ({ output_index: 0, item_id: reasoning.id, summary_index });
  let events: unknown[];
  t.mock.method(globalThis, "fetch", async () => sse(events));
  for (const deltas of [true, false]) {
    events = [startResponse, { ...open, item: { ...reasoning, summary: [], encrypted_content: null } },
      ...deltas ? reasoning.summary.flatMap((part, i) => [
        { type: "response.reasoning_summary_part.added", ...at(i) },
        { type: "response.reasoning_summary_text.delta", ...at(i), delta: part.text.slice(0, 2) },
        { type: "response.reasoning_summary_text.done", ...at(i), text: part.text },
        { type: "response.reasoning_summary_part.done", ...at(i), part },
      ]) : [],
      { ...close, item: reasoning }, completed([reasoning])];
    const { parts, deltas: actual } = await output(gateway("responses"), { protocol: "responses" });
    assert.ok(actual.every(part => part.type === "reasoning"));
    for (const [i, part] of reasoning.summary.entries()) {
      assert.equal(parts.flatMap(p => p.type === "reasoning-delta" && p.id === reasoning.id + ":" + i ? [p.delta] : []).join(""), part.text);
    }
  }
});

const messageStart = { type: "message_start", message: { id: "m1", role: "assistant", model: modelId, content: [],
  usage: { input_tokens: 8, output_tokens: 1 } } };
const messageEnd = [{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }, { type: "message_stop" }];
test("Messages keeps initial thinking and text on the block start and rejects an incomplete block", async t => {
  let events: unknown[];
  t.mock.method(globalThis, "fetch", async () => sse(events));
  const frames = [
    messageStart,
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "First" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: " step." } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "Hello" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: " world." } },
  ];
  events = [...frames, { type: "content_block_stop", index: 1 }, ...messageEnd];
  assert.deepEqual((await output(gateway("messages"), { protocol: "messages" })).deltas, [
    { type: "reasoning", text: "First" }, { type: "reasoning", text: " step." },
    { type: "text", text: "Hello" }, { type: "text", text: " world." },
  ]);
  events = [...frames, ...messageEnd];
  await output(gateway("messages"), { protocol: "messages" }, "error");
});

for (const protocol of ["chat-completions", "openrouter", "deepseek"] as const) {
  const transport = protocol === "chat-completions" ? { protocol } : getModelProvider(protocol);
  const create = () => protocol === "chat-completions" ? gateway(protocol) : getModelProvider(protocol).createChatModel(modelId);
  if (protocol !== "deepseek") {
    for (const order of [["summary", "text"], ["text", "summary"]]) {
      test(protocol + " labels a mixed " + order.join("/") + " frame block by block", async t => {
        const reasoning_details = order.map(kind => ({ type: "reasoning." + kind, [kind]: kind, id: "id-" + kind }));
        const message = { role: "assistant", reasoning_details, reasoning: "duplicate alias", content: "answer" };
        t.mock.method(globalThis, "fetch", async (_url, init) => JSON.parse(init.body).stream ? sse(chunks(message))
          : Response.json({ ...info, choices: [{ index: 0, message, finish_reason: "stop" }], usage }));
        const generated = await create().doGenerate(request);
        const streamed = await output(create(), transport);
        const expected = order.map(kind => kind === "summary" ? "summary" : "full");
        assert.deepEqual(generated.content.filter(p => p.type === "reasoning").map(p => reasoningKindOf([p])), expected);
        assert.deepEqual(streamed.deltas.map(part => part.text), [...order, "answer"]);
        assert.deepEqual(streamed.parts.filter(p => p.type === "reasoning-end").map(p =>
          reasoningKindOf([{ type: "reasoning", text: "test", providerMetadata: p.providerMetadata }])), expected);
      });
    }
    test(protocol + " treats alternate reasoning fields as aliases even when the values differ", async t => {
      const message = { role: "assistant", reasoning_content: "native", reasoning: "alias", content: "reply" };
      t.mock.method(globalThis, "fetch", async (_url, init) => JSON.parse(init.body).stream ? sse(chunks(message))
        : Response.json({ ...info, choices: [{ index: 0, message, finish_reason: "stop" }], usage }));
      const generated = await create().doGenerate(request);
      assert.deepEqual(generated.content.map(p => "text" in p && p.text), ["native", "reply"]);
      assert.deepEqual((await output(create(), transport)).deltas.map(part => part.text), ["native", "reply"]);
    });
    test(protocol + " keeps a refusal after a partial answer separate from a model access error", async t => {
      const message = { role: "assistant", content: "Intro. ", refusal: "Unable to help." };
      t.mock.method(globalThis, "fetch", async (_url, init) => JSON.parse(init.body).stream ? sse(chunks(message))
        : Response.json({ ...info, choices: [{ index: 0, message, finish_reason: "stop" }], usage }));
      const generated = await create().doGenerate(request);
      assert.equal(generated.content.map(p => "text" in p && p.text).join(""), "Intro. Unable to help.");
      assert.equal(generated.finishReason.unified, "content-filter");
      assert.equal((await output(create(), transport, "content-filter")).deltas.map(part => part.text).join(""), "Intro. Unable to help.");
    });
  }
  test(protocol + " streams thinking before the provider sends any answer text", async t => {
    const field = protocol === "openrouter" ? "reasoning" : "reasoning_content";
    const events = chunks({ role: "assistant", [field]: "first" }, { content: "second" });
    const frame = (event: unknown) => new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n");
    const { readable, writable } = new TransformStream<Uint8Array>();
    const writer = writable.getWriter();
    t.mock.method(globalThis, "fetch", async () => new Response(readable, { headers: { "content-type": "text/event-stream" } }));
    const model = create();
    const stream = Promise.resolve(model.doStream({ ...request, includeRawChunks: true }))
      .then(result => toolStreamGuard(transport).transform(result.stream).getReader());
    await writer.write(frame(events.shift()));
    const deadline = setTimeout(() => void writer.abort(new Error("No reasoning delivered before the next frame")), 2000);
    try {
      const reader = await stream;
      for (;;) {
        const part = await reader.read();
        assert.ok(!part.done);
        if (part.value.type === "error") throw part.value.error;
        if (part.value.type === "reasoning-delta") {
          assert.equal(part.value.delta, "first");
          break;
        }
      }
      const done = (async () => { while (!(await reader.read()).done) { /* Drain to EOF. */ } })();
      for (const event of events) await writer.write(frame(event));
      await writer.close();
      await done;
    } finally { clearTimeout(deadline); }
  });

  test(protocol + " stops displaying text and reasoning at the completion boundary", async t => {
    const events = chunks({ role: "assistant", content: "Original" });
    events.splice(2, 0, { ...info, choices: [{ index: 0, delta: { content: "Late", reasoning_content: "Late thought" }, finish_reason: null }] });
    t.mock.method(globalThis, "fetch", async () => sse(events));
    const { deltas } = await output(create(), transport, "error");
    assert.deepEqual(deltas, [{ type: "text", text: "Original" }]);
  });

  test(protocol + " keeps interleaved thinking and text deltas, including both in the same chunk", async t => {
    const field = protocol === "openrouter" ? "reasoning" : "reasoning_content";
    const deltas = [
      { role: "assistant", [field]: "先算 ", content: null },
      { [field]: "一遍", content: "答案是 " },
      { [field]: "再确认" },
      { content: "42。" },
    ];
    t.mock.method(globalThis, "fetch", async () => sse(chunks(...deltas)));
    const result = await output(create(), transport);
    assert.deepEqual(result.deltas, [
      { type: "reasoning", text: "先算 " }, { type: "reasoning", text: "一遍" },
      { type: "text", text: "答案是 " }, { type: "reasoning", text: "再确认" }, { type: "text", text: "42。" },
    ]);
    assert.equal(result.finish.usage.inputTokens.total, 7);
  });

  test(protocol + " keeps ordinary text and literal code examples out of thinking", async t => {
    const content = 'Example: <think>...</think> and {"reasoning":"literal"}';
    t.mock.method(globalThis, "fetch", async () => sse(chunks({ role: "assistant", content })));
    const result = await output(create(), transport);
    assert.deepEqual(result.deltas, [{ type: "text", text: content }]);
  });
}

for (const protocol of ["chat-completions", "openrouter"] as const) {
  const transport = protocol === "chat-completions" ? { protocol } : getModelProvider(protocol);
  const create = () => protocol === "openrouter" ? getModelProvider(protocol).createChatModel(modelId) : gateway(protocol);
  test(protocol + " labels a plain thinking delta independently of an earlier summary in the replay data", async t => {
    const detail = { type: "reasoning.summary", summary: "Overview" };
    t.mock.method(globalThis, "fetch", async () => sse(chunks(
      { role: "assistant", reasoning_details: [detail] }, { reasoning: "Details" }, { content: "Answer" },
    )));
    const result = await output(create(), transport);
    assert.deepEqual(result.deltas.map(part => part.text), ["Overview", "Details", "Answer"]);
    const ends = result.parts.filter(part => part.type === "reasoning-end");
    for (const display of [false, true]) {
      assert.deepEqual(ends.map(part => reasoningKindOf([{ type: "reasoning", text: "visible",
        providerMetadata: display ? displayReasoningMetadata(part.providerMetadata) : part.providerMetadata }])), ["summary", "full"]);
    }
  });

  test(protocol + " joins summary fragments only within their own reasoning block", async t => {
    const summary = (text: string, identity?: object) => ({ type: "reasoning.summary", summary: text, ...identity });
    const events = chunks(
      { reasoning_details: [summary("Fi", { index: 0 })] },
      { reasoning_details: [summary("rst", { index: 0 })] },
      { reasoning_details: [summary("Sec", { index: 1, id: "rs2" })] },
      { reasoning_details: [summary("ond", { id: "rs2" }), summary("Third", { id: "rs3" })] },
      { content: "Answer" },
    );
    t.mock.method(globalThis, "fetch", async () => sse(events));
    const { parts } = await output(create(), transport);
    const summaries = parts.filter(part => part.type === "reasoning-start").map(part => parts.flatMap(next =>
      next.type === "reasoning-delta" && next.id === part.id ? [next.delta] : []).join(""));
    assert.deepEqual(summaries, ["First", "Second", "Third"]);
  });

  test(protocol + " preserves thinking, text and tool order within a single frame", async t => {
    const call = { id: "tool", index: 0, type: "function", function: { name: "inspect", arguments: "{}" } };
    const events = chunks({ role: "assistant", reasoning: "why", content: "intro", tool_calls: [call] });
    events[1] = { ...info, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] };
    t.mock.method(globalThis, "fetch", async () => sse(events));
    const result = await output(create(), transport, "tool-calls");
    assert.deepEqual(result.parts.filter(part => ["reasoning-delta", "text-delta", "tool-input-start", "tool-call"].includes(part.type))
      .map(part => part.type), ["reasoning-delta", "text-delta", "tool-input-start", "tool-call"]);
  });
  test(protocol + " gives visible details priority, never shows signatures or duplicates a summary", async t => {
    const detail = { type: "reasoning.summary", summary: "短摘要", id: "s1" };
    const encrypted = { type: "reasoning.encrypted", data: "opaque-block", id: "cipher" };
    const delta = { role: "assistant", reasoning_details: [detail, encrypted], reasoning: detail.summary };
    t.mock.method(globalThis, "fetch", async () => sse(chunks(delta, { content: "正文" })));
    const result = await output(create(), transport);
    assert.deepEqual(result.deltas, [{ type: "reasoning", text: detail.summary }, { type: "text", text: "正文" }]);
    const end = result.parts.find(part => part.type === "reasoning-end");
    const metadata = displayReasoningMetadata(end?.providerMetadata);
    assert.equal(reasoningKindOf([{ type: "reasoning", text: detail.summary, providerMetadata: metadata }]), "summary");
    assert.doesNotMatch(JSON.stringify(metadata), /opaque-block|cipher|短摘要/);
  });

  test(protocol + " handles an alternate reasoning field and keeps generated and streamed content aligned", async t => {
    const message = { role: "assistant", reasoning_content: "思考", reasoning: "思考", content: "最终回答" };
    t.mock.method(globalThis, "fetch", async (_url, init) => JSON.parse(init.body).stream ? sse(chunks(message))
      : Response.json({ ...info, choices: [{ index: 0, message, finish_reason: "stop" }], usage }));
    const result = await create().doGenerate(request);
    const expected = [{ type: "reasoning", text: "思考" }, { type: "text", text: "最终回答" }];
    assert.deepEqual(result.content.map(part => ({ type: part.type, text: "text" in part ? part.text : null })), expected);
    assert.deepEqual((await output(create(), transport)).deltas, expected);
  });
}
