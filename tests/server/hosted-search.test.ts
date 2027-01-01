import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { createTestDatabase } from "../helpers/database";
import { seedTestModelPreferences } from "../helpers/model-library";
import { executeProviderSearch, resolveSearchRoute, searchConfigured, SearchResponseError } from "@/tools/definitions/provider-search";
import { modelRefKey } from "@/lib/models/preferences-schema";
import type { WebSearchOutput } from "@/tools/definitions/web-search";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createChatToolSet, getToolDescriptor, toolAvailability } = await import("@/tools/catalog");
const { runWebSearch } = await import("@/tools/definitions/web-search");
const { getCatalog } = await import("@/lib/models/catalog");
const { getModelPreferences, modelInLibrary } = await import("@/lib/models/preferences");
const openAI = { providerId: "openai", modelId: "gpt-5.4" } as const;
const anthropic = { providerId: "anthropic", modelId: "claude-sonnet-4-6" } as const;
const query = { query: "release notes", maxResults: 2 };
const url = "https://example.org/release";
const other = "https://example.org/overview";

beforeEach(async () => {
  for (const key of ["OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) delete process.env[key];
  process.env.OPENAI_BASE_URL = process.env.ANTHROPIC_BASE_URL = "https://unrelated.invalid/v1";
  const prefs = await seedTestModelPreferences(db);
  prefs.library = [openAI, anthropic].map(ref => ({ ...prefs.library[0], ...ref, modes: ["chat"] }));
  prefs.chat.model = openAI;
  prefs.image.model = null;
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
  await db.modelRequest.deleteMany();
});
after(async () => { await db.$disconnect(); cleanup(); });

type Scenario = "cited" | "uncited" | "empty" | "skipped" | "failure" | "truncated";
function reply(route: "openai" | "anthropic", scenario: Scenario) {
  const searched = scenario !== "skipped";
  const rows = scenario === "empty" ? [] : [other, "javascript:alert(1)", url, "https://user@example.org/path"];
  const cited = scenario === "cited";
  const usage = { input_tokens: 23, output_tokens: 4, ...(cited || scenario === "failure" ? { cost: 0.04 } : {}) };
  if (route === "openai") {
    return {
      id: "resp_1", model: openAI.modelId, created_at: 1599999999, status: scenario === "truncated" ? "incomplete" : "completed",
      output: [
        ...(searched ? [{ type: "web_search_call", id: "ws_1", status: scenario === "failure" ? "failed" : "completed",
          action: { type: "search", query: query.query, sources: rows.map(url => ({ type: "url", url })) } }] : []),
        { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Summary",
          annotations: cited ? [{ type: "url_citation", url, title: "Release", start_index: 0, end_index: 7 }] : [] }] },
      ], usage: { ...usage, total_tokens: 27 },
    };
  }
  return {
    id: "msg_1", type: "message", model: anthropic.modelId, role: "assistant", stop_reason: scenario === "truncated" ? "max_tokens" : "end_turn",
    content: [
      ...(searched ? [
        { type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: query.query } },
        { type: "web_search_tool_result", tool_use_id: "srv_1", content: scenario === "failure"
          ? { type: "web_search_tool_result_error", error_code: "too_many_requests" }
          : rows.map(url => ({ type: "web_search_result", url, title: "Retrieved", encrypted_content: "opaque-content" })) },
      ] : []),
      { type: "text", text: "Summary", citations: cited
        ? [{ type: "web_search_result_location", url, title: "Release", encrypted_index: "opaque-index", cited_text: "Excerpt" }] : [] },
    ], usage: { ...usage, server_tool_use: { web_search_requests: searched ? 1 : 0 } },
  };
}

test("an unsupported model or a separate compatible connection cannot use a built-in search key", () => {
  process.env.OPENAI_API_KEY = "offline";
  assert.equal(resolveSearchRoute({ ...openAI, modelId: "gpt-4.1-nano-2025-04-14" }), null);
  assert.equal(resolveSearchRoute({ ...openAI, modelId: "gpt-image-1" }), null);
  assert.equal(resolveSearchRoute({ ...openAI, providerId: "gateway-00000000-0000-0000-0000-000000000000" }), null);
  assert.equal(resolveSearchRoute({ ...openAI, modelId: "gpt-5.4-2026-03-05" }), "openai");
});

test("a catalog refresh can withdraw Anthropic search between admission and submission without disabling local tools", async t => {
  process.env.ANTHROPIC_API_KEY = "offline";
  let supported = false;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
    requests.push(String(url));
    return Response.json({ has_more: false, data: [{ type: "model", id: anthropic.modelId, capabilities: {
      server_tools: { supported: true, web_search: { supported } },
    } }] });
  });
  assert.equal(resolveSearchRoute(anthropic), "anthropic");
  const tools = () => createChatToolSet({ modelRef: anthropic, toolIds: ["webSearch"] });
  const enabled = await tools();
  assert.ok(enabled.webSearch);
  const refresh = async () => {
    const result = await getCatalog("anthropic", "chat", true);
    assert.equal(result.models[0].supportsWebSearch, supported);
    assert.equal(result.libraryChanged, true);
  };
  await assert.rejects(runWebSearch(query, undefined, anthropic, { beforeSubmit: refresh }), { code: "CONFIGURATION_ERROR" });
  const denied = await modelInLibrary("chat", anthropic);
  assert.ok(denied?.supportsTools);
  assert.equal(resolveSearchRoute(denied), null);
  assert.equal(searchConfigured(denied), false);
  assert.equal((await toolAvailability("webSearch", anthropic)).available, false);
  assert.equal((await tools()).webSearch, undefined);
  const legacy = { query: query.query };
  assert.deepEqual(await getToolDescriptor("webSearch")!.prepareInput!({
    workspaceId: "local", modelRef: anthropic, input: legacy, trigger: "manual",
  }), legacy);
  assert.deepEqual(await enabled.webSearch.execute!(legacy, {} as never), { ...legacy, results: [], skipped: "notConfigured" });
  await assert.rejects(runWebSearch(query, undefined, anthropic), { code: "CONFIGURATION_ERROR" });
  assert.deepEqual((await db.modelRequest.findMany()).map(row => row.status), ["error"]);
  supported = true;
  await refresh();
  assert.equal(resolveSearchRoute(await modelInLibrary("chat", anthropic) ?? undefined), "anthropic");
  assert.ok((await tools()).webSearch);
  assert.deepEqual(requests, Array(2).fill("https://api.anthropic.com/v1/models?limit=1000"));
});

test("OpenAI search needs a completed message and preserves usage when the SDK rejects the response", async t => {
  process.env.OPENAI_API_KEY = "offline";
  const payload = reply("openai", "cited");
  payload.output!.find(part => part.type === "message")!.status = "incomplete";
  const requests = t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  await assert.rejects(runWebSearch(query, undefined, openAI), { code: "UPSTREAM_FAILED" });
  requests.mock.mockImplementation(async () => Response.json({
    ...payload, output: [], status: "failed", error: { code: "error", message: "private diagnostic" },
  }));
  await assert.rejects(runWebSearch(query, undefined, openAI), { code: "UPSTREAM_FAILED", message: /invalid search response/ });
  assert.equal(requests.mock.callCount(), 2);
  const receipts = await db.modelRequest.findMany();
  assert.equal(receipts.length, 2);
  assert.ok(receipts.every(row => row.status === "error" && row.inputTokens === 23 && row.outputTokens === 4 && row.costUsd === 0.04));
});

test("a completed OpenAI search item cannot supply evidence alongside an explicit item error", async () => {
  process.env.OPENAI_API_KEY = "offline";
  const payload = reply("openai", "cited");
  for (const type of ["web_search_call", "message"]) {
    const output = payload.output!.map(part => part.type === type ? { ...part, error: { code: "failed" } } : part);
    await assert.rejects(executeProviderSearch("openai", query, openAI, undefined, async () => Response.json({ ...payload, output })), error => {
      assert.ok(error instanceof SearchResponseError);
      assert.equal(error.code, "UPSTREAM_FAILED");
      assert.deepEqual(error.receipt.metadata, { openai: { cost: 0.04 } });
      assert.equal(error.receipt.usage.inputTokens, 23);
      assert.equal(error.receipt.usage.outputTokens, 4);
      return true;
    });
  }
});

for (const ref of [openAI, anthropic]) {
  const route = ref.providerId;
  const responses = route === "openai";
  const key = responses ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
  const endpoint = responses ? "https://api.openai.com/v1/responses" : "https://api.anthropic.com/v1/messages";
  test(route + " alone exposes authorized web search with cited sources, one remote call and one receipt", async t => {
    assert.equal(searchConfigured(), false);
    process.env[key] = "offline-" + route;
    assert.equal(searchConfigured(), true);
    assert.equal((await toolAvailability("webSearch", responses ? anthropic : openAI)).available, false);
    assert.equal((await createChatToolSet({ modelRef: ref, toolIds: [] })).webSearch, undefined);
    const { webSearch } = await createChatToolSet({ modelRef: ref, toolIds: ["webSearch"] });
    assert.ok(webSearch);
    const requests: { url: string; init?: RequestInit }[] = [];
    t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return Response.json(reply(route, "cited"));
    });
    const output = await webSearch.execute!(query, {} as never) as WebSearchOutput;
    assert.equal(requests.length, 1);
    const { url: target, init } = requests[0];
    assert.equal(target, endpoint);
    assert.equal(init?.redirect, "error");
    assert.equal(init?.cache, "no-store");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), responses ? "Bearer offline-openai" : null);
    assert.equal(headers.get("x-api-key"), responses ? null : "offline-anthropic");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, ref.modelId);
    assert.match(String(init?.body), /release notes/);
    assert.match(String(init?.body), /2 relevant sources/);
    if (responses) {
      assert.equal(body.store, false);
      assert.equal(body.max_tool_calls, 1);
      assert.ok(body.include.includes("web_search_call.action.sources"));
      assert.deepEqual(body.tools, [{ type: "web_search" }]);
    } else assert.deepEqual(body.tools, [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }]);
    assert.equal(output.provider, route);
    assert.equal(output.requestId, responses ? "resp_1" : "msg_1");
    assert.equal(output.evidenceSummary, "Summary");
    assert.deepEqual(output.results.map(item => item.url), [url, other]);
    assert.equal(output.results[0].title, "Release");
    assert.equal(output.results[0].snippet, responses ? "" : "Excerpt");
    assert.doesNotMatch(JSON.stringify(output), /opaque-|javascript:|user@/);
    assert.deepEqual(output.usage, { searchRequests: 1, costUsd: 0.04 });
    const rows = await db.modelRequest.findMany();
    assert.deepEqual(rows.map(row => [row.source, row.modelProvider, row.modelId, row.status, row.inputTokens, row.outputTokens, row.costUsd, row.costSource]),
      [["tool", route, ref.modelId, "success", 23, 4, 0.04, "provider"]]);
  });

  test(route + " distinguishes unreferenced, empty and skipped searches without claiming uncited evidence", async () => {
    process.env[key] = "offline";
    for (const scenario of ["uncited", "empty", "skipped"] as const) {
      const { output } = await executeProviderSearch(route, query, ref, undefined, async () => Response.json(reply(route, scenario)));
      assert.equal(output.skipped, scenario === "skipped" ? "temporarilyUnavailable" : undefined);
      assert.equal(output.usage?.searchRequests, scenario === "skipped" ? 0 : 1);
      assert.equal(output.usage?.costUsd, null);
      assert.equal(output.evidenceSummary, undefined);
      assert.deepEqual(output.results.map(row => row.url), scenario === "uncited" ? [other, url] : []);
    }
  });

  test(route + " retains only text with a citation that survived the result limit", async () => {
    process.env[key] = "offline";
    const payload = reply(route, "cited");
    if (payload.output) {
      const message = payload.output.find(row => row.type === "message")!;
      message.content!.unshift({ type: "output_text", text: "Before search", annotations: [] });
      message.content!.push({ type: "output_text", text: "Outside limit",
        annotations: [{ type: "url_citation", url: other, title: "Other", start_index: 0, end_index: 5 }] });
    } else {
      payload.content!.unshift({ type: "text", text: "Before search", citations: [] });
      payload.content!.push({ type: "text", text: "Outside limit", citations: [
        { type: "web_search_result_location", url: other, title: "Other", cited_text: "Second", encrypted_index: "opaque" },
      ] });
    }
    const { output } = await executeProviderSearch(route, { ...query, maxResults: 1 }, ref, undefined, async () => Response.json(payload));
    assert.deepEqual(output.results.map(row => row.url), [url]);
    assert.equal(output.evidenceSummary, "Summary");
  });

  test(route + " keeps unknown search fees separate from configured token estimates", async t => {
    process.env[key] = "offline";
    const prefs = await getModelPreferences();
    prefs.rates[modelRefKey(ref)] = { inputPerMillion: 2, outputPerMillion: 10, perRequest: null };
    await db.workspacePreference.update({ where: { id: "local" }, data: { settings: prefs } });
    t.mock.method(globalThis, "fetch", async () => Response.json(reply(route, "empty")));
    const output = await runWebSearch(query, undefined, ref);
    assert.deepEqual(output.usage, { searchRequests: 1, costUsd: null });
    const receipt = await db.modelRequest.findFirstOrThrow();
    assert.equal(receipt.costSource, "configured");
    assert.equal(receipt.costUsd, (23 * 2 + 4 * 10) / 1_000_000);
  });

  test(route + " rejects duplicate tool results without losing the single usage receipt", async t => {
    process.env[key] = "offline";
    const payload = reply(route, "cited");
    if (payload.output) payload.output.unshift(payload.output[0]);
    else payload.content!.splice(2, 0, payload.content![1]);
    const calls = t.mock.method(globalThis, "fetch", async () => Response.json(payload));
    await assert.rejects(runWebSearch(query, undefined, ref), { code: "UPSTREAM_FAILED" });
    assert.equal(calls.mock.callCount(), 1);
    assert.deepEqual((await db.modelRequest.findMany()).map(row => [row.status, row.modelProvider, row.costUsd]), [["error", route, 0.04]]);
  });

  test(route + " retains usage but never delivers a search cancelled before the reply arrives", async t => {
    process.env[key] = "offline";
    const abort = new AbortController();
    let requests = 0;
    t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
      requests++;
      abort.abort();
      assert.equal(init?.signal?.aborted, true);
      return Response.json(reply(route, "cited"));
    });
    await assert.rejects(runWebSearch(query, abort.signal, ref), { code: "TIMEOUT" });
    assert.equal(requests, 1);
    const receipt = await db.modelRequest.findFirstOrThrow();
    assert.equal(receipt.costUsd, 0.04);
    assert.equal(receipt.outputTokens, 4);
    assert.notEqual(receipt.status, "success");
  });

  test(route + " never resubmits or switches providers on rejection, a failed server tool or an uncertain result", async t => {
    process.env.OPENAI_API_KEY = process.env.ANTHROPIC_API_KEY = "offline";
    let response: Response;
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => { requests.push(String(url)); return response; });
    for (const [status, code] of [[403, "CONFIGURATION_ERROR"], [429, "RATE_LIMITED"], [503, "UPSTREAM_FAILED"]] as const) {
      response = new Response("private diagnostic", { status });
      await assert.rejects(runWebSearch(query, undefined, ref), { code, message: new RegExp("HTTP " + status) });
    }
    response = Response.json(reply(route, "failure"));
    await assert.rejects(runWebSearch(query, undefined, ref), { code: responses ? "UPSTREAM_FAILED" : "RATE_LIMITED" });
    response = Response.json(reply(route, "truncated"));
    await assert.rejects(runWebSearch(query, undefined, ref), { code: "UPSTREAM_FAILED" });
    assert.deepEqual(requests, Array(5).fill(endpoint));
    assert.equal(await db.modelRequest.count({ where: { modelProvider: route, status: "error" } }), 5);
    assert.equal(await db.modelRequest.count({ where: { inputTokens: 23, outputTokens: 4, costUsd: 0.04 } }), 1);
    await assert.rejects(runWebSearch(query, undefined, ref, { beforeSubmit: async () => { throw new Error("Access revoked"); } }), /Access revoked/);
    assert.equal(requests.length, 5);
  });
}
