import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { getCatalog } = await import("@/lib/models/catalog");
const { catalogRevision } = await import("@/lib/models/catalog-snapshot");
const catalogRoute = await import("@/app/api/models/catalog/route");
const modes = ["chat", "image", "embedding"] as const;

beforeEach(async (t: TestContext) => {
  const previousKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "";
  t.after(() => { if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = previousKey; });
  globalThis.__riaRateLimitStore?.clear();
  await db.modelCatalogSnapshot.deleteMany({});
});
after(async () => { await db.$disconnect(); cleanup(); });

test("OpenRouter attribution supports Unicode on every request and omits unsafe optional headers", async t => {
  const { openRouterProvider: provider } = await import("@/lib/models/providers/openrouter");
  const previous = process.env;
  process.env = { ...previous, OPENROUTER_API_KEY: "offline-header", OPENROUTER_SITE_NAME: " 团队应用 ",
    OPENROUTER_HTTP_REFERER: "https://example.test/站点#private" };
  t.after(() => { process.env = previous; });
  const calls: { path: string; title: string | null; referer: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const title = request.headers.get("x-openrouter-title");
    calls.push({
      path: new URL(request.url).pathname,
      title: title && Buffer.from(title, "latin1").toString("utf8"),
      referer: request.headers.get("http-referer"),
    });
    return Response.json({ error: { message: "offline" } }, { status: 400 });
  });
  const id = "example/model";
  const chat = () => provider.createChatModel(id).doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }] });
  await Promise.allSettled([
    chat(),
    provider.createImageModel!(id).doGenerate({
      prompt: "test", n: 1, providerOptions: {}, size: undefined, aspectRatio: undefined, seed: undefined, files: undefined, mask: undefined,
    }),
    provider.createEmbeddingModel!(id).doEmbed({ values: ["test"] }),
  ]);
  assert.deepEqual(calls.map(call => call.path).sort(), ["/api/v1/chat/completions", "/api/v1/embeddings", "/api/v1/images"]);
  for (const call of calls) {
    assert.equal(call.title, "团队应用");
    assert.equal(call.referer, new URL("https://example.test/站点").href);
  }
  process.env.OPENROUTER_SITE_NAME = "Invalid\nName";
  process.env.OPENROUTER_HTTP_REFERER = "https://user:synthetic@example.test/";
  await assert.rejects(async () => chat());
  assert.deepEqual(calls[3], { path: "/api/v1/chat/completions", title: null, referer: null });
});

test("catalog requests reject retired modes and refresh only active provider endpoints", async t => {
  process.env.OPENROUTER_API_KEY = "catalog-test-key";
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async input => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/endpoints")) return Response.json({ endpoints: [] });
    const output = url.endsWith("/images/models") ? "image" : url.endsWith("/embeddings/models") ? "embeddings" : "text";
    return Response.json({ data: [{ id: "example/model", architecture: { output_modalities: [output] } }] });
  });
  const headers = { cookie: localAccessCookie(), "content-type": "application/json" };
  for (const providerId of [undefined, "openrouter"]) {
    const query = new URLSearchParams({ mode: "video", ...(providerId ? { providerId } : {}) });
    const get = new NextRequest("http://localhost/api/models/catalog?" + query, { headers });
    const post = new NextRequest("http://localhost/api/models/catalog", {
      method: "POST", headers, body: JSON.stringify({ mode: "video", providerId }),
    });
    assert.equal((await catalogRoute.GET(get)).status, 400);
    assert.equal((await catalogRoute.POST(post)).status, 400);
  }
  assert.deepEqual(calls, []);
  const refresh = new NextRequest("http://localhost/api/models/catalog", {
    method: "POST", headers, body: JSON.stringify({ providerId: "openrouter" }),
  });
  const response = await catalogRoute.POST(refresh);
  assert.equal(response.status, 200);
  const catalog = (await response.json()).catalogs.openrouter;
  assert.deepEqual(Object.keys(catalog), modes);
  for (const mode of modes) {
    assert.equal(catalog[mode].source, "live");
    assert.deepEqual(catalog[mode].models.map(row => row.modelId), ["example/model"]);
  }
  assert.deepEqual(calls.map(url => new URL(url).pathname).sort(), [
    "/api/v1/embeddings/models", "/api/v1/images/models", "/api/v1/images/models/example/model/endpoints", "/api/v1/models",
  ]);
});

test("a category filter scopes cache reads and forced refreshes across providers", async t => {
  process.env.OPENROUTER_API_KEY = "catalog-test-key";
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(String(input));
    if (url.hostname !== "openrouter.ai") {
      calls.push("deepseek");
      return Response.json({ data: [{ id: "text", output_modalities: ["text"] }] });
    }
    if (url.pathname.endsWith("/endpoints")) {
      calls.push("prices");
      return Response.json({ endpoints: [] });
    }
    const output = url.pathname.endsWith("/images/models") ? "image" : url.pathname.endsWith("/embeddings/models") ? "embeddings" : "text";
    calls.push(output);
    return Response.json({ data: [{ id: "example/" + output, architecture: { output_modalities: [output] } }] });
  });
  const headers = { cookie: localAccessCookie(), "content-type": "application/json" };
  const request = async (method: "GET" | "POST", mode?: string) => {
    const url = "http://localhost/api/models/catalog" + (method === "GET" && mode ? "?mode=" + mode : "");
    const response = await catalogRoute[method](new NextRequest(url, {
      method, headers, ...(method === "POST" ? { body: JSON.stringify({ mode }) } : {}),
    }));
    assert.equal(response.status, 200);
    return (await response.json()).catalogs;
  };
  const expected = { chat: ["deepseek", "text"], image: ["image", "prices"], embedding: ["embeddings"] };
  for (const mode of modes) {
    const catalogs = await request("GET", mode);
    assert.deepEqual(Object.keys(catalogs.openrouter), [mode]);
    assert.deepEqual(calls.splice(0).sort(), expected[mode]);
    assert.equal((await request("POST", mode)).openrouter[mode].source, "live");
    assert.deepEqual(calls.splice(0).sort(), expected[mode]);
  }
  const all = await request("GET");
  assert.deepEqual(Object.keys(all.openrouter), modes);
  assert.deepEqual(Object.keys(all.deepseek), ["chat"]);
  for (const mode of modes) assert.equal(all.openrouter[mode].source, "cache");
  assert.equal(all.deepseek.chat.source, "cache");
  assert.deepEqual(calls, []);
  const refreshed = await request("POST");
  assert.deepEqual(Object.keys(refreshed.openrouter), modes);
  assert.deepEqual(Object.keys(refreshed.deepseek), ["chat"]);
  assert.deepEqual(calls.sort(), Object.values(expected).flat().sort());
});

test("OpenRouter catalogs require a key for initial reads and forced refreshes in every mode", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Catalog must not be requested without a key"); });
  for (const mode of modes) {
    for (const force of [false, true]) {
      const state = await getCatalog("openrouter", mode, force);
      assert.deepEqual(state.models, []); assert.equal(state.source, "empty");
      assert.equal(state.fetchedAt, null); assert.equal(state.failure, null);
    }
  }
  const cookie = localAccessCookie();
  for (const method of ["GET", "POST"] as const) {
    const req = new NextRequest(`http://localhost/api/models/catalog${method === "GET" ? "?providerId=openrouter" : ""}`, {
      method, headers: { cookie, "content-type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify({ providerId: "openrouter" }) } : {}),
    });
    const response = await catalogRoute[method](req);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.providers.find(provider => provider.providerId === "openrouter").configured, false);
    assert.deepEqual(Object.keys(body.catalogs.openrouter), modes);
    for (const mode of modes) assert.deepEqual(body.catalogs.openrouter[mode].models, []);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(await db.modelCatalogSnapshot.count(), 0);
});

test("a local migration failure preserves the catalog without marking the provider offline", async t => {
  process.env.OPENROUTER_API_KEY = "catalog-test-key";
  await db.workspacePreference.create({ data: { id: "local", settings: { version: 3 } } });
  t.after(async () => { await db.workspacePreference.deleteMany(); });
  const prior = await db.modelCatalogSnapshot.create({ data: { providerId: "openrouter", mode: "chat", models: [] } });
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [
    { id: "example/chat", architecture: { output_modalities: ["text"] } },
  ] }));
  await assert.rejects(getCatalog("openrouter", "chat", true), { code: "CONFIGURATION_ERROR" });
  assert.deepEqual(await db.modelCatalogSnapshot.findFirst(), prior);
});

test("missing OpenRouter keys hide fresh and expired caches without deleting them and configuration restores access", async t => {
  process.env.OPENROUTER_API_KEY = "catalog-test-key";
  const revision = catalogRevision("openrouter");
  process.env.OPENROUTER_API_KEY = "";
  for (const [index, mode] of modes.entries()) {
    await db.modelCatalogSnapshot.create({ data: {
      providerId: "openrouter", mode, fetchedAt: new Date(Date.now() - (index % 2 ? 48 * 60 * 60_000 : 0)),
      models: { revision, rows: [{ providerId: "openrouter", modelId: `example/${mode}`, name: mode, description: "", modes: [mode], supportsImageInput: false, supportsTools: false, contextLength: null, pricing: {}, ...(mode === "chat" ? { outputs: ["text"] } : {}) }] },
    } });
  }
  const snapshots = await db.modelCatalogSnapshot.findMany({ orderBy: { mode: "asc" } });
  const fetch = t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.headers.Authorization, "Bearer catalog-test-key");
    return Response.json({ data: [{ id: "example/refreshed", name: "Refreshed", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: {} }] });
  });
  for (const mode of modes) {
    for (const force of [false, true]) assert.deepEqual((await getCatalog("openrouter", mode, force)).models, []);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await db.modelCatalogSnapshot.findMany({ orderBy: { mode: "asc" } }), snapshots);
  process.env.OPENROUTER_API_KEY = "catalog-test-key";
  assert.equal((await getCatalog("openrouter", "chat")).models[0].modelId, "example/chat");
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await getCatalog("openrouter", "chat", true)).models[0].modelId, "example/refreshed");
  assert.equal(fetch.mock.callCount(), 1);
});

test("a fresh chat cache from before output metadata is refreshed once", async t => {
  await db.modelCatalogSnapshot.create({ data: {
    providerId: "openrouter", mode: "chat", fetchedAt: new Date(),
    models: [{ providerId: "openrouter", modelId: "example/stale", name: "Stale", description: "", modes: ["chat"], supportsImageInput: false, supportsTools: false, contextLength: null, pricing: {} }],
  } });
  process.env.OPENROUTER_API_KEY = "catalog-test-key";
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ data: [
    { id: "example/current", name: "Current", architecture: { output_modalities: ["text"] } },
    { id: "example/stale", name: "Stale", architecture: { output_modalities: ["image", "text"] } },
  ] }));
  assert.deepEqual((await getCatalog("openrouter", "chat")).models.map(row => row.modelId), ["example/current"]);
  assert.equal((await getCatalog("openrouter", "chat")).source, "cache");
  assert.equal(fetch.mock.callCount(), 1);
});

test("a chat refresh checks every declared output before correcting saved model capabilities", async t => {
  process.env.OPENROUTER_API_KEY = "catalog-test-key";
  const { addModel, getModelPreferences } = await import("@/lib/models/preferences");
  t.after(async () => { await db.workspacePreference.deleteMany(); });
  const ref = (slug: string) => ({ providerId: "openrouter" as const, modelId: "example/" + slug });
  const row = (slug: string, ...outputs: string[]) => ({ id: ref(slug).modelId, architecture: { output_modalities: outputs } });
  const zero = { top_provider: { max_completion_tokens: 0 } };
  const feed = [
    { ...row("top", "text"), output_modalities: [{ type: " VIDEO " }] },
    { ...row("nested", "video"), output_modalities: ["text"] },
    { id: "example/shorthand", architecture: { modality: "text->video", output_modalities: ["image"] } },
    { ...row("ambiguous", "image"), output_modalities: ["text"] },
    { ...row("first", "image", "video"), ...zero }, row("first", "text"),
    row("last", "text"), { ...row("last", "video"), ...zero },
    row("separate", "image"), row("separate", "text"),
    row("editor", "image", "video"),
    { id: "example/reader", architecture: { modality: "text+video->text", output_modalities: ["text"] } },
  ];
  const ids = [...new Set(feed.map(item => item.id))];
  let data: unknown[] = ids.map(id => ({ id, output_modalities: ["text"] }));
  t.mock.method(globalThis, "fetch", async () => Response.json({ data }));
  assert.equal((await getCatalog("openrouter", "chat", true)).source, "live");
  for (const modelId of ids) await addModel({ providerId: "openrouter", modelId });
  assert.deepEqual((await getModelPreferences()).chat.model, ref("top"));

  data = feed;
  const live = await getCatalog("openrouter", "chat", true);
  assert.equal(live.source, "live");
  assert.deepEqual(live.models.map(row => row.modelId), ["example/separate", "example/reader"]);
  const settings = await getModelPreferences();
  assert.equal(settings.chat.model, null);
  assert.deepEqual(settings.library.map(model => [model.modelId, model.modes]), [
    ["example/separate", ["chat"]], ["example/editor", ["image"]], ["example/reader", ["chat"]],
  ]);
  assert.deepEqual((await getCatalog("openrouter", "chat")).models, live.models);
  await assert.rejects(addModel(ref("first")), { code: "NOT_FOUND" });
});

test("dedicated catalogs skip conflicting image declarations and allow zero completion only for vectors", async t => {
  process.env.OPENROUTER_API_KEY = "catalog-test-key";
  const prices: string[] = [];
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/endpoints")) {
      prices.push(url.pathname);
      return Response.json({ endpoints: [] });
    }
    const vector = url.pathname.endsWith("/embeddings/models");
    const architecture = { output_modalities: [vector ? "embeddings" : "image"] };
    return Response.json({ data: [
      { id: "example/conflict", architecture, output_modalities: ["video"] },
      { id: "example/zero", architecture, top_provider: { max_completion_tokens: 0 } },
      { id: "example/ordinary", architecture },
    ] });
  });
  const images = await getCatalog("openrouter", "image", true);
  assert.deepEqual(images.models.map(model => model.modelId), ["example/ordinary"]);
  assert.deepEqual(prices, ["/api/v1/images/models/example/ordinary/endpoints"]);
  const vectors = await getCatalog("openrouter", "embedding", true);
  assert.deepEqual(vectors.models.map(model => model.modelId), ["example/zero", "example/ordinary"]);
});

for (const providerId of ["openrouter", "deepseek"] as const) {
  test(`${providerId} refreshes saved chat vision only when the provider declares its inputs`, async t => {
    process.env.OPENROUTER_API_KEY = "catalog-test-key";
    const { addModel, getModelPreferences, syncChatCatalog } = await import("@/lib/models/preferences");
    t.after(async () => { await db.workspacePreference.deleteMany(); });
    const id = providerId === "openrouter" ? "example/reader" : "reader";
    const text = { id, output_modalities: ["text"] };
    let row: object = { ...text, input_modalities: ["text", "image"] };
    t.mock.method(globalThis, "fetch", async () => Response.json({ data: [row] }));
    const refresh = () => getCatalog(providerId, "chat", true);
    const savedVision = async () => (await getModelPreferences()).library[0].supportsImageInput;
    assert.equal((await refresh()).models[0].providerSupportsImageInput, true);
    await addModel({ providerId, modelId: id });
    const saved = await getModelPreferences();
    assert.equal(saved.library[0].supportsImageInput, true);
    await db.workspacePreference.update({ where: { id: "local" }, data: {
      settings: { ...saved, version: 3, video: { model: null, fallback: null } },
    } });

    row = { ...text, supported_parameters: ["frame_images", "input_references"] };
    const unknown = await refresh();
    assert.ok(!("providerSupportsImageInput" in unknown.models[0]));
    assert.equal(unknown.models[0].supportsImageInput, false);
    assert.equal(await savedVision(), true);

    const plain = providerId === "openrouter" ? { architecture: { input_modalities: ["text"] } } : { input_modalities: ["text"] };
    row = { ...text, ...plain, supported_parameters: ["frame_images", "input_references", "image"] };
    const revoked = await refresh();
    assert.equal(revoked.models[0].providerSupportsImageInput, false);
    assert.equal(revoked.libraryChanged, true);
    assert.equal(await savedVision(), false);
    assert.equal((await getCatalog(providerId, "chat")).models[0].providerSupportsImageInput, false);

    row = { ...text, input_modalities: providerId === "openrouter" ? [{ type: "IMAGE" }] : ["IMAGE"] };
    const restored = await refresh();
    assert.equal(restored.libraryChanged, true);
    assert.equal(await savedVision(), true);
    // A provider may accept an input that its adapter cannot yet encode.
    const unsupported = { ...restored.models[0], supportsImageInput: false };
    assert.equal(unsupported.providerSupportsImageInput, true);
    await db.$transaction(tx => syncChatCatalog(tx, providerId, [unsupported]));
    assert.equal(await savedVision(), false);

    if (providerId === "openrouter") {
      row = { id, architecture: { modality: "text+image->text" } };
      await refresh();
      assert.equal(await savedVision(), true);
      row = { ...text, input_modalities: ["text"], architecture: { input_modalities: ["text", "image"] } };
      assert.equal((await refresh()).models[0].supportsImageInput, false);
      assert.equal(await savedVision(), false);
    }
  });
}

test("catalog refresh applies explicit tool and capacity changes without revoking omitted fields", async t => {
  process.env.OPENROUTER_API_KEY = "catalog-test-key";
  const { addModel, getModelPreferences } = await import("@/lib/models/preferences");
  t.after(async () => { await db.workspacePreference.deleteMany(); });
  const id = "example/agent";
  const base = { id, output_modalities: ["text"] };
  let row: object = { ...base, supported_parameters: ["tools", "web_search"], context_length: 128000, top_provider: { max_completion_tokens: 4096 } };
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [row, { ...base, id: "example/agent:online" }] }));
  const refresh = () => getCatalog("openrouter", "chat", true);
  const saved = async () => (await getModelPreferences()).library.find(item => item.modelId === id)!;
  const catalog = await refresh();
  assert.equal(catalog.models.find(model => model.modelId === id)!.providerSearch, false);
  assert.equal(catalog.models.find(model => model.modelId.endsWith(":online"))!.providerSearch, true);
  await addModel({ providerId: "openrouter", modelId: id });
  const initial = await saved();
  assert.equal(initial.supportsTools, true);
  assert.equal(initial.contextLength, 128000);
  row = base;
  await refresh();
  const partial = await saved();
  assert.equal(partial.supportsTools, true);
  assert.equal(partial.contextLength, 128000);
  assert.equal(partial.maxOutputTokens, 4096);
  row = { ...base, supported_parameters: [], context_length: 32000, top_provider: { max_completion_tokens: 1024 } };
  assert.equal((await refresh()).libraryChanged, true);
  const revoked = await saved();
  assert.equal(revoked.supportsTools, false);
  assert.equal(revoked.contextLength, 32000);
  assert.equal(revoked.maxOutputTokens, 1024);
  row = { ...base, supported_parameters: { tools: {} } };
  assert.equal((await refresh()).libraryChanged, true);
  assert.equal((await saved()).supportsTools, true);
  assert.ok(!(await refresh()).libraryChanged);
});
