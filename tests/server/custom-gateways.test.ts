import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { generateText } from "ai";
import { localAccessCookie } from "../helpers/local-access";
import { createTestDatabase } from "../helpers/database";
import { gatewayBaseURL, gatewayDraft, modelProviders, providerIds, supportsDirectProbe, type GatewayDraft } from "../../electron/model-providers";

const cleanup = createTestDatabase();
delete process.env.RIA_TEST_PROVIDER;
const { db } = await import("@/db");
const { MODEL_ACCESS_ID } = await import("@/lib/models/access");
const { GET: models } = await import("@/app/api/models/route");
const { POST } = await import("@/app/api/models/gateway/route");
const { getCatalog, readCachedCatalog } = await import("@/lib/models/catalog");
const { getModelProvider } = await import("@/lib/models/providers");
const { getChatModel } = await import("@/lib/ai/client");
const { addModel, getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { reasoningOrigin } = await import("@/lib/models/reasoning-replay");
const first = {
  id: "gateway-00000000-1111-2222-3333-0123456789ab", name: "Studio", revision: "first", apiKey: "fixture-a",
  modelId: "common/model", baseURL: "https://a.test/v1", protocol: "chat-completions",
  checks: { basic: true, stream: true, tools: true, result: true, image: true },
} as const;
const second = { ...first, id: "gateway-11111111-1111-2222-3333-0123456789ab", name: "Private", apiKey: "fixture-b",
  baseURL: "https://b.test/v1", checks: undefined } as const;
const configure = (...rows: GatewayDraft[]) => { process.env.RIA_MODEL_GATEWAYS = JSON.stringify(rows); };
const probe = (draft: GatewayDraft, action = "catalog", providerId?: string, signal?: AbortSignal) => POST(new NextRequest("http://localhost/api/models/gateway", {
  method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
  body: JSON.stringify({ draft, action, providerId }), signal,
}));
beforeEach(async () => {
  configure(first, second);
  globalThis.__riaRateLimitStore?.clear();
  await db.workspacePreference.deleteMany({ where: { id: MODEL_ACCESS_ID } });
});
after(async () => { await db.$disconnect(); cleanup(); });

test("only explicit, clean API roots and bounded connection fields are accepted", () => {
  for (const url of ["https://u:p@example.test", "https://example.test/v1?key=secret", "http://remote.test", "file:///etc",
    "https://example.test/v1/messages", "https://example.test/#token", "https://example.test/v1/chat/completions"]) assert.equal(gatewayBaseURL(url), null);
  assert.equal(gatewayBaseURL("http://127.0.0.1:3434/v1/"), "http://127.0.0.1:3434/v1");
  assert.equal(gatewayDraft({ ...first, apiKey: "x\ny" }), null);
  assert.equal(gatewayDraft({ ...first, protocol: "messages", imageModelId: "unexpected" }), null);
  assert.equal(gatewayDraft({ ...first, modelId: "bad id" }), null);
});

test("a changed host, protocol, revision or official preset cannot reuse a stored credential", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ error: first.apiKey }, { status: 401 }));
  const draft = { ...first, apiKey: undefined };
  for (const change of [{ baseURL: second.baseURL }, { protocol: "messages" as const }, { revision: "old" }]) {
    assert.equal((await probe({ ...draft, ...change })).status, 400);
  }
  assert.equal((await probe(draft, "catalog", "openai")).status, 400);
  assert.equal(fetch.mock.callCount(), 0);
  const response = await probe(draft);
  assert.doesNotMatch(await response.text(), /fixture-a/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fetch.mock.calls[0].arguments[1].redirect, "error");
});

for (const status of [408, 429, 503, null]) test("an interrupted capability test stops charging and does not replace saved checks, status=" + status, async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    if (status === null) throw new TypeError("fetch failed " + first.apiKey);
    return Response.json({ error: { message: first.apiKey } }, { status });
  });
  const response = await probe({ ...first, apiKey: undefined }, "test");
  const result = await response.json();
  assert.equal(fetch.mock.callCount(), 1);
  assert.ok(result.error);
  assert.doesNotMatch(result.error, /fixture-a/);
  assert.equal(result.checks, undefined);
});

test("a credential echoed in a directory cursor never becomes a request URL", async t => {
  const sent = t.mock.method(globalThis, "fetch", async () => Response.json({
    data: [{ id: "available" }], has_more: true, last_id: "prefix-" + first.apiKey,
  }));
  const result = await (await probe({ ...first, apiKey: undefined })).json();
  assert.equal(sent.mock.callCount(), 1);
  assert.ok(result.error);
  assert.doesNotMatch(JSON.stringify(result), /fixture-a/);
});

test("a short credential does not hide model IDs and page cursors containing the same letters", async t => {
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async url => {
    urls.push(String(url));
    return urls.length === 1
      ? Response.json({ data: [{ id: "chat-1" }], has_more: true, last_id: "chat-1" })
      : Response.json({ data: [{ id: "chat-2" }] });
  });
  const response = await probe({ ...first, protocol: "messages", apiKey: "at" });
  assert.deepEqual(await response.json(), { models: ["chat-1", "chat-2"] });
  assert.deepEqual(urls, [first.baseURL + "/models", first.baseURL + "/models?after_id=chat-1"]);
});

test("only registered presets can run direct checks and a chat-only preset cannot test other modes", async t => {
  const sent = t.mock.method(globalThis, "fetch", async () => Response.json({ has_more: false, data: [{ type: "model", id: "claude-example" }] }));
  const presets = providerIds.filter(supportsDirectProbe);
  assert.deepEqual(presets, ["openai", "anthropic"]);
  const draft = { name: "Anthropic", baseURL: modelProviders.anthropic.baseURL, protocol: "messages", apiKey: "fixture-key" } as const;
  for (const id of ["openrouter", "deepseek", "unregistered"]) assert.equal((await probe(draft, "catalog", id)).status, 400);
  for (const action of ["image", "edit", "embedding"]) {
    assert.equal((await probe({ ...draft, imageModelId: "image", embeddingModelId: "embed" }, action, "anthropic")).status, 400);
  }
  assert.equal(sent.mock.callCount(), 0);
  assert.deepEqual(await (await probe(draft, "catalog", "anthropic")).json(), { models: ["claude-example"] });
  assert.equal(sent.mock.callCount(), 1);
  assert.equal(String(sent.mock.calls[0].arguments[0]), "https://api.anthropic.com/v1/models?limit=1000");
});

test("Anthropic setup uses the same page size and model rules as the saved account, with the supplied key", async t => {
  const draft = { name: "Anthropic", baseURL: modelProviders.anthropic.baseURL, protocol: "messages", apiKey: "offline-draft" } as const;
  const expected = Array.from({ length: 206 }, (_, i) => "claude-" + i);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push(new Headers(init.headers).get("x-api-key") ?? "");
    const query = new URL(String(url)).searchParams;
    const size = Number(query.get("limit") ?? 20);
    const start = expected.indexOf(query.get("after_id") ?? "") + 1;
    const data = expected.slice(start, start + size).map(id => ({ type: "model", id }));
    return Response.json({ has_more: start + size < expected.length, last_id: data.at(-1)?.id,
      data: [...data, { type: "model", id: "retired", lifecycle: "retired" }, { type: "model", id: draft.apiKey }] });
  });
  assert.deepEqual(await (await probe(draft, "catalog", "anthropic")).json(), { models: expected });
  assert.deepEqual(requests, [draft.apiKey]);
});

test("a direct probe uses the same key input rules as desktop settings and rejects invalid replacements before fetching", async t => {
  const saved = process.env.OPENAI_API_KEY;
  t.after(() => { if (saved === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = saved; });
  process.env.OPENAI_API_KEY = "saved-fixture";
  const draft = { name: "OpenAI", protocol: "responses" as const, baseURL: modelProviders.openai.baseURL };
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(new Headers(init.headers).get("authorization") ?? "");
    return Response.json({ data: [{ id: "gpt-5.4" }] });
  });
  for (const apiKey of ["  ", "invalid key", "a".repeat(4097), null, false]) {
    assert.equal((await probe({ ...draft, apiKey } as GatewayDraft, "catalog", "openai")).status, 400);
  }
  assert.deepEqual(requests, []);
  for (const apiKey of ["", "  new-fixture  "]) {
    assert.equal((await probe({ ...draft, apiKey }, "catalog", "openai")).status, 200);
  }
  assert.deepEqual(requests, ["Bearer saved-fixture", "Bearer new-fixture"]);
});

test("official checks offer models by supported API and never bill a model for the wrong purpose", async t => {
  const draft = { name: "OpenAI", protocol: "responses" as const, apiKey: "fixture-openai", baseURL: "https://api.openai.com/v1",
    modelId: "gpt-image-1.5", imageModelId: "text-embedding-3-small", embeddingModelId: "gpt-6-luna" };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    data: [{ id: "gpt-5.4", object: "malformed" },
      ...["gpt-6-luna", "tts-1", "gpt-image-1.5", "text-embedding-3-small", "unverified"].map(id => ({ id }))],
  }));
  assert.deepEqual(await (await probe(draft, "catalog", "openai")).json(), {
    models: ["gpt-6-luna"], imageModels: ["gpt-image-1.5"], embeddingModels: ["text-embedding-3-small"],
  });
  for (const action of ["test", "image", "edit", "embedding"]) {
    const result = await (await probe(draft, action, "openai")).json();
    assert.ok(result.error);
  }
  assert.equal(fetch.mock.callCount(), 1);
});

test("setup distinguishes an empty supported catalog from a response with only malformed rows", async t => {
  const draft = { name: "OpenAI", protocol: "responses" as const, apiKey: "fixture-openai", baseURL: modelProviders.openai.baseURL };
  let data: unknown[] = [{ id: "tts-1", object: "model" }];
  t.mock.method(globalThis, "fetch", async () => Response.json({ data }));
  const check = async () => (await probe(draft, "catalog", "openai")).json();
  assert.deepEqual(await check(), { models: [], imageModels: [], embeddingModels: [] });
  data = [{ id: "gpt-5.4", object: "malformed" }];
  assert.ok((await check()).error);
  data = [];
  assert.deepEqual(await (await probe(second)).json(), { models: [] });
});

test("a locked desktop key preserves the connection identity and accepts only an explicit replacement", async t => {
  const draft = { ...first, apiKey: undefined };
  configure(draft, second);
  const locked = getModelProvider(first.id);
  assert.equal(locked.displayName, first.name);
  assert.equal(locked.isConfigured(), false);
  assert.equal(getModelProvider(second.id).isConfigured(), true);
  assert.throws(() => locked.createChatModel(first.modelId), { code: "CONFIGURATION_ERROR" });
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, first.baseURL + "/models");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer replacement");
    return Response.json({ data: [{ id: "another-model" }] });
  });
  assert.equal((await probe(draft)).status, 400);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await (await probe({ ...draft, apiKey: "replacement" })).json(), { models: ["another-model"] });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(getModelProvider(first.id).isConfigured(), false);
});

test("aliases in two catalogs retain separate credentials, usage, tool support and cache generations", async t => {
  const targets: string[] = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const target = String(url).startsWith(first.baseURL) ? first : second;
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + target.apiKey);
    assert.equal(init.redirect, "error");
    if (String(url).endsWith("/models")) return Response.json({ data: [{ id: first.modelId }, { id: target.name + "-only" }] });
    assert.equal(String(url), target.baseURL + "/chat/completions");
    targets.push(target.name);
    return Response.json({ model: first.modelId, choices: [{ index: 0, message: { role: "assistant", content: target.name }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 1, cost: target === first ? 0 : 0.05 } });
  });
  for (const gateway of [first, second]) {
    const ref = { providerId: gateway.id, modelId: gateway.modelId };
    const rows = (await getCatalog(gateway.id, "chat", true)).models;
    assert.equal(rows[1].modelId, gateway.name + "-only");
    assert.equal(rows[0].supportsTools, gateway === first);
    assert.equal(rows[0].supportsImageInput, gateway === first);
    assert.equal(reasoningOrigin(ref, gateway.modelId, "same-id"), undefined);
    await addModel(ref);
    const result = await generateText({ model: getChatModel(ref), prompt: "hello", maxRetries: 0 });
    assert.equal(result.text, gateway.name);
    assert.equal(await db.modelRequest.count({ where: { modelProvider: gateway.id, modelId: ref.modelId, status: "success" } }), 1);
    assert.deepEqual(await db.modelRequest.findFirst({ where: { modelProvider: gateway.id, modelId: ref.modelId, status: "success" },
      select: { costUsd: true, costSource: true } }), { costUsd: gateway === first ? 0 : 0.05, costSource: "provider" });
  }
  assert.deepEqual(targets, ["Studio", "Private"]);
  const homeDefault = async () => (await models(new NextRequest("http://localhost/api/models?view=chat-default", {
    headers: { cookie: localAccessCookie() },
  }))).json();
  assert.deepEqual(await homeDefault(), { data: { hasModel: true } });
  configure(second);
  assert.deepEqual(await homeDefault(), { data: { hasModel: false, canChoose: true } });
  assert.deepEqual((await getModelPreferences()).chat.model, { providerId: first.id, modelId: first.modelId });
  configure();
  assert.deepEqual(await homeDefault(), { data: { hasModel: false } });
  configure({ ...first, revision: "rotated", checks: undefined });
  assert.deepEqual(await homeDefault(), { data: { hasModel: true } });
  assert.deepEqual((await readCachedCatalog(first.id, "chat")).models.map(item => item.modelId), [first.modelId]);
  assert.equal((await getModelPreferences()).library.find(item => item.providerId === first.id)?.supportsTools, false);
  assert.equal(getModelProvider(second.id).isConfigured(), false);
  assert.throws(() => getModelProvider(second.id).createChatModel(first.modelId), { code: "CONFIGURATION_ERROR" });
  await assert.rejects(addModel({ providerId: first.id, modelId: "Studio-only" }), { code: "NOT_FOUND" });
});

test("an explicit model remains addable on directory outage without claiming directory success", async t => {
  configure({ ...second, revision: "new", modelId: "manual" });
  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  const catalog = await getCatalog(second.id, "chat", true);
  assert.equal(catalog.failure, "http");
  assert.deepEqual(catalog.models.map(row => row.modelId), ["manual"]);
  assert.equal((await addModel({ providerId: second.id, modelId: "manual" })).data.supportsTools, false);
});

for (const truncated of [false, true]) test("manual capability checks require a complete tool receipt, truncated=" + truncated, async t => {
  let calls = 0;
  const cost = truncated ? 0.008 : 0.012;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, first.baseURL + "/chat/completions");
    const body = JSON.parse(String(init.body));
    calls++;
    const head = { id: "test", model: first.modelId, created: 123 };
    if (body.stream) {
      const call = { index: 0, type: "function", id: "tool_1", function: { name: "ria_probe", arguments: '{"value":"ping"}' } };
      const chunk = (delta, finish_reason = null) => "data: " + JSON.stringify({ ...head, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
      const usage = { ...head, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, cost } };
      return new Response(chunk(body.tools ? { tool_calls: [call] } : { content: "OK" }) +
        (body.tools && truncated ? "" : chunk({}, body.tools ? "tool_calls" : "stop") + "data: " + JSON.stringify(usage) + "\n\n")
        + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    }
    const last = body.messages.at(-1);
    const content = last.role === "tool" ? last.content : JSON.stringify(last).includes("image_url") ? "red" : "OK";
    return Response.json({ ...head, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] });
  });
  const result = await (await probe({ ...first, apiKey: undefined }, "test")).json();
  assert.deepEqual(result.checks, { basic: true, stream: true, tools: !truncated, result: truncated ? null : true, image: true });
  assert.equal(calls, truncated ? 4 : 5);
  const prices = await db.modelRequest.count({ where: { modelProvider: first.id, modelId: first.modelId, costUsd: cost, costSource: "provider" } });
  assert.equal(prices, truncated ? 1 : 2);
});

for (const issue of ["argument", "duplicate", "broken JSON"] as const) test("a rejected probe retains the tool stream's usage: " + issue, async t => {
  const modelId = "tool-" + issue.replace(" ", "-");
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(String(init.body));
    const head = { id: "test", model: modelId, created: 123 };
    if (!body.stream) {
      const image = JSON.stringify(body.messages).includes("image_url");
      seen.push(image ? "image" : body.tools ? "result" : "basic");
      return Response.json({ ...head, choices: [{ index: 0, message: { role: "assistant", content: image ? "red" : "OK" }, finish_reason: "stop" }] });
    }
    seen.push(body.tools ? "tools" : "stream");
    const input = issue === "argument" ? '{"value":"pong"}' : issue === "broken JSON" ? '{"value":' : '{"value":"ping"}';
    const calls = Array.from({ length: issue === "duplicate" ? 2 : 1 }, (_, index) => ({
      index, id: "tool_" + index, type: "function", function: { name: "ria_probe", arguments: input },
    }));
    const chunks = [
      { choices: [{ index: 0, delta: body.tools ? { tool_calls: calls } : { content: "OK" } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: body.tools ? "tool_calls" : "stop" }] },
      { choices: [], usage: { prompt_tokens: body.tools ? 43 : 22, completion_tokens: 9 } },
    ];
    return new Response(chunks.map(chunk => "data: " + JSON.stringify({ ...head, ...chunk }) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  });
  const receipt = await (await probe({ ...first, modelId, apiKey: undefined }, "test")).json();
  if (issue === "broken JSON") {
    assert.ok(receipt.error);
    assert.deepEqual(seen, ["basic", "stream", "tools"]);
  } else {
    assert.equal(receipt.checks.tools, false);
    assert.equal(receipt.checks.result, null);
    assert.deepEqual(seen, ["basic", "stream", "tools", "image"]);
  }
  const rows = await db.modelRequest.findMany({ where: { modelProvider: first.id, modelId } });
  assert.equal(rows.length, seen.length);
  assert.deepEqual(rows.filter(row => row.inputTokens === 43).map(row => [row.outputTokens, row.status]),
    [[9, issue === "broken JSON" ? "error" : "success"]]);
});

for (const phase of ["early", "late", "unexplained"]) test("a failed Responses probe retains its usage and stops the paid sequence: " + phase, async t => {
  const modelId = "failed-responses-probe-" + phase;
  const draft = { ...first, protocol: "responses" as const, modelId };
  configure(draft);
  const header = { model: modelId, id: "resp_1", created_at: 123 };
  const fetch = t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (!JSON.parse(String(init.body)).stream) return Response.json({
      ...header, status: "completed", usage: { input_tokens: 4, output_tokens: 1, cost: 0 },
      output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "OK", annotations: [] }] }],
    });
    const event = { type: "response.failed", sequence_number: 1, response: {
      ...header, status: "failed", output: [], error: phase === "unexplained" ? null : { code: phase === "early" ? "400" : "server_error", message: "Unavailable" },
      usage: { input_tokens: 28, output_tokens: 6, cost: 0.027 },
    } };
    const events = phase === "late" ? [{ type: "response.output_text.delta", output_index: 0, item_id: "msg_1", delta: "O" }, event] : [event];
    return new Response(events.map(row => "data: " + JSON.stringify(row) + "\n\n").join(""),
      { headers: { "content-type": "text/event-stream" } });
  });
  const result = await (await probe({ ...draft, apiKey: undefined }, "test")).json();
  assert.ok(result.error);
  assert.equal(result.checks, undefined);
  assert.equal(fetch.mock.callCount(), 2);
  const rows = await db.modelRequest.findMany({ where: { modelProvider: first.id, modelId, status: "error" } });
  assert.deepEqual(rows.map(row => [row.inputTokens, row.outputTokens]), [[28, 6]]);
  assert.deepEqual(rows.map(row => [row.costUsd, row.costSource]), [[0.027, "provider"]]);
  assert.equal(await db.modelRequest.count({ where: { modelProvider: first.id, modelId, status: "success", costUsd: 0, costSource: "provider" } }), 1);
});

test("stopping an open Messages probe after message_stop retains usage and starts no next request", async t => {
  const cancel = new AbortController();
  const modelId = "cancelled-messages-probe";
  const draft = { ...first, protocol: "messages" as const, modelId };
  configure(draft);
  const header = { model: modelId, id: "msg_1", role: "assistant", type: "message" };
  let closed = false;
  const fetch = t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (!JSON.parse(String(init.body)).stream) return Response.json({
      ...header, stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 4, output_tokens: 1 },
      content: [{ type: "text", text: "OK" }],
    });
    const events = [
      { type: "message_start", message: { ...header, content: [], usage: { input_tokens: 27, output_tokens: 1 } } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5, cost: 0.034 } },
      { type: "message_stop" },
    ];
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(events.map(row => "event: " + row.type + "\ndata: " + JSON.stringify(row) + "\n\n").join("")));
        // Provide all frames in one turn but leave EOF pending until cancellation.
        setImmediate(() => cancel.abort());
      },
      cancel() { closed = true; },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  const result = await (await probe({ ...draft, apiKey: undefined }, "test", undefined, cancel.signal)).json();
  assert.ok(result.error);
  assert.equal(result.checks, undefined);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(closed, true);
  const rows = await db.modelRequest.findMany({ where: { modelProvider: first.id, modelId, status: "aborted" } });
  assert.deepEqual(rows.map(row => [row.inputTokens, row.outputTokens]), [[27, 5]]);
  assert.deepEqual(rows.map(row => [row.costUsd, row.costSource]), [[0.034, "provider"]]);
});

test("a successful chat check survives selecting another chat ID when the first ID also generates images", async () => {
  const { libraryModel } = await import("@/lib/models/preferences-schema");
  const ref = { providerId: second.id, modelId: "dual" };
  const dual = { ...second, imageModelId: ref.modelId, modelChecks: [{ modelId: ref.modelId, checks: first.checks }] };
  configure(dual);
  const added = await addModel(ref);
  assert.deepEqual(added.data.modes, ["chat", "image"]);
  assert.equal(added.data.supportsImageInput, true);
  assert.equal(added.data.endpointImageInput, null);
  assert.equal(libraryModel(await getModelPreferences(), "chat", ref)?.supportsTools, true);
  configure({ ...dual, modelChecks: [], revision: "check-removed" });
  const next = await getModelPreferences();
  assert.equal(libraryModel(next, "chat", ref), undefined);
  assert.ok(libraryModel(next, "image", ref));
});

test("adding a new use to a previous ID keeps history while withdrawing endpoints that have changed", async () => {
  const { libraryModel } = await import("@/lib/models/preferences-schema");
  const ref = { providerId: second.id, modelId: "portable" };
  configure({ ...second, modelId: ref.modelId, revision: "text" });
  await addModel(ref);
  await saveModelPreferences({ ...await getModelPreferences(), chat: { model: null, fallback: null }, image: { model: null, fallback: null } });
  configure({ ...second, imageModelId: ref.modelId, revision: "picture", imageEditing: true });
  const added = await addModel(ref);
  assert.equal(added.alreadyAdded, false);
  assert.equal(added.data.endpointImageInput, true);
  const pictures = await getModelPreferences();
  assert.ok(libraryModel(pictures, "image", ref));
  assert.equal(libraryModel(pictures, "chat", ref), undefined);
  assert.throws(() => getModelProvider(second.id).createChatModel(ref.modelId), { code: "VALIDATION_ERROR" });
  configure({ ...second, imageModelId: "other", embeddingModelId: ref.modelId, revision: "vector" });
  await addModel(ref);
  const vectors = await getModelPreferences();
  assert.equal(libraryModel(vectors, "image", ref), undefined);
  assert.ok(libraryModel(vectors, "embedding", ref));
  assert.deepEqual(vectors.image.model, ref);
  // Keeping a historical selection permits unrelated changes. A new assignment must use a current endpoint.
  await saveModelPreferences({ ...vectors, embedding: ref });
  const forged = { ...vectors, library: vectors.library.map(row => ({ ...row, unavailableModes: [] })) };
  for (const change of [{ chat: { model: ref, fallback: null } }, { auxiliary: ref },
    { chat: { model: null, fallback: ref } }, { image: { model: null, fallback: ref } }]) {
    await assert.rejects(saveModelPreferences({ ...forged, ...change }), { code: "VALIDATION_ERROR" });
  }
  assert.deepEqual((await getModelPreferences()).embedding, ref);
  await saveModelPreferences(vectors);
  assert.throws(() => getModelProvider(second.id).createImageModel!(ref.modelId), { code: "VALIDATION_ERROR" });
  const stored = await db.workspacePreference.findUniqueOrThrow({ where: { id: "local" } });
  assert.doesNotMatch(JSON.stringify(stored.settings), /unavailableModes|fixture-b/);
});

test("a Messages draft uses its own auth and never requests eager tool streaming", async t => {
  configure({ ...second, protocol: "messages" });
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get("x-api-key"), second.apiKey);
    assert.equal(headers.get("authorization"), null);
    assert.equal(init.redirect, "error");
    calls.push(String(url));
    if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "claude" }] });
    assert.doesNotMatch(String(init.body), /eager_input_streaming/);
    return new Response("data: [DONE]\\n\\n", { headers: { "content-type": "text/event-stream" } });
  });
  const provider = getModelProvider(second.id);
  await provider.fetchCatalog("chat", new AbortController().signal);
  const { stream } = await provider.createChatModel("claude").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    tools: [{ type: "function", name: "example", inputSchema: { type: "object" } }],
  });
  await stream.cancel();
  assert.deepEqual(calls, [second.baseURL + "/models", second.baseURL + "/messages"]);
});

test("each paid OpenAI check reaches only the selected endpoint without creating assets", async t => {
  const sharp = (await import("sharp")).default;
  const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#ff0000" } }).png().toBuffer();
  const draft = { name: "OpenAI", protocol: "responses", apiKey: "fixture-openai", baseURL: "https://api.openai.com/v1",
    imageModelId: "gpt-image-1.5", embeddingModelId: "text-embedding-3-small" } as const;
  const paths: string[] = [];
  const assets = await db.mediaAsset.count();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + draft.apiKey);
    assert.equal(init.redirect, "error");
    paths.push(String(url));
    if (String(url).endsWith("/embeddings")) {
      assert.deepEqual(JSON.parse(init.body).input, ["red", "blue"]);
      return Response.json({ data: [1, 0].map(index => ({ index, embedding: Array(1536).fill(1) })), usage: { prompt_tokens: 2, cost: 0.001 } });
    }
    assert.equal(init.body instanceof FormData, String(url).endsWith("/edits"));
    return Response.json({ created: 1, data: [{ b64_json: image.toString("base64") }] });
  });
  for (const [action, endpoint] of [["image", "/images/generations"], ["edit", "/images/edits"], ["embedding", "/embeddings"]]) {
    assert.deepEqual(await (await probe(draft, action, "openai")).json(), { passed: true });
    assert.deepEqual(paths.splice(0), [draft.baseURL + endpoint]);
  }
  assert.equal(await db.modelRequest.count({ where: { modelProvider: "openai", mode: "embedding",
    costSource: "provider", costUsd: 0.001, inputTokens: 2 } }), 1);
  assert.equal(await db.mediaAsset.count(), assets);
});

test("edit checks distinguish rejected sample inputs from account, transport or uncertain outcomes", async t => {
  const draft = { ...first, imageModelId: "studio-edit", imageEditing: true };
  let status = 400, cost: number | undefined;
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, first.baseURL + "/images/edits");
    return Response.json({ error: { message: "Not available" }, ...(cost !== undefined && { usage: { cost } }) }, { status });
  });
  for (status of [400, 404, 422]) assert.deepEqual(await (await probe(draft, "edit")).json(), { passed: false });
  for (status of [401, 403, 429, 503, 400]) {
    if (status === 400) cost = 0.015;
    const result = await (await probe(draft, "edit")).json();
    assert.ok(result.error);
    assert.equal(result.passed, undefined);
  }
  assert.equal(fetch.mock.callCount(), 8);
});

test("user vision does not let a text-only tool protocol stringify pixels or take an image fallback", async t => {
  const ref = { providerId: first.id, modelId: first.modelId };
  const other = { providerId: second.id, modelId: second.modelId };
  configure({ ...first, checks: { ...first.checks, toolImage: true } },
    { ...second, protocol: "responses", checks: { ...first.checks, toolImage: true } });
  const { createStepTarget } = await import("@/lib/agent/model-step");
  for (const item of [ref, other]) await addModel(item);
  const settings = await getModelPreferences();
  const chat = settings.library.find(item => item.providerId === first.id && item.modelId === first.modelId)!;
  const visual = settings.library.find(item => item.providerId === second.id && item.modelId === second.modelId)!;
  assert.equal(chat.supportsImageInput, true);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push(String(url));
    if (String(url).endsWith("/responses")) return Response.json({}, { status: 404 });
    return Response.json({ model: first.modelId, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] });
  });
  const result = { type: "tool-result" as const, toolName: "read", toolCallId: "t", output: { type: "content" as const, value: [
    { type: "image-data" as const, mediaType: "image/png", data: "AA==" },
  ] } };
  const params = { prompt: [
    { role: "user" as const, content: [{ type: "text" as const, text: "inspect" }] },
    { role: "assistant" as const, content: [{ type: "tool-call" as const, toolName: "read", toolCallId: "t", input: {} }] },
    { role: "tool" as const, content: [result] },
  ] };
  await assert.rejects(Promise.resolve(getChatModel(ref).doGenerate(params)), { code: "VALIDATION_ERROR" });
  await assert.rejects(Promise.resolve(getChatModel(ref).doStream(params)), { code: "VALIDATION_ERROR" });
  assert.deepEqual(requests, []);
  assert.equal(chat.supportsToolImageInput, false);
  assert.equal(visual.supportsToolImageInput, true);
  const step = createStepTarget(ref, chat, {}, {
    createLocalFileImages: supportsImages => ({ supportsImages }),
    async loadModel() { return { model: visual, calibration: 1 }; },
    async prepareStepImages(messages, options) {
      assert.equal(options.supportsImages, true);
      assert.equal(options.supportsToolImages, false);
      return messages;
    },
  });
  assert.equal(step.localFileImages.supportsImages(), false);
  await step.project([], { report: { budget: { inputTokens: 20000 } } } as Parameters<typeof step.project>[1], {});
  await saveModelPreferences({ ...settings, chat: { model: other, fallback: ref } });
  try {
    await assert.rejects(Promise.resolve(getChatModel(other).doGenerate(params)));
    assert.deepEqual(requests, [second.baseURL + "/responses"]);
  } finally {
    await saveModelPreferences(settings);
  }
});

test("manually tested models stay distinct and addable without a remote catalog", async () => {
  const id = first.id;
  const rows = Array.from({ length: 180 }, (_, i) => ({ modelId: "lab-" + i, checks: {
    ...first.checks, toolImage: true, image: i % 2 === 0, result: i % 3 === 0,
  } }));
  const saved = { ...first, checks: undefined, protocol: "messages" as const, revision: "many", modelChecks: rows };
  configure(saved);
  const catalog = await readCachedCatalog(id, "chat");
  assert.equal(catalog.models.length, rows.length + 1);
  assert.equal(catalog.models.find(row => row.modelId === "lab-179")?.supportsToolImageInput, false);
  const ref = { providerId: id, modelId: "lab-177" };
  const added = (await addModel(ref)).data;
  assert.equal(added.supportsTools, true);
  assert.equal(added.supportsToolImageInput, true);
  assert.equal(added.supportsImageInput, false);
  const library = async () => (await getModelPreferences()).library.find(row => row.modelId === ref.modelId);
  configure({ ...saved, revision: "fewer", modelChecks: rows.slice(0, 2) });
  assert.equal((await library())?.supportsTools, false);
  configure();
  assert.deepEqual((await library())?.unavailableModes, ["chat"]);
  configure(saved);
  assert.equal((await library())?.supportsTools, true);
});

for (const target of ["responses", "messages", "anthropic"] as const) test(target + " checks images from a user and a tool independently on the wire", async t => {
  const official = target === "anthropic";
  const protocol = official ? "messages" : target;
  const saved = { ...second, protocol, ...(official && { baseURL: "https://api.anthropic.com/v1", modelId: "claude-test" }) };
  configure(saved);
  const seen: string[] = [];
  const openAI = protocol === "responses";
  const model = saved.modelId, usage = { input_tokens: 12, output_tokens: 4 };
  const text = (value: string) => openAI
    ? { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: value, annotations: [] }] }
    : { type: "text", text: value };
  const tool = openAI
    ? { type: "function_call", id: "fc_1", call_id: "call_1", name: "ria_probe", status: "completed", arguments: '{"value":"ping"}' }
    : { type: "tool_use", id: "call_1", name: "ria_probe", input: { value: "ping" } };
  const header = openAI ? { model, id: "resp_1", created_at: 123 }
    : { model, id: "msg_1", role: "assistant", type: "message" };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), saved.baseURL + "/" + protocol);
    const body = JSON.parse(String(init.body));
    if (body.stream) {
      const tools = !!body.tools;
      if (!openAI && tools) assert.equal(body.tools[0].eager_input_streaming, official ? true : undefined);
      seen.push(tools ? "tools" : "stream");
      const item = tools ? tool : text("OK");
      const events = openAI ? [
        { type: "response.created", response: { ...header, status: "in_progress", output: [], usage: null } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, ...(tools ? { arguments: "" } : { content: [] }), status: "in_progress" } },
        { type: tools ? "response.function_call_arguments.delta" : "response.output_text.delta", output_index: 0, item_id: item.id, delta: tools ? tool.arguments : "OK" },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { ...header, status: "completed", output: [item], usage } },
      ] : [
        { type: "message_start", message: { ...header, content: [], usage } },
        { type: "content_block_start", index: 0, content_block: tools ? { ...tool, input: {} } : text("") },
        { type: "content_block_delta", index: 0, delta: tools ? { type: "input_json_delta", partial_json: '{"value":"ping"}' } : { type: "text_delta", text: "OK" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: tools ? "tool_use" : "end_turn" }, usage: { output_tokens: 4 } },
        { type: "message_stop" },
      ];
      return new Response(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
        { headers: { "content-type": "text/event-stream" } });
    }
    const last = (body.input ?? body.messages).at(-1);
    const output = openAI ? last.output : last.content[0]?.type === "tool_result" ? last.content[0].content : undefined;
    const value = Array.isArray(output) ? output[0] : output;
    const image = openAI ? "input_image" : "image";
    let answer = "OK";
    if (value?.type === image) {
      seen.push("toolImage");
      assert.match(openAI ? value.image_url : value.source?.data, openAI ? /^data:image\/png;base64,iVBOR/ : /^iVBOR/);
      answer = "red";
    } else if (output !== undefined) {
      seen.push("result");
      answer = typeof value === "string" ? value : value.text;
    } else if (Array.isArray(last.content) && last.content.some(part => part.type === image)) {
      seen.push("image");
      answer = "blue"; // The tool and the user inputs can have different support.
    } else seen.push("basic");
    return Response.json(openAI ? { ...header, status: "completed", usage, output: [text(answer)] }
      : { ...header, stop_reason: "end_turn", stop_sequence: null, usage, content: [text(answer)] });
  });
  const result = await (await (official ? probe({ ...saved, id: undefined, revision: undefined }, "test", "anthropic")
    : probe({ ...saved, apiKey: undefined }, "test"))).json();
  assert.deepEqual(seen, ["basic", "stream", "tools", "result", "image", "toolImage"]);
  assert.deepEqual(result.checks, { basic: true, stream: true, tools: true, result: true, image: false, toolImage: true });
});
