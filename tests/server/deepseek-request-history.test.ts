import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, truncateSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import type { UIMessage } from "ai";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { LOCAL_FILE_LIMITS } from "../../src/lib/local-files/limits";
import type { ModelRef } from "../../src/lib/models/preferences-schema";

// DeepSeek's cache matches a prefix exactly, so this compares the bytes the adapter sends.
process.env.APP_RUNTIME = "test";
const FLASH = { providerId: "deepseek" as const, modelId: "deepseek-flash" };
const PRO = { providerId: "deepseek" as const, modelId: "deepseek-v4-pro" };
type NativeDetail = { type: "reasoning.text"; text: string; signature: string; format: string } | { type: "reasoning.encrypted"; data: string; format: string };
type Step = { reasoning?: string; details?: NativeDetail[]; text?: string; status?: number; responseModel?: string | null; toolDeltas?: unknown[][];
  finish?: "length" | "stop"; call?: { id: string; name: string; args: unknown }; beforeReply?: () => Promise<void> };
type WireMessage = { role: string; content?: string; reasoning_content?: string; reasoning_details?: NativeDetail[];
  tool_call_id?: string; tool_calls?: { id: string; function: { name: string; arguments: string } }[] };
const bodies: { model: string; messages: WireMessage[]; tools: unknown }[] = [];
let script: Step[] = [];
let outOfBalance = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.includes("chat/completions")) return realFetch(input, init);
  const body = JSON.parse(String(init?.body)) as { model: string; messages: WireMessage[]; tools: unknown; stream?: boolean };
  bodies.push(body);
  if (outOfBalance) return new Response(JSON.stringify({ error: { message: "Insufficient Balance (request_id: secret-request-id)", type: "insufficient_balance_error", code: "invalid_request_error" } }), { status: 402, headers: { "content-type": "application/json" } });
  const step = script.shift() ?? { text: "ok" };
  await step.beforeReply?.();
  if (step.status) return Response.json({ error: { message: "Offline attempt failed", code: step.status } }, { status: step.status });
  const model = step.responseModel === null ? undefined : step.responseModel ?? body.model;
  // The model's own spacing in its arguments is not what later requests repeat.
  const calls = step.call && [{ id: step.call.id, type: "function", function: { name: step.call.name, arguments: JSON.stringify(step.call.args, null, 1) } }];
  if (!body.stream) return Response.json({ id: "x", model, choices: [{ index: 0, message: { role: "assistant", content: step.text ?? null, tool_calls: calls,
    ...(url.includes("openrouter.ai") ? { reasoning: step.reasoning, reasoning_details: step.details } : { reasoning_content: step.reasoning }),
  }, finish_reason: step.finish ?? (calls ? "tool_calls" : "stop") }],
    usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } });
  const chunk = (delta: unknown, finish: string | null = null, usage?: unknown) => `data: ${JSON.stringify({ id: "x", model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
  return new Response([
    ...(step.reasoning ? [chunk(url.includes("openrouter.ai") ? { reasoning: step.reasoning } : { reasoning_content: step.reasoning })] : []),
    ...(step.details ? [chunk({ reasoning_details: step.details })] : []),
    ...(step.text ? [chunk({ content: step.text })] : []),
    ...(calls ? [chunk({ tool_calls: [{ index: 0, ...calls[0] }] })] : []),
    ...(step.toolDeltas ?? []).map(tool_calls => chunk({ tool_calls })),
    chunk({}, step.finish ?? (step.call || step.toolDeltas ? "tool_calls" : "stop"), { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, prompt_cache_hit_tokens: 0 }),
    "data: [DONE]\n\n",
  ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
};

const cleanup = createTestDatabase();
process.env.DEEPSEEK_API_KEY = "sk-offline-fixture";
const { db } = await import("@/db");
const chatRoute = await import("@/app/api/chat/route");
const chatStream = await import("@/app/api/chat/[id]/stream/route");
const { compactionsSettled } = await import("@/lib/chat/compaction");
const { prepareModelContext } = await import("@/lib/chat/model-context");
const { parseChatRequest } = await import("@/lib/chat/request");
const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { latestContextReport } = await import("@/lib/chat/context-report");
const { canFallback } = await import("@/lib/models/usage");
const { retryDelay } = await import("@/lib/models/model-retry");
const { describeTurnFailure } = await import("@/lib/chat/tool-failure");
const { clearChatDegradations } = await import("@/lib/models/observe-language");
const { getChatModel } = await import("@/lib/ai/client");
const { ASSISTANT_TOOL_MESSAGE_PREFIX, decodePersistedAssistantToolMessage, encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-history-")));
after(async () => { globalThis.fetch = realFetch; await compactionsSettled(); await db.$disconnect(); rmSync(root, { recursive: true, force: true }); cleanup(); });

test("a later turn repeats the persisted prefix byte for byte without replaying a transient repetition warning", async t => {
  t.mock.method(console, "info", () => {}); t.mock.method(console, "error", () => {});
  writeFileSync(join(root, "a.txt"), "alpha\nbeta\n");
  const settings = await seedTestModelPreferences(db);
  const now = new Date().toISOString();
  settings.library = [...settings.library, { ...FLASH, name: "Flash", description: "", modes: ["chat"], supportsImageInput: false, endpointImageInput: null, supportsTools: true, contextLength: 1_048_576, pricing: {}, addedAt: now, lastSeenAt: now }];
  settings.chat = { model: FLASH, fallback: null };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  const grant = await createGrant({ path: root });
  const chat = (await db.chat.create({ data: { title: "History", workspaceGrantId: grant.id, approvalRule: "full" } })).id;
  let turn = 0;
  const send = async (text: string) => {
    globalThis.__riaRateLimitStore?.clear();
    const rows = await db.message.findMany({ where: { chatId: chat }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    const response = await chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
      body: JSON.stringify({ chatId: chat, model: FLASH, messages: [...mapStoredMessagesToUI(rows).uiMessages, { id: `user-${++turn}`, role: "user", parts: [{ type: "text", text }] }] }) }));
    assert.equal(response.status, 200);
    await response.text(); await compactionsSettled();
  };
  const read = (id: string) => ({ id, name: "readProjectFile", args: { grantId: grant.id, path: "a.txt", startLine: 1, lineCount: 10 } });
  // Whitespace counts: a model may say nothing but a line break before calling a tool.
  script = [
    { reasoning: "  ", text: "\n\n", call: read("call_a") },
    { reasoning: "Next.\n", text: "  Reading again. ", call: read("call_b") },
    { call: read("call_c") },
    { reasoning: "Done.", text: "All done.\n" },
  ];
  await send("First question");
  assert.equal(bodies.length, 4);
  const last = bodies.at(-1)!;
  const warning = last.messages.at(-1)!;
  assert.equal(warning.role, "user");
  assert.match(warning.content!, /same tool calls and results repeated three times/);
  const prefix = last.messages.slice(0, -1);
  assert.equal(prefix.at(-1)?.tool_call_id, "call_c");
  assert.equal(bodies.flatMap(body => body.messages).filter(message => message.content === warning.content).length, 1);
  script = [{ text: "Second answer." }];
  await send("Second question");
  const second = bodies.at(-1)!;
  assert.equal(JSON.stringify(second.tools), JSON.stringify(last.tools));
  assert.deepEqual(second.messages.slice(0, prefix.length), prefix, "the turn is repeated exactly, context block and whitespace included");
  assert.match(JSON.stringify(second.messages[prefix.length]), /All done\.\\n/);
  assert.ok(!second.messages.some(message => message.content === warning.content));
  script = [{ text: "Third answer." }];
  await send("Third question");
  assert.deepEqual(bodies.at(-1)!.messages.slice(0, second.messages.length), second.messages, "and so is every turn after it");
});

test("an account out of balance says so, once, without retrying or showing the provider's text", async t => {
  t.mock.method(console, "info", () => {}); t.mock.method(console, "error", () => {});
  const settings = await seedTestModelPreferences(db);
  const now = new Date().toISOString();
  settings.library = [...settings.library, { ...FLASH, name: "Flash", description: "", modes: ["chat"], supportsImageInput: false, endpointImageInput: null, supportsTools: true, contextLength: 1_048_576, pricing: {}, addedAt: now, lastSeenAt: now }];
  settings.chat = { model: FLASH, fallback: null };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  const chat = (await db.chat.create({ data: { title: "Out of balance" } })).id;
  globalThis.__riaRateLimitStore?.clear();
  const before = bodies.length;
  outOfBalance = true;
  try {
    const response = await chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
      body: JSON.stringify({ chatId: chat, model: FLASH, messages: [{ id: "broke", role: "user", parts: [{ type: "text", text: "Hello" }] }] }) }));
    const wire = await response.text();
    assert.match(wire, /余额不足|out of balance/);
    assert.match(wire, /DeepSeek/, "it names the provider to top up");
    assert.doesNotMatch(wire, /暂时不可用|temporarily/);
    assert.doesNotMatch(wire, /secret-request-id/);
    assert.doesNotMatch(wire, /"answeredBy"/);
    assert.equal(bodies.length - before, 1, "waiting will not help, so it is not retried");
  } finally { outOfBalance = false; }
});

test("a fallback model still takes over when the selected one is out of balance", () => {
  const error = Object.assign(new Error("Payment required"), { statusCode: 402 });
  assert.equal(canFallback(error), true);
  assert.equal(retryDelay(error, 0), null);
  assert.match(describeTurnFailure(error).message, /余额不足|out of balance/);
  assert.match(describeTurnFailure(error, "OpenRouter").message, /OpenRouter/);
  assert.match(describeTurnFailure(new Error("boom")).message, /暂时不可用|temporarily/);
});

const signed: NativeDetail = { type: "reasoning.text", text: "ROUTER-NATIVE-TEXT ", signature: "offline-signature", format: "anthropic-claude-v1" };
const encrypted: NativeDetail = { type: "reasoning.encrypted", data: "offline-opaque-block", format: "anthropic-claude-v1" };
const readHistory = (id: string) => ({ id, name: "readConversationHistory", args: { query: "fixture" } });

async function configureHistoryModels(fallback: ModelRef | null = null, extra: ModelRef[] = []) {
  clearChatDegradations();
  process.env.OPENROUTER_API_KEY = "offline-fixture";
  const settings = await seedTestModelPreferences(db);
  const now = new Date().toISOString();
  settings.library = [...settings.library, ...[FLASH, PRO, ...extra].map(ref => ({
    ...ref, name: ref.modelId, description: "", modes: ["chat" as const], supportsImageInput: false, endpointImageInput: null,
    supportsTools: true, contextLength: 128_000, pricing: {}, addedAt: now, lastSeenAt: now,
  }))];
  settings.chat = { model: FLASH, fallback };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  return settings;
}

async function loadHistory(chatId: string) {
  return mapStoredMessagesToUI(await db.message.findMany({ where: { chatId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).uiMessages;
}

const user = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });

async function answer(chatId: string, model: ModelRef, messages: UIMessage[], steps: Step[], inspect?: (wire: string) => void) {
  const before = bodies.length;
  script = steps;
  const result = await postChat(chatId, model, messages);
  const wire = await result.text();
  assert.equal(result.status, 200, wire.slice(-800));
  assert.doesNotMatch(wire, /riaReasoning|offline-signature|offline-opaque/);
  await compactionsSettled();
  assert.doesNotMatch(wire, /"type":"error"/, wire.slice(-800));
  assert.equal(script.length, 0, "each expected provider step was reached");
  inspect?.(wire);
  return bodies.slice(before);
}

function postChat(chatId: string, model: ModelRef, messages: UIMessage[], chatOnly = false) {
  globalThis.__riaRateLimitStore?.clear();
  return chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
    body: JSON.stringify({ chatId, model, messages, ...(chatOnly ? { chatOnly } : {}) }) }));
}

function paired(request: typeof bodies[number], id: string) {
  const assistant = request.messages.find(message => message.tool_calls?.some(call => call.id === id));
  assert.ok(assistant, id);
  const resultIndex = request.messages.findIndex(message => message.role === "tool" && message.tool_call_id === id);
  assert.ok(resultIndex > request.messages.indexOf(assistant), "the matching tool result follows its call");
  return assistant;
}

const registrationFixture = new URL("../fixtures/event-registration.cjs", import.meta.url);
const nodeInTerminal = `${process.platform === "win32" ? "& " : ""}'${process.execPath.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}'`;

test("continuing a stopped verification gives a new command its own terminal session", { timeout: 30_000 }, async t => {
  await configureHistoryModels();
  const folder = mkdtempSync(join(root, "resume-registration-"));
  copyFileSync(registrationFixture, join(folder, "registration.cjs"));
  const grant = await createGrant({ path: folder });
  const chat = await db.chat.create({ data: { title: "Registration and verification", workspaceGrantId: grant.id, approvalRule: "full" } });
  const command = (id: string, command: string, extra: Record<string, unknown> = {}) => ({ id, name: "runTerminalCommand", args: { grantId: grant.id, command, ...extra } });
  const apply = `${nodeInTerminal} ./registration.cjs apply`, verify = `${nodeInTerminal} ./registration.cjs verify`;
  script = [{ call: command("register-once", apply) }, { call: command("verify-before-stop", verify) }];
  const initial = await postChat(chat.id, FLASH, [user("registration", "Register once and verify separately.")]);
  assert.equal(initial.status, 200);
  const runId = initial.headers.get("x-chat-run-id");
  assert.ok(runId);
  const stream = initial.text();
  const receipt = join(folder, "receipt.txt"), ledger = join(folder, "ledger.txt");
  const marker = join(folder, "verification-started.txt");
  const stop = () => chatStream.DELETE(new NextRequest(`http://localhost/api/chat/${chat.id}/stream?runId=${runId}`, {
    method: "DELETE", headers: { cookie: localAccessCookie() },
  }), { params: Promise.resolve({ id: chat.id }) });
  let watcher: ReturnType<typeof watch> | undefined;
  try {
    const started = new Promise<boolean>((resolve, reject) => {
      const checkMarker = () => { if (existsSync(marker)) resolve(true); };
      watcher = watch(folder, { signal: t.signal }, checkMarker);
      watcher.once("error", reject);
      watcher.once("close", () => resolve(false));
      checkMarker();
    });
    const verificationStarted = await Promise.race([started, stream.then(() => false)]);
    assert.equal(verificationStarted, true, "the verification actually started before it was stopped");
    assert.ok(existsSync(ledger), "the registration wrote its ledger");
    assert.equal(readFileSync(ledger, "utf8"), "REG-63\n");
    const stopped = await stop();
    assert.equal((await stopped.json()).data.stopped, true);
  } finally { watcher?.close(); await stop(); await stream; }
  assert.equal((await db.agentRun.findUniqueOrThrow({ where: { id: runId } })).status, "cancelled");
  assert.equal(existsSync(receipt), false);

  const verifyId = "resume-verification";
  const registered = bodies.at(-1)?.messages.find(message => message.tool_call_id === "register-once");
  assert.ok(registered?.content, "the verification request received the completed registration result");
  const previous = JSON.parse(registered.content);
  assert.equal(previous.status, "completed");
  const previousSession: unknown = previous.id;
  assert.ok(typeof previousSession === "string" && previousSession.length > 0);
  const currentGrant = await db.directoryGrant.findUniqueOrThrow({ where: { id: grant.id } });
  const retry = command(verifyId, verify, {
    binding: { sessionId: previousSession, grantId: grant.id, cwd: currentGrant.realPath, revision: currentGrant.updatedAt.toISOString() },
  });
  const requested = await answer(chat.id, FLASH, [...await loadHistory(chat.id), user("continue-registration", "Continue the verification without registering again.")], [
    { call: retry },
  ]);
  // There was no exit receipt for the first verification. The new command
  // needs a fresh decision even in a conversation with full access.
  const history = await loadHistory(chat.id);
  const pending = history.at(-1)?.parts.find(part => "toolCallId" in part && part.toolCallId === verifyId);
  assert.ok(pending && "state" in pending && pending.state === "approval-requested");
  assert.equal(pending.type, "tool-runTerminalCommand");
  assert.equal(existsSync(receipt), false);
  assert.equal(readFileSync(ledger, "utf8"), "REG-63\n");
  Object.assign(pending, { state: "approval-responded", approval: { ...pending.approval, approved: true } });
  const continued = [...requested, ...await answer(chat.id, FLASH, history, [{ text: "Verified REG-63." }])];
  assert.equal(existsSync(receipt), true, "the resumed verification created its receipt instead of being refused as already executed");
  assert.equal(readFileSync(receipt, "utf8"), "VERIFIED REG-63\n");
  assert.equal(readFileSync(ledger, "utf8"), "REG-63\n");
  const evidence = continued.at(-1)!.messages.find(message => message.tool_call_id === verifyId);
  const result = JSON.parse(evidence!.content!);
  assert.equal(result.status, "completed");
  assert.notEqual(result.id, previousSession);
  for (const request of continued) for (const message of request.messages) for (const call of message.tool_calls ?? []) {
    if (call.function.name !== "runTerminalCommand") continue;
    const args = JSON.parse(call.function.arguments);
    assert.equal(args.binding, undefined, "historical terminal bindings stay server-side");
    assert.equal(args.autoReview, undefined);
  }
});

test("split tool names keep the same identity in the live preview, persisted approval and actual execution", async () => {
  await configureHistoryModels();
  const { id } = await db.chat.create({ data: { title: "Split names", approvalRule: "ask" } });
  const task = { title: "Weekly status", prompt: "Review the report.", cron: "0 9 * * 1", timeZone: "UTC" };
  const args = JSON.stringify(task);
  script = [{ toolDeltas: [
    [{ index: 0, id: "same", function: { name: "create", arguments: args.slice(0, 9) } },
      { index: 1, id: "same", function: { name: "readConversationHistory", arguments: '{"query":' } }],
    [{ index: 1, function: { arguments: '"fixture"}' } }, { index: 0, function: { name: "Task", arguments: args.slice(9) } }],
  ] }];
  const response = await postChat(id, FLASH, [user("two", "Read the history and schedule a weekly review.")]);
  assert.equal(response.status, 200);
  const events = (await response.text()).split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  const previews = events.filter(part => part.type === "tool-input-start");
  assert.equal(new Set(previews.map(part => part.toolCallId)).size, 2);
  const history = await loadHistory(id);
  const pending = history.at(-1)?.parts.find(part => "state" in part && part.state === "approval-requested");
  assert.ok(pending && "toolCallId" in pending && "approval" in pending && pending.approval);
  assert.equal(pending.type, "tool-createTask");
  for (const part of previews) {
    const complete = events.find(event => event.type === "tool-input-available" && event.toolCallId === part.toolCallId);
    assert.equal(part.toolName, complete.toolName);
    assert.equal(events.filter(event => event.type === "tool-input-delta" && event.toolCallId === part.toolCallId)
      .map(event => event.inputTextDelta).join(""), part.toolCallId === pending.toolCallId ? args : '{"query":"fixture"}');
  }
  assert.equal(await db.scheduledJob.count({ where: { title: task.title } }), 0);
  Object.assign(pending, { state: "approval-responded", approval: { ...pending.approval, approved: true } });
  const [resumed] = await answer(id, FLASH, history, [{ text: "Scheduled." }]);
  const original = paired(resumed, pending.toolCallId).tool_calls!.find(call => call.id === pending.toolCallId);
  assert.equal(original?.function.name, "createTask");
  assert.equal(await db.scheduledJob.count({ where: { title: task.title } }), 1);
});

test("tool name fragments distinguish an offered prefix from a zero-argument call", async () => {
  const { streamText, tool } = await import("ai");
  const { z } = await import("zod");
  const { createDeepSeekChatModel } = await import("@/lib/models/providers/deepseek-chat");
  const executed: string[] = [];
  const read = tool({ inputSchema: z.object({}), execute: async () => executed.push("read") });
  const readFile = tool({ inputSchema: z.object({ path: z.string() }), execute: async ({ path }) => executed.push(path) });
  script = [{ toolDeltas: [
    [{ index: 0, id: "detail", function: { name: "read", arguments: '{"path":' } },
      { index: 1, id: "empty", function: { name: "read", arguments: "" } }],
    [{ index: 0, function: { name: "File", arguments: '"report"}' } }],
  ] }];
  const result = streamText({ model: createDeepSeekChatModel({ modelId: FLASH.modelId, getApiKey: () => "offline" }),
    prompt: "Read", tools: { read, readFile }, maxRetries: 0 });
  const previews = new Map<string, string>();
  for await (const part of result.fullStream) {
    if (part.type === "tool-input-start") previews.set(part.id, part.toolName);
    if (part.type === "tool-call") assert.equal(previews.get(part.toolCallId), part.toolName);
  }
  assert.equal(previews.get("detail"), "readFile");
  assert.equal(previews.get("empty"), "read");
  assert.deepEqual(executed.sort(), ["read", "report"]);
});

for (const approvalRule of ["full", "ask"] as const) {
  test(`a broken argument across DeepSeek fragments prevents execution and approval of the entire batch under ${approvalRule} access`, async () => {
    await configureHistoryModels();
    const { id } = await db.chat.create({ data: { title: "Interrupted tool batch", approvalRule } });
    const task = { title: "Unconfirmed " + approvalRule, prompt: "Check progress.", cron: "0 9 * * 1", timeZone: "UTC" };
    const before = bodies.length;
    script = [{ toolDeltas: [
      [{ index: 0, id: "write", function: { name: "create", arguments: "" } },
        { index: 1, id: "read", function: { name: "readConversationHistory", arguments: '{"query":' } }],
      [{ index: 0, function: { name: "Task", arguments: JSON.stringify(task) } },
        { index: 1, function: { arguments: '"unfinished' } }],
    ] }];
    const response = await postChat(id, FLASH, [user("batch", "Schedule a review and look up the previous report.")]);
    assert.equal(response.status, 200);
    const wire = await response.text();
    assert.match(wire, /"type":"tool-input-start"/);
    assert.doesNotMatch(wire, /"type":"tool-approval-request"/);
    assert.equal(await db.scheduledJob.count({ where: { title: task.title } }), 0);
    assert.equal(await db.agentStep.count({ where: { run: { chatId: id }, kind: "tool" } }), 0);
    const reply = await db.message.findFirstOrThrow({ where: { chatId: id, role: "assistant" } });
    const saved = decodePersistedAssistantToolMessage(reply.content)!;
    assert.equal(saved.completion?.delivery, "incomplete");
    assert.ok(!saved.tools.some(item => item.state === "approval-requested"));
    assert.equal(bodies.length, before + 1);
  });
}

test("an approved terminal command keeps its original session and cannot execute twice", async () => {
  await configureHistoryModels();
  const folder = mkdtempSync(join(root, "approved-registration-"));
  copyFileSync(registrationFixture, join(folder, "registration.cjs"));
  const grant = await createGrant({ path: folder });
  const chat = await db.chat.create({ data: { title: "Approve registration", workspaceGrantId: grant.id, approvalRule: "ask" } });
  const toolCallId = "approval-register-once";
  await answer(chat.id, FLASH, [user("approval-register", "Register once after approval.")], [
    { call: { id: toolCallId, name: "runTerminalCommand", args: { grantId: grant.id, command: `${nodeInTerminal} ./registration.cjs apply` } } },
  ]);
  const history = await loadHistory(chat.id);
  const pending = history.at(-1)?.parts.find(part => part.type === "tool-runTerminalCommand" && "state" in part && part.state === "approval-requested");
  assert.ok(pending && "input" in pending && "approval" in pending);
  const sessionId = (pending.input as { binding: { sessionId: string } }).binding.sessionId;
  const ledger = join(folder, "ledger.txt");
  assert.equal(existsSync(ledger), false);
  Object.assign(pending, { state: "approval-responded", approval: { ...pending.approval, approved: true } });
  const [resumed] = await answer(chat.id, FLASH, history, [{ text: "Registered REG-63." }]);
  const result = resumed.messages.find(message => message.tool_call_id === toolCallId);
  assert.equal(JSON.parse(result!.content!).id, sessionId);
  const attempts = bodies.length;
  const replay = await postChat(chat.id, FLASH, history);
  assert.equal(replay.status, 409);
  assert.equal(bodies.length, attempts);
  assert.equal(readFileSync(ledger, "utf8"), "REG-63\n");
});

test("non-streaming terminal calls also discard approval state at the model boundary", async () => {
  await configureHistoryModels();
  const name = "runTerminalCommand";
  const command = { grantId: "test-workspace", command: "Write-Output 'existing text'", timeoutSeconds: 42 };
  const original = { ...command, binding: { sessionId: "old-session" }, autoReview: { decision: "allow", reason: "previous review" } };
  script = [{ call: { id: "new-command", name, args: original } }];
  const result = await getChatModel(FLASH).doGenerate({ prompt: [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "earlier-command", toolName: name, input: original }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "earlier-command", toolName: name, output: { type: "text", value: "existing text" } }] },
    { role: "user", content: [{ type: "text", text: "Run a new command." }] },
  ] });
  const sent = paired(bodies.at(-1)!, "earlier-command").tool_calls?.[0];
  assert.deepEqual(JSON.parse(sent!.function.arguments), command);
  const call = result.content.find(part => part.type === "tool-call");
  assert.ok(call);
  assert.deepEqual(JSON.parse(call.input), command);
  assert.equal(original.binding.sessionId, "old-session");
});

test("project instructions follow the authorized workspace and are measured separately", async () => {
  await configureHistoryModels();
  const folder = realpathSync.native(mkdtempSync(join(root, "instructions-")));
  const otherFolder = realpathSync.native(mkdtempSync(join(root, "other-")));
  const instructions = join(folder, "AGENTS.md");
  const grant = await createGrant({ path: folder });
  const other = await createGrant({ path: otherFolder });
  const chat = await db.chat.create({ data: { title: "Project instructions", approvalRule: "full" } });
  let sequence = 0;
  const send = async () => (await answer(chat.id, FLASH, [...await loadHistory(chat.id), user(`project-${++sequence}`, "Check the project.")], [{ text: "Checked." }]))[0];
  const select = (workspaceGrantId: string | null) => db.chat.update({ where: { id: chat.id }, data: { workspaceGrantId } });
  const report = async () => latestContextReport(await loadHistory(chat.id));

  writeFileSync(instructions, "PROJECT-GUIDANCE-ONE");
  writeFileSync(join(otherFolder, "AGENTS.md"), "PROJECT-GUIDANCE-TWO");
  assert.doesNotMatch(JSON.stringify(await send()), /PROJECT-GUIDANCE/);
  await select(grant.id);
  const first = await send();
  assert.equal(JSON.stringify(first).split("PROJECT-GUIDANCE-ONE").length - 1, 1);
  assert.match(first.messages.find(message => message.role === "system")?.content ?? "", /PROJECT-GUIDANCE-ONE/);
  assert.ok((await report())!.breakdown!.projectInstructions! > 0);

  writeFileSync(instructions, "PROJECT-GUIDANCE-UPDATED");
  const updated = JSON.stringify(await send());
  assert.match(updated, /PROJECT-GUIDANCE-UPDATED/);
  assert.doesNotMatch(updated, /PROJECT-GUIDANCE-ONE/);
  unlinkSync(instructions);
  assert.doesNotMatch(JSON.stringify(await send()), /PROJECT-GUIDANCE/);
  assert.equal((await report())?.breakdown?.projectInstructions, undefined);

  const long = `  Start of project guidance\n${"Use the workspace terminology.\r\n".repeat(350)}End of project guidance\n`;
  assert.ok(Buffer.byteLength(long) > 8192);
  writeFileSync(instructions, long);
  const prompt = (await send()).messages.find(message => message.role === "system")?.content ?? "";
  assert.equal(JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1)).instructions, long, "the complete file reaches the provider");
  truncateSync(instructions, LOCAL_FILE_LIMITS.fileBytes + 1);
  const attempts = bodies.length;
  const refused = await postChat(chat.id, FLASH, [...await loadHistory(chat.id), user("project-over-file-limit", "Check the project.")]);
  assert.equal(refused.status, 413);
  const refusal = await refused.json();
  assert.equal(refusal.error.code, "PAYLOAD_TOO_LARGE");
  assert.match(refusal.error.message, /AGENTS\.md.*通用文件读取上限|AGENTS\.md.*general file-read limit/);
  assert.equal(bodies.length, attempts);
  unlinkSync(instructions);
  rmdirSync(folder);
  symlinkSync(otherFolder, folder, "junction");
  assert.doesNotMatch(JSON.stringify(await send()), /PROJECT-GUIDANCE-TWO/);
  assert.equal((await report())?.projectInstructionsStatus, "unreadable");

  await select(other.id);
  assert.match(JSON.stringify(await send()), /PROJECT-GUIDANCE-TWO/);
  await revokeGrant(other.id);
  assert.doesNotMatch(JSON.stringify(await send()), /PROJECT-GUIDANCE/);
});

test("a refused draft can be retried without tools, automatic project instructions or referenced files for one turn", async () => {
  await configureHistoryModels();
  const folder = realpathSync.native(mkdtempSync(join(root, "chat-only-")));
  const grant = await createGrant({ path: folder });
  const chat = await db.chat.create({ data: { title: "One turn", workspaceGrantId: grant.id } });
  const rules = join(folder, "AGENTS.md");
  writeFileSync(rules, "ROOT-RULE");
  truncateSync(rules, LOCAL_FILE_LIMITS.fileBytes + 1);
  const draft = user("oversized-draft", "Explain this procedure.");
  const response = await postChat(chat.id, FLASH, [draft]);
  assert.equal(response.status, 413);
  const details = (await response.json()).error.details;
  assert.equal(details.projectLimit, "root");
  assert.equal(details.projectGrantId, grant.id);
  const resolveRules = await import("@/app/api/terminal/files/resolve/route");
  const locate = (path: string) => resolveRules.POST(new NextRequest("http://localhost/api/terminal/files/resolve", {
    method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
    body: JSON.stringify({ grantId: grant.id, instructionChatId: chat.id, path }),
  }));
  assert.equal((await (await locate(details.path)).json()).data.absolutePath, rules);
  for (const path of ["//host/AGENTS.md", "../AGENTS.md", "not-rules.txt"]) assert.equal((await locate(path)).ok, false);
  assert.equal(details.used, details.limit + 1);
  assert.equal(details.canChatOnly, true);
  assert.equal(await db.message.count({ where: { chatId: chat.id } }), 0);
  const retried = user("plain-draft", 'Explain this procedure. @"missing.ts"');
  retried.metadata = { workspaceReferences: [{ path: "missing.ts", kind: "file", grantId: grant.id, revision: new Date().toISOString() }] };
  script = [{ text: "Chat only answer." }];
  const plain = await postChat(chat.id, FLASH, [retried], true);
  assert.equal(plain.status, 200);
  assert.doesNotMatch(await plain.text(), /"type":"error"/);
  assert.equal(script.length, 0);
  const body = bodies.at(-1)!;
  assert.ok(!body.tools || (Array.isArray(body.tools) && !body.tools.length));
  assert.doesNotMatch(JSON.stringify(body), /ROOT-RULE|Workspace reference|Conversation workspace|previously read local image/i);
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).workspaceGrantId, grant.id);
  assert.equal(await db.message.count({ where: { chatId: chat.id, role: "user" } }), 1);
  writeFileSync(rules, "ROOT-RULE");
  const [again] = await answer(chat.id, FLASH, [...await loadHistory(chat.id), user("normal", "Now inspect the project")], [{ text: "Ready." }]);
  assert.match(JSON.stringify(again), /ROOT-RULE/);
  assert.ok(Array.isArray(again.tools) && again.tools.length);
  await db.chat.update({ where: { id: chat.id }, data: { workspaceGrantId: null } });
  assert.equal((await locate(details.path)).status, 403);
});

test("oversized nested rules affect only their scope, with a cumulative size and the specific failing file", async () => {
  const { readScopedProjectInstructions } = await import("@/lib/local-files/project-instructions");
  const folder = realpathSync.native(mkdtempSync(join(root, "scope-")));
  const parent = realpathSync.native(mkdtempSync(join(folder, "parent-")));
  const nested = realpathSync.native(mkdtempSync(join(parent, "child-")));
  const sibling = realpathSync.native(mkdtempSync(join(folder, "sibling-")));
  const grant = await createGrant({ path: folder });
  const at = (dir: string) => dir.slice(folder.length + 1).replaceAll("\\", "/");
  writeFileSync(join(parent, "AGENTS.md"), "\uFEFF" + "A".repeat(32 * 1024 - 3));
  writeFileSync(join(nested, "AGENTS.md"), "B".repeat(32 * 1024 + 1));
  writeFileSync(join(sibling, "AGENTS.md"), "Read sibling.");
  await assert.rejects(readScopedProjectInstructions(grant, at(nested)), {
    code: "PAYLOAD_TOO_LARGE", details: { projectLimit: "scoped", path: at(nested) + "/AGENTS.md", used: 65537, limit: 65536 },
  });
  assert.equal((await readScopedProjectInstructions(grant, at(sibling)))?.files[0].instructions, "Read sibling.");
  writeFileSync(join(nested, "AGENTS.md"), "B".repeat(32 * 1024));
  assert.equal((await readScopedProjectInstructions(grant, at(nested)))?.files.length, 2);
});

test("reading the active AGENTS.md version sends its range without a second copy of the text", async () => {
  await configureHistoryModels();
  const folder = mkdtempSync(join(root, "project-read-"));
  const file = join(folder, "AGENTS.md");
  const original = "ORIGINAL-PROJECT-TERMS", changed = "CHANGED-PROJECT-TERMS";
  writeFileSync(file, `# Scope\n${original}\n`);
  const grant = await createGrant({ path: folder });
  const chat = await db.chat.create({ data: { title: "Read project instructions", workspaceGrantId: grant.id, approvalRule: "full" } });
  const read = (id: string) => ({ id, name: "readProjectFile", args: { grantId: grant.id, path: "AGENTS.md", startLine: 2, lineCount: 1 } });
  const first = await answer(chat.id, FLASH, [user("read-project-scope", "Read line two of the instructions.")], [
    { call: read("read_same") }, { beforeReply: async () => writeFileSync(file, `# Scope\n${changed}\n`), call: read("read_changed") }, { text: "Read both versions." },
  ]);
  const visible = (request: typeof bodies[number], id: string) => JSON.parse(request.messages.find(message => message.tool_call_id === id)!.content!);
  const reference = visible(first[1], "read_same");
  assert.deepEqual([reference.path, reference.startLine, reference.endLine, reference.nextLine], ["AGENTS.md", 2, 2, null]);
  assert.match(reference.hash, /^[a-f0-9]{16}$/);
  assert.equal(JSON.stringify(first[1]).split(original).length - 1, 1);
  assert.match(JSON.stringify(visible(first[2], "read_changed")), new RegExp(changed));

  const history = await loadHistory(chat.id);
  assert.match(JSON.stringify(history), new RegExp(original), "the raw result is still in the saved record");
  const [later] = await answer(chat.id, FLASH, [...history, user("compare-project-scope", "Compare the two checks.")], [{ text: "Compared." }]);
  assert.equal(JSON.stringify(later).split(changed).length - 1, 1);
  assert.match(JSON.stringify(visible(later, "read_same")), new RegExp(original), "the earlier version remains evidence");
  assert.equal(visible(later, "read_changed").hash.length, 16);
});

test("project instructions keep their full content while the preceding exchange is compacted", async () => {
  const settings = await configureHistoryModels();
  const modelKey = `${FLASH.providerId}:${FLASH.modelId}`;
  settings.contextLimits[modelKey] = { contextLength: 65_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  await db.modelContextCalibration.deleteMany({ where: { modelKey } });
  const folder = mkdtempSync(join(root, "project-fold-"));
  const instructions = `PROJECT-GUIDANCE-START\n${"0".repeat(21_000)}\nPROJECT-GUIDANCE-END\n`;
  writeFileSync(join(folder, "AGENTS.md"), instructions);
  const grant = await createGrant({ path: folder });
  const chat = await db.chat.create({ data: { title: "Project instructions and history", workspaceGrantId: grant.id } });
  const older = `HISTORICAL-DETAIL\n${"1".repeat(40_000)}`;
  const history: UIMessage[] = [user("project-history", older), { id: "project-history-reply", role: "assistant", parts: [{ type: "text", text: "Acknowledged." }] }];
  const requests = await answer(chat.id, FLASH, [...history, user("project-current", "Check the current project task.")], [
    { text: "We acknowledged the earlier detail." }, { text: "Checked the project." },
  ]);
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[0]), /HISTORICAL-DETAIL/);
  assert.doesNotMatch(JSON.stringify(requests[0]), /PROJECT-GUIDANCE/);
  const prompt = requests[1].messages.find(message => message.role === "system")?.content ?? "";
  assert.equal(JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1)).instructions, instructions);
  assert.match(JSON.stringify(requests[1]), /We acknowledged the earlier detail/);
  assert.doesNotMatch(JSON.stringify(requests[1]), /HISTORICAL-DETAIL/);
  assert.ok((latestContextReport(await loadHistory(chat.id))?.compactions ?? 0) >= 1);
});

test("a fallback with insufficient room receives no partial project instructions", async () => {
  const settings = await configureHistoryModels(PRO);
  settings.contextLimits[`${PRO.providerId}:${PRO.modelId}`] = { contextLength: 16_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  const folder = mkdtempSync(join(root, "project-fallback-"));
  writeFileSync(join(folder, "AGENTS.md"), `FALLBACK-PROJECT\n${"0".repeat(25_000)}`);
  const grant = await createGrant({ path: folder });
  const chat = await db.chat.create({ data: { title: "Tight fallback", workspaceGrantId: grant.id } });
  const before = bodies.length;
  script = [{ status: 402 }];
  const refused = await postChat(chat.id, FLASH, [user("project-fallback", "Check the project.")]);
  assert.equal(refused.status, 200);
  assert.match(await refused.text(), /CONTEXT_LIMIT.*AGENTS\.md/);
  await compactionsSettled();
  assert.deepEqual(bodies.slice(before).map(body => body.model), [FLASH.modelId]);
  clearChatDegradations();
});

test("revoking a workspace while the model is answering blocks a later request with its project instructions", async () => {
  await configureHistoryModels();
  const folder = mkdtempSync(join(root, "revoked-"));
  writeFileSync(join(folder, "AGENTS.md"), "REVOKE-PROJECT-GUIDANCE");
  const grant = await createGrant({ path: folder });
  const chat = await db.chat.create({ data: { title: "Revoke project access", workspaceGrantId: grant.id } });
  const before = bodies.length;
  script = [{ call: readHistory("call_before_revocation"), beforeReply: async () => { await revokeGrant(grant.id); } }];
  globalThis.__riaRateLimitStore?.clear();
  const response = await chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
    body: JSON.stringify({ chatId: chat.id, model: FLASH, messages: [user("revoke-workspace", "Review the prior conversation.")] }) }));
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"type":"error"/);
  await compactionsSettled();
  assert.equal(bodies.length - before, 1);
  assert.match(JSON.stringify(bodies[before]), /REVOKE-PROJECT-GUIDANCE/);
});

const searchKnowledge = (id: string, query: string) => ({ id, name: "searchKnowledge", args: { query } });

async function delegatedSearch(modelRef: ModelRef, steps: Step[]) {
  const { runTaskAgent } = await import("@/lib/agents/task");
  const before = bodies.length;
  script = steps;
  const expectedCalls = steps.filter(step => step.call).length;
  const result = await runTaskAgent({ task: "Look up the records.", modelRef, parentToolCallId: "delegated",
    userText: ["Look up the records."], tools: ["searchKnowledge"] });
  assert.equal(result.status, "done", result.error);
  assert.equal(result.toolCalls, expectedCalls);
  assert.equal(script.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|ROUTER-NATIVE|offline-signature|offline-opaque/);
  return bodies.slice(before);
}

test("a task agent replays only the answering model's native reasoning across tool steps and fallback", async t => {
  t.after(clearChatDegradations);
  await configureHistoryModels(CHAT_MODEL_REF);
  const second = { ...signed, text: "SECOND ", signature: "offline-signature-2" };
  const opaque = { ...encrypted, data: "offline-opaque-2" };
  const requests = await delegatedSearch(FLASH, [
    { reasoning: "PRIMARY-PRIVATE", call: searchKnowledge("lookup", "first") },
    { status: 402 },
    { details: [signed, encrypted, second], call: searchKnowledge("lookup", "second") },
    { details: [opaque], call: searchKnowledge("third", "third") },
    { text: "Checked." },
  ]);
  assert.deepEqual(requests.map(request => request.model), [FLASH.modelId, FLASH.modelId, ...Array(3).fill(CHAT_MODEL_REF.modelId)]);
  assert.equal(paired(requests[1], "lookup").reasoning_content, "PRIMARY-PRIVATE");
  assert.ok(paired(requests[2], "lookup"));
  assert.doesNotMatch(JSON.stringify(requests.slice(2)), /PRIMARY-PRIVATE/);
  const calls = requests[4].messages.flatMap(message => message.tool_calls ?? []);
  assert.equal(calls.length, 3);
  assert.notEqual(calls[1].id, "lookup");
  for (const request of requests.slice(3)) {
    assert.deepEqual(paired(request, calls[1].id).reasoning_details, [signed, encrypted, second]);
    assert.doesNotMatch(JSON.stringify(request), /riaReasoning/);
  }
  assert.deepEqual(paired(requests[4], "third").reasoning_details, [opaque]);
});

test("a task agent withholds reasoning from unknown sources, other models and mutable routes", async () => {
  const alias = { providerId: "openrouter", modelId: "~anthropic/claude-opus-latest" } as const;
  await configureHistoryModels(null, [alias]);
  for (const model of [FLASH, CHAT_MODEL_REF, alias]) {
    const requests = await delegatedSearch(model, [
      { responseModel: model === alias ? alias.modelId : null, reasoning: "PRIVATE", details: [signed], call: searchKnowledge("unknown", "first") },
      { responseModel: PRO.modelId, reasoning: "PRIVATE", details: [encrypted], call: searchKnowledge("other", "second") },
      { text: "Checked." },
    ]);
    assert.equal(requests.length, 3);
    assert.ok(paired(requests[2], "unknown"));
    assert.ok(paired(requests[2], "other"));
    assert.doesNotMatch(JSON.stringify(requests), /PRIVATE|ROUTER-NATIVE|offline-signature|offline-opaque/);
  }
});

test("an internal agent rejects a generated tool request without offering tools or continuing", async () => {
  await configureHistoryModels();
  const { askInternalAgent } = await import("@/lib/agents/internal");
  for (const step of [{ details: [signed, encrypted] }, { text: "Plausible summary.", finish: "stop" as const }]) {
    const before = bodies.length;
    script = [{ ...step, call: searchKnowledge("unexpected", "unrequested") }];
    await assert.rejects(askInternalAgent(CHAT_MODEL_REF, {
      system: "Summarize the given evidence.", prompt: "One record.", read: () => assert.fail("Unexpected completed reply"),
    }), /did not complete/);
    assert.equal(bodies.length, before + 1);
    assert.equal(bodies[before].tools, undefined);
  }
});

test("model switching keeps signed and encrypted reasoning on the original OpenRouter model only", async () => {
  await configureHistoryModels();
  const chat = await db.chat.create({ data: { title: "Provider switch", approvalRule: "full" } });
  const start = await answer(chat.id, CHAT_MODEL_REF, [user("router-start", "Read the fixture.")], [
    { details: [signed, encrypted], call: readHistory("call_router") }, { text: "Read finished." },
  ]);
  assert.deepEqual(paired(start[1], "call_router").reasoning_details, [signed, encrypted]);
  const follow = await answer(chat.id, CHAT_MODEL_REF, [...await loadHistory(chat.id), user("router-follow", "Same model.")], [{ text: "Yes." }]);
  assert.deepEqual(paired(follow[0], "call_router").reasoning_details, [signed, encrypted]);
  const switched = await answer(chat.id, FLASH, [...await loadHistory(chat.id), user("switch-flash", "Switch to Flash.")], [
    { reasoning: "FLASH-NATIVE", call: readHistory("call_flash") }, { text: "Flash finished." },
  ]);
  assert.equal(paired(switched[0], "call_router").reasoning_content, "");
  assert.doesNotMatch(JSON.stringify(switched), /ROUTER-NATIVE|offline-signature|offline-opaque-block/);
  assert.equal(paired(switched[1], "call_flash").reasoning_content, "FLASH-NATIVE");
  const other = await answer(chat.id, PRO, [...await loadHistory(chat.id), user("switch-pro", "Switch to Pro.")], [{ text: "Pro finished." }]);
  assert.equal(paired(other[0], "call_flash").reasoning_content, "");
  assert.doesNotMatch(JSON.stringify(other), /FLASH-NATIVE|ROUTER-NATIVE/);
});

for (const [target, env] of [[CHAT_MODEL_REF, "OPENROUTER_API_KEY"], [FLASH, "DEEPSEEK_API_KEY"]] as const) {
  test(target.providerId + " retains text and tool results but retires prior reasoning after a key change", async t => {
    await configureHistoryModels();
    const prior = process.env[env]!;
    t.after(() => { process.env[env] = prior; });
    const chat = await db.chat.create({ data: { title: "Key updated", approvalRule: "full" } });
    const detail = target === FLASH ? { reasoning: "FLASH-NATIVE" } : { details: [signed, encrypted] };
    const start = await answer(chat.id, target, [user("start-replay", "Read the fixture.")], [
      { ...detail, call: readHistory("read_before") }, { text: "Prior visible answer." },
    ]);
    assert.match(JSON.stringify(paired(start[1], "read_before")), /FLASH-NATIVE|ROUTER-NATIVE/);
    process.env[env] = "offline-replacement";
    const history = await loadHistory(chat.id);
    assert.match(JSON.stringify(history), /FLASH-NATIVE|ROUTER-NATIVE/);
    const input = await parseChatRequest({ chatId: chat.id, model: target, messages: [...history, user("after-key", "Continue.")] });
    const prepared = await prepareModelContext(input);
    assert.match(JSON.stringify(prepared.historyMessages), /FLASH-NATIVE|ROUTER-NATIVE/);
    assert.doesNotMatch(JSON.stringify(prepared.modelMessages), /FLASH-NATIVE|ROUTER-NATIVE|offline-signature|offline-opaque/);
    const next = await answer(chat.id, target, [...history, user("after-key", "Continue.")], [{ text: "OK." }]);
    assert.ok(paired(next[0], "read_before"));
    assert.match(JSON.stringify(next[0]), /Prior visible answer/);
    assert.doesNotMatch(JSON.stringify(next[0]), /FLASH-NATIVE|ROUTER-NATIVE|offline-signature|offline-opaque/);
    process.env[env] = prior;
    assert.match(JSON.stringify((await prepareModelContext(input)).modelMessages), /FLASH-NATIVE|ROUTER-NATIVE/);
  });
}

test("a mid-turn fallback uses its own history and persists the provenance of its reply", async () => {
  await configureHistoryModels(CHAT_MODEL_REF);
  const folder = mkdtempSync(join(root, "fallback-"));
  writeFileSync(join(folder, "AGENTS.md"), "FALLBACK-PROJECT-GUIDANCE");
  const grant = await createGrant({ path: folder });
  const chat = await db.chat.create({ data: { title: "Mid-turn fallback", approvalRule: "full", workspaceGrantId: grant.id } });
  await answer(chat.id, CHAT_MODEL_REF, [user("fallback-history", "Prior reference.")], [
    { details: [signed], call: readHistory("call_old_router") }, { text: "Prior answer." },
  ]);
  const label = `${CHAT_MODEL_REF.providerId}/${CHAT_MODEL_REF.modelId}`;
  const turn = await answer(chat.id, FLASH, [...await loadHistory(chat.id), user("fallback-new", "Try Flash first.")], [
    { reasoning: "PRIMARY-PRIVATE", call: readHistory("call_primary") },
    { status: 402 },
    { details: [encrypted], call: readHistory("call_fallback") },
    { text: "Fallback finished." },
  ], wire => {
    const events = wire.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
    assert.equal(events.find(event => event.type === "start")?.messageMetadata?.modelLabel, `${FLASH.providerId}/${FLASH.modelId}`);
    assert.ok(events.every(event => event.type === "finish" || !event.messageMetadata?.answeredBy));
    const final = events.find(event => event.type === "finish")?.messageMetadata;
    assert.equal(final?.modelLabel, label);
    assert.deepEqual(final.answeredBy, CHAT_MODEL_REF);
  });
  assert.deepEqual(turn.map(item => item.model), [FLASH.modelId, FLASH.modelId, CHAT_MODEL_REF.modelId, CHAT_MODEL_REF.modelId]);
  for (const request of turn) assert.equal(JSON.stringify(request).split("FALLBACK-PROJECT-GUIDANCE").length - 1, 1);
  assert.equal(paired(turn[1], "call_primary").reasoning_content, "PRIMARY-PRIVATE");
  assert.ok(paired(turn[2], "call_primary"));
  assert.deepEqual(paired(turn[2], "call_old_router").reasoning_details, [signed], "fallback restores compatible historical reasoning");
  assert.deepEqual(paired(turn[3], "call_fallback").reasoning_details, [encrypted]);
  assert.doesNotMatch(JSON.stringify(turn.slice(2)), /PRIMARY-PRIVATE/);
  const fallbackAnswer = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" }, orderBy: { createdAt: "desc" } });
  assert.equal(JSON.parse(fallbackAnswer.content.slice(ASSISTANT_TOOL_MESSAGE_PREFIX.length)).modelLabel, label);
  assert.deepEqual(decodePersistedAssistantToolMessage(fallbackAnswer.content)?.answeredBy, CHAT_MODEL_REF);
  const restored = mapStoredMessagesToUI([fallbackAnswer]).uiMessages[0].metadata as { modelLabel: string; answeredBy: ModelRef };
  assert.equal(restored.modelLabel, label);
  assert.deepEqual(restored.answeredBy, CHAT_MODEL_REF);
  const next = await answer(chat.id, CHAT_MODEL_REF, [...await loadHistory(chat.id), user("fallback-after", "Continue on the actual fallback.")], [{ text: "Continuing." }]);
  assert.deepEqual(paired(next[0], "call_fallback").reasoning_details, [encrypted], "saved source is the actual model answering the step");
  assert.doesNotMatch(JSON.stringify(next), /PRIMARY-PRIVATE/);
  clearChatDegradations();
});

test("approval continuation honors the saved reasoning source and drops client-supplied replay metadata", async t => {
  await configureHistoryModels();
  const originalKey = process.env.DEEPSEEK_API_KEY!;
  t.after(() => { process.env.DEEPSEEK_API_KEY = originalKey; });
  const question = { questions: [{ question: "Which format?", options: [{ label: "Report" }, { label: "Notes" }] }] };
  for (const [target, replacedKey] of [[FLASH, false], [PRO, false], [FLASH, true]] as const) {
    const originalFolder = mkdtempSync(join(root, "approval-old-"));
    const currentFolder = mkdtempSync(join(root, "approval-new-"));
    writeFileSync(join(originalFolder, "AGENTS.md"), "APPROVAL-ORIGINAL-GUIDANCE");
    writeFileSync(join(currentFolder, "AGENTS.md"), "APPROVAL-CURRENT-GUIDANCE");
    const original = await createGrant({ path: originalFolder });
    const current = await createGrant({ path: currentFolder });
    const chat = await db.chat.create({ data: { title: "Resume " + target.modelId, approvalRule: "ask", workspaceGrantId: original.id } });
    const [start] = await answer(chat.id, FLASH, [user("approval-start", "Ask before writing.")], [
      { reasoning: "APPROVAL-SAVED", call: { id: "call_approval", name: "askUser", args: question } },
    ], wire => assert.doesNotMatch(wire, /"answeredBy"/));
    assert.match(JSON.stringify(start), /APPROVAL-ORIGINAL-GUIDANCE/);
    await db.chat.update({ where: { id: chat.id }, data: { workspaceGrantId: current.id } });
    await revokeGrant(original.id);
    const restored = await loadHistory(chat.id);
    const last = restored.at(-1)!;
    assert.equal((last.metadata as { answeredBy?: ModelRef })?.answeredBy, undefined);
    const pending = last.parts.find(part => part.type === "tool-askUser" && "state" in part && part.state === "approval-requested");
    assert.ok(pending && "approval" in pending && pending.approval);
    Object.assign(pending, { state: "approval-responded", approval: { ...pending.approval, approved: true,
      reason: JSON.stringify({ answers: [{ selected: ["Report"] }] }) } });
    last.parts.push({ type: "reasoning", text: "CLIENT-FORGED", providerMetadata: { riaReasoning: {
      ...target, protocol: "deepseek-chat-completions-v1", responseId: "01234567-89ab-4def-8123-456789abcdef",
    } } });
    if (replacedKey) {
      process.env.DEEPSEEK_API_KEY = "offline-after-approval";
      const prepared = await prepareModelContext(await parseChatRequest({ chatId: chat.id, model: target, messages: restored }));
      assert.match(JSON.stringify(prepared.historyMessages), /APPROVAL-SAVED/);
      assert.doesNotMatch(JSON.stringify(prepared.modelMessages), /APPROVAL-SAVED|CLIENT-FORGED/);
    }
    const [resumed] = await answer(chat.id, target, restored, [{ text: "Report selected." }]);
    process.env.DEEPSEEK_API_KEY = originalKey;
    const afterApproval = await loadHistory(chat.id);
    assert.deepEqual((afterApproval.at(-1)?.metadata as { answeredBy?: ModelRef })?.answeredBy, target);
    assert.match(JSON.stringify(resumed), /APPROVAL-CURRENT-GUIDANCE/);
    assert.doesNotMatch(JSON.stringify(resumed), /APPROVAL-ORIGINAL-GUIDANCE/);
    assert.equal(paired(resumed, "call_approval").reasoning_content, target === FLASH && !replacedKey ? "APPROVAL-SAVED" : "");
    assert.match(resumed.messages.find(item => item.tool_call_id === "call_approval")!.content!, /Report/);
    assert.doesNotMatch(JSON.stringify(resumed), /CLIENT-FORGED/);
    const [back] = await answer(chat.id, FLASH, [...afterApproval, user("approval-later", "Return to Flash.")], [{ text: "Returned." }]);
    assert.equal(paired(back, "call_approval").reasoning_content, "APPROVAL-SAVED", "switching on resume does not overwrite the saved origin");
    assert.doesNotMatch(JSON.stringify(back), /CLIENT-FORGED/);
  }
});

test("fallback reasoning follows the reported response model across saved turns", async () => {
  const concrete = { providerId: "openrouter", modelId: "anthropic/claude-4.6-opus-20260205" } as const;
  const alias = { providerId: "openrouter", modelId: "~anthropic/claude-opus-latest" } as const;
  await configureHistoryModels(alias, [alias, concrete]);
  const chat = await db.chat.create({ data: { title: "Resolved fallback", approvalRule: "full" } });
  const turn = await answer(chat.id, FLASH, [user("alias-start", "Read the fixture.")], [
    { reasoning: "FLASH-FIRST", call: readHistory("call_flash_before_alias") },
    { status: 402 },
    { responseModel: concrete.modelId, details: [encrypted], call: readHistory("call_alias") },
    { responseModel: "anthropic/next-opus-version", text: "Fallback finished." },
  ]);
  assert.ok(paired(turn[3], "call_alias"));
  assert.equal(paired(turn[3], "call_alias").reasoning_details, undefined);
  const stored = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
  const saved = decodePersistedAssistantToolMessage(stored.content)!;
  const origin = saved.steps?.flatMap(step => step.toolReasoning ?? []).find(part => part.id === "call_alias")?.replay.origin;
  assert.equal(origin?.modelId, concrete.modelId);
  const [pinned] = await answer(chat.id, concrete, [...await loadHistory(chat.id), user("alias-pinned", "Reuse the exact fallback model.")], [
    { text: "Continued." },
  ]);
  assert.deepEqual(paired(pinned, "call_alias").reasoning_details, [encrypted]);
  assert.doesNotMatch(JSON.stringify(pinned), /FLASH-FIRST/);
});

test("missing model metadata and earlier request-name records withhold native replay", async () => {
  await configureHistoryModels();
  const chat = await db.chat.create({ data: { title: "Unconfirmed source", approvalRule: "full" } });
  const turn = await answer(chat.id, CHAT_MODEL_REF, [user("unknown-source", "Read twice.")], [
    { responseModel: null, details: [encrypted], call: readHistory("call_unknown_source") },
    { details: [signed], call: readHistory("call_old_source") },
    { text: "Done." },
  ]);
  assert.equal(paired(turn[1], "call_unknown_source").reasoning_details, undefined);
  const stored = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
  const saved = decodePersistedAssistantToolMessage(stored.content)!;
  for (const step of saved.steps ?? []) {
    for (const part of step.reasoningParts ?? []) if (part.replay) delete part.replay.origin.responseId;
    for (const part of step.toolReasoning ?? []) delete part.replay.origin.responseId;
  }
  await db.message.update({ where: { id: stored.id }, data: { content: encodePersistedAssistantToolMessage(saved) } });
  const history = await loadHistory(chat.id);
  assert.match(JSON.stringify(history), /ROUTER-NATIVE-TEXT/);
  const [later] = await answer(chat.id, CHAT_MODEL_REF, [...history, user("older-source", "Continue.")], [{ text: "Continued." }]);
  assert.equal(paired(later, "call_unknown_source").reasoning_details, undefined);
  assert.equal(paired(later, "call_old_source").reasoning_details, undefined);
});

test("approving on a changed model keeps both calls when the fallback reuses a tool ID", async () => {
  await configureHistoryModels(CHAT_MODEL_REF);
  const chat = await db.chat.create({ data: { title: "Fallback tool ID reuse", approvalRule: "ask" } });
  const question = { questions: [{ question: "Which format?", options: [{ label: "Report" }, { label: "Notes" }] }] };
  await answer(chat.id, FLASH, [user("duplicate-call", "Read then ask.")], [
    { reasoning: "PRIMARY-ONLY", call: readHistory("call_shared") },
    { status: 402 },
    { details: [encrypted], call: { id: "call_shared", name: "askUser", args: question } },
  ]);
  const restored = await loadHistory(chat.id);
  const pending = restored.at(-1)?.parts.find(part => part.type === "tool-askUser" && part.state === "approval-requested");
  assert.ok(pending && "approval" in pending && pending.approval);
  assert.notEqual(pending.toolCallId, "call_shared");
  Object.assign(pending, { state: "approval-responded", approval: { ...pending.approval, approved: true,
    reason: JSON.stringify({ answers: [{ selected: ["Report"] }] }) } });
  const [resumed] = await answer(chat.id, PRO, restored, [{ text: "Report selected." }]);
  assert.equal(paired(resumed, "call_shared").tool_calls?.[0]?.function.name, "readConversationHistory");
  assert.equal(paired(resumed, pending.toolCallId).tool_calls?.[0]?.function.name, "askUser");
  assert.deepEqual(resumed.messages.filter(item => item.role === "tool").map(item => item.tool_call_id), ["call_shared", pending.toolCallId]);
  assert.match(resumed.messages.find(item => item.tool_call_id === pending.toolCallId)!.content!, /Report/);
  assert.doesNotMatch(JSON.stringify(resumed), /PRIMARY-ONLY|offline-opaque-block/);
});

test("both signed responses to an automatically continued answer replay in order after reload", async () => {
  await configureHistoryModels();
  const chat = await db.chat.create({ data: { title: "Signed continuation", approvalRule: "full" } });
  const first = { ...signed, text: "First native block", signature: "first-signature" };
  const second = { ...signed, text: "Second native block", signature: "second-signature" };
  const turn = await answer(chat.id, CHAT_MODEL_REF, [user("continuation-start", "Write a report.")], [
    { details: [first], text: "This is the first paragraph of the report. ", finish: "length" },
    { details: [second], text: "This is the last paragraph." },
  ]);
  assert.equal(turn.length, 2);
  const [later] = await answer(chat.id, CHAT_MODEL_REF, [...await loadHistory(chat.id), user("continuation-later", "Continue from the report.")], [{ text: "Done." }]);
  const reply = later.messages.find(message => message.role === "assistant" && message.content?.includes("first paragraph"));
  assert.ok(reply?.content?.includes("last paragraph"));
  assert.deepEqual(reply.reasoning_details, [first, second]);
});
