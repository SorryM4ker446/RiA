import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test, type TestContext } from "node:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { generateText, readUIMessageStream, stepCountIs, streamText, tool, type ModelMessage, type UIMessage } from "ai";
import { z } from "zod";
import { createTestDatabase } from "../helpers/database";
import { testPng } from "../helpers/model-provider";

const cleanup = createTestDatabase();
delete process.env.RIA_TEST_PROVIDER;
process.env.OPENAI_API_KEY = "offline-responses";
const { db } = await import("@/db");
const { MODEL_ACCESS_ID } = await import("@/lib/models/access");
const { getCatalog } = await import("@/lib/models/catalog");
const { addModel, getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { getChatModel } = await import("@/lib/ai/client");
const { credentialRevision } = await import("@/lib/models/catalog-snapshot");
const { replayTag } = await import("@/lib/models/replay-credentials");
const { projectReasoning, reasoningOrigin } = await import("@/lib/models/reasoning-replay");
after(async () => { await db.$disconnect(); cleanup(); });

const ref = { providerId: "openai", modelId: "gpt-5.4" } as const;
const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque-reasoning", summary: [] as { type: string; text: string }[] };
const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "inspect", arguments: '{"page":3}', status: "completed" };
const preamble = { type: "message", id: "msg_1", role: "assistant", status: "completed", phase: "commentary",
  content: [{ type: "output_text", text: "I'll inspect the image.", annotations: [] }] };
const answer = { type: "message", id: "msg_2", role: "assistant", status: "completed", phase: "final_answer",
  content: [{ type: "output_text", text: "All clear.", annotations: [] }] };

function response(step: number, model: string) {
  return {
    id: `resp_${step}`, model, created_at: 1234567890, status: "completed",
    output: step === 1 ? [reasoning, preamble, call] : [answer],
    usage: { input_tokens: step * 20, input_tokens_details: { cached_tokens: 4 },
      output_tokens: 8, output_tokens_details: { reasoning_tokens: 3 }, total_tokens: step * 20 + 8 },
  };
}

const brokenEndings = ["incomplete", "incomplete-without-reason", "duplicate", "missing-item-done", "broken-json",
  "conflicting-item-id", "conflicting-arguments"] as const;
type Ending = "completed" | typeof brokenEndings[number];

function textEvents(item: Omit<typeof preamble, "phase"> & { phase?: string }, output_index: number) {
  return [
    { type: "response.output_item.added", output_index, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", output_index, item_id: item.id, delta: item.content[0].text },
    { type: "response.output_item.done", output_index, item },
  ];
}

function eventStream(step: number, ending: Ending = "completed", summary = reasoning.summary) {
  const result = response(step, "gpt-5.4-2026-03-05");
  const events: { type: string; [key: string]: unknown }[] = [
    { type: "response.created", response: { ...result, output: [], status: "in_progress", usage: null } },
  ];
  if (step === 1) {
    const args = ending === "broken-json" ? '{"page":' : call.arguments;
    const item = { ...call, id: ending === "conflicting-item-id" ? "fc_other" : call.id,
      arguments: ending === "conflicting-arguments" ? '{"page":8}' : args };
    const thought = { ...reasoning, summary };
    result.output = [thought, preamble, item];
    events.push(
      { type: "response.output_item.added", output_index: 0, item: { ...reasoning, encrypted_content: null } },
      ...summary.flatMap((part, summary_index) => {
        const slot = { item_id: thought.id, output_index: 0, summary_index };
        return [
          { type: "response.reasoning_summary_part.added", ...slot },
          { type: "response.reasoning_summary_text.delta", ...slot, delta: part.text },
          { type: "response.reasoning_summary_part.done", ...slot, part },
        ];
      }),
      { type: "response.output_item.done", output_index: 0, item: thought },
      ...textEvents(preamble, 1),
      { type: "response.output_item.added", output_index: 2, item: { ...call, arguments: "", status: "in_progress" } },
      { type: "response.function_call_arguments.delta", output_index: 2, item_id: call.id, delta: '{"page":' },
    );
    if (ending !== "broken-json" && ending !== "missing-item-done") {
      events.push({ type: "response.function_call_arguments.delta", output_index: 2, item_id: call.id, delta: "3}" });
    }
    if (ending !== "missing-item-done") events.push(
      { type: "response.function_call_arguments.done", output_index: 2, item_id: call.id, arguments: args },
      { type: "response.output_item.done", output_index: 2, item },
    );
  } else {
    events.push(...textEvents(answer, 0));
  }
  if (ending === "incomplete" || ending === "incomplete-without-reason") {
    events.push({ type: "response.incomplete", response: { ...result, status: "incomplete",
      incomplete_details: ending === "incomplete" ? { reason: "max_output_tokens" } : null } });
  } else {
    events.push({ type: "response.completed", response: result });
    if (ending === "duplicate") events.push({ type: "response.completed", response: result });
  }
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } });
}

async function configure(t: TestContext, reply: (step: number) => Response) {
  // Independent fake responses reuse one model and credential.
  await db.workspacePreference.deleteMany({ where: { id: MODEL_ACCESS_ID } });
  await db.modelRequest.deleteMany();
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://api.openai.com/v1/models") return Response.json({ data: [{ id: ref.modelId, object: "model" }] });
    assert.ok(typeof init?.body === "string");
    requests.push(init.body);
    if (url === "https://api.openai.com/v1/responses" && requests.length <= 2) return reply(requests.length);
    return Response.json({ error: { message: "Unexpected request" } }, { status: 401 });
  });
  assert.equal((await getCatalog("openai", "chat", true)).source, "live");
  await addModel(ref);
  await saveModelPreferences({
    ...await getModelPreferences(), chat: { model: ref, fallback: null },
    rates: { "openai:gpt-5.4": { inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 1, cacheWritePerMillion: null, perRequest: null } },
  });
  return requests;
}

for (const mode of ["generate", "stream"] as const) {
  test(`OpenAI ${mode} resumes encrypted reasoning and tool output without stored responses`, async t => {
    const requests = await configure(t, step => mode === "stream" ? eventStream(step) : Response.json(response(step, ref.modelId)));
    const inspected: number[] = [];
    const options = {
      model: getChatModel(ref, { reasoning: { enabled: true, effort: "high" } }),
      messages: [{ role: "user" as const, content: [
        { type: "text" as const, text: "Inspect page three of this image" },
        { type: "image" as const, image: testPng, mediaType: "image/png" },
      ] }],
      tools: {
        inspect: tool({
          inputSchema: z.object({ page: z.number().int(), section: z.string().optional() }),
          execute: async ({ page }) => { inspected.push(page); return "clear"; },
        }),
        lookup: tool({ strict: true, inputSchema: z.object({ id: z.string() }) }),
      },
      maxRetries: 0, stopWhen: stepCountIs(2),
      prepareStep: ({ messages }: { messages: ModelMessage[] }) => ({ messages: projectReasoning(messages, ref) }),
    };
    const result = mode === "stream" ? streamText(options) : await generateText(options);
    assert.equal(await result.text, "All clear.");
    const steps = await result.steps;
    assert.equal(steps[0].response.modelId, mode === "stream" ? "gpt-5.4-2026-03-05" : ref.modelId);
    assert.deepEqual(steps[1].content.find(part => part.type === "text")?.providerMetadata?.openai, { phase: "final_answer" });
    assert.deepEqual(inspected, [3]);
    assert.equal(requests.length, 2);
    const bodies = requests.map(request => JSON.parse(request));
    for (const body of bodies) {
      assert.equal(body.model, ref.modelId);
      assert.equal(body.store, false);
      assert.equal(body.previous_response_id, undefined);
      assert.ok(body.include.includes("reasoning.encrypted_content"));
      assert.equal(body.reasoning.effort, "high");
      assert.equal(body.tools[0].strict, false);
      assert.equal(body.tools[0].parameters.properties.section.type, "string");
      assert.deepEqual(body.tools[0].parameters.required, ["page"]);
      assert.equal(body.tools[1].strict, true);
      assert.equal(body.input[0].content[1].image_url, `data:image/png;base64,${testPng.toString("base64")}`);
    }
    const [, replay, update, action, output] = bodies[1].input;
    assert.equal(bodies[1].input.length, 5);
    assert.deepEqual(replay, reasoning);
    assert.deepEqual(update, { role: "assistant", phase: "commentary", content: [{ type: "output_text", text: preamble.content[0].text }] });
    assert.equal(action.type, "function_call");
    assert.equal(action.call_id, call.call_id);
    assert.equal(action.name, call.name);
    assert.deepEqual(JSON.parse(action.arguments), { page: 3 });
    assert.deepEqual(output, { type: "function_call_output", call_id: call.call_id, output: "clear" });
    const usage = await result.totalUsage;
    assert.equal(usage.inputTokens, 60);
    assert.equal(usage.inputTokenDetails.cacheReadTokens, 8);
    assert.equal(usage.outputTokens, 16);
    assert.equal(usage.outputTokenDetails.reasoningTokens, 6);
    assert.deepEqual(await db.modelRequest.findMany({
      orderBy: { inputTokens: "asc" },
      select: { modelProvider: true, modelId: true, status: true, inputTokens: true, outputTokens: true, costSource: true, costUsd: true },
    }), [20, 40].map(inputTokens => ({
      modelProvider: ref.providerId, modelId: ref.modelId, status: "success", inputTokens, outputTokens: 8,
      costSource: "configured", costUsd: ((inputTokens - 4) * 2 + 4 + 8 * 6) / 1_000_000,
    })));
  });
}

test("Responses groups all streamed summaries with the cipher received on the last part", async t => {
  const summary = ["First", "Second", "Third"].map(text => ({ type: "summary_text", text }));
  const requests = await configure(t, step => eventStream(step, "completed", summary));
  const result = streamText({
    model: getChatModel(ref), prompt: "Read", maxRetries: 0, stopWhen: stepCountIs(2),
    tools: { inspect: tool({ inputSchema: z.object({ page: z.number() }), execute: async () => "clear" }) },
    prepareStep: ({ messages }) => ({ messages: projectReasoning(messages, ref) }),
  });
  assert.equal(await result.text, "All clear.");
  assert.deepEqual((await result.steps)[0].reasoning.map(part => part.text), summary.map(part => part.text));
  assert.deepEqual(JSON.parse(requests[1]).input[1], { ...reasoning, summary });
});

test("Responses omits a previous key's ciphertext and private phases but retains ordinary history", async t => {
  const prior = process.env.OPENAI_API_KEY!;
  t.after(() => { process.env.OPENAI_API_KEY = prior; });
  const requests = await configure(t, step => Response.json(response(step, ref.modelId)));
  const tools = { inspect: tool({
    inputSchema: z.object({ page: z.number() }), execute: async () => "earlier result",
  }) };
  const first = await generateText({ model: getChatModel(ref), prompt: "Inspect.", tools, maxRetries: 0 });
  assert.match(JSON.stringify(first.response.messages), /opaque-reasoning/);
  process.env.OPENAI_API_KEY = "replacement-responses";
  const second = await generateText({ model: getChatModel(ref), tools, maxRetries: 0, messages: [
    ...first.response.messages, { role: "user", content: "Continue." },
  ] });
  assert.equal(second.text, "All clear.");
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests[1], /opaque-reasoning|rs_1|commentary|riaReasoning|connectionTag/);
  assert.match(requests[1], /earlier result/);
  assert.match(requests[1], /inspect the image/);
});

for (const ending of brokenEndings) {
  test(`OpenAI ${ending} cannot release or retry a streamed tool call`, async t => {
    const requests = await configure(t, step => eventStream(step, ending));
    const { stream } = await getChatModel(ref).doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Inspect page three" }] }],
      tools: [{ type: "function", name: "inspect", inputSchema: { type: "object", properties: { page: { type: "integer" } } } }],
    });
    const parts: LanguageModelV3StreamPart[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
    assert.equal(requests.length, 1);
    assert.ok(parts.some(part => part.type === "tool-input-start"));
    assert.equal(parts.some(part => part.type === "tool-call"), false);
    assert.deepEqual(parts.filter(part => part.type === "finish").map(part => part.finishReason.unified),
      [ending === "incomplete" ? "length" : "error"]);
  });
}

for (const [status, itemStatus, reason, expected] of [
  ["incomplete", "incomplete", null, "error"],
  ["in_progress", "completed", null, "error"],
  ["queued", "completed", null, "error"],
  ["cancelled", "completed", null, "error"],
  ["failed", "completed", "max_output_tokens", "error"],
  ["completed", "incomplete", null, "error"],
  ["incomplete", "incomplete", "max_output_tokens", "length"],
  ["incomplete", "incomplete", "content_filter", "content-filter"],
  [undefined, undefined, null, "stop"],
] as const) {
  test(`Responses non-streaming status ${status} with message ${itemStatus} and reason ${reason}`, async t => {
    const requests = await configure(t, () => Response.json({
      ...response(2, ref.modelId), status, output: [{ ...answer, status: itemStatus }],
      incomplete_details: reason ? { reason } : null,
    }));
    const result = await getChatModel(ref).doGenerate({ prompt: [] });
    assert.equal(result.finishReason.unified, expected);
    assert.equal(requests.length, 1);
    assert.deepEqual(await db.modelRequest.findMany({ select: { status: true, inputTokens: true, outputTokens: true } }),
      [{ status: expected === "error" ? "error" : "success", inputTokens: 40, outputTokens: 8 }]);
  });
}

test("Responses does not release a generated tool alongside an unfinished reasoning item", async t => {
  const requests = await configure(t, () => Response.json({
    ...response(1, ref.modelId), output: [{ ...reasoning, status: "in_progress" }, preamble, call],
  }));
  const result = await getChatModel(ref).doGenerate({ prompt: [] });
  assert.equal(result.finishReason.unified, "error");
  assert.equal(result.content.some(part => part.type === "tool-call"), false);
  assert.equal(requests.length, 1);
});

for (const phase of ["early", "late", "mismatched stream", "generate", "no error details"] as const) {
  test("Responses records only the failed chat attempt's own usage: " + phase, async t => {
    const generated = phase === "generate" || phase === "no error details";
    const different = phase === "mismatched stream";
    const cost = phase === "late" || different ? 0.09 : phase === "generate" ? 0 : undefined;
    const usage = { input_tokens: 37, output_tokens: phase === "early" ? 0 : 5, cost };
    const failed = { id: "resp_failure", model: ref.modelId, created_at: 123, status: "failed", output: [], usage,
      error: phase === "no error details" ? null : { type: "invalid_request_error", code: "invalid_request_error", message: "Rejected" } };
    const requests = await configure(t, () => {
      if (generated) return Response.json(failed);
      const events = [
        { type: "response.created", response: { ...failed, usage: null, status: "in_progress", error: null } },
        ...(phase === "early" ? [] : textEvents(preamble, 0)),
        { type: "response.failed", sequence_number: 5, response: different ? { ...failed, id: "resp_other" } : failed },
      ];
      // The receipt itself is terminal. The server need not close the
      // connection before the client cancels a failed stream.
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("")));
      } }), { headers: { "content-type": "text/event-stream" } });
    });
    const model = getChatModel(ref);
    if (phase === "late" || different) {
      const { stream } = await model.doStream({ prompt: [] });
      const parts: LanguageModelV3StreamPart[] = [];
      const reader = stream.getReader();
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        parts.push(item.value);
      }
      assert.ok(parts.some(part => part.type === "text-delta"));
      assert.ok(parts.some(part => part.type === "error"));
    } else if (phase === "no error details") {
      assert.equal((await model.doGenerate({ prompt: [] })).finishReason.unified, "error");
    } else {
      await assert.rejects(async () => generated ? model.doGenerate({ prompt: [] }) : model.doStream({ prompt: [] }), { statusCode: 400 });
    }
    assert.equal(requests.length, 1);
    assert.deepEqual(await db.modelRequest.findMany({ select: {
      modelId: true, status: true, inputTokens: true, outputTokens: true, costUsd: true, costSource: true,
    } }), [{ modelId: ref.modelId, status: "error", inputTokens: different ? null : usage.input_tokens, outputTokens: different ? null : usage.output_tokens,
      costUsd: different ? null : cost ?? null, costSource: different || cost === undefined ? "unknown" : "provider" }]);
  });
}

test("Responses ignores unrelated usage in pre-submit failures and HTTP error metadata", async t => {
  const denial = { error: { type: "invalid_request_error", code: "permission_denied", message: "Rejected" },
    usage: { input_tokens: 44, output_tokens: 1 } };
  const requests = await configure(t, step => step === 1
    ? Response.json({ ...denial, status: "failed", id: "resp_only" })
    : Response.json(denial, { status: 403 }));
  const first = await getChatModel(ref).doGenerate({ prompt: [] }).then(() => assert.fail("Expected a failure"), error => error);
  const blocked = getChatModel(ref, { beforeSubmit: async () => { throw first; } });
  await assert.rejects(async () => blocked.doGenerate({ prompt: [] }), { statusCode: 403 });
  await assert.rejects(async () => blocked.doStream({ prompt: [] }), { statusCode: 403 });
  await assert.rejects(async () => getChatModel(ref).doGenerate({ prompt: [] }), { statusCode: 403 });
  assert.equal(requests.length, 2);
  const attempts = await db.modelRequest.findMany({ where: { status: "error" } });
  assert.equal(attempts.length, 4);
  assert.equal(attempts.filter(row => row.inputTokens === 44 && row.outputTokens === 1).length, 1);
  assert.equal(attempts.filter(row => row.inputTokens === null && row.outputTokens === null).length, 3);
});

test("a Responses key refusal after a text start is still an authorization error", async t => {
  const header = { id: "resp_denied", model: ref.modelId, created_at: 123 };
  const events = [
    { type: "response.created", response: { ...header, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...preamble, status: "in_progress", content: [] } },
    { type: "response.failed", sequence_number: 2, response: {
      ...header, status: "failed", error: { code: "unauthorized", message: "Rejected" }, usage: { input_tokens: 8, output_tokens: 0 },
    } },
  ];
  const requests = await configure(t, () => new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } }));
  await assert.rejects(async () => getChatModel(ref, { singleAttempt: true }).doStream({ prompt: [] }), { statusCode: 401 });
  assert.equal(requests.length, 1);
  assert.deepEqual(await db.modelRequest.findMany({ select: { status: true, inputTokens: true, outputTokens: true } }),
    [{ status: "error", inputTokens: 8, outputTokens: 0 }]);
});

test("a reply without tools keeps commentary and answer phases on the next request", async t => {
  const { stepsOfMessage, encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
  const { prepareModelContext } = await import("@/lib/chat/model-context");
  const { parseChatRequest } = await import("@/lib/chat/request");
  const requests = await configure(t, () => Response.json(response(2, ref.modelId)));
  const origin = reasoningOrigin(ref, ref.modelId, randomUUID())!;
  const parts = [preamble, answer].map(item => ({ type: "text" as const, text: item.content[0].text,
    providerMetadata: { riaReasoning: origin, openai: { phase: item.phase } } }));
  const steps = stepsOfMessage(parts);
  assert.ok(steps);
  const chat = await db.chat.create({ data: { title: "Phase without tools" } });
  const row = await db.message.create({ data: { chatId: chat.id, role: "assistant",
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: steps[0].text!, steps, tools: [] }),
  } });
  const [display] = mapStoredMessagesToUI([row]).uiMessages;
  assert.doesNotMatch(JSON.stringify(display), /textPhases|riaReasoning|openai-responses|responseId|connectionTag/);
  const boundary = preamble.content[0].text.length;
  assert.deepEqual((display.metadata as { steps: unknown[] }).steps, [{ calls: [], text: steps[0].text, phases: [
    { phase: "commentary", start: 0, end: boundary }, { phase: "final_answer", start: boundary, end: steps[0].text!.length },
  ] }]);
  const { modelMessages } = await prepareModelContext(await parseChatRequest({ chatId: chat.id, model: ref, messages: [
    { id: "q", role: "user", parts: [{ type: "text", text: "Check." }] }, display,
    { id: "next", role: "user", parts: [{ type: "text", text: "Continue." }] },
  ] }));
  await generateText({ model: getChatModel(ref), messages: modelMessages, maxRetries: 0 });
  const input: { role?: string; content?: { text: string }[]; phase?: string }[] = JSON.parse(requests[0]).input;
  assert.deepEqual(input.filter(item => item.role === "assistant").map(item => [item.content?.[0].text, item.phase]),
    [preamble, answer].map(item => [item.content[0].text, item.phase]));
});

test("a Responses continuation keeps interleaved text and phases on their own items in start order", async t => {
  const requests = await configure(t, step => {
    if (step > 1) return eventStream(step);
    const head = response(step, ref.modelId);
    const [first, delta, close] = textEvents(preamble, 0);
    const [second, more, end] = textEvents(answer, 1);
    const empty = textEvents({ ...answer, id: "unused", content: [{ ...answer.content[0], text: "" }] }, 2);
    const events = [
      { type: "response.created", response: { ...head, output: [], status: "in_progress", usage: null } },
      first, second, more, delta, close, end, ...empty,
      { type: "response.incomplete", response: { ...head, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } },
    ];
    return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
      { headers: { "content-type": "text/event-stream" } });
  });
  const result = streamText({ model: getChatModel(ref), prompt: "Continue.", maxRetries: 0 });
  await result.consumeStream();
  assert.equal(requests.length, 2);
  const turns = JSON.parse(requests[1]).input.filter((item: { role?: string }) => item.role === "assistant");
  assert.deepEqual(turns, [preamble, answer].map(item => ({
    role: "assistant", phase: item.phase, content: [{ type: "output_text", text: item.content[0].text }],
  })));
});

for (const late of [false, true]) test(`Responses keeps tool previews and approvals with a ${late ? "terminal-only" : "missing"} phase`, async t => {
  const { replyPresentation } = await import("@/features/chat/reply-presentation");
  const { finalStepText } = await import("@/lib/ai/answer-text");
  const { stepsOfMessage } = await import("@/lib/ai/ui-message");
  const requests = await configure(t, step => {
    const head = response(step, ref.modelId);
    const events = [
      { type: "response.created", response: { ...head, output: [], status: "in_progress", usage: null } },
      ...textEvents({ ...preamble, phase: undefined }, 0),
      { type: "response.output_item.added", output_index: 1, item: { ...call, arguments: "", status: "in_progress" } },
      { type: "response.function_call_arguments.delta", output_index: 1, item_id: call.id, delta: call.arguments },
      { type: "response.output_item.done", output_index: 1, item: call },
      { type: "response.completed", response: { ...head, output: [late ? preamble : { ...preamble, phase: undefined }, call] } },
    ];
    return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
      { headers: { "content-type": "text/event-stream" } });
  });
  let executed = false;
  const result = streamText({ model: getChatModel(ref), prompt: "Check.", maxRetries: 0,
    tools: { inspect: tool({ inputSchema: z.object({ page: z.number() }), needsApproval: true,
      execute: async () => { executed = true; return "ok"; } }) },
  });
  let reply: UIMessage | undefined, writing = false, preview = false;
  for await (const message of readUIMessageStream({ stream: result.toUIMessageStream() })) {
    const live = replyPresentation(message, "streaming");
    writing ||= live.writing;
    if (message.parts.some(part => part.type === "tool-inspect" && part.state === "input-streaming")) {
      preview = true;
      assert.equal(live.writing, false);
    }
    reply = message;
  }
  assert.ok(writing && preview && reply);
  assert.equal(executed, false);
  assert.equal(requests.length, 1);
  assert.ok(replyPresentation(reply, "ready").waitingFor);
  const [step] = await result.steps;
  assert.equal(finalStepText(step.content), late ? "" : preamble.content[0].text);
  const metadata = late ? { riaDisplay: { phase: "commentary" } } : undefined;
  assert.deepEqual(step.content.find(part => part.type === "text")?.providerMetadata, metadata);
  assert.deepEqual(reply.parts.find(part => part.type === "text")?.providerMetadata, metadata);
  const [saved] = stepsOfMessage(reply.parts)!;
  assert.equal(saved.textPhases, undefined);
  assert.deepEqual(saved.phases, late ? [{ phase: "commentary", start: 0, end: preamble.content[0].text.length }] : undefined);
  assert.deepEqual(saved.calls, [call.call_id]);
});

test("a late phase on a continuation does not relabel the previous response's unmarked prefix", async t => {
  const { stepsOfMessage } = await import("@/lib/ai/ui-message");
  const { displaySteps } = await import("@/lib/ai/message-steps");
  const prefix = "Halfway. ";
  const requests = await configure(t, step => {
    const head = response(step, ref.modelId);
    const message = { ...answer, ...(step === 1 && { phase: undefined, content: [{ ...answer.content[0], text: prefix }] }) };
    const events = [
      { type: "response.created", response: { ...head, output: [], status: "in_progress", usage: null } },
      { type: "response.output_item.added", output_index: 0, item: { ...message, phase: undefined, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", output_index: 0, item_id: message.id, delta: message.content[0].text },
      { type: "response.output_item.done", output_index: 0, item: message },
      step === 1 ? { type: "response.incomplete", response: { ...head, output: [message], status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" } } } : { type: "response.completed", response: { ...head, output: [message] } },
    ];
    return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
      { headers: { "content-type": "text/event-stream" } });
  });
  const result = streamText({ model: getChatModel(ref), prompt: "Continue.", maxRetries: 0 });
  let reply: UIMessage | undefined;
  for await (const message of readUIMessageStream({ stream: result.toUIMessageStream() })) reply = message;
  assert.ok(reply);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests[1], /"phase"/);
  const text = prefix + answer.content[0].text;
  assert.deepEqual(displaySteps.parse(stepsOfMessage(reply.parts)), [{ text, calls: [],
    phases: [{ phase: answer.phase, start: prefix.length, end: text.length }] }]);
});

test("replay keeps the order of interleaved reasoning, text and calls within one step", async () => {
  const { stepsOfMessage } = await import("@/lib/ai/ui-message");
  const { withSteps } = await import("@/lib/chat/context");
  const origin = reasoningOrigin(ref, ref.modelId, randomUUID())!;
  const text = (value: string, phase: string) => ({ type: "text" as const, text: value,
    providerMetadata: { riaReasoning: origin, openai: { phase } } });
  const thought = (id: string) => ({ type: "reasoning" as const, text: "", providerMetadata: {
    riaReasoning: origin, openai: { itemId: id, reasoningEncryptedContent: "offline-" + id },
  } });
  const tool = { type: "tool-searchKnowledge" as const, toolCallId: "query", state: "output-available" as const, input: {}, output: {} };
  const prefix = [text("Checking.", "commentary"), thought("rs_first"), { type: "text" as const, text: "\n" }];
  for (const parts of [
    [...prefix, thought("rs_second"), text("All clear.", "final_answer")],
    [...prefix, tool, text("Progress.", "commentary"), thought("rs_second"), { ...tool, toolCallId: "query2" }],
  ]) {
    const steps = stepsOfMessage(parts)!;
    const restored = withSteps({ id: "a", role: "assistant", parts }, steps);
    assert.deepEqual(restored.parts, [{ type: "step-start" }, ...parts]);
  }
});

test("an interrupted answer keeps prior tool steps but never replays unfinished native items", async t => {
  const { prepareChatPersistence, persistChatResponse } = await import("@/lib/chat/persistence");
  const { parseChatRequest } = await import("@/lib/chat/request");
  const { decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
  const { prepareModelContext } = await import("@/lib/chat/model-context");
  await configure(t, () => Response.json(response(2, ref.modelId)));
  const { id: chatId } = await db.chat.create({ data: { title: "Interrupted step" } });
  const question = { role: "user", id: "q", parts: [{ type: "text", text: "Check." }] };
  const input = await parseChatRequest({ chatId, model: ref, messages: [question] });
  const conversation = await prepareChatPersistence(input);
  const step = (name: string, phase: string): UIMessage["parts"] => {
    const id = randomUUID();
    const origin = reasoningOrigin(ref, ref.modelId, id, replayTag(credentialRevision(ref.providerId), id))!;
    return [
      { type: "step-start" },
      { type: "reasoning", text: name, providerMetadata: { riaReasoning: origin,
        openai: { itemId: "rs_" + name, reasoningEncryptedContent: "opaque-" + name } } },
      { type: "text", text: name + " output.", providerMetadata: { riaReasoning: origin, openai: { phase } } },
    ];
  };
  await persistChatResponse({ input, conversation, isAborted: true, generationFailed: false,
    completion: { delivery: "stopped" }, thinking: { kind: "summary" },
    responseMessage: { id: "reply", role: "assistant", parts: [
      ...step("first", "commentary"),
      { type: "tool-searchKnowledge", toolCallId: "query", state: "output-available", input: { query: "test" }, output: {} },
      ...step("partial", "final_answer"),
    ] },
  });
  const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const payload = decodePersistedAssistantToolMessage(row.content)!;
  assert.equal(row.status, "error");
  assert.equal(payload.steps?.length, 2);
  assert.equal(payload.steps[0].reasoningParts?.[0].replay?.openai?.reasoningEncryptedContent, "opaque-first");
  assert.equal(payload.steps[0].textPhases?.[0].phase, "commentary");
  assert.doesNotMatch(row.content, /opaque-partial|rs_partial/);
  assert.equal(payload.steps[1].textPhases, undefined);
  assert.deepEqual(payload.steps[1].phases, [{ phase: "final_answer", start: 0, end: "partial output.".length }]);
  const [display] = mapStoredMessagesToUI([row]).uiMessages;
  assert.match(JSON.stringify(display), /partial output/);
  assert.doesNotMatch(JSON.stringify(display), /opaque-first|rs_first|textPhases|riaReasoning|responseId|connectionTag/);
  assert.deepEqual((display.metadata as { steps: { phases: unknown[] }[] }).steps.map(step => step.phases), [
    [{ phase: "commentary", start: 0, end: "first output.".length }], payload.steps[1].phases,
  ]);
  const { modelMessages } = await prepareModelContext(await parseChatRequest({ chatId, model: ref, messages: [
    question, display, { id: "next", role: "user", parts: [{ type: "text", text: "Continue." }] },
  ] }));
  const projected = JSON.stringify(projectReasoning(modelMessages, ref, true));
  assert.match(projected, /opaque-first/);
  assert.match(projected, /partial output/);
  assert.doesNotMatch(projected, /opaque-partial|rs_partial|final_answer/);
});

test("the context window counts only replay bound to the current credential, retaining legacy text phases", async t => {
  const { stepsOfMessage, encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const { prepareModelContext } = await import("@/lib/chat/model-context");
  const { parseChatRequest } = await import("@/lib/chat/request");
  await configure(t, () => assert.fail("planning must not call the model"));
  const original = process.env.OPENAI_API_KEY!;
  t.after(() => { process.env.OPENAI_API_KEY = original; });
  const id = randomUUID();
  const bound = reasoningOrigin(ref, ref.modelId, id, replayTag(credentialRevision(ref.providerId), id))!;
  const legacy = reasoningOrigin(ref, ref.modelId, randomUUID())!;
  const steps = stepsOfMessage([
    { type: "reasoning", text: "Past summary", providerMetadata: { riaReasoning: legacy,
      openai: { itemId: "rs_old", reasoningEncryptedContent: "unbound-cipher" } } },
    { type: "text", text: "Checking. ", providerMetadata: { riaReasoning: legacy, openai: { phase: "commentary" } } },
    { type: "reasoning", text: "New summary", providerMetadata: { riaReasoning: bound,
      openai: { itemId: "rs_new", reasoningEncryptedContent: "bound-cipher-" + "A".repeat(64_000) } } },
    { type: "text", text: "Done.", providerMetadata: { riaReasoning: bound, openai: { phase: "final_answer" } } },
  ]);
  const { id: chatId } = await db.chat.create({ data: { title: "Replay window" } });
  await db.message.create({ data: { chatId, role: "user", content: "Keep this.", createdAt: new Date(1000) } });
  await db.message.create({ data: { chatId, role: "assistant", createdAt: new Date(2000),
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Checking. Done.", tools: [], steps }) } });
  const input = await parseChatRequest({ chatId, model: ref, storedHistory: true,
    messages: [{ id: "next", role: "user", parts: [{ type: "text", text: "Continue." }] }] });
  const small = { ...input, model: { ...input.model!, contextLength: 4096 } };
  assert.equal((await prepareModelContext(small)).context.omittedMessages, 2);
  for (const key of ["offline-other", ""]) {
    process.env.OPENAI_API_KEY = key;
    const { historyMessages, modelMessages, context } = await prepareModelContext(small);
    assert.equal(context.omittedMessages, 0, "unusable ciphertext cannot evict the visible reply");
    assert.match(JSON.stringify(historyMessages), /bound-cipher-/);
    const planned = JSON.stringify(modelMessages);
    assert.match(planned, /Checking\./);
    assert.match(planned, /Done\./);
    assert.match(planned, /commentary/);
    assert.doesNotMatch(planned, /cipher|rs_old|rs_new|final_answer/);
  }
  process.env.OPENAI_API_KEY = original;
  const restored = JSON.stringify((await prepareModelContext(input)).modelMessages);
  assert.match(restored, /bound-cipher-/);
  assert.match(restored, /final_answer/);
  assert.doesNotMatch(restored, /unbound-cipher|rs_old/);
});

test("stored tool steps keep exact text phases for the same model and exclude replay metadata from display", async t => {
  const { stepsOfMessage, encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
  const { prepareModelContext } = await import("@/lib/chat/model-context");
  const { parseChatRequest } = await import("@/lib/chat/request");
  const { withSteps } = await import("@/lib/chat/context");
  const requests = await configure(t, () => Response.json(response(2, ref.modelId)));
  const origin = reasoningOrigin(ref, "gpt-5.4-2026-03-05", randomUUID())!;
  const metadata = (phase: string) => ({ riaReasoning: origin,
    openai: { phase, itemId: "unrelated-item", reasoningEncryptedContent: "unrelated-ciphertext" } });
  const storedTool = { toolName: "searchKnowledge", toolCallId: call.call_id, state: "output-available" as const,
    input: { query: "page 3" }, output: { results: [] } };
  const parts: UIMessage["parts"] = [
    { type: "step-start" },
    { type: "text", text: "Checking 🔎", providerMetadata: metadata("commentary") },
    { type: "text", text: " — ", providerMetadata: metadata("unknown") },
    { type: "text", text: "page 3.\n", providerMetadata: metadata("commentary") },
    { type: "tool-searchKnowledge", toolCallId: storedTool.toolCallId, state: storedTool.state,
      input: storedTool.input, output: storedTool.output, callProviderMetadata: metadata("commentary") },
    { type: "step-start" },
    { type: "text", text: "All clear.", providerMetadata: metadata("final_answer") },
  ];
  const steps = stepsOfMessage(parts)!;
  assert.equal(steps[0].text, "Checking 🔎 — page 3.\n");
  assert.doesNotMatch(JSON.stringify(steps), /unrelated-|unknown/);
  const chat = await db.chat.create({ data: { title: "Phase replay" } });
  const saved = await db.message.create({ data: {
    chatId: chat.id, role: "assistant",
    content: encodePersistedAssistantToolMessage({
      type: "assistant-tool-message", text: steps.map(step => step.text).join(""), steps,
      tools: [storedTool],
    }),
  } });
  const [display] = mapStoredMessagesToUI([saved]).uiMessages;
  assert.doesNotMatch(JSON.stringify(display), /textPhases|riaReasoning|openai-responses|responseId|connectionTag|unrelated-/);
  assert.deepEqual((display.metadata as { steps: { phases: unknown[] }[] }).steps.map(step => step.phases), [
    [{ phase: "commentary", start: 0, end: "Checking 🔎".length },
      { phase: "commentary", start: "Checking 🔎 — ".length, end: steps[0].text!.length }],
    [{ phase: "final_answer", start: 0, end: "All clear.".length }],
  ]);
  const shorter = withSteps(display, [{ ...steps[0], text: "Edited" }]);
  assert.deepEqual(shorter.parts.filter(part => part.type === "text"), [{ type: "text", text: "Edited" }]);
  const { modelMessages } = await prepareModelContext(await parseChatRequest({
    chatId: chat.id, model: ref, messages: [
      { id: "question", role: "user", parts: [{ type: "text", text: "Inspect the page." }] },
      display,
      { id: "followup", role: "user", parts: [{ type: "text", text: "What did you find?" }] },
    ],
  }));
  for (const target of [{ ...ref, modelId: "gpt-5.5" }, { providerId: "anthropic" as const, modelId: ref.modelId }]) {
    assert.doesNotMatch(JSON.stringify(projectReasoning(modelMessages, target, true)), /phase|riaReasoning|openai-responses/);
  }
  await generateText({ model: getChatModel(ref), messages: modelMessages, maxRetries: 0 });
  const input: { type?: string; name?: string; role?: string; content?: { text: string }[]; phase?: string }[] = JSON.parse(requests[0]).input;
  assert.equal(input.find(item => item.type === "function_call")?.name, storedTool.toolName);
  assert.deepEqual(input.filter(item => item.role === "assistant").map(item => [item.content?.[0].text, item.phase]), [
    ["Checking 🔎", "commentary"], [" — ", undefined], ["page 3.\n", "commentary"], ["All clear.", "final_answer"],
  ]);
  assert.doesNotMatch(requests[0], /unrelated-|riaReasoning|textPhases|item_reference/);

  // Even a valid phase and origin supplied by the page cannot authenticate a different message.
  const submitted = await prepareModelContext(await parseChatRequest({
    model: ref,
    messages: [{ id: "first", role: "user", parts: [{ type: "text", text: "Inspect the page." }] },
      { id: "untrusted", role: "assistant", parts, metadata: { steps } },
      { id: "next", role: "user", parts: [{ type: "text", text: "Continue" }] }],
  }));
  assert.equal(submitted.modelMessages.some(item => item.role === "tool"), true);
  assert.doesNotMatch(JSON.stringify(submitted.modelMessages), /phase|riaReasoning|unrelated-/);
});
