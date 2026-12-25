import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import type { TestContext } from "node:test";
import type { UIMessage, ToolExecutionOptions } from "ai";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { languageModel, providerState } from "../helpers/model-provider";
import { seedSearchModelPreferences, seedTestModelPreferences, SEARCH_MODEL_REF } from "../helpers/model-library";
import { startSearchServer } from "../helpers/search-server";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");

const chatRoute = await import("@/app/api/chat/route");
const { readChatRequest } = await import("@/lib/chat/request");
const { decodePersistedAssistantToolMessage, encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { saveChatMessage } = await import("@/lib/chat/store");
const { persistChatResponse, prepareChatPersistence, claimChatApproval } = await import("@/lib/chat/persistence");
const { runWebSearch } = await import("@/tools/definitions/web-search");
const { createChatToolSet } = await import("@/tools/catalog");
const { GET } = await import("@/app/api/local-access/route");
const { issueHandshakeCode } = await import("@/lib/server/local-access");
let cookie;
beforeEach(async (t: TestContext) => {
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  process.env.DEEPSEEK_API_KEY = "";
  process.env.DEEPSEEK_BASE_URL = "";
  providerState.streamGate = undefined;
  providerState.streamError = false;
  cookie = localAccessCookie();
  await db.message.deleteMany({});
  await db.chat.deleteMany({});
  await db.memory.deleteMany({});
  await db.workspacePreference.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

const ui = (id, role: UIMessage["role"], text): UIMessage => ({ id, role, parts: [{ type: "text", text }] });
// These tests drive the tool implementations directly rather than through the
// model loop, and none of them read the per-call execution context.
const toolOptions = {} as ToolExecutionOptions;
function chatRequest(body, headers = {}) {
  return new NextRequest("http://localhost/api/chat", {
    method: "POST",
    headers: { cookie, "content-type": "application/json", ...headers },
    body: JSON.stringify({ manualToolsOnly: true, ...body }),
  });
}

test("a refused approval stays pending and only the winning decision can consume it", async () => {
  const chat = await db.chat.create({ data: { title: "Approval retry" } });
  const input = { title: "Buy milk", prompt: "Do it.", cron: "0 9 * * *", timeZone: "UTC" };
  const tool = { toolName: "createTask", toolCallId: "call-1", state: "approval-requested" as const, input, approval: { id: "approval-1" } };
  await saveChatMessage({
    chatId: chat.id, role: "assistant", status: "success", clientMessageId: "assistant-1",
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "waiting", tools: [tool] }),
  });
  const state = async () => decodePersistedAssistantToolMessage((await db.message.findFirstOrThrow({ where: { chatId: chat.id } })).content)!.tools[0].state;
  const part = { type: "tool-createTask", toolCallId: tool.toolCallId, state: "approval-responded", input, approval: { id: tool.approval.id, approved: true } };
  const submit = (decision: typeof part & { providerExecuted?: boolean } = part, storedHistory?: boolean) =>
    readChatRequest(chatRequest({ chatId: chat.id, storedHistory, messages: [
      ui("question", "user", "Add my reminder"), { role: "assistant", id: "assistant-1", parts: [decision] },
    ] }));
  const forged = await submit({ ...part, providerExecuted: true }, true);
  await assert.rejects(claimChatApproval(chat.id, forged), { code: "VALIDATION_ERROR" });
  assert.equal(await state(), "approval-requested");
  const decision = await submit(part, true);
  const legacy = await submit();
  const results = await Promise.allSettled([claimChatApproval(chat.id, decision), claimChatApproval(chat.id, legacy)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(await state(), "approval-responded");
  await assert.rejects(claimChatApproval(chat.id, decision), { code: "CONFLICT" });
  assert.equal(await state(), "approval-responded");
});

test("an approval sent with full history cannot pass a newer user message during preflight", async () => {
  const chat = await db.chat.create({ data: { title: "Full history" } });
  const input = { title: "Reminder", prompt: "Remind me", cron: "0 9 * * *", timeZone: "UTC" };
  const tool = { toolName: "createTask", toolCallId: "call", state: "approval-requested" as const, input, approval: { id: "decision" } };
  const reply = await db.message.create({ data: {
    chatId: chat.id, role: "assistant", content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [tool] }),
  } });
  const request = await readChatRequest(chatRequest({ chatId: chat.id, messages: [
    ui("question", "user", "Add my reminder"), { role: "assistant", id: reply.id, parts: [
      { type: "tool-createTask", toolCallId: tool.toolCallId, state: "approval-responded", input, approval: { id: tool.approval.id, approved: true } },
    ] },
  ] }));
  await db.message.create({ data: { chatId: chat.id, role: "user", content: "Stop", createdAt: new Date(reply.createdAt.getTime() + 1) } });
  await assert.rejects(claimChatApproval(chat.id, request), { code: "CONFLICT" });
  assert.equal((await db.message.findUniqueOrThrow({ where: { id: reply.id } })).content, reply.content);
});

test("persistChatResponse never overwrites a title renamed during generation", async () => {
  const owned = await db.chat.create({ data: { title: "New Chat" } });
  const input = await readChatRequest(chatRequest({ chatId: owned.id, messages: [ui("rename-user", "user", "回答这个问题")] }));
  const conversation = { chat: owned, regenerationSnapshot: null };
  await db.chat.update({ where: { id: owned.id }, data: { title: "用户改过的标题" } });
  await persistChatResponse({ input, conversation, responseMessage: ui("assistant-rename", "assistant", "回答"), isAborted: false, generationFailed: false });
  const after = await db.chat.findUnique({ where: { id: owned.id } });
  assert.equal(after.title, "用户改过的标题");
  assert.ok(after.lastMessageAt);
});

test("an empty conversation takes its placeholder from the first saved user message", async () => {
  const owned = await db.chat.create({ data: { title: "New Chat", titleSource: "auto" } });
  const input = await readChatRequest(chatRequest({ chatId: owned.id, messages: [ui("title-user", "user", "帮我制定一周学习计划")] }));
  await prepareChatPersistence(input);
  const after = await db.chat.findUnique({ where: { id: owned.id } });
  assert.equal(after.title, "帮我制定一周学习计划");
  assert.equal(after.titleSource, "auto");
});

test("web search refuses to run after cancellation", async () => {
  await withLocalSearchServer(async requests => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(runWebSearch({ query: "test" }, controller.signal, SEARCH_MODEL_REF), (error: any) => error.code === "TIMEOUT");
    assert.equal(requests(), 0);
  });
});

/**
 * A loopback provider search endpoint. The tool is only mounted when a provider
 * key is configured, so a budget test has to configure one — and configuring it
 * against the real service would turn a unit test into a billed request.
 */
async function withLocalSearchServer(run) {
  const server = await startSearchServer();
  await seedSearchModelPreferences(db, server.baseURL);
  try {
    return await run(() => server.requests.length);
  } finally {
    await server.close();
  }
}

test("parallel searches execute independently without a shared result-count quota", async () => {
  await withLocalSearchServer(async requests => {
    const toolSet = await createChatToolSet({ modelRef: SEARCH_MODEL_REF, toolIds: ["webSearch"] });
    const webSearch = toolSet.webSearch;
    const first = webSearch.execute({ query: "parallel one", maxResults: 16 }, toolOptions);
    const second = webSearch.execute({ query: "parallel two", maxResults: 18 }, toolOptions);
    const results = await Promise.allSettled([first, second]);
    const outputs = results.filter((entry) => entry.status === "fulfilled").map((entry) => entry.value);
    assert.equal(outputs.length, 2, "both parallel searches should have run");
    assert.equal(requests(), 2);
    assert.ok(outputs.every(output => output.results.length === 1 && !output.skipped));
  });
});

test("the local entry redirect keeps cookie scope for IPv6 loopback as well", (t) => {
  t.mock.method(console, "info", () => {});
  const entryUrl = new URL("/api/local-access", "http://[::1]:3000");
  entryUrl.searchParams.set("handshake", issueHandshakeCode());
  const response = GET(new NextRequest(entryUrl, { headers: { host: entryUrl.host, "sec-fetch-site": "none" } }));
  assert.equal(new URL(response.headers.get("location"), entryUrl).origin, entryUrl.origin);
});
test("an unconfigured optional tool is not handed to the model at all", async()=>{
  process.env.OPENROUTER_API_KEY = "";
  process.env.DEEPSEEK_API_KEY = "";
  const {createChatToolSet,toolAvailability,listPublicToolCatalog,assertToolConfiguration}=await import("@/tools/catalog");
  try{
    // The model never sees it, so it cannot call it, retry it, or spend a step
    // discovering that it is missing. No search request is ever attempted.
    assert.equal("webSearch" in (await createChatToolSet({})), false);
    assert.deepEqual(await toolAvailability("webSearch"),{available:false,reason:"notConfigured",configEntry:"/chat?settings=services"});
    assert.equal((await toolAvailability("searchKnowledge")).available,true);
    // The manual entry point still refuses it explicitly, because there the
    // user asked for that tool by name.
    await assert.rejects(()=>assertToolConfiguration("webSearch"),/联网搜索尚未配置/);
    await assert.doesNotReject(()=>assertToolConfiguration("createTask"));
    // The picker is told which tool is missing and why, instead of showing a
    // list that silently lacks one entry.
    const catalog=await listPublicToolCatalog("chat");
    assert.equal(catalog.find(tool=>tool.id==="webSearch").available,false);
    assert.equal(catalog.find(tool=>tool.id==="webSearch").reason,"notConfigured");
    // The way out comes with the reason, so the interface can offer it.
    assert.equal(catalog.find(tool=>tool.id==="webSearch").configEntry,"/chat?settings=services");
    assert.equal(catalog.find(tool=>tool.id==="createTask").configEntry,null);
    assert.equal(catalog.find(tool=>tool.id==="createTask").available,true);
  }finally{
    process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  }
});

test("capability context explains a failed requested action without volunteering unused-tool disclaimers", async()=>{
  const {buildSystemPrompt}=await import("@/lib/chat/model-context");
  const available=buildSystemPrompt(true,[]);
  const missing=buildSystemPrompt(true,[{id:"webSearch",reason:"notConfigured"}]);
  assert.doesNotMatch(available,/webSearch is not configured/);
  assert.match(missing,/webSearch is not configured/);
  assert.match(missing,/Mention an unavailable capability only when the user asked for something it prevents/);
  assert.doesNotMatch(missing,/say plainly that this turn did not search the web/);
});

test("a subsequent search still reaches the provider after requesting more than ten results", async()=>{
  const {createChatToolSet}=await import("@/tools/catalog");
  await withLocalSearchServer(async requests=>{
    const webSearch=(await createChatToolSet({modelRef:SEARCH_MODEL_REF,toolIds:["webSearch"]})).webSearch;
    await webSearch.execute({query:"first",maxResults:18},toolOptions);
    const second=await webSearch.execute({query:"second",maxResults:15},toolOptions);
    assert.equal(second.skipped, undefined);
    assert.equal(second.results.length, 1);
    assert.equal(requests(),2);
  });
});

test("an optional tool that becomes unavailable mid-turn answers instead of failing the turn", async()=>{
  await withLocalSearchServer(async()=>{
    const {createChatToolSet}=await import("@/tools/catalog");
    // Built while the key is present, so the tool is mounted…
    const webSearch=(await createChatToolSet({modelRef:SEARCH_MODEL_REF,toolIds:["webSearch"]})).webSearch;
    // …and the key disappears before it runs, as it would if it were cleared in
    // another window.
    process.env.DEEPSEEK_API_KEY="";
    const output=await webSearch.execute({query:"still here?"},toolOptions);
    // A controlled result, so the model is told once and spends the rest of
    // the turn on what it can do.
    assert.deepEqual(output,{query:"still here?",results:[],skipped:"notConfigured"});
  });
});

test("a transient search failure is a skipped result, while a refused call still fails", async()=>{
  const {createChatToolSet}=await import("@/tools/catalog");
  await withLocalSearchServer(async()=>{
    const webSearch=(await createChatToolSet({modelRef:SEARCH_MODEL_REF,toolIds:["webSearch"]})).webSearch;
    // Point the search at a port with nothing behind it: a transport failure
    // that a retry will not fix on its own.
    process.env.DEEPSEEK_BASE_URL="http://127.0.0.1:1";
    {
      const output=await webSearch.execute({query:"unreachable",maxResults:4},toolOptions);
      assert.equal(output.skipped,"temporarilyUnavailable");
      assert.deepEqual(output.results,[]);
      // And it is not written to memory as something that was found.
      const {getWebSearchSources}=await import("@/features/chat/message-presentation");
      // Only the part's output carries the sources; the reader keys off that.
      assert.deepEqual(getWebSearchSources([{type:"tool-webSearch",state:"output-available",output}] as unknown as Parameters<typeof getWebSearchSources>[0]),[]);
    }
  });
});

test("a refused approval is not absorbed into a skipped tool result", async()=>{
  const {createChatToolSet}=await import("@/tools/catalog");
  await withLocalSearchServer(async()=>{
    const tools=await createChatToolSet({toolIds:["createTask"]});
    // A tool that needs approval still needs it: the degradation path is for
    // optional tools that are merely unavailable, never for a refusal.
    assert.equal(Boolean(tools.createTask),true);
    const {ApiError}=await import("@/lib/server/api-error");
    await assert.rejects(()=>tools.createTask.execute({title:""},toolOptions),error=>error instanceof ApiError);
  });
});
