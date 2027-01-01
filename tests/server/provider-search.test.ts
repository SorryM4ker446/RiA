import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { generateText } from "ai";
import { createTestDatabase } from "../helpers/database";
import { seedTestModelPreferences, CHAT_MODEL_REF, SEARCH_MODEL_REF } from "../helpers/model-library";
import { modelRefKey } from "@/lib/models/preferences-schema";
import { settingsHref } from "@/lib/settings/sections";
import { executeProviderSearch, resolveSearchRoute, searchConfigured, SearchResponseError } from "@/tools/definitions/provider-search";
import { providerAccessFailure } from "@/lib/models/providers/access-failure";


const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { getChatModel } = await import("@/lib/ai/client");
const { buildSystemPrompt } = await import("@/lib/chat/model-context");
const { createChatToolSet, listPublicToolCatalog, toolAvailability, getToolDescriptor, executeRegisteredTool } = await import("@/tools/catalog");
const { assistantConfigSchema } = await import("@/lib/assistants/schema");
const deepseek = { providerId: "deepseek" as const, modelId: "deepseek-v4-pro" };
const input = { query: "current release", maxResults: 2 };
const row = { title: "Release", url: "https://example.com/release", summary: "Verified excerpt", rerank_score: 2.4 };
beforeEach(async () => {
  process.env.OPENROUTER_API_KEY = "offline-provider-key";
  process.env.DEEPSEEK_API_KEY = "offline-provider-key";
  process.env.DEEPSEEK_BASE_URL = "";
  await seedTestModelPreferences(db);
  await db.modelRequest.deleteMany({});
});
after(async () => { await db.$disconnect(); cleanup(); });

function fixture(payload: unknown, inspect?: (url: string, body: any) => void): typeof fetch {
  return async (url, init) => {
    inspect?.(String(url), JSON.parse(String(init?.body)));
    return Response.json(payload);
  };
}

test("search routes only through the selected chat model's provider", async () => {
  assert.equal(resolveSearchRoute(deepseek), "deepseek-native");
  assert.equal(resolveSearchRoute({ ...deepseek, modelId: "deepseek-flash" }), "deepseek-search");
  assert.equal(resolveSearchRoute(CHAT_MODEL_REF), "openrouter");
  assert.equal((await toolAvailability("webSearch", CHAT_MODEL_REF)).available, true);
  assert.ok((await createChatToolSet({ modelRef: CHAT_MODEL_REF, toolIds: ["webSearch"] })).webSearch);
  assert.equal((await createChatToolSet({ modelRef: CHAT_MODEL_REF, toolIds: [] })).webSearch, undefined);
  process.env.OPENROUTER_API_KEY = "";
  assert.equal(resolveSearchRoute(CHAT_MODEL_REF), null);
  assert.equal(searchConfigured(CHAT_MODEL_REF), false);
  assert.equal((await toolAvailability("webSearch", CHAT_MODEL_REF)).available, false);
  assert.equal(searchConfigured(deepseek), true);
});

test("search requires a callable library selection even when the provider has a key", async () => {
  assert.equal((await toolAvailability("webSearch")).available, true);
  assert.equal((await toolAvailability("webSearch", deepseek)).available, false);
  assert.equal((await createChatToolSet({ modelRef: deepseek, toolIds: ["webSearch"] })).webSearch, undefined);
  assert.equal((await toolAvailability("webSearch", CHAT_MODEL_REF)).available, true);
});

for (const denied of ["model", "key"] as const) {
  test(`a rejected ${denied} withdraws search from both the catalog and tool offers until credentials change`, async t => {
    const { runWebSearch } = await import("@/tools/definitions/web-search");
    const { getModelPreferences } = await import("@/lib/models/preferences");
    process.env.OPENROUTER_API_KEY = "offline-denied-" + denied;
    const selected = CHAT_MODEL_REF;
    const offer = () => createChatToolSet({ modelRef: selected, toolIds: ["webSearch"] });
    const before = await offer();
    assert.ok(before.webSearch);
    const calls = t.mock.method(globalThis, "fetch", async () => Response.json({
      error: { code: denied === "key" ? "invalid_api_key" : "model_not_found" },
    }, { status: denied === "key" ? 401 : 404 }));
    await assert.rejects(runWebSearch(input, undefined, selected));
    const saved = (await getModelPreferences()).library.find(item => modelRefKey(item) === modelRefKey(selected));
    assert.equal(saved?.accessDenied?.chat, denied);
    assert.equal(resolveSearchRoute(saved), null);
    const entry = (await listPublicToolCatalog("chat", selected)).find(tool => tool.id === "webSearch");
    assert.equal(entry?.available, false);
    assert.equal(entry?.configEntry, settingsHref(denied === "key" ? "services" : "models"));
    assert.equal((await offer()).webSearch, undefined);
    assert.deepEqual(await before.webSearch.execute!({ query: input.query }, {} as never),
      { query: input.query, results: [], skipped: "notConfigured" });
    assert.equal(calls.mock.callCount(), 1);
    assert.equal(await db.modelRequest.count(), 1);
    process.env.OPENROUTER_API_KEY = "offline-new-credential";
    assert.ok((await offer()).webSearch);
  });
}

test("a search transport cannot submit a query for a different provider or model route", async () => {
  let submissions = 0;
  const submit = async () => { submissions++; return Response.json({ results: [] }); };
  await assert.rejects(executeProviderSearch("deepseek-search", input, CHAT_MODEL_REF, undefined, submit), { code: "CONFIGURATION_ERROR" });
  await assert.rejects(executeProviderSearch("openrouter", input, deepseek, undefined, submit), { code: "CONFIGURATION_ERROR" });
  await assert.rejects(executeProviderSearch("deepseek-search", input, deepseek, undefined, submit), { code: "CONFIGURATION_ERROR" });
  await assert.rejects(executeProviderSearch("deepseek-native", input, SEARCH_MODEL_REF, undefined, submit), { code: "CONFIGURATION_ERROR" });
  await assert.rejects(executeProviderSearch("unregistered" as never, input, CHAT_MODEL_REF, undefined, submit), { code: "CONFIGURATION_ERROR" });
  assert.equal(submissions, 0);
});

test("search counts are positive model choices without the former ten-result schema or catalog quota", () => {
  const descriptor = getToolDescriptor("webSearch")!;
  assert.equal(descriptor.resultBudget, undefined);
  for (const maxResults of [1, 17, 50, 100]) assert.equal(descriptor.inputSchema.safeParse({ query: "research", maxResults }).success, true);
  for (const maxResults of [0, -1, 1.5, Infinity, NaN]) assert.equal(descriptor.inputSchema.safeParse({ query: "research", maxResults }).success, false);
});

for (const ref of [CHAT_MODEL_REF, SEARCH_MODEL_REF, deepseek]) {
  test(`the chat model supplies a required count and goes straight to ${ref.modelId}`, async t => {
    const prefs = await seedTestModelPreferences(db);
    if (ref.providerId === "deepseek") {
      prefs.library = [...prefs.library, { ...prefs.library[0], ...ref, modes: ["chat"] }];
      await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
    }
    const route = resolveSearchRoute(ref);
    const selection = { query: "Compare releases", maxResults: 17 };
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const body = JSON.parse(String(init?.body));
      const declaration = body.tools?.find(tool => tool.function?.name === "webSearch");
      if (declaration) {
        calls.push("chat");
        const schema = declaration.function.parameters;
        assert.ok(schema.required.includes("maxResults"));
        assert.equal(schema.properties.maxResults.type, "integer");
        assert.equal(schema.properties.maxResults.minimum, 1);
        return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [
          { id: "lookup", type: "function", function: { name: "webSearch", arguments: JSON.stringify(selection) } },
        ] }, finish_reason: "tool_calls" }] });
      }
      calls.push("search");
      if (route === "deepseek-search") {
        assert.match(String(url), /\/tools\/search$/);
        assert.equal(body.count, selection.maxResults);
        return Response.json({ results: [row] });
      }
      if (route === "deepseek-native") {
        assert.match(body.input, /17 relevant sources/);
        return Response.json({ output: [{ type: "web_search_call", status: "completed", action: { sources: [row] } }] });
      }
      assert.equal(body.tools[0].parameters.max_results, selection.maxResults);
      return Response.json({ choices: [{ message: { annotations: [{ type: "url_citation", url_citation: row }] } }] });
    });
    const tools = await createChatToolSet({ modelRef: ref, toolIds: ["webSearch"] });
    const result = await generateText({ model: getChatModel(ref), tools, prompt: "Check the releases", maxRetries: 0 });
    assert.deepEqual(calls, ["chat", "search"]);
    assert.deepEqual(result.toolResults.map(call => call.input), [selection]);
    assert.equal((result.toolResults[0].output as { results: { url: string }[] }).results[0].url, row.url);
    assert.equal(await db.modelRequest.count({ where: { status: "success" } }), 2);
  });
}

test("a missing count is invalid for a new model call but survives in a saved receipt", async () => {
  const { toolPart } = await import("@/lib/server/request-schemas");
  const { asSchema } = await import("ai");
  const tools = await createChatToolSet({ modelRef: CHAT_MODEL_REF, toolIds: ["webSearch"] });
  const schema = asSchema(tools.webSearch.inputSchema);
  const legacy = { query: "local history" };
  for (const value of [legacy, { ...legacy, maxResults: 0 }, { ...legacy, maxResults: 1.5 }]) {
    assert.equal((await schema.validate!(value)).success, false);
  }
  const output = { query: legacy.query, results: [], skipped: "notConfigured" };
  assert.ok(toolPart.safeParse({ type: "tool-webSearch", toolCallId: "legacy", state: "output-available", input: legacy, output }).success);
  process.env.OPENROUTER_API_KEY = "";
  assert.deepEqual(await tools.webSearch.execute!(legacy, {} as never), output);
  assert.equal(await db.modelRequest.count(), 0);
});

async function configureSearchWithSeparatePlanner() {
  const prefs = await seedTestModelPreferences(db);
  prefs.library = [...prefs.library, { ...prefs.library[0], ...SEARCH_MODEL_REF, modes: ["chat"] }];
  prefs.auxiliary = CHAT_MODEL_REF;
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
}

test("an oversized independent search is rejected before legacy planning or provider submission", async t => {
  await configureSearchWithSeparatePlanner();
  const transport = t.mock.method(globalThis, "fetch", fixture({}));
  const query = "🧪".repeat(129);
  for (const trigger of ["auto", "manual"] as const) {
    for (const selection of [{ query }, { query, maxResults: 8 }]) {
      await assert.rejects(executeRegisteredTool(getToolDescriptor("webSearch")!, selection, { trigger, modelRef: SEARCH_MODEL_REF }), /128 characters/);
    }
  }
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(await db.modelRequest.count(), 0);
});

test("a truncated auxiliary count plan falls back to the selected model before a single search", async t => {
  await configureSearchWithSeparatePlanner();
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith("/v1/tools/search")) {
      calls.push("search");
      assert.equal(body.count, 7);
      return Response.json({ results: [row] });
    }
    calls.push(body.model);
    const truncated = body.model === CHAT_MODEL_REF.modelId;
    return Response.json({
      choices: [{ index: 0, message: { role: "assistant", content: truncated ? '{"maxResults":' : '{"maxResults":7}' },
        finish_reason: truncated ? "length" : "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
    });
  });
  const result = await executeRegisteredTool(getToolDescriptor("webSearch")!, { query: "Compare releases" }, { trigger: "manual", modelRef: SEARCH_MODEL_REF });
  assert.deepEqual(calls, [CHAT_MODEL_REF.modelId, SEARCH_MODEL_REF.modelId, "search"]);
  assert.equal(result.output.results[0].url, row.url);
  assert.equal(await db.modelRequest.count({ where: { source: "tool" } }), 3);
});

test("a search without a count asks the selected model for one and returns every result", async t => {
  let plans = 0;
  let searches = 0;
  const sources = Array.from({ length: 14 }, (_, i) => ({ ...row, title: `Source ${i + 1}`, url: `https://example.com/source-${i + 1}` }));
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, CHAT_MODEL_REF.modelId);
    if (body.tools?.some(tool => tool.type === "openrouter:web_search")) {
      searches++;
      assert.equal(body.tools[0].parameters.max_results, 14);
      return Response.json({ choices: [{ message: { content: "Evidence", annotations: sources.map(source => ({ type: "url_citation", url_citation: source })) } }] });
    }
    plans++;
    assert.match(JSON.stringify(body.messages), /Choose the number of web search results/);
    return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: '{"maxResults":14}' }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  });
  const result = await executeRegisteredTool(getToolDescriptor("webSearch")!, { query: "Compare the current release options" }, { trigger: "manual", modelRef: CHAT_MODEL_REF });
  assert.equal(result.input.maxResults, 14);
  assert.equal(result.output.results.length, 14);
  assert.deepEqual([plans, searches], [1, 1]);
});

test("a failed count plan never starts a search or substitutes a fixed default", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls++;
    assert.equal(JSON.parse(String(init?.body)).tools, undefined);
    return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: '{"maxResults":0}' }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  });
  await assert.rejects(executeRegisteredTool(getToolDescriptor("webSearch")!, { query: "Research" }, { trigger: "manual", modelRef: CHAT_MODEL_REF }));
  assert.equal(calls, 1);
});

test("count planning cancellation reaches the model transport and cannot start a search", async t => {
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls++;
    controller.abort();
    init!.signal!.throwIfAborted();
    throw new Error("unreachable");
  });
  await assert.rejects(executeRegisteredTool(getToolDescriptor("webSearch")!, { query: "Research" }, { trigger: "manual", modelRef: CHAT_MODEL_REF, signal: controller.signal }));
  assert.equal(calls, 1);
});

test("provider transports preserve model counts above ten and apply only their documented ceilings", async () => {
  for (const [requested, expected] of [[37, 37], [80, 50]]) {
    const output = await executeProviderSearch("deepseek-search", { query: "Compare", maxResults: requested }, SEARCH_MODEL_REF, undefined, fixture({ results: Array.from({ length: 60 }, (_, i) => ({ ...row, url: `https://example.com/${i}` })) }, (_url, body) => assert.equal(body.count, expected)));
    assert.equal(output.output.results.length, expected);
  }
  for (const [requested, expected] of [[18, 18], [80, 25]]) await executeProviderSearch("openrouter", { query: "Compare", maxResults: requested }, CHAT_MODEL_REF, undefined, fixture({ choices: [{ message: { content: "" } }] }, (_url, body) => assert.equal(body.tools[0].parameters.max_results, expected)));
  await executeProviderSearch("deepseek-native", { query: "Compare", maxResults: 35 }, deepseek, undefined, fixture({ output: [] }, (_url, body) => assert.match(body.input, /35 relevant sources/)));
});

test("DeepSeek Flash uses the independent official Search API with bounded evidence and Unicode query validation", async () => {
  const output = await executeProviderSearch("deepseek-search", input, { ...deepseek, modelId: "deepseek-flash" }, undefined, fixture({ results: [row, row, { ...row, url: "javascript:alert(1)" }] }, (url, body) => {
    assert.equal(url, "https://api.deepseek.com/v1/tools/search");
    assert.deepEqual(body, { query: input.query, count: 2, need_content: false });
  }));
  assert.equal(output.output.results.length, 1);
  assert.equal(output.output.results[0].snippet, "Verified excerpt");
  assert.equal(output.output.results[0].score, 2.4);
  assert.equal(output.output.usage?.costUsd, null);
  await assert.rejects(executeProviderSearch("deepseek-search", { query: "x".repeat(129) }, SEARCH_MODEL_REF, undefined, fixture({ results: [] })), /128 characters/);
  await executeProviderSearch("deepseek-search", { query: "🧪".repeat(128) }, SEARCH_MODEL_REF, undefined, fixture({ results: [] }));
});

test("DeepSeek Pro uses native Responses web_search and preserves actual citations and token usage", async () => {
  const result = await executeProviderSearch("deepseek-native", input, deepseek, undefined, fixture({ status: "completed", output: [
    { type: "web_search_call", status: "completed", action: { sources: [row] } },
    { type: "message", content: [{ type: "output_text", text: "Summary", annotations: [{ type: "url_citation", url: row.url, title: row.title }] }] },
  ], usage: { input_tokens: 50, output_tokens: 20 } }, (url, body) => {
    assert.equal(url, "https://api.deepseek.com/responses");
    assert.deepEqual(body.tools, [{ type: "web_search" }]);
    assert.equal(body.model, "deepseek-v4-pro");
  }));
  assert.equal(result.output.results.length, 1);
  assert.equal(result.output.evidenceSummary, "Summary");
  assert.deepEqual(result.usage, { inputTokens: 50, outputTokens: 20 });
});

test("DeepSeek search counts successful queries, preserves cached tokens and separates retrieval from citations", async () => {
  const search = { type: "web_search_call", id: "s1", status: "completed", action: { type: "search", sources: [row] } };
  const text = { type: "message", content: [{ type: "output_text", text: "No citation", annotations: [] }] };
  const usage = { input_tokens: 50, output_tokens: 20, input_tokens_details: { cached_tokens: 10 }, server_tool_use: { tool_search: 2, tool_fetch: 3 } };
  const result = await executeProviderSearch("deepseek-native", input, deepseek, undefined, fixture({ output: [search, text], usage }));
  assert.equal(result.output.usage?.searchRequests, 2);
  assert.equal(result.usage.inputTokenDetails?.cacheReadTokens, 10);
  assert.equal(result.output.results[0].url, row.url);
  assert.equal(result.output.evidenceSummary, undefined);
  const zero = await executeProviderSearch("deepseek-native", input, deepseek, undefined, fixture({
    output: [search, text], usage: { ...usage, server_tool_use: { tool_search: 0 } },
  }));
  assert.equal(zero.output.skipped, "temporarilyUnavailable");
  assert.deepEqual(zero.output.results, []);
  for (const output of [[{ ...search, status: "failed" }, text], [search, search, text], [search, { ...text, status: "in_progress" }],
    [{ ...search, error: { code: "service_unavailable" } }, text], [search, { ...text, role: "user" }]]) {
    await assert.rejects(executeProviderSearch("deepseek-native", input, deepseek, undefined, fixture({ output, usage })),
      { code: "UPSTREAM_FAILED", receipt: { usage: result.usage } });
  }
});

test("failed search responses keep usage and distinguish a rejected model from a rejected key", async () => {
  process.env.ANTHROPIC_API_KEY = process.env.OPENAI_API_KEY = "offline";
  const refs = [CHAT_MODEL_REF, SEARCH_MODEL_REF, deepseek, { providerId: "openai", modelId: "gpt-5.4" },
    { providerId: "anthropic", modelId: "claude-sonnet-4-6" }] as const;
  for (const ref of refs) {
    const route = resolveSearchRoute(ref)!;
    const usage = { input_tokens: 17, output_tokens: 9, cost: 0.025 };
    for (const [status, code, rejected] of [[200, "invalid_api_key", "key"], [401, "", "key"],
      [403, "model_access_denied", "model"], [404, "model_not_found", "model"], [429, "rate_limit", undefined]] as const) {
      let submissions = 0;
      await assert.rejects(executeProviderSearch(route, input, ref, undefined, async () => {
        submissions++;
        return Response.json({ usage, error: { code, message: "private diagnostic" } }, { status });
      }), error => {
        assert.ok(error instanceof SearchResponseError);
        assert.equal(providerAccessFailure(error), route === "deepseek-search" && rejected === "model" ? undefined : rejected);
        assert.deepEqual(error.receipt.usage, { inputTokens: 17, outputTokens: 9 });
        assert.deepEqual(error.receipt.metadata, { [ref.providerId]: { cost: 0.025 } });
        assert.doesNotMatch(error.message, /private diagnostic/);
        return true;
      });
      assert.equal(submissions, 1);
    }
  }
});

test("only model-backed searches can deny the selected chat model", async t => {
  const { runWebSearch } = await import("@/tools/definitions/web-search");
  const { getModelPreferences } = await import("@/lib/models/preferences");
  process.env.OPENROUTER_API_KEY = process.env.DEEPSEEK_API_KEY = "offline-search-refusals";
  const prefs = await seedTestModelPreferences(db);
  prefs.library = [...prefs.library, { ...prefs.library[0], ...SEARCH_MODEL_REF, modes: ["chat"] }];
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
  const calls = t.mock.method(globalThis, "fetch", async () => Response.json({
    error: { code: "model_not_found" }, usage: { prompt_tokens: 7, cost: 0.01 },
  }, { status: 404 }));
  for (const ref of [CHAT_MODEL_REF, SEARCH_MODEL_REF]) {
    await assert.rejects(runWebSearch(input, undefined, ref));
    const model = (await getModelPreferences()).library.find(item => modelRefKey(item) === modelRefKey(ref));
    assert.equal(model?.accessDenied?.chat, ref === CHAT_MODEL_REF ? "model" : undefined);
  }
  await assert.rejects(runWebSearch(input, undefined, CHAT_MODEL_REF));
  assert.equal(calls.mock.callCount(), 2);
  assert.equal(await db.modelRequest.count({ where: { status: "error", inputTokens: 7, costUsd: 0.01 } }), 2);
});

test("ambiguous and incomplete search responses cannot support citations or empty results", async () => {
  const message = { content: "Claim", annotations: [{ type: "url_citation", url_citation: row }] };
  const choices = [{ message, finish_reason: "stop" }];
  for (const payload of [
    { choices, status: "in_progress" }, { choices: [...choices, ...choices] },
    { choices: [{ message, index: 1 }] }, { choices: [{ message, status: "in_progress" }] },
    { choices: [{ message, finish_reason: null }] },
    { choices: [{ message: { ...message, role: "user" } }] },
    { choices: [{ message: { ...message, error: { code: "failed" } } }] },
  ]) await assert.rejects(executeProviderSearch("openrouter", input, CHAT_MODEL_REF, undefined, fixture(payload)), { code: "UPSTREAM_FAILED" });
  for (const payload of [{ results: [null, {}] }, { results: [row], status: "cancelled" }]) {
    await assert.rejects(executeProviderSearch("deepseek-search", input, SEARCH_MODEL_REF, undefined, fixture(payload)), { code: "UPSTREAM_FAILED" });
  }
  const content = '{"error":{"code":"invalid_api_key"}}';
  await assert.rejects(executeProviderSearch("openrouter", input, CHAT_MODEL_REF, undefined,
    fixture({ choices: [{ message, error: { code: "model_access_denied" } }], usage: { cost: 0.003 } })),
  error => error instanceof SearchResponseError && providerAccessFailure(error) === "model"
    && error.receipt.metadata?.openrouter?.cost === 0.003);
  const { output } = await executeProviderSearch("openrouter", input, CHAT_MODEL_REF, undefined,
    fixture({ choices: [{ message: { ...message, content } }] }));
  assert.equal(output.evidenceSummary, content);
});

test("OpenRouter citations cannot override an explicit zero search count or an unfinished choice", async t => {
  const message = { content: "Unsupported claim", annotations: [{ type: "url_citation", url_citation: row }] };
  const usage = { prompt_tokens: 44, completion_tokens: 2, server_tool_use: { web_search_requests: 0 }, cost: 0.003 };
  const payload = { choices: [{ message, finish_reason: "stop" }], usage };
  const { output } = await executeProviderSearch("openrouter", input, CHAT_MODEL_REF, undefined, fixture(payload));
  assert.equal(output.skipped, "temporarilyUnavailable");
  assert.deepEqual(output.results, []);
  assert.equal(output.evidenceSummary, undefined);
  assert.deepEqual(output.usage, { searchRequests: 0, costUsd: 0.003 });
  const { runWebSearch } = await import("@/tools/definitions/web-search");
  const calls = t.mock.method(globalThis, "fetch", fixture({ ...payload, choices: [{ message, finish_reason: "length" }] }));
  await assert.rejects(runWebSearch(input, undefined, CHAT_MODEL_REF), { code: "UPSTREAM_FAILED" });
  assert.equal(calls.mock.callCount(), 1);
  const receipt = await db.modelRequest.findFirstOrThrow();
  assert.equal(receipt.status, "error");
  assert.equal(receipt.costUsd, 0.003);
});

test("OpenRouter gateway search is bounded, returns source excerpts and records provider cost through the real tool wrapper", async t => {
  t.mock.method(globalThis, "fetch", fixture({ id: "gateway-search", choices: [{ message: { content: "Grounded answer", annotations: [{ type: "url_citation", url_citation: { ...row, content: "Gateway excerpt" } }] } }], usage: { prompt_tokens: 40, completion_tokens: 10, cost: 0.004, server_tool_use: { web_search_requests: 1 } } }, (url, body) => {
    assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(body.tools[0].type, "openrouter:web_search");
    assert.equal(body.tools[0].parameters.max_uses, 1);
    assert.equal(body.max_tool_calls, 1);
    assert.equal(body.tools[0].parameters.max_total_results, 2);
  }));
  const tools = await createChatToolSet({ modelRef: CHAT_MODEL_REF, toolIds: ["webSearch"] });
  const output = await tools.webSearch.execute!(input, {} as never) as any;
  assert.equal(output.provider, "openrouter");
  assert.equal(output.results[0].url, row.url);
  const request = await db.modelRequest.findFirstOrThrow();
  assert.equal(request.status, "success");
  assert.equal(request.costUsd, 0.004);
  assert.equal(request.inputTokens, 40);
  assert.equal(await db.modelRequest.count({ where: { status: "pending" } }), 0);
});

for (const [label, ref, quote, expected] of [
  ["OpenRouter without a quote", CHAT_MODEL_REF, undefined, 0.00025],
  ["DeepSeek Pro without a quote", deepseek, undefined, 0.00025],
  ["DeepSeek Pro with a quote", deepseek, 0.004, 0.004],
  ["DeepSeek Pro with an invalid quote", deepseek, -1, 0.00025],
  ["DeepSeek Search with an explicit zero", SEARCH_MODEL_REF, 0, 0],
] as const) {
  test(`search accounting uses the submitted request and admission rates for ${label}`, async t => {
    const { estimatedCallCost } = await import("@/lib/models/call-controls");
    const { runWebSearch } = await import("@/tools/definitions/web-search");
    const prefs = await seedTestModelPreferences(db);
    if (ref.providerId === "deepseek") prefs.library = [...prefs.library, { ...prefs.library[0], ...ref, modes: ["chat"] }];
    const rate = { inputPerMillion: 1, outputPerMillion: 10, perRequest: null };
    prefs.rates[modelRefKey(ref)] = rate;
    await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
    const payload = ref.providerId === "openrouter"
      ? { choices: [{ message: { content: "Summary" } }], usage: { prompt_tokens: 50, completion_tokens: 20, server_tool_use: { web_search_requests: 1 } } }
      : ref === deepseek
        ? { output: [{ type: "web_search_call", status: "completed" }], usage: { input_tokens: 50, output_tokens: 20, cost: quote } }
        : { results: [row], usage: { cost: quote } };
    let estimate: number | null = null;
    t.mock.method(globalThis, "fetch", fixture(payload, (_url, body) => {
      estimate = estimatedCallCost(body.messages ?? body.input ?? body.query, body.max_tokens ?? body.max_output_tokens ?? 2048, rate, body.tools);
    }));
    const output = await runWebSearch(input, undefined, ref, { async beforeSubmit() {
      // A later settings change must not change the rate of the admitted attempt.
      await db.workspacePreference.update({ where: { id: "local" }, data: { settings: { ...prefs, rates: {} } } });
    } });
    const request = await db.modelRequest.findFirstOrThrow();
    const reported = quote !== undefined && quote >= 0;
    assert.equal(output.usage?.costUsd, reported ? quote : null);
    assert.equal(request.costUsd, expected);
    assert.equal(request.costSource, reported ? "provider" : "configured");
    assert.ok(estimate !== null);
    assert.equal(request.estimatedUsd, estimate);
  });
}

test("no search call, empty results and malformed or failed output remain distinct", async () => {
  const noSearch = await executeProviderSearch("openrouter", input, CHAT_MODEL_REF, undefined, fixture({ choices: [{ message: { content: "I know this already" } }] }));
  assert.equal(noSearch.output.skipped, "temporarilyUnavailable");
  assert.equal(noSearch.output.evidenceSummary, undefined);
  const empty = await executeProviderSearch("deepseek-search", input, SEARCH_MODEL_REF, undefined, fixture({ results: [] }));
  assert.equal(empty.output.skipped, undefined);
  assert.deepEqual(empty.output.results, []);
  for (const payload of [{}, { error: { message: "secret upstream diagnostic" } }, { status: "incomplete", output: [] }]) {
    await assert.rejects(executeProviderSearch("deepseek-native", input, deepseek, undefined, fixture(payload)), error => !String(error).includes("secret upstream diagnostic"));
  }
});

test("a provider response that never searched records a skipped step and never claims result-budget exhaustion", async t => {
  t.mock.method(globalThis, "fetch", fixture({ choices: [{ message: { content: "Answer without a search" } }] }));
  const { startRun } = await import("@/lib/agent/runs");
  const run = await startRun({ chatId: null, goal: "Search the web" });
  const tools = await createChatToolSet({ modelRef: CHAT_MODEL_REF, toolIds: ["webSearch"], runId: run.id });
  const output = await tools.webSearch.execute!(input, {} as never) as any;
  assert.equal(output.skipped, "temporarilyUnavailable");
  assert.deepEqual(output.results, []);
  assert.equal((await db.agentStep.findFirstOrThrow({ where: { runId: run.id } })).state, "skipped");
});

test("provider errors do not silently perform another paid search and cancellation reaches the transport", async () => {
  let calls = 0;
  await assert.rejects(executeProviderSearch("openrouter", input, CHAT_MODEL_REF, undefined, async () => { calls++; return new Response("private diagnostic", { status: 403 }); }), /HTTP 403/);
  assert.equal(calls, 1);
  const controller = new AbortController();
  const pending = executeProviderSearch("deepseek-search", input, SEARCH_MODEL_REF, controller.signal, async (_url, init) => {
    controller.abort();
    init!.signal!.throwIfAborted();
    throw new Error("unreachable");
  });
  await assert.rejects(pending, /cancelled/);
});

for (const status of [404, 501]) test(`an unsupported provider search endpoint (HTTP ${status}) is reported without searching elsewhere`, async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(String(url));
    return new Response(null, { status });
  });
  const { runWebSearch } = await import("@/tools/definitions/web-search");
  await assert.rejects(runWebSearch(input, undefined, CHAT_MODEL_REF), { code: "SERVICE_UNAVAILABLE", message: `openrouter search endpoint is unavailable (HTTP ${status}).` });
  assert.deepEqual(calls, ["https://openrouter.ai/api/v1/chat/completions"]);
  assert.equal((await db.modelRequest.findFirstOrThrow()).status, "error");
  assert.equal(await db.modelRequest.count({ where: { status: "pending" } }), 0);
});

test("provider permission, balance, quota and ambiguous failures are reported after one request", async t => {
  let status = 403;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async url => {
    calls++;
    assert.ok(String(url).startsWith("https://openrouter.ai/"));
    return new Response(null, { status });
  });
  const { runWebSearch } = await import("@/tools/definitions/web-search");
  for (status of [401, 402, 403, 429, 500]) {
    const before = calls;
    await assert.rejects(runWebSearch(input, undefined, CHAT_MODEL_REF), new RegExp(`HTTP ${status}`));
    assert.equal(calls - before, 1);
    if (status === 401) {
      await assert.rejects(runWebSearch(input, undefined, CHAT_MODEL_REF), { code: "CONFIGURATION_ERROR" });
      assert.equal(calls - before, 1);
      process.env.OPENROUTER_API_KEY = "offline-replacement";
    }
  }
});

test("prompts only disclose requested capability failures and distinguish template restrictions from missing configuration", () => {
  const configuredAway = buildSystemPrompt(true, [{ id: "webSearch", reason: "notConfigured" }]);
  const templateDisabled = buildSystemPrompt(false, [{ id: "webSearch", reason: "templateDisabled" }]);
  assert.match(configuredAway, /Mention an unavailable capability only when the user asked for something it prevents/);
  assert.match(configuredAway, /configure the tool's connection or provider/);
  assert.match(templateDisabled, /disabled by the current assistant template/);
  assert.doesNotMatch(templateDisabled, /webSearch is not configured/);
  for (const prompt of [configuredAway, templateDisabled, buildSystemPrompt(true)]) {
    // The rule is stated once and positively; naming specific unused tools would prime them.
    assert.equal(prompt.split("Mention an unavailable capability only when").length, 2);
    assert.doesNotMatch(prompt, /Do not volunteer|Do not announce unused capabilities/);
    assert.doesNotMatch(prompt, /say plainly that this turn did not search|No tools were run in this turn/);
  }
});

test("the general assistant prompt carries only the rules for the tools it has, one status line per reason", () => {
  const withTerminal = buildSystemPrompt(true);
  assert.match(withTerminal, /conversation's workspace, the current granted folder named in the request context/);
  assert.match(withTerminal, /conversation's approval rule decides whether edits and commands wait for approval/);
  // Nothing about templates when none is applied.
  assert.doesNotMatch(withTerminal, /template/i);
  assert.match(withTerminal, /navigateProjectCode.*TypeScript/);
  const terminalAway = ["runTerminalCommand", "listProjectDirectory", "searchProjectFiles", "navigateProjectCode", "readProjectFile", "editProjectFile", "readTerminalLog"].map(id => ({ id, reason: "notConfigured" }));
  const withoutTerminal = buildSystemPrompt(true, [...terminalAway, { id: "webSearch", reason: "notConfigured" }]);
  // No instructions for a terminal it was not given, and its companions are not named again.
  assert.doesNotMatch(withoutTerminal, /approval rule|listProjectDirectory|searchProjectFiles|navigateProjectCode|readProjectFile|editProjectFile|readTerminalLog/);
  assert.match(withoutTerminal, /runTerminalCommand is unavailable without a terminal-enabled folder/);
  assert.equal(withoutTerminal.split("Capability status").length - 1, 2);
  const restricted = buildSystemPrompt(false, [{ id: "webSearch", reason: "templateDisabled" }, { id: "createTask", reason: "templateDisabled" }]);
  assert.match(restricted, /webSearch, createTask are disabled by the current assistant template/);
  assert.equal(restricted.split("Capability status").length - 1, 1);
  const restrictedWorkspace = buildSystemPrompt(true, [
    { id: "runTerminalCommand", reason: "templateDisabled" },
    { id: "readTerminalLog", reason: "templateDisabled" },
    { id: "editProjectFile", reason: "templateDisabled" },
    { id: "searchProjectFiles", reason: "notConfigured" },
  ]);
  assert.match(restrictedWorkspace, /runTerminalCommand, editProjectFile are disabled by the current assistant template/);
  assert.match(restrictedWorkspace, /searchProjectFiles is not configured/);
  assert.doesNotMatch(restrictedWorkspace, /readTerminalLog/);
});

test("legacy template file capabilities preserve the terminal and workspace tools without granting folder access", () => {
  const config = assistantConfigSchema.parse({ name: "Existing", instructions: "Do work", tools: ["listLocalFiles", "readLocalFile", "writeLocalFile", "searchKnowledge"] });
  assert.deepEqual(config.tools, ["runTerminalCommand", "searchKnowledge", "readProjectFile", "editProjectFile"]);
});
