import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test, type TestContext } from "node:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { generateText, stepCountIs, streamText, tool, type ModelMessage, type UIMessage } from "ai";
import { z } from "zod";
import { createTestDatabase } from "../helpers/database";
import { testPng } from "../helpers/model-provider";

const cleanup = createTestDatabase();
delete process.env.RIA_TEST_PROVIDER;
process.env.OPENAI_API_KEY = "offline-responses";
const { db } = await import("@/db");
const { getCatalog } = await import("@/lib/models/catalog");
const { addModel, getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { getChatModel } = await import("@/lib/ai/client");
const { projectReasoning, reasoningOrigin } = await import("@/lib/models/reasoning-replay");
after(async () => { await db.$disconnect(); cleanup(); });

const ref = { providerId: "openai", modelId: "gpt-5.4" } as const;
const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque-reasoning", summary: [] };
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

function textEvents(item: typeof preamble, output_index: number) {
  return [
    { type: "response.output_item.added", output_index, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", output_index, item_id: item.id, delta: item.content[0].text },
    { type: "response.output_item.done", output_index, item },
  ];
}

function eventStream(step: number, ending: Ending = "completed") {
  const result = response(step, "gpt-5.4-2026-03-05");
  const events: { type: string; [key: string]: unknown }[] = [
    { type: "response.created", response: { ...result, output: [], status: "in_progress", usage: null } },
  ];
  if (step === 1) {
    const args = ending === "broken-json" ? '{"page":' : call.arguments;
    const item = { ...call, id: ending === "conflicting-item-id" ? "fc_other" : call.id,
      arguments: ending === "conflicting-arguments" ? '{"page":8}' : args };
    result.output = [reasoning, preamble, item];
    events.push(
      { type: "response.output_item.added", output_index: 0, item: { ...reasoning, encrypted_content: null } },
      { type: "response.output_item.done", output_index: 0, item: reasoning },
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
  assert.doesNotMatch(JSON.stringify(display), /textPhases|riaReasoning|openai-responses|commentary|final_answer/);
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
