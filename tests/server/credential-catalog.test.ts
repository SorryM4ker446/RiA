import assert from "node:assert/strict";
import { after, test } from "node:test";
import { credentialRevisionEnv, providerCredentials } from "../../electron/model-providers";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
process.env.DEEPSEEK_BASE_URL = "";
const { db } = await import("@/db");
const { credentialRevision, catalogRevision, snapshotModels } = await import("@/lib/models/catalog-snapshot");
const { getCatalog, readCachedCatalog, readCachedCatalogs } = await import("@/lib/models/catalog");
const { addModel, getModelPreferences } = await import("@/lib/models/preferences");
after(async () => { await db.$disconnect(); cleanup(); });

test("credential revisions follow the effective key, independent of connection metadata and UI edits", () => {
  for (const { id, apiKeyEnv } of providerCredentials) {
    assert.equal(credentialRevision(id), null);
    process.env[apiKeyEnv] = "offline-first";
    const revision = credentialRevision(id);
    assert.ok(revision);
    assert.equal(catalogRevision(id), revision);
    process.env[apiKeyEnv] = "offline-second";
    assert.notEqual(credentialRevision(id), revision);
    process.env[apiKeyEnv] = " offline-first ";
    assert.equal(credentialRevision(id), revision);
    process.env[apiKeyEnv] = "";
  }
  const id = "gateway-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const gateway = { id, revision: "first", name: "Team", protocol: "responses", baseURL: "https://example.test/v1", apiKey: "offline-one" };
  const configure = (fields: Partial<typeof gateway>) => { process.env.RIA_MODEL_GATEWAYS = JSON.stringify([{ ...gateway, ...fields }]); };
  configure({});
  const previous = credentialRevision(id);
  assert.ok(previous);
  configure({ name: "Renamed", revision: "second" });
  assert.equal(credentialRevision(id), previous);
  assert.equal(catalogRevision(id), "second");
  for (const patch of [{ apiKey: "offline-two" }, { protocol: "messages" }, { baseURL: "https://other.test/v1" }]) {
    configure(patch);
    assert.notEqual(credentialRevision(id), previous);
  }
  configure({ apiKey: undefined });
  assert.equal(credentialRevision(id), null);
  process.env.RIA_MODEL_GATEWAYS = "[]";
});

test("a desktop service uses the OS credential revision only while that credential is available", t => {
  const previous = process.env.APP_RUNTIME;
  const env = credentialRevisionEnv("openai");
  t.after(() => {
    process.env.APP_RUNTIME = previous;
    process.env.OPENAI_API_KEY = "";
    delete process.env[env];
  });
  process.env[env] = "desktop-revision";
  process.env.OPENAI_API_KEY = "offline-openai";
  assert.notEqual(credentialRevision("openai"), "desktop-revision");
  process.env.APP_RUNTIME = "desktop";
  assert.equal(credentialRevision("openai"), "desktop-revision");
  process.env.OPENAI_API_KEY = "";
  assert.equal(credentialRevision("openai"), null);
  assert.equal(catalogRevision("openai"), null);
});

test("changing the DeepSeek endpoint isolates both authenticated and anonymous directories", async t => {
  const env = credentialRevisionEnv("deepseek");
  const runtime = process.env.APP_RUNTIME;
  t.after(async () => {
    process.env.APP_RUNTIME = runtime;
    process.env.DEEPSEEK_BASE_URL = "";
    process.env.DEEPSEEK_API_KEY = "";
    delete process.env[env];
    await db.modelCatalogSnapshot.deleteMany({ where: { providerId: "deepseek" } });
  });
  process.env.APP_RUNTIME = "desktop";
  process.env[env] = "local-revision";
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: "deepseek-" + ++requests }] }));
  for (const key of ["offline-test", ""]) {
    process.env.DEEPSEEK_API_KEY = key;
    process.env.DEEPSEEK_BASE_URL = "";
    const current = credentialRevision("deepseek");
    assert.equal(current, key ? "local-revision" : null);
    assert.equal(catalogRevision("deepseek"), key ? "local-revision" : undefined);
    await getCatalog("deepseek", "chat", true);
    process.env.DEEPSEEK_BASE_URL = "https://api.deepseek.com/";
    assert.equal((await getCatalog("deepseek", "chat")).source, "cache");
    const versions = new Set([catalogRevision("deepseek")]);
    for (const port of [9001, 9002]) {
      process.env.DEEPSEEK_BASE_URL = "http://127.0.0.1:" + port + "/v1/";
      versions.add(catalogRevision("deepseek"));
      if (key) assert.notEqual(credentialRevision("deepseek"), current);
      else assert.equal(credentialRevision("deepseek"), null);
      assert.equal((await readCachedCatalog("deepseek", "chat")).source, "empty");
      assert.equal((await getCatalog("deepseek", "chat")).source, "live");
    }
    assert.equal(versions.size, 3);
  }
  assert.equal(requests, 6);
});

test("a failed first directory read reaches saved model availability only on the current credential", async t => {
  const { resolveLibraryAvailability } = await import("@/lib/models/availability");
  const ref = { providerId: "deepseek", modelId: "deepseek-directory" } as const;
  t.after(async () => {
    process.env.DEEPSEEK_API_KEY = "";
    await db.modelCatalogSnapshot.deleteMany({ where: { providerId: "deepseek" } });
    await db.workspacePreference.deleteMany();
  });
  let offline = false;
  const requests = t.mock.method(globalThis, "fetch", async () => offline ? new Response(null, { status: 503 })
    : Response.json({ data: [{ id: ref.modelId }] }));
  process.env.DEEPSEEK_API_KEY = "offline-original";
  await getCatalog("deepseek", "chat", true);
  await addModel(ref);
  const state = async () => resolveLibraryAvailability(await getModelPreferences(), await readCachedCatalogs())["deepseek:" + ref.modelId];
  process.env.DEEPSEEK_API_KEY = "offline-replacement";
  assert.equal((await state()).state, "notChecked");
  offline = true;
  assert.equal((await getCatalog("deepseek", "chat")).failure, "http");
  assert.deepEqual(await state(), { state: "catalogUnavailable", reason: "http" });
  assert.equal((await readCachedCatalog("deepseek", "chat")).fetchedAt, null);
  assert.deepEqual((await getModelPreferences()).chat.model, ref);
  assert.equal(requests.mock.callCount(), 2);
  process.env.DEEPSEEK_API_KEY = "offline-new";
  assert.equal((await state()).state, "notChecked");
  offline = false;
  await getCatalog("deepseek", "chat");
  assert.equal((await state()).state, "ready");
  assert.equal(requests.mock.callCount(), 3);
});

test("a long DeepSeek display name cannot make a live model disappear on cache read or add", async t => {
  const row = { id: "deepseek-test", name: "x".repeat(241) };
  process.env.DEEPSEEK_API_KEY = "offline-name";
  t.after(() => { process.env.DEEPSEEK_API_KEY = ""; });
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [row] }));
  const live = await getCatalog("deepseek", "chat", true);
  assert.deepEqual(live.models.map(item => item.modelId), [row.id]);
  assert.deepEqual((await readCachedCatalog("deepseek", "chat")).models, live.models);
  const added = await addModel({ providerId: "deepseek", modelId: row.id });
  assert.equal(added.data.name, live.models[0].name);
});

for (const id of ["openrouter", "deepseek"] as const) {
  test(id + " isolates authenticated directories and late failures while preserving anonymous listings", async t => {
    const field = providerCredentials.find(item => item.id === id)!;
    const setKey = (key: string) => { process.env[field.apiKeyEnv] = key; };
    t.after(() => setKey(""));
    const anonymous = { providerId: id, mode: "chat", models: [{ modelId: "public" }] };
    assert.equal(catalogRevision(id), undefined);
    assert.deepEqual(snapshotModels(anonymous), anonymous.models);
    setKey("offline-a");
    assert.equal(snapshotModels(anonymous), null);
    const model = (name: string) => id === "openrouter" ? "example/" + name : name;
    const row = (name: string) => Response.json({ data: [
      { id: model(name), name, output_modalities: ["text"], architecture: { output_modalities: ["text"] } },
    ] });
    let release!: (reply: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    let started!: () => void;
    const requested = new Promise<void>(resolve => { started = resolve; });
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (_url, options) => {
      calls.push(new Headers(options.headers).get("authorization") ?? "");
      if (calls.length === 1) return row("model-a");
      if (calls.length === 2) return new Response(null, { status: 401 });
      if (calls.length === 3) { started(); return pending; }
      return row("model-b");
    });
    assert.deepEqual((await getCatalog(id, "chat", true)).models.map(row => row.modelId), [model("model-a")]);
    assert.equal((await getCatalog(id, "chat", true)).failure, "unauthorized");
    const stale = getCatalog(id, "chat", true);
    await requested;
    setKey("offline-b");
    const unseen = await readCachedCatalog(id, "chat");
    assert.equal(unseen.failure, null);
    assert.deepEqual(unseen.models, []);
    const refreshed = await getCatalog(id, "chat");
    release(new Response(null, { status: 401 }));
    await stale;
    assert.equal(refreshed.source, "live");
    const current = await readCachedCatalog(id, "chat");
    assert.equal(current.failure, null);
    assert.deepEqual(current.models.map(row => row.modelId), [model("model-b")]);
    assert.deepEqual(calls, ["Bearer offline-a", "Bearer offline-a", "Bearer offline-a", "Bearer offline-b"]);
    setKey("");
    assert.deepEqual((await readCachedCatalog(id, "chat")).models, []);
  });
}

test("a successful gateway directory distinguishes missing manual chat IDs from listed and offline entries", async t => {
  const id = "gateway-00000000-1111-2222-3333-0123456789ab";
  const gateway = { id, revision: "manual", name: "Studio", baseURL: "https://example.test/v1", protocol: "responses",
    modelId: "manual", imageModelId: "image", apiKey: "offline-gateway" };
  t.after(() => { process.env.RIA_MODEL_GATEWAYS = "[]"; });
  process.env.RIA_MODEL_GATEWAYS = JSON.stringify([gateway]);
  let data = [{ id: "listed" }];
  const network = t.mock.method(globalThis, "fetch", async () => Response.json({ data }));
  assert.equal((await readCachedCatalog(id, "chat")).models[0]?.unlisted, undefined);
  assert.equal((await getCatalog(id, "image", true)).models[0]?.unlisted, undefined);
  assert.equal(network.mock.callCount(), 0);
  const live = await getCatalog(id, "chat", true);
  assert.deepEqual(live.models.map(row => [row.modelId, row.unlisted]), [["manual", true], ["listed", undefined]]);
  assert.deepEqual((await readCachedCatalog(id, "chat")).models, live.models);
  assert.equal("unlisted" in (await addModel({ providerId: id, modelId: "manual" })).data, false);
  const { resolveLibraryAvailability } = await import("@/lib/models/availability");
  const availability = async () => resolveLibraryAvailability(await getModelPreferences(), {
    [id]: { chat: await readCachedCatalog(id, "chat") },
  })[id + ":manual"].state;
  assert.equal(await availability(), "notInCatalog");
  data = [{ id: "manual" }];
  assert.equal((await getCatalog(id, "chat", true)).models[0]?.unlisted, undefined);
  assert.equal(await availability(), "ready");
});

test("OpenRouter image editing evidence follows the key even if a refresh fails or updates only one model", async t => {
  t.after(() => { process.env.OPENROUTER_API_KEY = ""; });
  const a = { providerId: "openrouter", modelId: "example/first" } as const;
  const b = { providerId: "openrouter", modelId: "example/second" } as const;
  let data = [{ id: a.modelId }, { id: b.modelId }];
  let limit = 2;
  let offline = false;
  const endpoints: string[] = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (!String(url).endsWith("/endpoints")) return offline ? new Response(null, { status: 503 }) : Response.json({ data });
    endpoints.push(new Headers(options.headers).get("authorization") ?? "");
    return Response.json({ endpoints: [{ supported_parameters: { input_references: { max: limit } } }] });
  });
  const support = async () => (await getModelPreferences()).library.filter(row => row.providerId === "openrouter")
    .map(row => [row.modelId, row.endpointImageInput, row.supportsImageInput]).sort();
  process.env.OPENROUTER_API_KEY = "offline-images-first";
  const first = await getCatalog("openrouter", "image", true);
  assert.deepEqual(first.models.map(row => row.endpointImageInput), [true, true]);
  await addModel(a);
  await addModel(b);
  assert.deepEqual(endpoints, ["Bearer offline-images-first", "Bearer offline-images-first"]);
  assert.deepEqual(await support(), [[a.modelId, true, true], [b.modelId, true, true]]);
  const defaults = (await getModelPreferences()).image;
  process.env.OPENROUTER_API_KEY = "offline-images-second";
  offline = true;
  assert.equal((await getCatalog("openrouter", "image", true)).failure, "http");
  assert.deepEqual(await support(), [[a.modelId, null, false], [b.modelId, null, false]]);
  offline = false;
  data = [{ id: b.modelId }];
  limit = 0;
  assert.equal((await getCatalog("openrouter", "image", true)).libraryChanged, true);
  await addModel(b);
  assert.deepEqual(await support(), [[a.modelId, null, false], [b.modelId, false, false]]);
  limit = 1;
  await getCatalog("openrouter", "image", true);
  assert.deepEqual(await support(), [[a.modelId, null, false], [b.modelId, true, true]]);
  assert.deepEqual((await getModelPreferences()).image, defaults);
  assert.ok(!JSON.stringify(await getModelPreferences()).includes(credentialRevision("openrouter")!));
});

test("a price-only endpoint response keeps confirmed image editing until an explicit change", async t => {
  process.env.OPENROUTER_API_KEY = "offline-editor";
  t.after(() => { process.env.OPENROUTER_API_KEY = ""; });
  const ref = { providerId: "openrouter", modelId: "example/editor" } as const;
  const editing = (max: number) => ({ supported_parameters: { input_references: { max } } });
  const prices = { pricing: [{ billable: "output_image", unit: "image", cost_usd: 0.04 }] };
  let endpoints: unknown[] = [editing(2)];
  t.mock.method(globalThis, "fetch", async url => String(url).endsWith("/endpoints") ? Response.json({ endpoints })
    : Response.json({ data: [{ id: ref.modelId, supported_parameters: { input_references: { min: 1, max: 2 } } }] }));
  await getCatalog("openrouter", "image", true);
  assert.equal((await addModel(ref)).data.endpointImageInput, true);
  const saved = async () => (await getModelPreferences()).library.find(item => item.modelId === ref.modelId)?.endpointImageInput;
  for (const partial of [[prices], [editing(0), prices]]) {
    endpoints = partial;
    const row = (await getCatalog("openrouter", "image", true)).models[0];
    assert.equal(row.priceInfo?.rates[0].costUsd, "0.04");
    assert.equal(row.endpointImageInput, null);
    assert.equal(await saved(), true);
  }
  endpoints = [editing(0)];
  await getCatalog("openrouter", "image", true);
  assert.equal(await saved(), false);
});

test("adding an image mode after changing credentials cannot override independent chat metadata", async t => {
  await db.workspacePreference.deleteMany();
  t.after(() => { process.env.OPENROUTER_API_KEY = ""; });
  const ref = { providerId: "openrouter", modelId: "example/dual" } as const;
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).endsWith("/endpoints")) return Response.json({ endpoints: [{ supported_parameters: { input_references: true } }] });
    if (String(url).endsWith("/images/models")) return Response.json({ data: [{ id: ref.modelId }] });
    return Response.json({ data: [{ id: ref.modelId, context_length: 8192, supported_parameters: ["tools"],
      architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: { prompt: "0.000001" } }] });
  });
  process.env.OPENROUTER_API_KEY = "offline-chat";
  await getCatalog("openrouter", "chat", true);
  await addModel(ref);
  process.env.OPENROUTER_API_KEY = "offline-image";
  await getCatalog("openrouter", "image", true);
  const { data } = await addModel(ref);
  assert.deepEqual(data.modes, ["chat", "image"]);
  assert.equal(data.endpointImageInput, true);
  assert.equal(data.supportsImageInput, false);
  assert.equal(data.supportsTools, true);
  assert.equal(data.contextLength, 8192);
  assert.deepEqual(data.pricing, { prompt: "0.000001" });
});

for (const changed of [false, true]) test("a delayed editing check cannot override a newer directory, key changed=" + changed, async t => {
  await db.workspacePreference.deleteMany();
  process.env.OPENROUTER_API_KEY = "offline-delayed";
  t.after(() => { process.env.OPENROUTER_API_KEY = ""; });
  const ref = { providerId: "openrouter", modelId: "example/late" } as const;
  let probes = 0;
  const response = (max: number) => Response.json({ endpoints: [{ supported_parameters: { input_references: { max } } }] });
  t.mock.method(globalThis, "fetch", async url => {
    if (!String(url).endsWith("/endpoints")) return Response.json({ data: [{ id: ref.modelId }] });
    if (++probes === 1) return new Response(null, { status: 503 });
    if (probes === 2) {
      if (changed) process.env.OPENROUTER_API_KEY = "offline-newer";
      await getCatalog("openrouter", "image", true);
      return response(3);
    }
    return response(0);
  });
  await getCatalog("openrouter", "image", true);
  if (changed) {
    await assert.rejects(addModel(ref), { code: "CONFLICT" });
    assert.deepEqual((await getModelPreferences()).library, []);
  }
  assert.equal((await addModel(ref)).data.endpointImageInput, false);
  assert.equal(probes, 3);
});

test("adding one current editor cannot rebind other unversioned or anonymous capabilities", async t => {
  const { defaultModelPreferences } = await import("@/lib/models/preferences-schema");
  const network = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await db.workspacePreference.deleteMany();
  process.env.OPENROUTER_API_KEY = "";
  t.after(() => { process.env.OPENROUTER_API_KEY = ""; });
  const legacy = defaultModelPreferences();
  const now = new Date().toISOString();
  const prior = { providerId: "openrouter", modelId: "example/old" } as const;
  legacy.library = [{ ...prior, name: "Older editor", description: "", modes: ["image"], supportsImageInput: true,
    endpointImageInput: true, supportsTools: false, contextLength: null, pricing: {}, addedAt: now, lastSeenAt: now }];
  await db.workspacePreference.create({ data: { id: "local", settings: legacy } });
  const inputs = async () => (await getModelPreferences()).library.map(item => item.endpointImageInput);
  assert.deepEqual(await inputs(), [true]);
  process.env.OPENROUTER_API_KEY = "offline-replacement";
  assert.deepEqual(await inputs(), [null]);
  const next = { ...prior, modelId: "example/new" };
  const models = { revision: catalogRevision("openrouter")!, rows: [{ ...legacy.library[0], ...next, outputs: ["image"] }] };
  const where = { providerId: "openrouter", mode: "image" };
  await db.modelCatalogSnapshot.upsert({ where: { providerId_mode: where }, create: { ...where, models }, update: { models } });
  await addModel(next);
  assert.deepEqual(await inputs(), [null, true]);
  process.env.OPENROUTER_API_KEY = "";
  assert.deepEqual(await inputs(), [null, null]);
  assert.equal(network.mock.callCount(), 0);
});
