import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { DefaultChatTransport, generateText, tool, type UIMessage } from "ai";
import { NextRequest } from "next/server";
import { z } from "zod";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";

// Use the actual HTTP adapters, chat routes, scheduler and an isolated SQLite
// workspace. A duplicate createTask creates a second row even with identical input.
const cleanup = createTestDatabase();
delete process.env.RIA_TEST_PROVIDER;
process.env.OPENAI_API_KEY = "offline-responses";
process.env.ANTHROPIC_API_KEY = "offline-messages";
const { db } = await import("@/db");
const chat = await import("@/app/api/chat/route");
const live = await import("@/app/api/chat/[id]/stream/route");
const { getCatalog } = await import("@/lib/models/catalog");
const { getChatModel } = await import("@/lib/ai/client");
const { addModel, getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { modelRefKey } = await import("@/lib/models/preferences-schema");
const { clearChatDegradations } = await import("@/lib/models/observe-language");
const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
const { compactionsSettled } = await import("@/lib/chat/compaction");
const { getToolDescriptor } = await import("@/tools/catalog");
const { decodePersistedAssistantToolMessage, encodePersistedAssistantToolMessage, partsInCallOrder } = await import("@/lib/ai/ui-message");
const { currentProcessStart } = await import("@/lib/agent/run-history");
after(async () => { await compactionsSettled(); await db.$disconnect(); cleanup(); });

const openai = { providerId: "openai", modelId: "gpt-5.4" } as const;
const anthropic = { providerId: "anthropic", modelId: "claude-test" } as const;
function action(id: string, title: string) {
  return { id, input: { title, prompt: "Check progress on " + title, cron: "0 9 * * 1", timeZone: "UTC" } };
}
type Action = ReturnType<typeof action>;
type Event = { type: string; [key: string]: unknown };
function sse(events: Event[]) {
  return new Response(events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""),
    { headers: { "Content-Type": "text/event-stream" } });
}

function responses(actions: Action[], ending: "complete" | "arguments" | "partial" | "corrupt" | "late" | "reverse" | "mixed" = "complete") {
  const response = { id: "resp_" + actions[0].id, model: openai.modelId, created_at: 1234567890 };
  const events: Event[] = [{ type: "response.created", response: { ...response, output: [], status: "in_progress", usage: null } }];
  const output = actions.map(({ id, input }, index) => ({ type: "function_call", id: "fc_" + index, call_id: id, name: "createTask",
    arguments: JSON.stringify(input), status: "completed" }));
  const fragments: Event[][] = [];
  for (const [output_index, item] of output.entries()) {
    const item_id = item.id;
    events.push({ type: "response.output_item.added", output_index, item: { ...item, arguments: "", status: "in_progress" } });
    const last = output_index === actions.length - 1;
    const args = item.arguments;
    const delta = { type: "response.function_call_arguments.delta", output_index, item_id };
    events.push({ ...delta, delta: args.slice(0, 16) });
    if (last && ending === "partial") return sse(events);
    const rest = args.slice(16, last && ending === "corrupt" ? -1 : undefined);
    item.arguments = args.slice(0, 16) + rest;
    const close = [{ ...delta, delta: rest },
      { type: "response.function_call_arguments.done", output_index, item_id, arguments: item.arguments },
      { type: "response.output_item.done", output_index, item }];
    if (last && ending === "arguments") return sse([...events, ...close.slice(0, 2)]);
    if (ending === "reverse") fragments.push(close);
    else events.push(...close);
  }
  events.push(...fragments.reverse().flat());
  if (ending === "mixed") response.id = "another_response";
  events.push({ type: "response.completed", response: { ...response, output, status: "completed",
    usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18 } } });
  if (ending === "late") events.push({ type: "response.function_call_arguments.delta", output_index: 0, item_id: output[0].id, delta: "}" });
  return sse(events);
}

function messages(call?: { id: string; name?: string; input: unknown }) {
  return sse([
    { type: "message_start", message: { id: "msg_1", model: anthropic.modelId, role: "assistant", content: [],
      usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: call
      ? { type: "tool_use", id: call.id, name: call.name ?? "createTask", input: {} } : { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: call
      ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) } : { type: "text_delta", text: "Checked." } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn" }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ]);
}

function parallelMessages(actions: Action[], ending: "reverse" | "missing" | "late" | "conflict" | "late-start" = "reverse") {
  const events: Event[] = [{ type: "message_start", message: { id: "msg_1", model: anthropic.modelId, role: "assistant", content: [],
    usage: { input_tokens: 10, output_tokens: 1 } } }];
  const starts = [...actions.entries()];
  for (const [index, call] of ending === "late-start" ? starts.reverse() : starts) {
    events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: call.id, name: "createTask", input: {} } });
  }
  for (const [index, call] of [...actions.entries()].reverse()) {
    events.push({ type: "content_block_delta", index, delta: index === 0 && ending === "conflict"
      ? { type: "text_delta", text: "ignored" } : { type: "input_json_delta", partial_json: JSON.stringify(call.input) } });
    if (index || ending !== "missing") events.push({ type: "content_block_stop", index });
  }
  events.push({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } }, { type: "message_stop" });
  if (ending === "late") events.push({ type: "content_block_stop", index: 0 });
  return sse(events);
}

function quota() {
  return Response.json({ error: { message: "No credit", type: "insufficient_quota", code: "insufficient_quota" } }, { status: 429 });
}

type Body = { model: string; tools?: { name: string }[]; input?: Event[]; messages?: { role: string; content: Event[] | string }[] };
async function setup(t: TestContext, approvalRule: "ask" | "full", ...script: Response[]) {
  clearChatDegradations();
  const requests: Body[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://api.openai.com/v1/models") return Response.json({ data: [{ id: openai.modelId, object: "model" }] });
    if (url === "https://api.anthropic.com/v1/models?limit=1000") return Response.json({
      data: [{ type: "model", id: anthropic.modelId, max_input_tokens: 200000, max_tokens: 4096 }], has_more: false,
    });
    requests.push(JSON.parse(String(init?.body)));
    return script.shift() ?? Response.json({ error: { message: "Unexpected request" } }, { status: 401 });
  });
  for (const ref of [openai, anthropic]) {
    assert.equal((await getCatalog(ref.providerId, "chat", true)).source, "live");
    await addModel(ref);
  }
  await saveModelPreferences({ ...await getModelPreferences(), chat: { model: openai, fallback: anthropic }, contextLimits: {} });
  const { id } = await db.chat.create({ data: { title: "Schedule reminders", approvalRule } });
  const execute = t.mock.method(getToolDescriptor("createTask")!, "execute");
  return { id, requests, execute };
}

async function history(chatId: string) {
  const rows = await db.message.findMany({ where: { chatId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  return mapStoredMessagesToUI(rows).uiMessages;
}

const user = (id: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text: "Schedule each reminder once." }] });
function post(chatId: string, model: typeof openai | typeof anthropic, messages: UIMessage[]) {
  const store = globalThis as typeof globalThis & { __riaRateLimitStore?: Map<string, unknown> };
  store.__riaRateLimitStore?.clear();
  return chat.POST(new NextRequest("http://localhost/api/chat", { method: "POST",
    headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ chatId, model, messages }) }));
}

async function events(response: Response) {
  const text = await response.text();
  assert.equal(response.status, 200, text.slice(-500));
  await compactionsSettled();
  return text.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)) as Event);
}

async function savedReply(chatId: string) {
  const reply = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" }, orderBy: { createdAt: "desc" } });
  return decodePersistedAssistantToolMessage(reply.content)!;
}

const calls = (wire: Event[], type: string) => wire.filter(part => part.type === type).map(part => part.toolCallId);
const preview = (wire: Event[], id: string) => wire.filter(part => part.type === "tool-input-delta" && part.toolCallId === id)
  .map(part => part.inputTextDelta).join("");
function approve(saved: UIMessage[], action: Action, wire: Event[]) {
  const part = saved.at(-1)?.parts.find(part => part.type === "tool-createTask" && part.toolCallId === action.id);
  assert.ok(part && "state" in part && part.state === "approval-requested" && part.approval);
  assert.deepEqual(part.input, action.input);
  const pending = wire.find(event => event.type === "tool-approval-request" && event.toolCallId === action.id);
  assert.equal(part.approval.id, pending?.approvalId);
  Object.assign(part, { state: "approval-responded", approval: { ...part.approval, approved: true } });
}

const blocks = (body: Body) => body.messages?.flatMap(message => Array.isArray(message.content) ? message.content : []) ?? [];
function expectReceipt(body: Body, action: Action, taskId: string) {
  const parts = blocks(body);
  const uses = parts.filter(part => part.type === "tool_use" && part.id === action.id);
  assert.deepEqual(uses.map(part => [part.name, part.input]), [["createTask", action.input]]);
  const results = parts.filter(part => part.type === "tool_result" && part.tool_use_id === action.id);
  assert.equal(results.length, 1);
  assert.ok(parts.indexOf(results[0]) > parts.indexOf(uses[0]));
  assert.ok(JSON.stringify(results[0].content).includes(taskId));
}

async function attachWorkspace(t: TestContext, id: string) {
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const path = await mkdtemp(join(tmpdir(), "ria-model-window-"));
  const grant = await createGrant({ path });
  t.after(async () => { await revokeGrant(grant.id); await rm(path, { recursive: true, force: true }); });
  await db.chat.update({ where: { id }, data: { workspaceGrantId: grant.id } });
  return grant.id;
}

test("a smaller backup can take over the very first workspace tool offer and answer while the primary is degraded", async t => {
  const { id, requests } = await setup(t, "full", quota(), messages(), messages());
  await attachWorkspace(t, id);
  await saveModelPreferences({ ...await getModelPreferences(), contextLimits: {
    [modelRefKey(openai)]: { contextLength: 128_000, maxOutputTokens: null },
    [modelRefKey(anthropic)]: { contextLength: 32_000, maxOutputTokens: null },
  } });
  const first = await events(await post(id, openai, [user("first")]));
  assert.deepEqual(first.filter(event => event.type === "error"), []);
  assert.deepEqual(requests.map(request => request.model), [openai.modelId, anthropic.modelId]);
  const offered = requests[0].tools!.map(tool => tool.name);
  assert.ok(offered.includes("findExtensionTools") && offered.includes("editProjectFile"));
  assert.ok(!offered.includes("editProjectFiles"));
  assert.deepEqual(requests[1].tools!.map(tool => tool.name), offered);
  const next = await events(await post(id, openai, [...await history(id), user("next")]));
  assert.deepEqual(next.filter(event => event.type === "error"), []);
  assert.deepEqual(requests.map(request => request.model), [openai.modelId, anthropic.modelId, anthropic.modelId]);
  assert.deepEqual(requests[2].tools!.map(tool => tool.name), offered);
});

test("a backup that cannot fit the workspace tools never receives the request or blocks a recovered primary", async t => {
  const unavailable = Response.json({ type: "error", error: { type: "not_found_error", message: "Model unavailable" } }, { status: 404 });
  const { id, requests } = await setup(t, "full", unavailable, messages());
  const workspaceGrantId = await attachWorkspace(t, id);
  await saveModelPreferences({ ...await getModelPreferences(), chat: { model: anthropic, fallback: openai }, contextLimits: {
    [modelRefKey(anthropic)]: { contextLength: 128_000, maxOutputTokens: null },
    [modelRefKey(openai)]: { contextLength: 8_192, maxOutputTokens: null },
  } });
  const first = await events(await post(id, anthropic, [user("first")]));
  const { error } = JSON.parse(String(first.find(event => event.type === "error")?.errorText));
  assert.equal(error.code, "CONTEXT_LIMIT");
  assert.equal(error.details.contextWindow, 8_192);
  assert.ok(error.details.estimatedInputTokens > error.details.inputTokens);
  assert.deepEqual(requests.map(request => request.model), [anthropic.modelId]);
  // The degradation outlives this chat. A fresh chat avoids an independent
  // history summary request during preparation of the next workspace turn.
  const next = await db.chat.create({ data: { title: "Primary recovered", workspaceGrantId } });
  const wire = await events(await post(next.id, anthropic, [user("next")]));
  assert.deepEqual(wire.filter(event => event.type === "error"), []);
  assert.deepEqual(requests.map(request => request.model), [anthropic.modelId, anthropic.modelId]);
  const metadata = wire.find(event => event.type === "finish")?.messageMetadata as { contextBudget: { budget: { contextWindow: number } } };
  assert.equal(metadata.contextBudget.budget.contextWindow, 128_000);
  assert.ok(requests[1].tools?.some(tool => tool.name === "editProjectFile"));
});

test("a smaller fallback only constrains tool definitions, preserving the primary model's message budget", async t => {
  const { id, requests } = await setup(t, "full", messages());
  await saveModelPreferences({ ...await getModelPreferences(), chat: { model: anthropic, fallback: openai }, contextLimits: {
    [modelRefKey(openai)]: { contextLength: 32_000, maxOutputTokens: null },
    [modelRefKey(anthropic)]: { contextLength: 128_000, maxOutputTokens: null },
  } });
  const text = "12345".repeat(5_000);
  const wire = await events(await post(id, anthropic, [{ id: "long", role: "user", parts: [{ type: "text", text }] }]));
  assert.deepEqual(wire.filter(event => event.type === "error"), []);
  assert.deepEqual(requests.map(request => request.model), [anthropic.modelId]);
  assert.ok(requests[0].tools?.some(tool => tool.name === "findExtensionTools"));
  assert.ok(JSON.stringify(requests[0].messages).includes(text));
});

test("a complete pair of writes keeps the same inputs through preview, approval, execution and a model switch", async t => {
  const actions = [action("call_mon", "Weekly review"), action("call_fri", "Weekly wrap-up")];
  const { id, requests, execute } = await setup(t, "ask", responses(actions), messages());
  const wire = await events(await post(id, openai, [user("schedule")]));
  const ids = actions.map(action => action.id);
  for (const type of ["tool-input-start", "tool-input-available", "tool-approval-request"]) assert.deepEqual(calls(wire, type), ids);
  const saved = await history(id);
  for (const item of actions) {
    assert.equal(preview(wire, item.id), JSON.stringify(item.input));
    approve(saved, item, wire);
  }
  assert.equal(execute.mock.callCount(), 0);
  await events(await post(id, anthropic, saved));
  assert.equal((await post(id, openai, saved)).status, 409);
  assert.deepEqual(requests.map(request => request.model), [openai.modelId, anthropic.modelId]);
  assert.equal(execute.mock.callCount(), 2);
  for (const item of actions) {
    const jobs = await db.scheduledJob.findMany({ where: { title: item.input.title } });
    assert.equal(jobs.length, 1);
    expectReceipt(requests[1], item, jobs[0].id);
  }
});

for (const ref of [openai, anthropic]) for (const repeated of [false, true]) {
  const label = ref.providerId + " " + (repeated ? "reused" : "distinct") + " IDs";
  test(label + " keep previews and approvals in declaration order when the second call closes first", async t => {
    const actions = [action("shared", label + " first"), action(repeated ? "shared" : "other", label + " next")];
    const source = ref === openai ? responses(actions, "reverse") : parallelMessages(actions);
    const { id, requests, execute } = await setup(t, "ask", source, messages());
    const wire = await events(await post(id, ref, [user("interleaved")]));
    const ids = calls(wire, "tool-input-start");
    assert.equal(ids[0], actions[0].id);
    assert.equal(new Set(ids).size, 2);
    if (!repeated) assert.equal(ids[1], actions[1].id);
    assert.deepEqual(calls(wire, "tool-input-available"), ids);
    assert.deepEqual(calls(wire, "tool-approval-request"), ids);
    const saved = await history(id);
    const resolved = actions.map((item, index) => ({ ...item, id: String(ids[index]) }));
    for (const item of resolved) {
      assert.equal(preview(wire, item.id), JSON.stringify(item.input));
      approve(saved, item, wire);
    }
    assert.equal(execute.mock.callCount(), 0);
    await events(await post(id, anthropic, saved));
    assert.equal(execute.mock.callCount(), 2);
    assert.deepEqual(execute.mock.calls.map(call => call.arguments[0].toolCallId), ids);
    for (const item of resolved) {
      const job = await db.scheduledJob.findFirstOrThrow({ where: { title: item.input.title } });
      expectReceipt(requests[1], item, job.id);
    }
  });
}

test("ordering a completed batch does not move other steps, intervening text or an unfinished preview", () => {
  const call = (toolCallId: string) => ({ type: "tool-createTask", state: "input-available", input: {}, toolCallId } as const);
  const earlier = call("a"), later = call("b"), previous = call("previous");
  const boundary = { type: "step-start" } as const;
  const text = { type: "text", text: "Working" } as const;
  const preview = { ...call("preview"), state: "input-streaming" } as const;
  const parts = [previous, boundary, later, text, preview, earlier];
  const sorted = partsInCallOrder(parts, ["a", "b", "previous"]);
  assert.deepEqual(sorted, [previous, boundary, earlier, text, preview, later]);
  assert.equal(parts[2], later);
  assert.equal(partsInCallOrder(sorted, ["a", "b"]), sorted);
  assert.equal(partsInCallOrder(parts, ["a", null]), parts);
});

test("late previews keep their inputs while live approvals, saved history and resumed actions use the declared order", async t => {
  const actions = [action("earlier", "Weekly briefing"), action("later", "Weekly follow-up")];
  const ids = actions.map(item => item.id);
  const { id, requests, execute } = await setup(t, "ask", parallelMessages(actions, "late-start"), messages());
  const { ConversationSession } = await import("@/features/chat/conversation-session");
  let wire!: Promise<Event[]>;
  const transport = new DefaultChatTransport<UIMessage>({
    fetch: async () => {
      const response = await post(id, anthropic, [user("preview")]);
      wire = events(response.clone());
      return response;
    },
  });
  const session = new ConversationSession(id, transport, { history: "ready" });
  t.after(() => session.dispose());
  assert.equal(await session.send(user("preview"), {}), "saved");
  const chunks = await wire;
  assert.deepEqual(calls(chunks, "tool-input-start"), [...ids].reverse());
  for (const item of actions) assert.equal(preview(chunks, item.id), JSON.stringify(item.input));
  assert.deepEqual(calls(chunks, "tool-input-available"), ids);
  assert.deepEqual(calls(chunks, "tool-approval-request"), ids);
  const saved = await savedReply(id);
  assert.deepEqual(saved.steps?.flatMap(step => step.calls), ids);
  assert.deepEqual(saved.tools.map(item => item.toolCallId), ids);
  const live = session.chat.messages;
  assert.deepEqual(live.at(-1)?.parts.flatMap(part => "toolCallId" in part ? [part.toolCallId] : []), ids);
  const metadata = live.at(-1)?.metadata;
  assert.ok(metadata && typeof metadata === "object");
  assert.equal(Object.hasOwn(metadata, "toolCallOrder"), false);
  for (const item of actions) approve(live, item, chunks);
  assert.equal(execute.mock.callCount(), 0);
  await events(await post(id, anthropic, live));
  assert.deepEqual(execute.mock.calls.map(call => call.arguments[0].toolCallId), ids);
  assert.deepEqual(blocks(requests[1]).filter(item => item.type === "tool_use").map(item => item.id), ids);
  assert.deepEqual(blocks(requests[1]).filter(item => item.type === "tool_result").map(item => item.tool_use_id), ids);
});

for (const ending of ["mixed", "late", "missing", "conflict"] as const) {
  test("a " + ending + " event withholds all actions despite an intact sibling", async t => {
    const actions = [action("one", "First " + ending), action("two", "Second " + ending)];
    const ref = ending === "mixed" ? openai : anthropic;
    const source = ending === "mixed" ? responses(actions, ending) : parallelMessages(actions, ending);
    const { id, requests, execute } = await setup(t, "full", source);
    const wire = await events(await post(id, ref, [user("invalid")]));
    assert.deepEqual(calls(wire, "tool-input-available"), []);
    assert.deepEqual(calls(wire, "tool-approval-request"), []);
    assert.equal(execute.mock.callCount(), 0);
    assert.equal(requests.length, 1);
  });
}

for (const ref of [openai, anthropic]) {
  test(ref.providerId + " validates the whole non-streaming batch before approval or execution", async t => {
    const usage = { input_tokens: 10, output_tokens: 8, total_tokens: 18 };
    const output = [1, 2].map(n => ({ type: "function_call", id: "fc_" + n, call_id: "shared", name: "write",
      arguments: JSON.stringify({ n }), status: "completed" }));
    const response = { id: "resp_1", model: ref.modelId, created_at: 1234567890, output, status: "completed", usage };
    const content = [1, 2].map(n => ({ type: "tool_use", id: "shared", name: "write", input: { n } }));
    const message = { type: "message", id: "msg_1", model: ref.modelId, role: "assistant", content, stop_reason: "tool_use", usage };
    const valid = ref === openai ? response : message;
    const invalid = ref === openai ? [
      { ...response, output: [output[0], { ...output[1], arguments: '{"n":' }] },
      { ...response, output: [output[0], { ...output[1], status: "in_progress" }] },
      { ...response, output: [output[0], { ...output[1], id: output[0].id }] },
      { ...response, output: [output[0], { ...output[1], call_id: "" }] },
    ] : [
      { ...message, stop_reason: "end_turn" },
      { ...message, content: [content[0], { ...content[1], id: "" }] },
    ];
    const { requests } = await setup(t, "full", ...[valid, ...invalid].map(body => Response.json(body)));
    for (const body of [valid, ...invalid]) {
      const checked: number[] = [], executed: number[] = [];
      const result = await generateText({
        model: getChatModel(ref, { singleAttempt: true }), prompt: "Write both values.", maxRetries: 0,
        tools: { write: tool({
          inputSchema: z.object({ n: z.number() }),
          needsApproval: ({ n }) => { checked.push(n); return false; },
          execute: async ({ n }) => { executed.push(n); return "ok"; },
        }) },
      });
      const expected = body === valid ? [1, 2] : [];
      assert.deepEqual(checked, expected, JSON.stringify(body));
      assert.deepEqual(executed, expected);
      assert.equal(new Set(result.toolCalls.map(call => call.toolCallId)).size, expected.length);
      assert.equal(result.finishReason, expected.length ? "tool-calls" : "error");
    }
    assert.equal(requests.length, 1 + invalid.length);
  });
}

test("stopping the turn while checking the second approval leaves neither decision usable", async t => {
  const actions = [action("call_a", "Cancelled A"), action("call_b", "Cancelled B")];
  const { id, requests, execute } = await setup(t, "ask", responses(actions));
  const descriptor = getToolDescriptor("createTask")!;
  const requires = descriptor.requiresApproval;
  assert.ok(typeof requires === "function");
  const checked: string[] = [];
  let stopped = false;
  t.mock.method(descriptor as { requiresApproval: typeof requires }, "requiresApproval",
    async (input: Action["input"], context: Parameters<typeof requires>[1]) => {
      checked.push(input.title);
      if (checked.length === 2) {
        const run = await db.agentRun.findFirstOrThrow({ where: { chatId: id } });
        const response = await live.DELETE(new NextRequest("http://localhost/api/chat/" + id + "/stream?runId=" + run.id, {
          method: "DELETE", headers: { cookie: localAccessCookie() },
        }), { params: Promise.resolve({ id }) });
        stopped = (await response.json()).data.stopped;
      }
      return requires(input, context);
    });
  const wire = await events(await post(id, openai, [user("cancel")]));
  assert.deepEqual(checked, actions.map(item => item.input.title));
  assert.ok(stopped);
  assert.deepEqual(calls(wire, "tool-approval-request"), []);
  const reply = await savedReply(id);
  assert.equal(reply.completion?.delivery, "stopped");
  assert.ok(!reply.tools.some(part => part.state === "approval-requested" || part.approval));
  assert.equal(execute.mock.callCount(), 0);
  assert.equal(requests.length, 1);
});

for (const ending of ["arguments", "partial", "corrupt", "late"] as const) {
  test("a batch ending in " + ending + " data cannot execute, ask for approval or retry", async t => {
    const first = action("call_initial", "Initial " + ending), second = action("call_next", "Next " + ending);
    const actions = ending === "arguments" ? [first] : [first, second];
    const { id, requests, execute } = await setup(t, "full", responses(actions, ending));
    const wire = await events(await post(id, openai, [user(ending)]));
    assert.deepEqual(calls(wire, "tool-input-start"), actions.map(item => item.id));
    assert.equal(preview(wire, first.id), JSON.stringify(first.input));
    assert.deepEqual(calls(wire, "tool-approval-request"), []);
    assert.deepEqual(calls(wire, "tool-input-available"), []);
    assert.equal(execute.mock.callCount(), 0);
    assert.equal(await db.agentStep.count({ where: { run: { chatId: id }, kind: "tool" } }), 0);
    assert.equal((await savedReply(id)).completion?.delivery, "incomplete");
    assert.deepEqual(requests.map(request => request.model), [openai.modelId]);
  });
}

test("reattaching during a truncated second step keeps the first receipt and never replays either write", async t => {
  const first = action("call_saved", "First receipt"), second = action("call_incomplete", "Not confirmed");
  const partial = responses([second], "partial");
  const bytes = new Uint8Array(await partial.arrayBuffer());
  let disconnect!: () => void;
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(bytes);
    disconnect = () => controller.close();
  } });
  const { id, requests, execute } = await setup(t, "full", responses([first]), new Response(body, { headers: partial.headers }), messages());
  const original = await post(id, openai, [user("disconnect")]);
  const stream = () => live.GET(new NextRequest("http://localhost/api/chat/" + id + "/stream", {
    headers: { cookie: localAccessCookie() },
  }), { params: Promise.resolve({ id }) });
  const reader = original.body!.getReader();
  let reattached: Response;
  try {
    let seen = "";
    const decoder = new TextDecoder();
    while (!seen.includes(second.id)) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      seen += decoder.decode(chunk.value);
    }
    await reader.cancel();
    assert.equal(execute.mock.callCount(), 1);
    reattached = await stream();
    assert.equal(reattached.headers.get("x-chat-run-id"), original.headers.get("x-chat-run-id"));
  } finally { disconnect(); }
  const wire = await events(reattached);
  assert.deepEqual(calls(wire, "tool-output-available"), [first.id]);
  assert.equal(preview(wire, second.id), JSON.stringify(second.input).slice(0, 16));
  assert.equal((await stream()).status, 204);
  assert.equal((await savedReply(id)).completion?.delivery, "incomplete");
  assert.deepEqual(requests.map(request => request.model), [openai.modelId, openai.modelId]);
  const firstJob = await db.scheduledJob.findFirstOrThrow({ where: { title: first.input.title } });
  const outputs = requests[1].input?.filter(part => part.type === "function_call_output");
  assert.deepEqual(outputs?.map(part => part.call_id), [first.id]);
  assert.ok(JSON.stringify(outputs![0].output).includes(firstJob.id));
  await events(await post(id, anthropic, [...await history(id), user("check")]));
  assert.equal(requests.length, 3);
  expectReceipt(requests[2], first, firstJob.id);
  // The UI may preserve interrupted arguments as a note, never as a call/result pair.
  assert.deepEqual(blocks(requests[2]).filter(part => part.id === second.id || part.tool_use_id === second.id), []);
  assert.equal(execute.mock.callCount(), 1);
  assert.equal(await db.scheduledJob.count({ where: { title: second.input.title } }), 0);
});

test("retrying a model request protects earlier writes through approval on that same model", async t => {
  const first = action("call_retry_A", "Before retry A"), second = action("call_retry_B", "Before retry B");
  const repeatA = { ...first, id: "call_again_A" }, repeatB = { ...second, id: "call_again_B" };
  const unavailable = Response.json({ error: { message: "Temporary outage" } }, { status: 503, headers: { "retry-after": "0" } });
  const { id, requests, execute } = await setup(t, "full", responses([first, second]), unavailable,
    responses([repeatA]), responses([repeatB]), quota(), messages());
  const wire = await events(await post(id, openai, [user("retry")]));
  assert.deepEqual(requests.map(request => request.model), [openai.modelId, openai.modelId, openai.modelId]);
  assert.deepEqual(requests[1].input, requests[2].input);
  assert.deepEqual(calls(wire, "tool-approval-request"), [repeatA.id]);
  assert.equal(execute.mock.callCount(), 2);
  const saved = await history(id);
  approve(saved, repeatA, wire);
  const resumed = await events(await post(id, openai, saved));
  assert.deepEqual(calls(resumed, "tool-approval-request"), [repeatB.id]);
  assert.deepEqual(execute.mock.calls.map(call => call.arguments[0].toolCallId), [first.id, second.id, repeatA.id]);
  assert.equal(await db.scheduledJob.count({ where: { title: first.input.title } }), 2);
  assert.equal(await db.scheduledJob.count({ where: { title: second.input.title } }), 1);
});

test("a lost result after a write requires approval even without a provider retry", async t => {
  const first = action("call_lost", "Committed before failure");
  const repeat = { ...first, id: "call_again" };
  const commit = getToolDescriptor("createTask")!.execute;
  const { id, execute } = await setup(t, "full", responses([first]), responses([repeat]), quota(), messages());
  execute.mock.mockImplementationOnce(async args => {
    await commit(args);
    throw new Error("Lost the result after committing the task");
  });
  const wire = await events(await post(id, openai, [user("lost")]));
  assert.deepEqual(calls(wire, "tool-output-error"), [first.id]);
  assert.deepEqual(calls(wire, "tool-approval-request"), [repeat.id]);
  assert.equal(execute.mock.callCount(), 1);
  assert.equal(await db.scheduledJob.count({ where: { title: first.input.title } }), 1);
});

test("a missing run receipt requires approval even when the SDK received the write result", async t => {
  const first = action("call_receipt", "Missing run receipt");
  const repeat = { ...first, id: "call_receipt_again" };
  const { id, execute } = await setup(t, "full", responses([first]), responses([repeat]), quota(), messages());
  await db.$executeRawUnsafe("CREATE TRIGGER lose_task_receipt BEFORE UPDATE OF output ON agent_steps WHEN OLD.toolName='createTask' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER lose_task_receipt"); });
  const wire = await events(await post(id, openai, [user("receipt")]));
  assert.deepEqual(calls(wire, "tool-output-available"), [first.id]);
  assert.deepEqual(calls(wire, "tool-approval-request"), [repeat.id]);
  assert.equal(execute.mock.callCount(), 1);
  const step = await db.agentStep.findFirstOrThrow({ where: { toolCallId: first.id } });
  assert.equal(step.errorCode, "OUTCOME_UNKNOWN");
  assert.equal(await db.scheduledJob.count({ where: { title: first.input.title } }), 1);
});

test("ordinary same-model repeats within and across steps keep the configured approval rule", async t => {
  const first = action("call_normal", "Repeated by design");
  const second = { ...first, id: "call_parallel" }, later = { ...first, id: "call_later" };
  const { id, execute } = await setup(t, "full", responses([first, second]), responses([later]), quota(), messages());
  const wire = await events(await post(id, openai, [user("ordinary")]));
  assert.deepEqual(calls(wire, "tool-approval-request"), []);
  assert.deepEqual(execute.mock.calls.map(call => call.arguments[0].toolCallId), [first.id, second.id, later.id]);
  assert.equal(await db.scheduledJob.count({ where: { title: first.input.title } }), 3);
});

test("automatic failover with a new call ID requires a fresh decision before repeating a successful write", async t => {
  const first = action("call_1", "Already scheduled");
  const repeat = { ...first, id: "toolu_repeated" };
  const { id, requests, execute } = await setup(t, "full", responses([first]), quota(), messages(repeat), messages());
  const wire = await events(await post(id, openai, [user("fallback")]));
  assert.deepEqual(requests.map(request => request.model), [openai.modelId, openai.modelId, anthropic.modelId]);
  const firstJob = await db.scheduledJob.findFirstOrThrow({ where: { title: first.input.title } });
  expectReceipt(requests[2], first, firstJob.id);
  assert.equal(await db.scheduledJob.count({ where: { title: first.input.title } }), 1);
  assert.equal(execute.mock.callCount(), 1);
  assert.deepEqual(calls(wire, "tool-approval-request"), [repeat.id]);
  const saved = await history(id);
  approve(saved, repeat, wire);
  await events(await post(id, anthropic, saved));
  const jobs = await db.scheduledJob.findMany({ where: { title: first.input.title } });
  assert.equal(jobs.length, 2);
  assert.equal(execute.mock.callCount(), 2);
  expectReceipt(requests[3], first, firstJob.id);
  expectReceipt(requests[3], repeat, jobs.find(row => row.id !== firstJob.id)!.id);
});

test("approving a repeated write keeps earlier writes protected across the same reply only", async t => {
  const first = action("call_A", "Earlier operation");
  const second = action("call_B", "Approved operation");
  const repeatA = { ...first, id: "toolu_A" }, repeatB = { ...second, id: "toolu_B" };
  const nextTurn = { ...first, id: "toolu_next" };
  const { id, execute } = await setup(t, "full", responses([first, second]), quota(), messages(repeatB),
    messages(repeatA), messages(), messages(nextTurn), messages());
  const wire = await events(await post(id, openai, [user("first-request")]));
  assert.deepEqual(calls(wire, "tool-approval-request"), [repeatB.id]);
  const saved = await history(id);
  approve(saved, repeatB, wire);
  // A client cannot erase the first receipt by omitting it from the decision.
  const reply = saved.at(-1)!;
  reply.parts = reply.parts.filter(part => !("toolCallId" in part) || part.toolCallId !== first.id);
  const resumed = await events(await post(id, anthropic, saved));
  assert.deepEqual(calls(resumed, "tool-approval-request"), [repeatA.id]);
  assert.deepEqual(execute.mock.calls.map(call => call.arguments[0].toolCallId), [first.id, second.id, repeatB.id]);
  assert.equal(await db.scheduledJob.count({ where: { title: first.input.title } }), 1);
  assert.equal(await db.scheduledJob.count({ where: { title: second.input.title } }), 2);
  assert.equal((await post(id, anthropic, saved)).status, 409);
  const pending = await history(id);
  approve(pending, repeatA, resumed);
  await events(await post(id, anthropic, pending));
  assert.equal((await savedReply(id)).tools.some(item => item.actionModel), false);
  const again = await events(await post(id, anthropic, [...await history(id), user("new-request")]));
  assert.deepEqual(calls(again, "tool-approval-request"), []);
  assert.deepEqual(execute.mock.calls.map(call => call.arguments[0].toolCallId),
    [first.id, second.id, repeatB.id, repeatA.id, nextTurn.id]);
});

test("denying the fallback's duplicate cannot be bypassed by another ID after resume", async t => {
  const first = action("call_denied", "Do not repeat");
  const repeat = { ...first, id: "toolu_denied" };
  const retry = { ...first, id: "toolu_after_denial" };
  const { id, execute } = await setup(t, "full", responses([first]), quota(), messages(repeat), messages(retry), messages());
  const wire = await events(await post(id, openai, [user("once")]));
  const saved = await history(id);
  approve(saved, repeat, wire);
  const part = saved.at(-1)!.parts.find(item => "toolCallId" in item && item.toolCallId === repeat.id);
  assert.ok(part && "approval" in part && part.approval);
  Object.assign(part.approval, { approved: false });
  const resumed = await events(await post(id, anthropic, saved));
  assert.deepEqual(calls(resumed, "tool-approval-request"), [retry.id]);
  assert.equal(execute.mock.callCount(), 1);
  assert.equal(await db.scheduledJob.count({ where: { title: first.input.title } }), 1);
});

for (const legacy of [false, true]) {
  test("a resumed automatic action " + (legacy ? "needs a decision when the saved model is unknown" : "retains the actual fallback model"), async t => {
    const original = action("call_original", "Trigger approval " + legacy);
    const later = action("toolu_later", "Same model " + legacy);
    const pending = { ...original, id: "toolu_pending" };
    const retry = { ...later, id: "toolu_later_repeat" };
    const { id, execute } = await setup(t, "full", responses([original]), quota(), messages(later), messages(pending),
      messages(retry), messages());
    const wire = await events(await post(id, openai, [user("request")]));
    const receipt = await savedReply(id);
    assert.deepEqual(receipt.tools.find(item => item.toolCallId === original.id)?.actionModel, openai);
    assert.deepEqual(receipt.tools.find(item => item.toolCallId === later.id)?.actionModel, anthropic);
    if (legacy) {
      for (const item of receipt.tools) delete item.actionModel;
      await db.message.updateMany({ where: { chatId: id, role: "assistant" }, data: { content: encodePersistedAssistantToolMessage(receipt) } });
    }
    const saved = await history(id);
    assert.doesNotMatch(JSON.stringify(saved), /actionModel/);
    approve(saved, pending, wire);
    const resumed = await events(await post(id, anthropic, saved));
    assert.deepEqual(calls(resumed, "tool-approval-request"), legacy ? [retry.id] : []);
    assert.equal(execute.mock.callCount(), legacy ? 3 : 4);
    assert.equal(await db.scheduledJob.count({ where: { title: later.input.title } }), legacy ? 1 : 2);
  });
}

test("the fallback may perform a distinct write even when it reuses a call ID", async t => {
  const first = action("shared", "Monday alert");
  const other = { ...first, input: { ...first.input, cron: "0 9 * * 5" } };
  const { id, requests, execute } = await setup(t, "full", responses([first]), quota(), messages(other), messages());
  const wire = await events(await post(id, openai, [user("independent")]));
  assert.deepEqual(calls(wire, "tool-approval-request"), []);
  const ids = calls(wire, "tool-output-available");
  assert.equal(ids.length, 2);
  assert.equal(ids[0], first.id);
  assert.notEqual(ids[1], first.id);
  assert.equal(execute.mock.callCount(), 2);
  const jobs = await db.scheduledJob.findMany({ where: { title: first.input.title } });
  assert.equal(jobs.length, 2);
  for (const [index, item] of [first, other].entries()) {
    expectReceipt(requests[3], { ...item, id: String(ids[index]) }, jobs.find(row => row.cron === item.input.cron)!.id);
  }
});

test("resuming an interrupted run on another provider asks before a possible repeat with no receipt", async t => {
  const repeat = action("toolu_resume", "No receipt");
  const { id, requests, execute } = await setup(t, "full", messages(repeat));
  // Simulate the persisted state when the service exits during a write.
  const startedAt = new Date(currentProcessStart() - 1000);
  await db.message.create({ data: { chatId: id, role: "user", content: "Create a weekly report.", createdAt: startedAt } });
  const run = await db.agentRun.create({ data: { chatId: id, goal: "Create a weekly report.", startedAt } });
  const step = await db.agentStep.create({ data: { runId: run.id, position: 1, kind: "tool", state: "running", startedAt,
    toolName: "createTask", input: repeat.input, toolCallId: "call_before_restart" } });
  const wire = await events(await post(id, anthropic, [...await history(id), { ...user("resume"), metadata: { resumeRunId: run.id } }]));
  assert.equal((await db.agentStep.findUniqueOrThrow({ where: { id: step.id } })).errorCode, "OUTCOME_UNKNOWN");
  assert.equal(requests.length, 1);
  assert.match(JSON.stringify(requests[0].messages), /outcome unknown/);
  assert.deepEqual(calls(wire, "tool-approval-request"), [repeat.id]);
  assert.equal(execute.mock.callCount(), 0);
  assert.equal(await db.scheduledJob.count({ where: { title: repeat.input.title } }), 0);
});

test("Messages keeps a signed block through an authorized runtime step without exposing it to the client", async t => {
  const task = action("task_block", "Signed continuation");
  const source = sse([
    { type: "message_start", message: { id: "msg_run", model: anthropic.modelId, role: "assistant", content: [],
      usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "only-on-upstream" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: task.id, name: "createTask", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(task.input) } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ]);
  const { id, requests, execute } = await setup(t, "full", source, messages());
  const wire = await events(await post(id, anthropic, [user("signed-tool")]));
  assert.equal(execute.mock.callCount(), 1);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(wire), /only-on-upstream/);
  assert.doesNotMatch(JSON.stringify(await db.message.findMany({ where: { chatId: id } })), /only-on-upstream/);
  const content = requests[1].messages!.find(message => message.role === "assistant")!.content;
  assert.ok(Array.isArray(content));
  assert.deepEqual(content.map(part => part.type), ["thinking", "tool_use"]);
  assert.deepEqual(content[0], { type: "thinking", thinking: "", signature: "only-on-upstream" });
  assert.equal(content[1].id, task.id);
});

for (const [scenario, title] of [
  ["submitted", "a billed image failure still needs approval to repeat after two unrelated decisions"],
  ["legacy", "an older image failure with unknown dispatch still requires approval after two decisions"],
  ["preflight", "an unsubmitted image skip does not require approval on a later attempt"],
] as const) test(title, async t => {
  const submitted = scenario !== "preflight";
  const { IMAGE_MODEL_REF, seedTestModelPreferences } = await import("../helpers/model-library");
  process.env.OPENROUTER_API_KEY = "offline-image-fixture";
  t.after(() => { process.env.OPENROUTER_API_KEY = ""; });
  await seedTestModelPreferences(db);
  const image = { id: "toolu_image", name: "generateImage", input: { operation: "create", prompt: "Draw a sailboat." } };
  const repeat = { ...image, id: "toolu_image_again" };
  const preflight = { ...image, id: "toolu_preflight" };
  const descriptor = getToolDescriptor(image.name)!;
  const bind = descriptor.bindForApproval;
  assert.ok(bind);
  t.mock.method(descriptor as { bindForApproval: typeof bind }, "bindForApproval",
    async () => ({ output: { skipped: "temporarilyUnavailable" } }), { times: 1 });
  const question = (id: string, prompt: string) => ({ id, name: "askUser",
    input: { questions: [{ question: prompt, options: [{ label: "Yes" }, { label: "No" }] }] } });
  const billed = () => Response.json({ error: { code: 503, message: "Unavailable" }, usage: { cost: 0.013 } }, { status: 503 });
  const charges = () => db.modelRequest.count({ where: { mode: "image", costUsd: 0.013 } });
  const before = await charges();
  const { id, requests } = await setup(t, "full", messages(preflight), ...(submitted ? [messages(image), billed()] : []),
    messages(question("toolu_format", "Include a caption?")), messages(question("toolu_color", "Use blue text?")),
    messages(repeat), billed(), messages());
  let wire = await events(await post(id, anthropic, [{ id: "picture", role: "user", parts: [{ type: "text", text: image.input.prompt }] }]));
  const receipt = await savedReply(id);
  assert.equal(await charges(), before + Number(submitted));
  const skipped = receipt.tools.find(item => item.toolCallId === preflight.id);
  assert.deepEqual(skipped?.output, { skipped: "temporarilyUnavailable" });
  assert.equal(skipped?.actionModel, null);
  if (submitted) {
    const attempted = receipt.tools.find(item => item.toolCallId === image.id);
    assert.equal((attempted?.output as { skipped?: string })?.skipped, "temporarilyUnavailable");
    assert.deepEqual(attempted?.actionModel, anthropic);
  }
  if (scenario === "legacy") {
    for (const item of receipt.tools) delete item.actionModel;
    await db.message.updateMany({ where: { chatId: id, role: "assistant" }, data: { content: encodePersistedAssistantToolMessage(receipt) } });
  }
  for (const callId of ["toolu_format", "toolu_color"]) {
    assert.deepEqual(calls(wire, "tool-approval-request"), [callId]);
    const saved = await history(id);
    assert.doesNotMatch(JSON.stringify(saved), /actionModel/);
    const pending = saved.at(-1)!.parts.find(part => part.type === "tool-askUser" && part.toolCallId === callId);
    assert.ok(pending && "approval" in pending && pending.approval);
    Object.assign(pending, { state: "approval-responded", approval: { ...pending.approval, approved: true,
      reason: JSON.stringify({ answers: [{ selected: ["Yes"] }] }) } });
    wire = await events(await post(id, anthropic, saved));
  }
  assert.equal(requests.filter(request => request.model === IMAGE_MODEL_REF.modelId).length, 1);
  assert.equal(await charges(), before + 1);
  assert.deepEqual(calls(wire, "tool-approval-request"), submitted ? [repeat.id] : []);
  assert.deepEqual(calls(wire, "tool-output-available").includes(repeat.id), !submitted);
});
