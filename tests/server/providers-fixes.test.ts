import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, beforeEach, test } from "node:test";
import { generateImage } from "ai";
import { GENERATED_IMAGE_RESPONSE_BYTES } from "@/lib/media/limits-constants";

import { createTestDatabase } from "../helpers/database";
import { testPng } from "../helpers/model-provider";

const cleanup = createTestDatabase();
const { openRouterProvider } = await import("@/lib/models/providers/openrouter");
const { deepseekProvider } = await import("@/lib/models/providers/deepseek");
const { CatalogFetchError } = await import("@/lib/models/providers/types");
const { defaultModelPreferences, modelRefKey, preferencesSchema, upgradeModelPreferences } = await import("@/lib/models/preferences-schema");
const { db } = await import("@/db");

type FetchStub = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Every reason a catalog read can fail, as the adapter reports it. */
async function fetchFailure(run: () => Promise<unknown>) {
  const error = await run().then(() => null, (thrown: unknown) => thrown);
  assert.ok(error instanceof CatalogFetchError, `expected a CatalogFetchError, got ${String(error)}`);
  return error.reason;
}

/**
 * A body that starts arriving and then stops, which is what a reset connection
 * looks like to the reader. Verified against a real socket: `readLimitedJson`
 * lets this out as a plain `TypeError`, not a `BodyReadError`, which is the
 * whole reason the adapters have to tell the two apart themselves.
 */
function truncatedBodyResponse() {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"data":[{"id":"openai/gpt-offline"')); },
    pull(controller) { controller.error(new TypeError("terminated")); }
  });
  return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

test("catalog eligibility distinguishes reading video from producing it", async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async input => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/endpoints")) return jsonResponse({ endpoints: [] });
    if (url.endsWith("/images/models")) return jsonResponse({ data: [
      { id: "example/movie", architecture: { output_modalities: ["video"] } },
      { id: "example/text", architecture: { output_modalities: ["text"] } },
      { id: "example/empty", architecture: { output_modalities: [] } },
      { id: "example/typed", output_modalities: [{ type: "video" }] },
      { id: "example/paint", architecture: { output_modalities: ["image", "video"] } },
    ] });
    if (url.endsWith("/embeddings/models")) return jsonResponse({ data: [
      { id: "example/text", architecture: { output_modalities: ["text"] } },
      { id: "example/movie", architecture: { output_modalities: ["video"] } },
      { id: "example/vector", architecture: { output_modalities: ["video", "embeddings"] } },
      { id: "example/typed-vector", output_modalities: [{ type: "embeddings" }] },
    ] });
    return jsonResponse({ data: [
      { id: "reader", input_modalities: ["video"], output_modalities: ["text"] },
      { id: "generator", output_modalities: ["text", "video"] },
    ] });
  });
  const signal = new AbortController().signal;
  const images = await openRouterProvider.fetchCatalog("image", signal);
  assert.deepEqual(images.models.map(model => model.modelId), ["example/paint"]);
  assert.equal(images.invalidRows, 4);
  const embeddings = await openRouterProvider.fetchCatalog("embedding", signal);
  assert.deepEqual(embeddings.models.map(model => model.modelId), ["example/vector", "example/typed-vector"]);
  const chat = await deepseekProvider.fetchCatalog("chat", signal);
  assert.deepEqual(chat.models.map(model => model.modelId), ["reader"]);
  assert.deepEqual(calls.map(url => new URL(url).pathname).slice(0, 2), [
    "/api/v1/images/models", "/api/v1/images/models/example/paint/endpoints",
  ]);
  assert.equal(calls.length, 4);
});

test("zero completion capacity is valid only for embedding models", async t => {
  t.mock.method(globalThis, "fetch", async input => {
    if (String(input).endsWith("/endpoints")) return jsonResponse({ endpoints: [] });
    const output = String(input).includes("/embeddings/") ? "embeddings" : String(input).includes("/images/") ? "image" : "text";
    return jsonResponse({ data: [0, 10].map(max => ({
      id: "example/cap-" + max, architecture: { output_modalities: [output] }, context_length: 32768,
      top_provider: { max_completion_tokens: max },
    })) });
  });
  for (const mode of ["chat", "image", "embedding"] as const) {
    const result = await openRouterProvider.fetchCatalog(mode, new AbortController().signal);
    const expected = [["example/cap-10", 32768, 10]];
    if (mode === "embedding") expected.unshift(["example/cap-0", 32768, null]);
    assert.deepEqual(result.models.map(row => [row.modelId, row.contextLength, row.maxOutputTokens]), expected);
  }
});

test("OpenRouter image calls preserve reported cost, including zero, without sharing charges between requests", async (t) => {
  const key = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "offline-image-key";
  t.after(() => { if (key === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = key; });
  const costs = new Map<string, number>([["priced", 0.047], ["free", 0]]);
  const requests = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://openrouter.ai/api/v1/images");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), "Bearer offline-image-key");
    assert.equal(headers.get("content-type"), "application/json");
    const body = JSON.parse(String(init.body));
    assert.deepEqual(body, { model: "example/image", prompt: body.prompt, n: 1, response_format: "b64_json" });
    return jsonResponse({
      data: [{ b64_json: testPng.toString("base64"), media_type: "image/png" }],
      usage: { prompt_tokens: 12, completion_tokens: 500, total_tokens: 512, cost: costs.get(body.prompt) },
    });
  });
  const model = openRouterProvider.createImageModel!("example/image");
  const generated = await Promise.all(["priced", "missing", "free"].map(prompt => generateImage({ model, prompt, maxRetries: 0 })));
  assert.equal(requests.mock.callCount(), 3);
  assert.deepEqual(generated.map(result => result.providerMetadata.openrouter?.images), [[{ requestCost: 0.047 }], undefined, [{ requestCost: 0 }]]);
  assert.ok(generated.every(result => result.image.mediaType === "image/png" && result.usage.totalTokens === 512));
  assert.ok(generated.every(result => testPng.equals(result.image.uint8Array)));
});

test("image responses decode as the advertised raster format and stay within the pixel budget", async t => {
  const key = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "offline-image-key";
  t.after(() => { if (key === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = key; });
  const { default: sharp } = await import("sharp");
  const model = openRouterProvider.createImageModel!("example/image");
  const generate = () => generateImage({ model, prompt: "offline test", maxRetries: 0 });
  let result: { b64_json: string; media_type: string };
  const calls = t.mock.method(globalThis, "fetch", async () => jsonResponse({ data: [result] }));
  for (const format of ["png", "jpeg", "webp", "gif"] as const) {
    const bytes = await sharp(testPng).toFormat(format).toBuffer();
    result = { b64_json: bytes.toString("base64"), media_type: `image/${format}` };
    const generated = await generate();
    assert.equal(generated.image.mediaType, result.media_type);
    assert.ok(bytes.equals(generated.image.uint8Array));
  }
  const large = await sharp({ create: { width: 5001, height: 5000, channels: 3, background: "black" } }).png().toBuffer();
  result = { b64_json: large.toString("base64"), media_type: "image/png" };
  await assert.rejects(generate(), { statusCode: 200, billingUncertain: true });
  assert.equal(calls.mock.callCount(), 5);
});

test("image edits send inline references to the Images API and observe cancellation", async t => {
  const key = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "offline-image-key";
  t.after(() => { if (key === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = key; });
  const model = openRouterProvider.createImageModel!("example/edit");
  const controller = new AbortController();
  const image = testPng.toString("base64");
  const requests = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://openrouter.ai/api/v1/images");
    assert.equal(init.signal, controller.signal);
    const body = JSON.parse(String(init.body));
    assert.deepEqual(body.input_references, [{ type: "image_url", image_url: { url: `data:image/png;base64,${image}` } }]);
    assert.equal(body.aspect_ratio, "3:2");
    if (body.model === "example/edit") assert.equal(body.prompt, "add a leaf");
    else {
      assert.equal(body.model, "example/image-only");
      assert.ok(!("prompt" in body));
    }
    return jsonResponse({ data: [{ b64_json: image }] });
  });
  const request = { model, aspectRatio: "3:2", abortSignal: controller.signal, maxRetries: 0 } as const;
  const result = await generateImage({ ...request, prompt: { text: "add a leaf", images: [testPng] } });
  assert.equal(result.usage.inputTokens, undefined);
  assert.equal(result.providerMetadata.openrouter, undefined);
  await generateImage({ ...request, model: openRouterProvider.createImageModel!("example/image-only"), prompt: { images: [testPng] } });
  await assert.rejects(generateImage({ ...request, prompt: { images: ["https://example.invalid/remote.png"] } }));
  controller.abort();
  await assert.rejects(generateImage({ ...request, prompt: "cancelled" }), { name: "AbortError" });
  assert.equal(requests.mock.callCount(), 2);
});

test("image responses are bounded, never fetch result URLs and do not expose request or upstream bodies", async t => {
  const key = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "offline-image-key";
  t.after(() => { if (key === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = key; });
  const model = openRouterProvider.createImageModel!("example/image");
  let cancelled = false;
  const responses = [
    new Response("private refusal", { status: 402 }),
    new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { "content-length": String(GENERATED_IMAGE_RESPONSE_BYTES + 1) } }),
    jsonResponse({ data: [{ url: "https://example.invalid/private" }], usage: { cost: 0.015 } }),
    jsonResponse({ data: [{ b64_json: "bad!" }] }),
    truncatedBodyResponse(),
  ];
  const requests = t.mock.method(globalThis, "fetch", async () => responses.shift()!);
  for (const statusCode of [402, 200, 200, 200, 200]) {
    await assert.rejects(generateImage({ model, prompt: "private prompt", maxRetries: 0 }), error => {
      assert.ok(error instanceof Error && "statusCode" in error);
      assert.equal(error.statusCode, statusCode);
      assert.doesNotMatch(String(error) + JSON.stringify(error), /private|offline-image-key/);
      return true;
    });
  }
  assert.equal(requests.mock.callCount(), 5);
  assert.equal(cancelled, true);
});

// --- a body that stops arriving is this machine's connection, not bad JSON -----

test("an OpenRouter catalog whose body stops mid-stream is a read failure, not a malformed catalog", async (t) => {
  t.mock.method(globalThis, "fetch", (async () => truncatedBodyResponse()) as FetchStub);

  assert.equal(
    await fetchFailure(() => openRouterProvider.fetchCatalog("chat", new AbortController().signal)),
    "network",
    "a connection that dies while the catalog is arriving is not something the user can act on by changing their model list"
  );
});

test("an OpenRouter catalog that really is malformed is still reported as such", async (t) => {
  // The read-failure classification must not swallow the shape failures, or a
  // provider that changed its response would be reported forever as a network
  // problem and never be looked at.
  t.mock.method(globalThis, "fetch", (async () => jsonResponse({ data: { models: "wrong" } })) as FetchStub);
  assert.equal(await fetchFailure(() => openRouterProvider.fetchCatalog("chat", new AbortController().signal)), "invalidShape");

  t.mock.restoreAll();
  t.mock.method(globalThis, "fetch", (async () => new Response("<html>maintenance</html>", { status: 200 })) as FetchStub);
  assert.equal(await fetchFailure(() => openRouterProvider.fetchCatalog("chat", new AbortController().signal)), "notJson");
});

test("a DeepSeek catalog whose connection is reset mid-body is a read failure", async (t) => {
  // Exercised against a socket that really is closed under the response, not
  // against a stubbed reader: the claim under test is that an infrastructure
  // failure is recognised as one.
  const server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.write('{"data":[{"id":"deepseek-v4-pro"');
    setTimeout(() => response.socket?.destroy(), 30);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.DEEPSEEK_API_KEY = "test-key";
  t.after(() => {
    server.close();
    delete process.env.DEEPSEEK_BASE_URL;
  });

  assert.equal(
    await fetchFailure(() => deepseekProvider.fetchCatalog("chat", new AbortController().signal)),
    "network",
    "the adapter says the catalog could not be read, which is what a reset connection is"
  );
});

test("a DeepSeek catalog that really is malformed is still reported as such", async (t) => {
  t.mock.method(globalThis, "fetch", (async () => jsonResponse({ data: [{ id: "not a model id" }] })) as FetchStub);
  assert.equal(
    await fetchFailure(() => deepseekProvider.fetchCatalog("chat", new AbortController().signal)),
    "emptyCatalog",
    "a catalog that parsed but held nothing usable is a different problem from one that could not be read"
  );
});

// --- rates are keyed per provider, and stay that way through an upgrade -------

test("the same model reached through two providers keeps two rates", () => {
  const settings = preferencesSchema.parse({
    ...defaultModelPreferences(),
    rates: {
      [modelRefKey({ providerId: "openrouter", modelId: "vendor/shared-model" })]: { inputPerMillion: 3, outputPerMillion: 15, perRequest: null },
      [modelRefKey({ providerId: "deepseek", modelId: "shared-model" })]: { inputPerMillion: 1, outputPerMillion: 2, perRequest: null }
    }
  });

  assert.equal(settings.rates["openrouter:vendor/shared-model"].inputPerMillion, 3);
  assert.equal(settings.rates["deepseek:shared-model"].inputPerMillion, 1);
  assert.notEqual(modelRefKey({ providerId: "openrouter", modelId: "x" }), modelRefKey({ providerId: "deepseek", modelId: "x" }));
});

test("upgrading a provider-agnostic document qualifies its rate keys without merging them", () => {
  const libraryEntry = {
    providerId: "openrouter", modelId: "vendor/shared-model", name: "Shared", description: "", modes: ["chat"],
    supportsImageInput: false, endpointImageInput: null, supportsTools: true, contextLength: 200000, pricing: {},
    addedAt: new Date().toISOString(), lastSeenAt: new Date().toISOString()
  };
  const legacy = {
    version: 2,
    defaultMode: "chat",
    chat: { modelId: "vendor/shared-model", fallbackId: null },
    image: { modelId: null, fallbackId: null },
    video: { modelId: null, fallbackId: null },
    embeddingModelId: null,
    library: [libraryEntry],
    rates: { "vendor/shared-model": { inputPerMillion: 3, outputPerMillion: 15, perRequest: null } },
    backupRetentionDays: 30,
    backupMaxCount: 10
  };

  const upgraded = upgradeModelPreferences(legacy);
  assert.deepEqual(Object.keys(upgraded.rates), ["openrouter:vendor/shared-model"]);
  assert.equal(upgraded.rates["openrouter:vendor/shared-model"].inputPerMillion, 3);
});

// --- the daily brief's notice is one row per day, however often the job runs ---

const CHAT_MODEL = "anthropic/claude-offline";

function chatCompletion() {
  return jsonResponse({
    id: "offline-completion",
    model: CHAT_MODEL,
    choices: [{ index: 0, message: { role: "assistant", content: "离线回答：一切照旧。" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
  });
}

async function withBriefLibrary(run: () => Promise<void>) {
  const libraryEntry = {
    providerId: "openrouter", modelId: CHAT_MODEL, name: "Claude Offline", description: "", modes: ["chat"],
    supportsImageInput: false, endpointImageInput: null, supportsTools: true, contextLength: 200000, pricing: {},
    addedAt: new Date().toISOString(), lastSeenAt: new Date().toISOString()
  };
  const ref = { providerId: "openrouter" as const, modelId: CHAT_MODEL };
  await db.workspacePreference.upsert({
    where: { id: "local" },
    create: { id: "local", settings: preferencesSchema.parse({ ...defaultModelPreferences(), chat: { model: ref, fallback: null }, library: [libraryEntry] }) },
    update: { settings: preferencesSchema.parse({ ...defaultModelPreferences(), chat: { model: ref, fallback: null }, library: [libraryEntry] }) }
  });
  await run();
}

beforeEach(async () => {
  await db.workspaceReview.deleteMany({});
  await db.workspaceEvent.deleteMany({});
  await db.scheduledJob.deleteMany({});
  await db.appNotice.deleteMany({});
  await db.chat.deleteMany({});
  await db.message.deleteMany({});
  await db.modelRequest.deleteMany({});
  await db.workspacePreference.deleteMany({});
});

after(async () => {
  await db.$disconnect();
  cleanup();
});
