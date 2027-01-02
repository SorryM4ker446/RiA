import assert from "node:assert/strict";
import { test, beforeEach, after, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { seedTestModelPreferences, CHAT_MODEL_REF } from "../helpers/model-library";
import { languageModel, providerState, resetProviderState } from "../helpers/model-provider";
const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const chatRoute = await import("@/app/api/chat/route");
const usageRoute = await import("@/app/api/conversations/[id]/turn-usage/route");
const { observeLanguageModel } = await import("@/lib/models/observe-language");
const { runBackgroundDataOperation } = await import("@/lib/server/data-operations");
const { withUsageStage } = await import("@/lib/models/call-context");
const { beginModelAttempt, recoverModelAttempts } = await import("@/lib/models/call-controls");
const { recordModelAttempt } = await import("@/lib/models/usage");
const runRoute = await import("@/app/api/conversations/[id]/runs/route");
const { decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
const { createChat } = await import("@/lib/chat/store");
const { saveAssistant } = await import("@/lib/assistants/store");
const { assistantConfigSchema } = await import("@/lib/assistants/schema");
const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { prepareChatPersistence, persistChatResponse } = await import("@/lib/chat/persistence");
const { streamChatResponse } = await import("@/lib/chat/stream");
const { readChatRequest } = await import("@/lib/chat/request");
const { startRun } = await import("@/lib/agent/runs");
const { listRuns } = await import("@/lib/agent/run-history");
const { executionEntries } = await import("@/features/chat/execution-entries");
const { executionCalls } = await import("@/features/chat/execution-calls");
const { getLocalFileUses } = await import("@/features/chat/message-presentation");
const { LocalFileUses } = await import("@/features/settings/local-file-uses");
const { tf } = await import("@/lib/locale");
const request = (url: string, method = "GET", body?: unknown, auth = localAccessCookie()) => new NextRequest(`http://localhost${url}`, { method, headers: { cookie: auth, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
beforeEach(async (t: TestContext) => {
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {});
  globalThis.__riaRateLimitStore?.clear(); resetProviderState();
  process.env.OPENROUTER_API_KEY = "offline-key"; process.env.DEEPSEEK_API_KEY = "";
  await db.chat.deleteMany({}); await db.agentRun.deleteMany({}); await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

test("execution details use the persisted server run identity after reload and reject cross-conversation access", async () => {
  const conversation = await createChat({ title: "Record details" });
  const response = await chatRoute.POST(request("/api/chat", "POST", { chatId: conversation.id, model: CHAT_MODEL_REF, messages: [{ id: "user-detail", role: "user", metadata: { runId: "forged-run" }, parts: [{ type: "text", text: "Hello" }] }] }));
  assert.equal(response.status, 200); const stream = await response.text();
  const saved = await db.message.findFirstOrThrow({ where: { chatId: conversation.id, role: "assistant" } });
  const payload = decodePersistedAssistantToolMessage(saved.content)!;
  assert.ok(payload.runId); assert.notEqual(payload.runId, "forged-run");
  assert.match(stream, new RegExp(payload.runId));
  const run = await db.agentRun.findUniqueOrThrow({ where: { id: payload.runId } });
  assert.equal(run.chatId, conversation.id);
  const get = (chatId: string, runId: string, auth?: string) => runRoute.GET(request(`/api/conversations/${chatId}/runs?runId=${runId}`, "GET", undefined, auth), { params: Promise.resolve({ id: chatId }) });
  const details = await get(conversation.id, run.id);
  assert.equal(details.status, 200); assert.match(details.headers.get("cache-control")!, /no-store/);
  const restored = mapStoredMessagesToUI([(await details.json()).data]).uiMessages[0];
  assert.equal((restored.metadata as any).runId, run.id);
  assert.equal((restored.metadata as any).modelLabel, `${CHAT_MODEL_REF.providerId}/${CHAT_MODEL_REF.modelId}`);
  assert.deepEqual((restored.metadata as any).answeredBy, CHAT_MODEL_REF);
  const other = await createChat({ title: "Another" });
  assert.equal((await get(other.id, run.id)).status, 404);
  assert.equal((await get(conversation.id, run.id, "")).status, 401);
  assert.equal((await get(conversation.id, "invalid%22id")).status, 400);
});

test("message pages, individual receipts and run links expose the same display steps without changing saved replay", async () => {
  const messages = await import("@/app/api/conversations/[id]/messages/route");
  const detail = await import("@/app/api/conversations/[id]/messages/[messageId]/route");
  const { id } = await createChat({ title: "History boundaries" });
  const run = await startRun({ chatId: id, goal: "Read a record" });
  const route = { params: Promise.resolve({ id }) };
  const answer = { params: Promise.resolve({ id, messageId: "reply" }) };
  const path = `/api/conversations/${id}/messages`;
  const output = { steps: [{ replay: "tool output", textPhases: ["application data"] }] };
  const step = { reasoning: "Summary", text: "Read.", calls: ["lookup"] };
  const origin = { providerId: "openai", modelId: "gpt-5.4", protocol: "openai-responses-v1",
    responseId: "e6d622d8-4f37-4c5c-ab6a-d9db73e87b57", connectionTag: "t".repeat(43) } as const;
  const replay = { origin, openai: { itemId: "rs_saved", reasoningEncryptedContent: "opaque-saved" } };
  const content = encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: step.text, reasoning: step.reasoning, runId: run.id,
    steps: [{ ...step, reasoningParts: [{ text: step.reasoning, replay }], toolReasoning: [{ id: "lookup", replay }],
      textPhases: [{ origin, phase: "commentary", start: 0, end: 5 }] }],
    tools: [{ toolName: "searchKnowledge", toolCallId: "lookup", state: "output-available", input: {}, output }],
  });
  const user = await db.message.create({ data: { chatId: id, role: "user", content: "Find a note", requestContext: "context for future requests" } });
  const saved = await db.message.create({ data: { chatId: id, clientMessageId: "reply", role: "assistant", content } });
  const data = async (pending: Promise<Response>, status = 200) => {
    const response = await pending;
    assert.equal(response.status, status);
    return (await response.json()).data;
  };
  const rows = await data(messages.GET(request(path), route));
  const receipts = [
    rows.find((row: { id: string }) => row.id === saved.id),
    await data(detail.GET(request(path + "/reply"), answer)),
    await data(runRoute.GET(request(`/api/conversations/${id}/runs?runId=${run.id}`), route)),
    await data(messages.POST(request(path, "POST", { clientMessageId: "reply", role: "assistant", content: "duplicate" }), route), 201),
    await data(detail.PATCH(request(path + "/reply", "PATCH", { status: "success" }), answer)),
  ];
  for (const row of receipts) {
    assert.equal(row.id, saved.id);
    assert.doesNotMatch(row.content, /opaque-saved|connectionTag|rs_saved|openai-responses-v1|responseId/);
    const visible = decodePersistedAssistantToolMessage(row.content)!;
    assert.deepEqual(visible.steps, [{ ...step, phases: [{ phase: "commentary", start: 0, end: 5 }] }]);
    assert.deepEqual(visible.tools[0].output, output);
    assert.equal(visible.runId, run.id);
    assert.deepEqual(mapStoredMessagesToUI([row]), mapStoredMessagesToUI([saved]));
  }
  assert.equal(rows.find((row: { id: string }) => row.id === user.id).requestContext, undefined);
  assert.equal((await db.message.findUniqueOrThrow({ where: { id: user.id } })).requestContext, user.requestContext);
  assert.equal((await db.message.findUniqueOrThrow({ where: { id: saved.id } })).content, content);
});

test("direct history writes accept display data and preserve exact tool receipts and literal user messages", async () => {
  const messages = await import("@/app/api/conversations/[id]/messages/route");
  const detail = await import("@/app/api/conversations/[id]/messages/[messageId]/route");
  const { ASSISTANT_TOOL_MESSAGE_PREFIX: prefix } = await import("@/lib/ai/ui-message");
  const { t } = await import("@/lib/locale");
  const { id } = await createChat({ title: "History edits" });
  const route = { params: Promise.resolve({ id }) };
  const path = `/api/conversations/${id}/messages`;
  const post = (content: string, role = "assistant") => messages.POST(request(path, "POST", { role, content }), route);
  const tool = { toolName: "convertDocument", toolCallId: "doc", input: { name: "doc" }, state: "output-available", output: { pages: 1 } };
  const record = { type: "assistant-tool-message", text: "Converted.", tools: [tool] };
  const direct = prefix + JSON.stringify(record);
  assert.equal((await (await post(direct)).json()).data.content, direct);
  const submitted = prefix + JSON.stringify({ ...record, steps: [{ calls: ["doc"], text: record.text,
    reasoningParts: [{ text: "", replay: { data: "opaque" } }], futurePrivateField: "private snapshot" }] });
  const received = await post(submitted);
  assert.equal(received.status, 201);
  const row = (await received.json()).data;
  assert.doesNotMatch(row.content, /opaque|futurePrivateField/);
  assert.deepEqual(decodePersistedAssistantToolMessage(row.content)?.steps, [{ text: record.text, calls: ["doc"] }]);
  const stored = () => db.message.findUniqueOrThrow({ where: { id: row.id } });
  assert.equal((await stored()).content, row.content);
  const target = { params: Promise.resolve({ id, messageId: row.id }) };
  const url = path + "/" + row.id;
  const malformed = prefix + JSON.stringify({ ...record, steps: [{ calls: null, toolReasoning: "opaque" }] });
  const edit = await detail.PATCH(request(url, "PATCH", { content: malformed }), target);
  assert.equal(edit.status, 200);
  assert.equal((await edit.json()).data.content, direct);
  assert.equal((await stored()).content, direct);
  const incomplete = submitted.slice(0, -1);
  assert.equal((await post(incomplete)).status, 400);
  assert.equal((await (await post(incomplete, "user")).json()).data.content, incomplete);
  await db.message.update({ where: { id: row.id }, data: { content: incomplete } });
  const unreadable = await detail.GET(request(url), target);
  assert.equal((await unreadable.json()).data.content, t("server.message.unreadable"));
  assert.equal((await stored()).content, incomplete);
});

test("model labels retain the complete gateway id and only a confirmed answer names a model beside local files", () => {
  const gateway = { providerId: "gateway-11111111-1111-1111-1111-111111111111", modelId: "x".repeat(199) + "Z" } as const;
  const label = `${gateway.providerId}/${gateway.modelId}`;
  const selected = `${CHAT_MODEL_REF.providerId}/${CHAT_MODEL_REF.modelId}`;
  const restore = (modelLabel: string, answeredBy?: typeof CHAT_MODEL_REF, status: "success" | "error" = "success") => {
    const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Result", modelLabel, answeredBy,
      tools: [{ toolCallId: "local", toolName: "readLocalFile", state: "output-available", input: { grantId: "docs", path: "notes.txt" }, output: { path: "notes.txt" } }] });
    const [message] = mapStoredMessagesToUI([{ id: "a", clientMessageId: null, role: "assistant", status, content }]).uiMessages;
    const metadata = message.metadata as { modelLabel: string; answeredBy?: typeof CHAT_MODEL_REF };
    const html = renderToStaticMarkup(createElement(LocalFileUses, { uses: getLocalFileUses(message), answeredBy: metadata.answeredBy }));
    assert.match(html, /notes\.txt/);
    return { metadata, html };
  };
  const legacy = restore(label);
  assert.equal(legacy.metadata.modelLabel, label);
  assert.ok(!legacy.html.includes(label), "an old model label does not prove delivery");
  const fallback = restore(selected, gateway);
  assert.equal(fallback.metadata.modelLabel, label);
  assert.deepEqual(fallback.metadata.answeredBy, gateway);
  assert.ok(fallback.html.includes(tf("localFiles.answeredBy", { model: label })));
  assert.ok(!fallback.html.includes(selected));
  const interrupted = restore(selected, gateway, "error");
  assert.equal(interrupted.metadata.answeredBy, undefined);
  assert.ok(!interrupted.html.includes(label) && !interrupted.html.includes(selected));
});

test("a template with no tools is described as template-disabled, while configured provider search is never reported as missing", async () => {
  for (const restricted of [false, true]) {
    const template = restricted ? await saveAssistant(assistantConfigSchema.parse({ name: "No tools", instructions: "Be helpful", tools: [] })) : null;
    const conversation = await createChat({ title: "Prompt status", ...(template ? { assistantTemplateId: template.id } : {}) });
    const response = await chatRoute.POST(request("/api/chat", "POST", { chatId: conversation.id, model: CHAT_MODEL_REF, messages: [{ id: `user-${restricted}`, role: "user", parts: [{ type: "text", text: "Hello" }] }] }));
    assert.equal(response.status, 200); await response.text();
    const prompt = JSON.stringify(languageModel.doStreamCalls.at(-1)?.prompt);
    assert.doesNotMatch(prompt, /webSearch is not configured/);
    if (restricted) assert.match(prompt, /webSearch[\w, ]* are disabled by the current assistant template/);
    else assert.doesNotMatch(prompt, /Capability status \(internal context\): webSearch/);
  }
});

test("approval continuations retain every server run link and display one request after reload", async () => {
  const chat = await createChat({ title: "One request" });
  const first = await db.agentRun.create({ data: { chatId: chat.id, goal: "Create task", status: "succeeded", finishedAt: new Date() } });
  const stored = await db.message.create({ data: { chatId: chat.id, role: "assistant", clientMessageId: "approval-message", content: encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "Review", runId: first.id,
    tools: [{ toolName: "createTask", toolCallId: "task-call", state: "approval-requested", input: { title: "Reviewed task", prompt: "Do it.", cron: "0 9 * * *", timeZone: "UTC" }, approval: { id: "task-approval" } }],
  }) } });
  const decision = mapStoredMessagesToUI([stored]).uiMessages[0];
  decision.metadata = { runId: "forged-run", runIds: ["forged-run"] };
  Object.assign(decision.parts.find(part => "toolCallId" in part)!, { state: "approval-responded", approval: { id: "task-approval", approved: true } });
  const input = { body: { messages: [decision] }, messages: [decision], requestedChatId: chat.id, isApprovalResume: true,
    conversationPolicy: { historyRevision: chat.historyRevision }, modelRef: CHAT_MODEL_REF } as never;
  const conversation = await prepareChatPersistence(input);
  assert.deepEqual(conversation.previousRunIds, [first.id]);
  const second = await db.agentRun.create({ data: { chatId: chat.id, goal: "Create task", status: "succeeded", finishedAt: new Date() } });
  await persistChatResponse({ input, conversation, responseMessage: { ...decision, parts: [{ type: "text", text: "Done" }] }, isAborted: false, generationFailed: false, runId: second.id });
  const reply = await db.message.findUniqueOrThrow({ where: { id: stored.id } });
  const payload = decodePersistedAssistantToolMessage(reply.content)!;
  assert.deepEqual(payload.runIds, [first.id, second.id]);
  assert.equal(payload.runId, second.id);
  const runs = await listRuns(chat.id);
  assert.ok(runs.every(run => run.messageId === "approval-message"));
  assert.deepEqual((await listRuns(chat.id, 1))[0].usageIds, [first.id, second.id]);
  const entries = executionEntries(runs, mapStoredMessagesToUI([reply]).uiMessages);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].stages, 2);
  assert.equal(executionEntries(runs.slice(0, 1), mapStoredMessagesToUI([reply]).uiMessages)[0].key, entries[0].key);
  for (const run of [first, second]) {
    const response = await runRoute.GET(request(`/api/conversations/${chat.id}/runs?runId=${run.id}`), { params: Promise.resolve({ id: chat.id }) });
    assert.equal((await response.json()).data.id, reply.id);
  }
});

test("an approval restores only stored display phases without altering the model's text parts", async () => {
  const { prepareModelContext } = await import("@/lib/chat/model-context");
  const { stepsOfMessage } = await import("@/lib/ai/ui-message");
  const chat = await createChat({ title: "Review" });
  const user = await db.message.create({ data: { chatId: chat.id, role: "user", content: "Schedule it." } });
  const text = "  Checking.\nNext step. ";
  const phases = [{ phase: "commentary" as const, start: 2, end: 11 }];
  const pending = { toolName: "createTask", toolCallId: "task-call", state: "approval-requested",
    input: { title: "Reviewed task", prompt: "Do it.", cron: "0 9 * * *", timeZone: "UTC" }, approval: { id: "task-approval" } };
  const stored = await db.message.create({ data: { chatId: chat.id, role: "assistant", clientMessageId: "approval-message",
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: text.trim(), tools: [pending],
      steps: [{ calls: [pending.toolCallId], text, phases }] }) } });
  const decision = mapStoredMessagesToUI([stored]).uiMessages[0];
  decision.metadata = { steps: [{ calls: [pending.toolCallId], text, phases: [{ phase: "final_answer", start: 0, end: text.length }] }] };
  Object.assign(decision.parts.find(part => "toolCallId" in part)!, { state: "approval-responded",
    approval: { id: pending.approval.id, approved: true } });
  const input = await readChatRequest(request("/api/chat", "POST", { chatId: chat.id, model: CHAT_MODEL_REF,
    messages: [{ id: user.id, role: "user", parts: [{ type: "text", text: user.content }] }, decision], storedHistory: true }));
  const { historyMessages, modelMessages } = await prepareModelContext(input);
  assert.doesNotMatch(JSON.stringify(modelMessages), /phase|riaDisplay|riaReasoning/);
  assert.deepEqual(modelMessages.flatMap(message => message.role === "assistant" && Array.isArray(message.content)
    ? message.content.flatMap(part => part.type === "text" ? [part.text] : []) : []), [text]);
  const resumed = historyMessages.at(-1)!;
  const next = [{ type: "step-start" }, { type: "text", text: "Done." }] as const;
  const prefix = { calls: [pending.toolCallId], text, phases };
  // A decision alone is not a result. Only the completed call separates
  // earlier output from the final answer on the resumed step.
  assert.deepEqual(stepsOfMessage([...resumed.parts, ...next]),
    [{ ...prefix, continuesText: true }, { calls: [], text: "Done." }]);
  const completed = resumed.parts.map(part => "toolCallId" in part && part.toolCallId === pending.toolCallId
    ? { type: "tool-createTask" as const, toolCallId: part.toolCallId, input: pending.input,
        state: "output-available" as const, output: { created: true } } : part);
  const steps = stepsOfMessage([...completed, ...next]);
  assert.deepEqual(steps, [prefix, { calls: [], text: "Done." }]);
  assert.doesNotMatch(JSON.stringify(steps), /final_answer|textPhases|riaReasoning/);
  assert.equal((await db.message.findUniqueOrThrow({ where: { id: stored.id } })).content, stored.content);
});

async function legacyRequest() {
  const chat = await createChat({ title: "Legacy" });
  const time = (seconds: number) => new Date(Date.now() - 60_000 + seconds * 1000);
  await db.message.create({ data: { chatId: chat.id, role: "user", content: "Read the file", createdAt: time(1) } });
  const run = await db.agentRun.create({ data: { chatId: chat.id, goal: "Read the file", status: "succeeded", startedAt: time(2), finishedAt: time(3), steps: { create: { position: 1, kind: "tool", toolName: "readLocalFile", state: "done", input: "notes.txt", output: "Saved summary", finishedAt: time(3) } } } });
  const reply = await db.message.create({ data: { chatId: chat.id, role: "assistant", clientMessageId: "legacy-answer", createdAt: time(4), content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Read", tools: [{ toolName: "readLocalFile", toolCallId: "legacy-read", state: "output-available", input: { path: "notes.txt" }, output: { content: "Saved file content" } }] }) } });
  return { chat, run, reply, time };
}

test("an unambiguous legacy request joins its saved file details without duplicating the row", async () => {
  const { chat, run, reply } = await legacyRequest();
  const runs = await listRuns(chat.id);
  assert.equal(runs[0].messageId, "legacy-answer");
  const entries = executionEntries(runs, mapStoredMessagesToUI([reply]).uiMessages);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].message?.parts.some(part => "output" in part), true);
  const response = await runRoute.GET(request(`/api/conversations/${chat.id}/runs?runId=${run.id}`), { params: Promise.resolve({ id: chat.id }) });
  assert.equal((await response.json()).data.id, reply.id);
});

test("ambiguous old runs never attach a regenerated answer based on matching titles", async () => {
  const { chat, run, time } = await legacyRequest();
  await db.agentRun.create({ data: { chatId: chat.id, goal: run.goal, status: "succeeded", startedAt: time(3), finishedAt: time(4) } });
  assert.ok((await listRuns(chat.id)).every(row => row.messageId === undefined));
  const response = await runRoute.GET(request(`/api/conversations/${chat.id}/runs?runId=${run.id}`), { params: Promise.resolve({ id: chat.id }) });
  assert.equal((await response.json()).data, null);
});

test("missing full messages still expose saved redacted step summaries", async () => {
  const { chat, reply } = await legacyRequest();
  await db.message.delete({ where: { id: reply.id } });
  const [run] = await listRuns(chat.id);
  assert.equal(run.messageId, undefined);
  assert.equal(run.steps[0].input, "notes.txt");
  assert.equal(run.steps[0].output, "Saved summary");
});

test("saved summaries acquire full details only by call identity and retain their list keys", async () => {
  const { chat, run } = await legacyRequest();
  await db.agentStep.updateMany({ where: { runId: run.id }, data: { toolCallId: "linked-read" } });
  const [summary] = await listRuns(chat.id);
  const before = executionCalls(summary);
  assert.equal(before[0].part, undefined);
  const message = mapStoredMessagesToUI([{ id: "full-message", clientMessageId: null, role: "assistant", content: encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "", runId: run.id,
    tools: [
      { toolName: "readLocalFile", toolCallId: "linked-read", state: "output-available", output: { content: "Full file" } },
      { toolName: "readLocalFile", toolCallId: "another-read", state: "input-available", input: { path: "another.txt" } },
    ],
  }) }]).uiMessages[0];
  const after = executionCalls(summary, message);
  assert.deepEqual(after.map(call => call.key), ["call:another-read", before[0].key]);
  assert.equal(after[1].step?.id, before[0].step?.id);
  assert.equal(after[1].part?.toolCallId, "linked-read");
  assert.equal(after[0].step, undefined);
  const beforeEntry = executionEntries([{ ...summary, messageId: undefined }], [])[0];
  const afterEntry = executionEntries([{ ...summary, messageId: message.id }], [message])[0];
  assert.equal(beforeEntry.key, afterEntry.key);
});

test("same tool names with different call identities never overwrite a saved summary", async () => {
  const { chat, run } = await legacyRequest();
  await db.agentStep.updateMany({ where: { runId: run.id }, data: { toolCallId: "original-call" } });
  const [summary] = await listRuns(chat.id);
  const message = mapStoredMessagesToUI([{ id: "unmatched-message", clientMessageId: null, role: "assistant", content: encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "", runId: run.id,
    tools: [{ toolName: "readLocalFile", toolCallId: "different-call", state: "output-available", output: "Different file" }],
  }) }]).uiMessages[0];
  const calls = executionCalls(summary, message);
  assert.equal(calls.length, 2);
  assert.equal(calls.find(call => call.step)?.part, undefined);
  assert.equal(calls.find(call => call.part)?.step, undefined);
});

test("a child reusing the launch call ID keeps its own tool, including across approval continuations", async () => {
  const { chat } = await legacyRequest();
  const [run] = await listRuns(chat.id);
  const stage = (id: string) => ({
    ...run, id, messageId: "shared-answer",
    steps: [
      { ...run.steps[0], id: `parent-${id}`, toolName: "runSubagent", toolCallId: "call0", output: { id: `sa_${id}` } },
      { ...run.steps[0], id: `child-${id}`, toolName: "readProjectFile", toolCallId: "call0", parentToolCallId: "call0" },
    ],
  });
  const message = mapStoredMessagesToUI([{ id: "shared-answer", clientMessageId: null, role: "assistant", content: encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "", runId: "second", runIds: ["first", "second"],
    tools: [{ toolName: "runSubagent", toolCallId: "call0", state: "output-available", output: { id: "sa_second", status: "done" } }],
  }) }]).uiMessages[0];
  const single = executionCalls(stage("second"), message);
  assert.equal(single.length, 1);
  assert.equal(single[0].part?.type, "tool-runSubagent");
  assert.equal(single[0].children?.[0].step?.toolName, "readProjectFile");
  assert.equal(single[0].children?.[0].part, undefined);
  const [entry] = executionEntries([stage("second"), stage("first")], [message]);
  const calls = executionCalls(entry.run, entry.message);
  assert.equal(calls.length, 2);
  assert.equal(new Set(calls.map(call => call.key)).size, 2);
  for (const id of ["first", "second"]) {
    const call = calls.find(item => item.step?.id === `parent-${id}`);
    assert.ok(call);
    assert.equal(call.step?.runId, id);
    assert.equal(call.part?.type, id === "second" ? "tool-runSubagent" : undefined);
    assert.deepEqual(call.children?.map(child => child.step?.id), [`child-${id}`]);
    assert.equal(call.children?.[0].part, undefined);
  }
});

async function preparedStream() {
  const input = await readChatRequest(request("/api/chat", "POST", { model: CHAT_MODEL_REF, messages: [{ id: "save-user", role: "user", parts: [{ type: "text", text: "Hello" }] }] }));
  const conversation = await prepareChatPersistence(input);
  const run = await startRun({ chatId: conversation.chat.id, goal: "Hello" });
  return { input, conversation, chatId: conversation.chat.id, runId: run.id, start: () => streamChatResponse({
    input, conversation, systemPrompt: "Answer briefly.", modelMessages: [{ role: "user", content: "Hello" }], projectInstructions: null, toolsEnabled: false,
    signal: new AbortController().signal, runId: run.id, usesMemory: false, unattended: false,
  }) };
}

test("a reply, its run and held reports commit together without an interactive transaction", async () => {
  const { chatId, input, conversation, runId } = await preparedStream();
  const reports = ["review-a", "review-b"];
  await db.subagentRun.createMany({ data: reports.map(id => ({
    id, chatId, toolCallId: id, title: id, task: "Review", background: true, status: "done", report: "Ready", finishedAt: new Date(),
  })) });
  const other = await createChat({ title: "Other review" });
  const foreign = await db.subagentRun.create({ data: {
    id: "review-other", chatId: other.id, toolCallId: "other", title: "Other", task: "Review", background: true, status: "done", report: "Ready",
  } });
  const save = () => persistChatResponse({
    input, conversation, runId, heldReports: [...reports, foreign.id], completion: { delivery: "reported" },
    isAborted: false, generationFailed: false,
    responseMessage: { id: "reviewed", role: "assistant", parts: [{ type: "text", text: "Reviewed." }] },
  });
  const state = async () => [
    (await db.agentRun.findUniqueOrThrow({ where: { id: runId } })).status,
    await db.message.count({ where: { chatId, role: "assistant" } }),
    await db.subagentRun.count({ where: { chatId, delivered: true } }),
  ];
  const original = db.$transaction;
  db.$transaction = (async (...args) => {
    // A busy event loop can outlive an interactive transaction.
    if (!Array.isArray(args[0])) throw Object.assign(new Error("Transaction expired"), { code: "P2028" });
    return original.apply(db, args);
  }) as typeof db.$transaction;
  try {
    await db.$executeRawUnsafe(`CREATE TRIGGER refuse_reply BEFORE INSERT ON messages
      WHEN NEW.role = 'assistant' BEGIN SELECT RAISE(ABORT, 'refuse reply'); END`);
    try {
      await assert.rejects(save());
      assert.deepEqual(await state(), ["running", 0, 0]);
    } finally { await db.$executeRawUnsafe("DROP TRIGGER refuse_reply"); }
    await save();
    assert.deepEqual(await state(), ["succeeded", 1, 2]);
    assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: foreign.id } })).delivered, false);
  } finally { db.$transaction = original; }
});

test("runs remain active while saving full details and close after those details are readable", async () => {
  const fixture = await preparedStream();
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const saving = new Promise<void>(resolve => { entered = resolve; });
  const original = db.$transaction;
  db.$transaction = (async (...args) => {
    if (Array.isArray(args[0])) { entered(); await gate; }
    return original.apply(db, args);
  }) as typeof db.$transaction;
  try {
    const { response, result } = await fixture.start();
    const consuming = response.text();
    try {
      await saving;
      const run = await db.agentRun.findUniqueOrThrow({ where: { id: fixture.runId } });
      assert.equal(run.status, "running");
      assert.equal(await db.message.count({ where: { chatId: fixture.chatId, role: "assistant" } }), 0);
    } finally { release(); }
    await consuming;
    assert.equal((await result).outcome, "succeeded");
    const [run] = await listRuns(fixture.chatId);
    assert.equal(run.status, "succeeded");
    assert.ok(run.messageId);
  } finally { release(); db.$transaction = original; }
});

test("failed message persistence closes the run instead of leaving it running", async () => {
  const fixture = await preparedStream();
  const original = db.$transaction;
  db.$transaction = (async () => { throw new Error("synthetic-save-failure"); }) as typeof db.$transaction;
  try {
    const { response, result } = await fixture.start();
    assert.doesNotMatch(await response.text(), /"type":"finish"|"answeredBy"/);
    assert.equal((await result).outcome, "failed");
    const run = await db.agentRun.findUniqueOrThrow({ where: { id: fixture.runId } });
    assert.equal(run.status, "failed");
    assert.equal(run.stopReason, "persistence-error");
    assert.ok(run.finishedAt);
  } finally { db.$transaction = original; }
});

const readUsage = (id: string, ids: string, auth?: string) => usageRoute.GET(
  request(`/api/conversations/${id}/turn-usage?ids=${ids}`, "GET", undefined, auth), { params: Promise.resolve({ id }) });

test("plain answers carry their own usage link from the stream through reload, even in an older run's time window", async () => {
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  const chat = await createChat({ title: "No tools" });
  const response = await chatRoute.POST(request("/api/chat", "POST", { chatId: chat.id, chatOnly: true,
    model: CHAT_MODEL_REF, messages: [{ id: "plain", role: "user", metadata: { usageId: "forged" }, parts: [{ type: "text", text: "Hello" }] }] }));
  const stream = await response.text();
  const answer = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
  const { usageId } = mapStoredMessagesToUI([answer]).uiMessages[0].metadata as { usageId: string };
  assert.ok(usageId && usageId !== "forged");
  assert.match(stream.split("text-delta")[0], new RegExp(usageId));
  assert.equal(await db.agentRun.count({ where: { chatId: chat.id } }), 0);
  const result = await readUsage(chat.id, usageId);
  assert.equal(result.status, 200);
  assert.match(result.headers.get("cache-control")!, /no-store/);
  const { data } = await result.json();
  assert.deepEqual([data.calls, data.inputTokens, data.outputTokens, data.pending], [1, 5, 3, 0]);
  const other = await createChat({ title: "Other" });
  assert.equal((await (await readUsage(other.id, usageId)).json()).data, null);
  assert.equal((await readUsage(chat.id, usageId, "")).status, 401);
  assert.equal((await readUsage(chat.id, "one,,two")).status, 400);
  await db.agentRun.create({ data: { chatId: chat.id, goal: "Previous generation", startedAt: answer.createdAt, status: "succeeded" } });
  assert.equal((await listRuns(chat.id))[0].messageId, undefined);
});

test("approval stages count admitted calls once across cancellation, recovery, late settlement and usage pruning", async () => {
  const { id: chatId } = await createChat({ title: "Cost" });
  const first = await startRun({ chatId, goal: "First", budget: { maxCostUsd: 0.02 } });
  const second = await startRun({ chatId, goal: "Resumed" });
  const admit = (signal?: AbortSignal) => beginModelAttempt({ mode: "chat", ref: CHAT_MODEL_REF, signal });
  const settle = (attemptId: string, extra: Partial<Parameters<typeof recordModelAttempt>[0]>) =>
    recordModelAttempt({ attemptId, started: Date.now(), mode: "chat", modelId: CHAT_MODEL_REF.modelId, ...extra });
  const stages = [first.id, second.id, first.id].join(",");
  const totals = async () => (await (await readUsage(chatId, stages)).json()).data;
  const [paid, stopped] = await withUsageStage({ chatId, id: first.id }, async () => {
    await assert.rejects(admit(AbortSignal.abort()));
    const independent = await runBackgroundDataOperation(() => admit());
    await settle(independent.id, { metadata: { openrouter: { cost: 5 } } });
    return Promise.all([runBackgroundDataOperation(() => admit(), { chargeToTurn: true }), admit()]);
  });
  const report = { usage: { inputTokens: 10, outputTokens: 0 }, metadata: { openrouter: { cost: 0.02 } } };
  await Promise.all([settle(paid.id, report), settle(paid.id, report)]);
  const { checkRunAllowance, finishRun } = await import("@/lib/agent/runs");
  assert.equal((await checkRunAllowance(first.id)).reason, "cost-budget");
  await finishRun(first.id, "cancelled");
  await settle(stopped.id, { error: new DOMException("Stopped", "AbortError") });
  const [estimated, lost] = await withUsageStage({ chatId, id: second.id }, () => Promise.all([admit(), admit()]));
  await settle(estimated.id, { usage: { inputTokens: 20, outputTokens: 5 }, rate: { inputPerMillion: 1, outputPerMillion: 2, perRequest: null } });
  await finishRun(second.id, "succeeded");
  assert.deepEqual(await totals(), { calls: 4, inputTokens: 30, outputTokens: 5, missingInput: 2, missingOutput: 2,
    providerUsd: 0.02, configuredUsd: 0.00003, providerCalls: 1, configuredCalls: 1, pending: 1, active: true, incomplete: false });
  await recoverModelAttempts();
  await settle(lost.id, report);
  await db.modelRequest.deleteMany({});
  const final = await totals();
  assert.deepEqual([final.active, final.pending, final.calls, final.providerUsd, final.missingOutput], [false, 0, 4, 0.02, 2]);
  assert.equal((await (await readUsage(chatId, stages + ",old")).json()).data.incomplete, true);
  await db.chat.delete({ where: { id: chatId } });
  assert.equal(await db.turnUsage.count({ where: { chatId } }), 0);
});

test("a failed settlement leaves an unknown charge without polling a dead attempt", async () => {
  const { id: chatId } = await createChat({ title: "Storage failure" });
  const id = "settlement-failed";
  const attempt = await withUsageStage({ chatId, id }, () => beginModelAttempt({ mode: "chat", ref: CHAT_MODEL_REF }));
  await db.$executeRawUnsafe("CREATE TRIGGER refuse_usage BEFORE UPDATE ON turn_usage BEGIN SELECT RAISE(ABORT, 'test'); END");
  try {
    await recordModelAttempt({ attemptId: attempt.id, started: Date.now(), mode: "chat", modelId: CHAT_MODEL_REF.modelId, metadata: { openrouter: { cost: 5 } } });
    const { data } = await (await readUsage(chatId, id)).json();
    assert.deepEqual([data.calls, data.pending, data.active, data.providerCalls, data.configuredCalls], [1, 0, false, 0, 0]);
  } finally { await db.$executeRawUnsafe("DROP TRIGGER refuse_usage"); }
});
