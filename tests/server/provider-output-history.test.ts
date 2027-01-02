import assert from "node:assert/strict";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { compactBacklog } from "@/lib/chat/stream-backlog";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";

const cleanup = createTestDatabase();
delete process.env.RIA_TEST_PROVIDER;
delete process.env.DESKTOP_SMOKE_TEST;
const { db } = await import("@/db");
const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
const { getTextFromUIMessage } = await import("@/lib/ai/ui-message");
const { readThinking } = await import("@/lib/chat/thinking");
const { addModel } = await import("@/lib/models/preferences");
const { POST } = await import("@/app/api/chat/route");
const { compactionsSettled } = await import("@/lib/chat/compaction");
after(async () => { await compactionsSettled(); await db.$disconnect(); cleanup(); });

const model = "sample";
const answer = "有 42 个。";
const summary = "先数一遍。";
const opaque = "opaque-provider-only";

function responses(hidden: boolean) {
  const head = { id: "resp_1", created_at: 1234567890, model };
  const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: opaque,
    summary: hidden ? [] : [{ type: "summary_text", text: summary }] };
  const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", phase: "final_answer",
    content: [{ type: "output_text", text: answer, annotations: [] }] };
  const item = { item_id: reasoning.id, output_index: 0, summary_index: 0 };
  return [
    { type: "response.created", response: { ...head, output: [], status: "in_progress", usage: null } },
    { type: "response.output_item.added", output_index: 0, item: { ...reasoning, encrypted_content: null, summary: [] } },
    ...hidden ? [] : [
      { type: "response.reasoning_summary_part.added", ...item },
      { type: "response.reasoning_summary_text.delta", ...item, delta: summary },
      { type: "response.reasoning_summary_part.done", ...item },
    ],
    { type: "response.output_item.added", output_index: 1, item: { ...message, phase: hidden ? undefined : message.phase, status: "in_progress", content: [] } },
    { type: "response.output_item.done", output_index: 0, item: reasoning },
    ...[answer.slice(0, 2), answer.slice(2)].map(delta => ({ type: "response.output_text.delta", output_index: 1, item_id: message.id, delta })),
    { type: "response.output_item.done", output_index: 1, item: hidden ? { ...message, phase: undefined } : message },
    { type: "response.completed", response: { ...head, output: [reasoning, message], status: "completed",
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ];
}

function messages(hidden: boolean) {
  const block = hidden ? { type: "redacted_thinking", data: opaque } : { type: "thinking", thinking: "" };
  return [
    { type: "message_start", message: { id: "m1", role: "assistant", model, content: [],
      usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: block },
    ...hidden ? [] : [
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: summary } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: opaque } },
    ],
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: answer } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
}

function chatCompletions(hidden: boolean) {
  const info = { id: "chat-1", model, created: 123 };
  const detail = hidden ? { type: "reasoning.encrypted", data: opaque } : { type: "reasoning.summary", summary };
  return [
    { ...info, choices: [{ index: 0, delta: { role: "assistant", reasoning_details: [detail] }, finish_reason: null }] },
    { ...info, choices: [{ index: 0, delta: { content: answer }, finish_reason: "stop" }] },
    { ...info, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ];
}

for (const [protocol, events] of [["messages", messages], ["responses", responses], ["chat-completions", chatCompletions]] as const) {
  for (const hidden of [false, true]) test(protocol + " keeps " + (hidden ? "hidden thinking" : "summaries") + " distinct through chat and reload", async t => {
    const id = protocol === "messages" ? "gateway-11111111-1111-1111-1111-111111111111" : "gateway-22222222-2222-2222-2222-222222222222";
    const ref = { providerId: id, modelId: model } as const;
    const baseURL = "https://fixture.invalid/v1";
    process.env.RIA_MODEL_GATEWAYS = JSON.stringify([{ id, protocol, baseURL, apiKey: "offline", revision: "first", name: "Fixture", modelId: model }]);
    globalThis.__riaRateLimitStore?.clear();
    await db.workspacePreference.deleteMany();
    await addModel(ref);
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      assert.equal(String(url), baseURL + "/" + (protocol === "chat-completions" ? "chat/completions" : protocol));
      assert.equal(JSON.parse(init.body).stream, true);
      ++calls;
      return new Response(events(hidden).map(event => ("type" in event ? "event: " + event.type + "\n" : "") + "data: " + JSON.stringify(event) + "\n\n").join(""),
        { headers: { "content-type": "text/event-stream" } });
    });
    const { id: chatId } = await db.chat.create({ data: { title: "Sample" } });
    const response = await POST(new NextRequest("http://localhost/api/chat", { method: "POST",
      headers: { cookie: localAccessCookie(), "content-type": "application/json" },
      body: JSON.stringify({ chatId, model: ref, messages: [{ id: "user", role: "user", parts: [{ type: "text", text: "数一下" }] }] }) }));
    const wire = await response.text();
    await compactionsSettled();
    assert.equal(response.status, 200, wire);
    assert.doesNotMatch(wire, /opaque-provider-only|encrypted_content|redactedData|signature|rs_1|msg_1|"type":"error"/);
    assert.equal(calls, 1);
    const chunks = (value: string) => value.split("\n").flatMap(line => line.startsWith("data: {") ? [JSON.parse(line.slice(6))] : []);
    const parts = chunks(wire);
    const open = new Set<string>();
    for (const part of parts) {
      if (!/^(?:text|reasoning)-/.test(part.type)) continue;
      if (part.type.endsWith("-start")) {
        assert.equal(open.has(part.id), false);
        open.add(part.id);
      } else {
        assert.ok(open.has(part.id));
        if (part.type.endsWith("-end")) open.delete(part.id);
      }
    }
    assert.equal(open.size, 0);
    const text = (type: string) => parts.filter(part => part.type === type).map(part => part.delta).join("");
    assert.equal(text("text-delta"), answer);
    assert.equal(text("reasoning-delta"), hidden ? "" : summary);
    const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
    const ui = mapStoredMessagesToUI([row]).uiMessages[0];
    assert.doesNotMatch(JSON.stringify(ui), /opaque-provider-only|encrypted_content|redactedData|signature/);
    if (protocol === "responses") {
      const publicMetadata = { riaDisplay: { phase: "final_answer" } };
      assert.deepEqual(parts.find(part => part.type === "text-start").providerMetadata, hidden ? undefined : publicMetadata);
      assert.deepEqual(parts.find(part => part.type === "text-end").providerMetadata, publicMetadata);
      const spans = [{ phase: "final_answer", start: 0, end: answer.length }];
      assert.deepEqual((ui.metadata as { steps: { phases: unknown }[] }).steps[0].phases, spans);
      assert.doesNotMatch(row.content, /textPhases|riaReasoning|openai-responses-v1|opaque-provider-only/);
      const replay = compactBacklog([new TextEncoder().encode(wire)]);
      assert.equal(replay.replay.textLength, answer.length);
      const data = chunks(new TextDecoder().decode(replay.bytes));
      assert.equal(data.filter(part => part.type === "text-delta").length, 1);
      let restored: UIMessage | undefined;
      for await (const message of readUIMessageStream({ stream: new ReadableStream<UIMessageChunk>({ start(controller) {
        for (const chunk of data) controller.enqueue(chunk);
        controller.close();
      } }) })) restored = message;
      assert.ok(restored);
      assert.equal(getTextFromUIMessage(restored), answer);
      assert.deepEqual(restored.parts.find(part => part.type === "text")?.providerMetadata, publicMetadata);
    }
    assert.equal(getTextFromUIMessage(ui), answer);
    assert.equal(readThinking(ui)?.text, hidden ? "" : summary);
    assert.equal(readThinking(ui)?.kind, hidden ? "hidden" : "summary");
  });
}
