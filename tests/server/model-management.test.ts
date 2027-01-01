import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, beforeEach, test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { MockLanguageModelV3 } from "ai/test";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { CatalogState } from "@/lib/models/catalog";
import type { CatalogFailureReason } from "@/lib/models/providers";
import type { ModelRef } from "@/lib/models/preferences-schema";
import { createTestDatabase } from "../helpers/database";
import { skipRetryWaits } from "../helpers/retry-waits";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, IMAGE_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
const cleanup=createTestDatabase(); process.env.RIA_TEST_PROVIDER="1";
const {db}=await import("@/db");
const {catalogRevision}=await import("@/lib/models/catalog-snapshot");
const {getModelPreferences,saveModelPreferences,removeModel,withModelLease}=await import("@/lib/models/preferences");
const { preferenceChanges, refreshPreferences } = await import("@/lib/models/preference-edits");
const {preferredModel}=await import("@/lib/models/preferences");
const {defaultModelPreferences,providerIds,modelRefSchema,upgradeModelPreferences}=await import("@/lib/models/preferences-schema");
const {listModelProviders,getModelProvider}=await import("@/lib/models/providers");
const usageCostModule=await import("@/lib/models/usage");
const {usageCost,recordModelAttempt,usageSummary}=usageCostModule;
const {observeLanguageModel,clearChatDegradations,DEGRADED_FOR_MS}=await import("@/lib/models/observe-language");
const {getChatModel:resolveChatModel}=await import("@/lib/ai/client");
// The test loader resolves `@/lib/ai/client` to the mock provider, which hands
// back the already-seeded test model and takes no reference to look up.
const getChatModel=resolveChatModel as unknown as (ref?:ModelRef)=>ReturnType<typeof resolveChatModel>;
const {protectDataOperation}=await import("@/lib/server/data-operations"), {requireLocalWorkspace}=await import("@/lib/local/workspace");
const {getImageModel,providerState,resetProviderState,testPng}=await import("../helpers/model-provider");
const imageRoute=await import("@/app/api/image/route");
const models=await import("@/app/api/models/route"), usageRoute=await import("@/app/api/usage/route");
const catalogRoute=await import("@/app/api/models/catalog/route"), libraryRoute=await import("@/app/api/models/library/route");
const {reindexStaleEmbeddings,staleEmbeddingSummary}=await import("@/lib/knowledge/entry-reindex");
const ref=(modelId)=>({providerId:"openrouter" as const,modelId});
// A model reference names a provider by id, so the fixtures' plain object
// literals are stated as the same reference the schema parses.
const chatModelRef=CHAT_MODEL_REF as ModelRef;
// A stored catalog row, as `addModel` reads it back from the snapshot table.
const catalogRow=(modelId,modes)=>({providerId:"openrouter",modelId,name:modelId,description:"",modes,supportsImageInput:false,endpointImageInput:null,supportsTools:false,contextLength:null,pricing:{}});
const storeSnapshot=(mode,rows)=>{
  const snapshot={fetchedAt:new Date(),models:{revision:catalogRevision("openrouter"),rows}};
  return db.modelCatalogSnapshot.upsert({where:{providerId_mode:{providerId:"openrouter",mode}},create:{providerId:"openrouter",mode,...snapshot},update:snapshot});
};
const addCatalogModel=async(modelId,modes)=>{await storeSnapshot(modes[0],[catalogRow(modelId,modes)]);await (await import("@/lib/models/preferences")).addModel(ref(modelId));};
let user,cookie;
const req=(path,method="GET",body?,session=cookie,headers={})=>new NextRequest(`http://localhost${path}`,{method,headers:{cookie:session,"content-type":"application/json",...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
const payload=async(response,status=200)=>{assert.equal(response.status,status,await response.clone().text());return response.json();};
beforeEach(async (t: TestContext) => {t.mock.method(console,"error",()=>{});globalThis.__riaRateLimitStore?.clear();clearChatDegradations();cookie = localAccessCookie();
await db.message.deleteMany({});
await db.chat.deleteMany({});
await db.memory.deleteMany({});
await db.modelRequest.deleteMany({});
await db.modelCatalogSnapshot.deleteMany({});
await db.workspacePreference.deleteMany({});
await db.scheduledJob.deleteMany({});
await db.knowledgeDocument.deleteMany({});
await db.mediaAsset.deleteMany({});
process.env.OPENROUTER_API_KEY="offline-placeholder";resetProviderState();await seedTestModelPreferences(db);});
after(async()=>{await db.$disconnect();cleanup();});
test("model preferences persist in the workspace and reject unavailable models, duplicate fallbacks and invalid prices",async()=>{
  const settings=await getModelPreferences();settings.chat.model=ref("google/gemini-3-flash-preview");settings.chat.fallback=ref("anthropic/claude-opus-4.6");settings.defaultMode="image";
  await payload(await models.PUT(req("/api/models","PUT",settings)));await db.$disconnect();assert.deepEqual((await payload(await models.GET(req("/api/models")))).data,settings);
  for(const changed of [{...settings,chat:{model:ref("removed/model"),fallback:null}},{...settings,chat:{model:settings.chat.model,fallback:settings.chat.model}},{...settings,rates:{"openrouter:model":{inputPerMillion:-1,outputPerMillion:null,perRequest:null}}}]) assert.equal((await models.PUT(req("/api/models","PUT",changed))).status,400);assert.deepEqual(await getModelPreferences(),settings);
  // The library is owned by the add/remove endpoints, so a settings write
  // cannot smuggle an entry in: the stored library is the one that is kept.
  await payload(await models.PUT(req("/api/models","PUT",{...settings,library:[...settings.library,{...settings.library[0],modelId:"smuggled/model"}]})));
  assert.deepEqual((await getModelPreferences()).library,settings.library);
});
const patchPreferences = (changes: unknown[]) => models.PATCH(req("/api/models", "PATCH", { changes }));

test("home reads only the chat default flag without querying catalogs or usage", async t => {
  const url = "/api/models?view=chat-default";
  await payload(await models.GET(req(url, "GET", undefined, "")), 401);
  // Prisma delegates expose their methods through a proxy, without own descriptors.
  const { findUnique, findMany } = db.modelCatalogSnapshot;
  const { groupBy } = db.modelRequest;
  const individualCatalog = t.mock.fn(findUnique);
  const catalogs = t.mock.fn(findMany);
  const failures = t.mock.fn(groupBy);
  t.after(() => {
    db.modelCatalogSnapshot.findUnique = findUnique;
    db.modelCatalogSnapshot.findMany = findMany;
    db.modelRequest.groupBy = groupBy;
  });
  db.modelCatalogSnapshot.findUnique = individualCatalog;
  db.modelCatalogSnapshot.findMany = catalogs;
  db.modelRequest.groupBy = failures;
  const response = await models.GET(req(url));
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  assert.deepEqual(await payload(response), { data: { hasModel: true } });
  await db.workspacePreference.deleteMany({});
  assert.deepEqual(await payload(await models.GET(req(url))), { data: { hasModel: false } });
  assert.equal(catalogs.mock.callCount(), 0);
  assert.equal(individualCatalog.mock.callCount(), 0);
  assert.equal(failures.mock.callCount(), 0);
  await payload(await models.GET(req("/api/models")));
  assert.equal(catalogs.mock.callCount(), 1, "one snapshot read for all providers");
  assert.equal(individualCatalog.mock.callCount(), 0);
  assert.equal(failures.mock.callCount(), 0, "unscoped usage history is never an access check");
});

test("independent edits merge from one snapshot, conflicting edits fail as a unit and retries are idempotent", async () => {
  const base = await getModelPreferences();
  const days = preferenceChanges(base, { backupRetentionDays: 45 });
  const budget = preferenceChanges(base, { callLimits: { backgroundDailyCalls: 12 } });
  const responses = await Promise.all([patchPreferences(days), patchPreferences(budget)]);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  await payload(await patchPreferences(days));
  await payload(await patchPreferences(preferenceChanges(base, { backupMaxCount: 8, backupRetentionDays: 60 })), 409);
  const merged = await getModelPreferences();
  assert.deepEqual(merged, { ...base, backupRetentionDays: 45, callLimits: { ...base.callLimits, backgroundDailyCalls: 12 } });

  const rivals = await Promise.all([5, 7].map(backupMaxCount => patchPreferences(preferenceChanges(base, { backupMaxCount }))));
  assert.deepEqual(rivals.map(response => response.status).sort(), [200, 409]);
  assert.equal((await getModelPreferences()).backupMaxCount, rivals[0].ok ? 5 : 7);
});

test("a library refresh keeps the original conflict check except for this window's own defaults", async () => {
  const base = defaultModelPreferences();
  const draft = { ...base, chat: { model: ref("chosen"), fallback: null }, backupRetentionDays: 44 };
  const latest = { ...base, chat: { model: ref("auto"), fallback: null }, backupRetentionDays: 60 };
  const external = refreshPreferences(base, draft, latest);
  assert.deepEqual(preferenceChanges(external.base, external.draft), preferenceChanges(base, draft));
  const local = refreshPreferences(base, draft, latest, { defaulted: ["chat"] });
  assert.deepEqual(local.base.chat.model, ref("auto"));
  assert.deepEqual(local.draft.chat.model, ref("chosen"));
  assert.equal(local.base.backupRetentionDays, base.backupRetentionDays);
  const removed = refreshPreferences(local.base, local.draft, base, { removed: ref("auto") });
  assert.equal(removed.base.chat.model, null);
  assert.deepEqual(removed.draft.chat.model, ref("chosen"));
});

test("rate and context edits to one provider-qualified model preserve each other's fields", async () => {
  const key = "openrouter:vendor/model-1.5:free";
  const base = await getModelPreferences();
  const first = preferenceChanges(base, {
    rates: { [key]: { inputPerMillion: 2, outputPerMillion: null, perRequest: null } },
    contextLimits: { [key]: { contextLength: 8192, maxOutputTokens: null } },
  });
  const second = preferenceChanges(base, {
    rates: { [key]: { inputPerMillion: null, outputPerMillion: 6, perRequest: null } },
    contextLimits: { [key]: { contextLength: null, maxOutputTokens: 1024 } },
  });
  await payload(await patchPreferences(first));
  await payload(await patchPreferences(second));
  const merged = await getModelPreferences();
  assert.deepEqual(merged.rates[key], { inputPerMillion: 2, outputPerMillion: 6, perRequest: null });
  assert.deepEqual(merged.contextLimits[key], { contextLength: 8192, maxOutputTokens: 1024 });
  const clear = preferenceChanges(merged, { rates: { [key]: { ...merged.rates[key], inputPerMillion: null } } });
  assert.deepEqual((await payload(await patchPreferences(clear))).data.rates[key], { ...merged.rates[key], inputPerMillion: null });
});

test("clearing already absent rate and context fields does not consume map capacity", async () => {
  const base = await getModelPreferences();
  for (let i = 0; i < 100; i++) {
    base.rates["openrouter:" + i] = { inputPerMillion: 1, outputPerMillion: 2, perRequest: null };
    base.contextLimits["openrouter:" + i] = { contextLength: 8192, maxOutputTokens: null };
  }
  await saveModelPreferences(base);
  const { data } = await payload(await patchPreferences([
    { path: ["rates", "openrouter:removed", "inputPerMillion"], before: 1, after: null },
    { path: ["contextLimits", "openrouter:removed", "contextLength"], before: 8192, after: null },
    { path: ["backupRetentionDays"], before: base.backupRetentionDays, after: 45 },
  ]));
  assert.deepEqual(data.rates, base.rates);
  assert.deepEqual(data.contextLimits, base.contextLimits);
  assert.equal(data.backupRetentionDays, 45);
});

test("clearing the last rate or context override frees space for another model, including in older settings", async () => {
  const base = await getModelPreferences();
  const emptyRate = { inputPerMillion: null, outputPerMillion: null, perRequest: null };
  const automatic = { contextLength: null, maxOutputTokens: null };
  for (let i = 0; i < 100; i++) {
    const key = "openrouter:" + i;
    base.rates[key] = { ...emptyRate, inputPerMillion: i === 0 ? null : 1 };
    base.contextLimits[key] = { ...automatic, contextLength: i === 0 ? null : 8192 };
  }
  base.rates["openrouter:2"].cacheReadPerMillion = 0;
  base.contextLimits["openrouter:2"].maxOutputTokens = 1024;
  await saveModelPreferences(base);
  const edits = preferenceChanges(base, {
    rates: {
      "openrouter:a": { ...emptyRate, perRequest: 0 }, "openrouter:b": { ...emptyRate, inputPerMillion: 2 },
      "openrouter:1": emptyRate, "openrouter:2": { ...emptyRate, cacheReadPerMillion: 0 },
    },
    contextLimits: {
      "openrouter:a": { ...automatic, maxOutputTokens: 512 }, "openrouter:b": { ...automatic, contextLength: 4096 },
      "openrouter:1": automatic, "openrouter:2": { ...automatic, maxOutputTokens: 1024 },
    },
  });
  const { data } = await payload(await patchPreferences(edits));
  for (const map of [data.rates, data.contextLimits]) {
    assert.equal(Object.keys(map).length, 100);
    assert.equal(map["openrouter:0"], undefined);
    assert.equal(map["openrouter:1"], undefined);
  }
  assert.deepEqual(data.rates["openrouter:2"], { ...emptyRate, cacheReadPerMillion: 0 });
  assert.deepEqual(data.contextLimits["openrouter:2"], { ...automatic, maxOutputTokens: 1024 });
  assert.equal(data.rates["openrouter:a"].perRequest, 0);
  assert.deepEqual((await payload(await patchPreferences(edits))).data, data);
  assert.deepEqual(await getModelPreferences(), data);
  await payload(await patchPreferences([{ path: ["rates", "openrouter:1", "inputPerMillion"], before: 1, after: 2 }]), 409);
  await payload(await patchPreferences([{ path: ["rates", "openrouter:c", "inputPerMillion"], before: null, after: 2 }]), 400);
  assert.deepEqual(await getModelPreferences(), data);
});

test("a library larger than the write limit stays on the server through additions, removals and stale edits", async () => {
  const base = await getModelPreferences();
  base.library.push(...Array.from({ length: 80 }, (_, i) => ({
    ...base.library[0], modelId: "large/" + i, description: "x".repeat(1800),
  })));
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: base } });
  await payload(await models.PUT(req("/api/models", "PUT", base)), 413);
  const changes = preferenceChanges(base, { ...base, backupRetentionDays: 42 });
  assert.deepEqual(changes, [{ path: ["backupRetentionDays"], before: base.backupRetentionDays, after: 42 }]);
  await addCatalogModel("new/chat", ["chat"]);
  await removeModel(CHAT_MODEL_REF);
  const { data } = await payload(await patchPreferences(changes));
  assert.equal(data.backupRetentionDays, 42);
  assert.equal(data.chat.model, null);
  assert.ok(data.library.some(item => item.modelId === "new/chat"));
  assert.ok(!data.library.some(item => item.modelId === CHAT_MODEL_REF.modelId));
  await payload(await patchPreferences(preferenceChanges(base, { chat: { ...base.chat, model: ref("new/chat") } })), 409);
  await payload(await patchPreferences([{ path: ["chat", "model"], before: null, after: CHAT_MODEL_REF }]), 400);
  assert.deepEqual(await getModelPreferences(), data);
});

test("preference patches respect local access, workspace replacement, size and the editable field set", async () => {
  const base = await getModelPreferences();
  const change = { path: ["backupMaxCount"], before: base.backupMaxCount, after: 5 };
  const body = { changes: [change] };
  await payload(await models.PATCH(req("/api/models", "PATCH", body, "")), 401);
  await payload(await models.PATCH(req("/api/models", "PATCH", body, cookie, { origin: "https://outside.invalid" })), 403);
  await payload(await models.PATCH(req("/api/models", "PATCH", body, cookie, { "X-RiA-Workspace": randomUUID() })), 409);
  await payload(await patchPreferences([{ ...change, after: "x".repeat(128 * 1024) }]), 413);
  for (const path of [["version"], ["library"], ["legacyCandidates"], ["chat", "model", "modelId"],
    ["rates", "constructor", "perRequest"], ["callLimits", "unlisted"]]) {
    await payload(await patchPreferences([change, { path, before: null, after: 1 }]), 400);
  }
  await payload(await patchPreferences([change, change]), 400);
  await payload(await patchPreferences([change, { path: ["chat", "fallback"], before: null, after: base.chat.model }]), 400);
  await payload(await patchPreferences([change, { path: ["callLimits", "maxConcurrent"], before: base.callLimits.maxConcurrent, after: 0 }]), 400);
  assert.deepEqual(await getModelPreferences(), base);
});

test("only selecting a new embedding model starts indexing, including when a settings write is retried", async () => {
  const { documentIndexingSettled } = await import("@/lib/documents/auto-index");
  const embed = ref("example/embedding");
  await addCatalogModel(embed.modelId, ["embedding"]);
  await db.memory.create({ data: { key: "Initial", value: "First text", score: 0.5 } });
  const selection = preferenceChanges(await getModelPreferences(), { embedding: embed });
  await payload(await patchPreferences(selection));
  await documentIndexingSettled();
  assert.deepEqual(providerState.embeddingCalls, [["Initial First text"]]);
  await db.memory.create({ data: { key: "Pending", value: "Second text", score: 0.5 } });
  await payload(await patchPreferences(selection));
  await documentIndexingSettled();
  const base = await getModelPreferences();
  await payload(await patchPreferences(preferenceChanges(base, { backupMaxCount: 5 })));
  await documentIndexingSettled();
  const current = await getModelPreferences();
  await payload(await models.PUT(req("/api/models", "PUT", { ...current, defaultMode: "image" })));
  await documentIndexingSettled();
  assert.equal((await staleEmbeddingSummary()).stale, 1);
  assert.equal(providerState.embeddingCalls.length, 1);
  await addCatalogModel("example/replacement", ["embedding"]);
  await payload(await models.PUT(req("/api/models", "PUT", { ...await getModelPreferences(), embedding: ref("example/replacement") })));
  await documentIndexingSettled();
  assert.equal((await staleEmbeddingSummary()).stale, 0);
  assert.deepEqual(providerState.embeddingCalls.slice(1).flat().sort(), ["Initial First text", "Pending Second text"]);
});

test("a preference edit during a legacy upgrade preserves the migrated candidates and the saved change", async t => {
  const id = "m".repeat(200);
  const rate = { inputPerMillion: 1, outputPerMillion: 3, perRequest: null };
  const legacy = {
    version: 1, defaultMode: "chat", rates: { [id]: rate }, backupRetentionDays: 30, backupMaxCount: 10,
    chat: { modelId: "old/chat", fallbackId: null }, image: { modelId: "old/image", fallbackId: null }, video: { modelId: "old/video", fallbackId: null },
  };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: legacy } });
  // Hold the old read until a writer has both migrated the row and saved the edit.
  const read = db.workspacePreference.findMany;
  t.after(() => { db.workspacePreference.findMany = read; });
  db.workspacePreference.findMany = (async args => {
    db.workspacePreference.findMany = read;
    const snapshot = await read.call(db.workspacePreference, args);
    await payload(await patchPreferences([{ path: ["backupRetentionDays"], before: 30, after: 42 }]));
    return snapshot;
  }) as typeof read;
  const data = await getModelPreferences();
  assert.equal(data.version, 4);
  assert.equal(data.chat.model, null);
  assert.deepEqual(data.legacyCandidates[0], { mode: "chat", ref: ref("old/chat") });
  assert.equal(data.backupRetentionDays, 42);
  assert.deepEqual(await getModelPreferences(), data);
  const key = "openrouter:" + id;
  assert.deepEqual(data.rates[key], rate);
  await payload(await patchPreferences(preferenceChanges(data, { rates: { [key]: { ...rate, perRequest: 2 } } })));
  assert.equal((await getModelPreferences()).rates[key].perRequest, 2);
});

test("existing preferences default to 12 image requests and the API validates updates", async () => {
  const settings = await getModelPreferences();
  const { imageRequestsPerMinute, ...legacyLimits } = settings.callLimits;
  assert.equal(imageRequestsPerMinute, 12);
  await db.workspacePreference.update({
    where: { id: "local" },
    data: { settings: { ...settings, callLimits: legacyLimits } },
  });
  const current = (await payload(await models.GET(req("/api/models")))).data;
  assert.deepEqual(current.callLimits, { ...legacyLimits, imageRequestsPerMinute: 12 });

  for (const limit of [0, 1.5, 1001]) {
    await payload(await models.PUT(req("/api/models", "PUT", {
      ...current, callLimits: { ...current.callLimits, imageRequestsPerMinute: limit },
    })), 400);
  }
  const changedLimits = { ...current.callLimits, imageRequestsPerMinute: 18 };
  await payload(await models.PUT(req("/api/models", "PUT", { ...current, callLimits: changedLimits })));
  assert.deepEqual((await payload(await models.GET(req("/api/models")))).data.callLimits, changedLimits);
});
test("every registered provider id is one a stored model reference may name",()=>{
  assert.deepEqual(listModelProviders().map(provider=>provider.id),providerIds);
  for(const providerId of providerIds) {
    const ref = {providerId, modelId:"shared-id"};
    assert.deepEqual(modelRefSchema.parse(JSON.parse(JSON.stringify(ref))),ref);
    assert.equal(getModelProvider(providerId).id,providerId);
  }
  assert.throws(()=>getModelProvider("unknown"),/Unknown model provider/);
});
test("new installations start empty and old saved model IDs migrate only as candidates",async()=>{
  const empty=defaultModelPreferences();
  assert.deepEqual(empty.library,[]);assert.equal(empty.chat.model,null);assert.equal(empty.image.model,null);assert.equal(empty.embedding,null);
  const old={version:1,defaultMode:"chat",chat:{modelId:"old/chat",fallbackId:"old/fallback"},image:{modelId:"old/image",fallbackId:null},video:{modelId:"old/video",fallbackId:null},rates:{},backupRetentionDays:30,backupMaxCount:10};
  const upgraded=upgradeModelPreferences(old,"old/embed");
  assert.equal(upgraded.chat.model,null);assert.equal(upgraded.chat.fallback,null);assert.equal(upgraded.embedding,null);
  assert.deepEqual(upgraded.legacyCandidates.map(candidate=>candidate.ref),[ref("old/chat"),ref("old/fallback"),ref("old/image"),ref("old/embed")]);
  assert.deepEqual(upgraded.legacyCandidates.map(candidate=>candidate.mode),["chat","chat","image","embedding"]);
  assert.equal(upgraded.embedding,null);
});
test("the library era upgrades to provider-qualified references instead of losing them",()=>{
  // Version 2 is not a guess: every model in it was reached through OpenRouter,
  // so the conversion is a relabelling and the selections stay active.
  const library=[{providerId:"openrouter",modelId:"anthropic/claude-opus-4.6",name:"Claude",description:"",modes:["chat","embedding"],supportsImageInput:false,endpointImageInput:null,supportsTools:true,contextLength:null,pricing:{},addedAt:new Date().toISOString(),lastSeenAt:new Date().toISOString()}];
  const v2={version:2,defaultMode:"chat",chat:{modelId:"anthropic/claude-opus-4.6",fallbackId:null},image:{modelId:null,fallbackId:null},video:{modelId:null,fallbackId:null},embeddingModelId:"anthropic/claude-opus-4.6",library,
    rates:{"anthropic/claude-opus-4.6":{inputPerMillion:3,outputPerMillion:15,perRequest:null}},backupRetentionDays:30,backupMaxCount:10};
  const upgraded=upgradeModelPreferences(v2);
  assert.equal(upgraded.version,4);
  assert.deepEqual(upgraded.chat,{model:ref("anthropic/claude-opus-4.6"),fallback:null});
  assert.deepEqual(upgraded.image,{model:null,fallback:null});
  assert.deepEqual(upgraded.embedding,ref("anthropic/claude-opus-4.6"));
  assert.deepEqual(upgraded.library,library);
  // Rates are keyed by provider and model, so a bare key from the old era is
  // prefixed rather than silently dropped.
  assert.deepEqual(upgraded.rates,{"openrouter:anthropic/claude-opus-4.6":{inputPerMillion:3,outputPerMillion:15,perRequest:null}});
  // A key that already carried a provider is left exactly as it is.
  const kept=upgradeModelPreferences({...v2,rates:{"openrouter:anthropic/claude-opus-4.6":{inputPerMillion:3,outputPerMillion:15,perRequest:null}}});
  assert.deepEqual(Object.keys(kept.rates),["openrouter:anthropic/claude-opus-4.6"]);
  // Reading an unsupported version is refused rather than silently reset.
  assert.throws(()=>upgradeModelPreferences({version:9}),/Unsupported model preference schema/);
});
test("a stored version 1 or 2 workspace upgrades in place on read",async()=>{
  const libraryEntry={providerId:"openrouter",modelId:CHAT_MODEL_REF.modelId,name:"Chat",description:"",modes:["chat"],supportsImageInput:false,endpointImageInput:null,supportsTools:true,contextLength:null,pricing:{},addedAt:new Date().toISOString(),lastSeenAt:new Date().toISOString()};
  for(const [settings,expected] of [
    // Version 1 predates the library, so the id cannot become an active
    // selection; it is preserved as a migration candidate.
    [{version:1,defaultMode:"chat",chat:{modelId:CHAT_MODEL_REF.modelId,fallbackId:null},image:{modelId:"old/image",fallbackId:null},video:{modelId:"old/video",fallbackId:null},rates:{},backupRetentionDays:30,backupMaxCount:10},{model:null,candidates:["anthropic/claude-opus-4.6","old/image"].map(ref)}],
    // Version 2 is a relabelling of a workspace that already had the model
    // added, so the selection stays active.
    [{version:2,defaultMode:"chat",chat:{modelId:CHAT_MODEL_REF.modelId,fallbackId:null},image:{modelId:null,fallbackId:null},video:{modelId:null,fallbackId:null},embeddingModelId:null,library:[libraryEntry],rates:{},backupRetentionDays:30,backupMaxCount:10},{model:CHAT_MODEL_REF,candidates:[]}],
  ]) {
    await db.workspacePreference.upsert({where:{id:"local"},create:{id:"local",settings},update:{settings}});
    const read=await getModelPreferences();
    assert.equal(read.version,4);
    assert.deepEqual(read.chat.model,expected.model);
    assert.deepEqual(read.legacyCandidates.map(candidate=>candidate.ref),expected.candidates);
    // The upgrade is persisted, so the next read is an ordinary version 4 read. A setting left unset is not written.
    const {auxiliary:unset,callLimits:{imageRequestsPerMinute,...callLimits},...written}=read;
    assert.equal(unset,null);
    assert.equal(imageRequestsPerMinute,12);
    assert.deepEqual((await db.workspacePreference.findUnique({where:{id:"local"}})).settings,{...written,callLimits});
  }
});
test("model settings endpoints reject retired selections without rewriting the workspace", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected request"); });
  const current = await getModelPreferences();
  const movie = ref("old/movie");
  const legacy = {
    ...current, version: 3, defaultMode: "video", video: { model: movie, fallback: null },
    library: [...current.library, { ...current.library[0], ...movie, modes: ["video"] }],
  };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: legacy } });
  assert.deepEqual((await payload(await models.GET(req("/api/models")))).data, current);
  await payload(await models.PUT(req("/api/models", "PUT", legacy)), 400);
  await payload(await models.PUT(req("/api/models", "PUT", { ...current, defaultMode: "video" })), 400);
  await payload(await patchPreferences([{ path: ["video", "model"], before: null, after: movie }]), 400);
  await payload(await patchPreferences([{ path: ["defaultMode"], before: "chat", after: "video" }]), 400);
  assert.deepEqual(await getModelPreferences(), current);
  assert.equal(fetch.mock.callCount(), 0);
});

test("model removal waits for an active provider lease",async()=>{
  const settings=await getModelPreferences();
  let enteredResolve;const entered=new Promise(resolve=>{enteredResolve=resolve;});
  let release;const gate=new Promise(resolve=>{release=resolve;});
  const lease=withModelLease("chat",settings.chat.model,async()=>{enteredResolve();await gate;return "done";});
  await entered;
  let removed=false;
  const removal=removeModel(settings.chat.model).then(()=>{removed=true;});
  assert.equal(await Promise.race([removal.then(()=> "removed"),new Promise(resolve=>setTimeout(()=>resolve("pending"),50))]),"pending");
  release();
  assert.equal(await lease,"done");
  await removal;
  assert.equal(removed,true);
  assert.equal((await getModelPreferences()).chat.model,null);
});
test("model leases serialize authorization without serializing different model calls",async()=>{
  const settings=await getModelPreferences();
  const other=settings.library.find(item=>item.modes.includes("chat")&&item.modelId!==settings.chat.model.modelId);
  assert.ok(other);
  let entered=0,enteredResolve;const bothEntered=new Promise(resolve=>{enteredResolve=resolve;});
  let releaseFirst,releaseSecond;const firstGate=new Promise(resolve=>{releaseFirst=resolve;}),secondGate=new Promise(resolve=>{releaseSecond=resolve;});
  const enter=async()=>{if(++entered===2)enteredResolve();};
  const first=withModelLease("chat",settings.chat.model,async()=>{await enter();await firstGate;return "first";});
  const second=withModelLease("chat",other,async()=>{await enter();await secondGate;return "second";});
  assert.equal(await Promise.race([bothEntered.then(()=> "entered"),new Promise(resolve=>setTimeout(()=>resolve("blocked"),100))]),"entered");
  const removal=removeModel(settings.chat.model);
  assert.equal(await Promise.race([removal.then(()=> "removed"),new Promise(resolve=>setTimeout(()=>resolve("pending"),50))]),"pending");
  await assert.rejects(withModelLease("chat",settings.chat.model,()=>{throw new Error("provider should not be reached");}),/正在移除|不在“我的模型”/);
  releaseFirst();releaseSecond();
  assert.equal(await first,"first");assert.equal(await second,"second");await removal;
  assert.equal((await getModelPreferences()).chat.model,null);
});
test("removing a model clears only the references that named it",async()=>{
  const target=ref("google/gemini-3-flash-preview");
  const settings=await getModelPreferences();
  const other=settings.library.find(item=>item.modes.includes("image")&&item.modelId!==settings.image.model.modelId);
  await addCatalogModel(target.modelId,["chat","embedding"]);
  const owned=await getModelPreferences();
  owned.chat.fallback=target;
  owned.embedding=target;
  owned.image.fallback={providerId:other.providerId,modelId:other.modelId};
  owned.rates[`openrouter:${target.modelId}`]={inputPerMillion:1,outputPerMillion:2,perRequest:null};
  await saveModelPreferences(owned);
  await payload(await libraryRoute.POST(req("/api/models/library","POST",{action:"remove",model:target})));
  const removed=await getModelPreferences();
  assert.equal(removed.chat.fallback,null);
  assert.equal(removed.embedding,null);
  // The default selections and any other reference are untouched: removal is
  // scoped to the one provider and model that was removed.
  assert.deepEqual(removed.chat.model,CHAT_MODEL_REF);
  assert.deepEqual(removed.image.model,IMAGE_MODEL_REF);
  assert.deepEqual(removed.image.fallback,{providerId:other.providerId,modelId:other.modelId});
  // The lease key is provider and model together, so the other provider's entry
  // with the same name would be a different entry entirely and is not touched.
  assert.ok(removed.library.some(item=>item.modelId===other.modelId));
  assert.ok(!removed.library.some(item=>item.modelId===target.modelId));
  // The model is gone, so it can no longer be removed again.
  assert.equal((await libraryRoute.POST(req("/api/models/library","POST",{action:"remove",model:target}))).status,404);
});
test("a chat model is refused without a request context, not only inside one",async()=>{
  // The membership check used to be skipped when no request context was
  // present, which meant any caller that simply did not come through a route
  // could reach the provider. Admission and recording now apply to every call.
  const unknown=ref("acme/not-added");
  const call=reference=>observeLanguageModel(getChatModel(),reference,()=>getChatModel());
  await assert.rejects(async()=>{await call(unknown).doStream({prompt:[{role:"user",content:[{type:"text",text:"Test"}]}]});},/不在“我的模型”|已从“我的模型”中移除/);
  await assert.rejects(async()=>{await call(unknown).doGenerate({prompt:[{role:"user",content:[{type:"text",text:"Test"}]}]});},/不在“我的模型”/);
  // A model that is in the library is unaffected by the absence of a context:
  // the check is membership, not the presence of a request.
  const allowed=await call(CHAT_MODEL_REF).doStream({prompt:[{role:"user",content:[{type:"text",text:"Test"}]}]});
  const parts=[];for await(const part of allowed.stream)parts.push(part);
  assert.ok(parts.some(part=>part.type==="finish"));
  const recorded = await db.modelRequest.findMany({});
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].source, "unattributed");
  assert.equal(recorded[0].status, "success");
});
test("media provider calls acquire the model lease at the provider boundary",async()=>{
  const settings=await getModelPreferences();
  let enteredResolve;const entered=new Promise(resolve=>{enteredResolve=resolve;});
  let release;const gate=new Promise(resolve=>{release=resolve;});
  providerState.imageEntered=enteredResolve;providerState.imageGate=gate;
  const request=imageRoute.POST(req("/api/image","POST",{prompt:"Lease boundary"}));
  await entered;
  let removed=false;
  const removal=removeModel(settings.image.model).then(()=>{removed=true;});
  try { assert.equal(await Promise.race([removal.then(()=> "removed"),new Promise(resolve=>setTimeout(()=>resolve("pending"),50))]),"pending"); }
  finally { release(); providerState.imageGate=undefined; }
  assert.equal((await request).status,200);
  await removal;
  assert.equal(removed,true);
});
test("usage cost distinguishes provider values, configured estimates and unknown or zero values",()=>{
  const rate={inputPerMillion:2,outputPerMillion:4,perRequest:0.05};
  assert.equal(usageCost("chat",{inputTokens:{total:1000},outputTokens:{total:500}},{},rate).costUsd,0.004);
  assert.equal(usageCost("image",undefined,{},rate).costUsd,0.05);
  assert.deepEqual(
    [0, 0.047].map(requestCost => {
      const measured = usageCost("image", undefined, { openrouter: { images: [{ requestCost }] } }, rate);
      return [measured.costUsd, measured.costSource];
    }),
    [[0, "provider"], [0.047, "provider"]],
    "reported image charges take precedence over the configured estimate",
  );
  assert.equal(usageCost("chat",{inputTokens:2,outputTokens:2},{openrouter:{cost:0}},rate).costUsd,0);
  assert.equal(usageCost("chat",{},{}).costUsd,null);
  assert.equal(usageCost("embedding",{tokens:1000},{},rate).costUsd,0.002);
});
// The mock streams carry exactly the parts these assertions read. The provider
// contract also asks for a per-token usage breakdown that no assertion here
// inspects, so the fixture parts are asserted to it at the stream boundary.
type StreamPartFixture = Record<string, any>;
const finish={type:"finish",finishReason:{unified:"stop" as const,raw:undefined},usage:{inputTokens:{total:10,noCache:undefined,cacheRead:undefined,cacheWrite:undefined},outputTokens:{total:3,text:undefined,reasoning:undefined}}};
async function languageCall(chunks?:StreamPartFixture[],{tools,abort,status=503,prompt=[{role:"user",content:[{type:"text",text:"Test"}]}]}:{tools?:boolean;abort?:boolean;status?:number;prompt?:LanguageModelV3Prompt}={}) {
  let backupCalls=0;
  const backup=new MockLanguageModelV3({doStream:async()=>{backupCalls++;return {stream:new ReadableStream({start(controller){for(const part of [{type:"stream-start",warnings:[]},{type:"text-start",id:"b"},{type:"text-delta",id:"b",delta:"Backup answer"},{type:"text-end",id:"b"},finish]) controller.enqueue(part as LanguageModelV3StreamPart);controller.close();}})};}});
  const failure=Object.assign(new Error("synthetic upstream failure"),{statusCode:status});
  const primary=new MockLanguageModelV3({doStream:async()=>({stream:new ReadableStream({start(controller){for(const part of (chunks??[{type:"stream-start",warnings:[]},{type:"error",error:failure}]))controller.enqueue(part as LanguageModelV3StreamPart);controller.close();}})})});
  const endpoint=protectDataOperation(async request=>{
    await requireLocalWorkspace(request);
    const model=observeLanguageModel(primary,chatModelRef,()=>backup);
    try {
      const result=await model.doStream({prompt,...(tools?{tools:[{type:"function",name:"task",inputSchema:{}}]}:{}),...(abort?{abortSignal:AbortSignal.abort()}: {})});
      const parts=[];for await(const part of result.stream)parts.push(part);return Response.json({parts});
    } catch {return Response.json({failed:true},{status:502});}
  });
  const response=await endpoint(req("/api/chat","POST",{}));return {response,backupCalls};
}
test("chat fallback is opt-in, records both attempts and only happens before output",async t=>{
  skipRetryWaits(t);
  assert.equal((await languageCall()).backupCalls,0);
  const settings=await getModelPreferences();settings.chat.fallback=ref("google/gemini-3-flash-preview");await saveModelPreferences(settings);
  const result=await languageCall();assert.equal(result.backupCalls,1);await payload(result.response);
  // With no fallback the failing model is waited for: 1 + MODEL_RETRIES attempts. With one, it gets
  // 1 + QUICK_RETRIES quick attempts and the backup takes over: 11, then 4 more and the backup.
  const summary=await usageSummary();assert.equal(summary.totals.requests,16);assert.equal(summary.recent.filter(row=>row.fallback).length,1);
  const backupRow=summary.recent.find(row=>row.fallback);
  assert.equal(backupRow.inputTokens,10);
  // Usage is recorded against the provider-qualified pair, so the log says
  // which endpoint was actually billed rather than only what it was called.
  assert.deepEqual({modelId:backupRow.modelId,modelProvider:backupRow.modelProvider},{modelId:"google/gemini-3-flash-preview",modelProvider:"openrouter"});
  // Outside a degradation: once output has started, a failure is reported rather than switched.
  clearChatDegradations();
  const partial=await languageCall([{type:"text-start",id:"p"},{type:"text-delta",id:"p",delta:"Already shown"},{type:"error",error:new Error("Failure after text")}]);
  assert.equal(partial.backupCalls,0);
});
test("chat fallback refuses cancellation and provider credential failures",async t=>{
  skipRetryWaits(t);
  const settings=await getModelPreferences();settings.chat.fallback=ref("google/gemini-3-flash-preview");await saveModelPreferences(settings);
  for(const options of [{abort:true},{status:401},{status:403},{status:400}]) assert.equal((await languageCall(undefined,options)).backupCalls,0);
});

test("chat fallback takes over a call with tools when it can call them, and not when it cannot",async t=>{
  skipRetryWaits(t);
  const settings=await getModelPreferences();settings.chat.fallback=ref("google/gemini-3-flash-preview");await saveModelPreferences(settings);
  assert.equal((await languageCall(undefined,{tools:true})).backupCalls,1);
  // The library is not written through preference saves, so the stored entry is changed directly.
  const row=await db.workspacePreference.findUniqueOrThrow({where:{id:"local"}});const stored=row.settings as {library:{modelId:string;supportsTools:boolean}[]};
  await db.workspacePreference.update({where:{id:"local"},data:{settings:{...stored,library:stored.library.map(item=>item.modelId==="google/gemini-3-flash-preview"?{...item,supportsTools:false}:item)}}});
  assert.equal((await getModelPreferences()).library.find(item=>item.modelId==="google/gemini-3-flash-preview")?.supportsTools,false);
  assert.equal((await languageCall(undefined,{tools:true})).backupCalls,0);
});

test("a tool result with image bytes only falls back to a chat model that accepts images", async t => {
  skipRetryWaits(t);
  const settings = await getModelPreferences();
  settings.chat.fallback = ref("deepseek/deepseek-v4-flash");
  await saveModelPreferences(settings);
  const prompt: LanguageModelV3Prompt = [{ role: "tool", content: [{
    type: "tool-result", toolCallId: "picture", toolName: "generateImage",
    output: { type: "content", value: [{ type: "image-data", data: testPng.toString("base64"), mediaType: "image/png" }] },
  }] }];
  assert.equal((await languageCall(undefined, { prompt })).backupCalls, 0);
  settings.chat.fallback = ref("google/gemini-3-flash-preview");
  await saveModelPreferences(settings);
  const result = await languageCall(undefined, { prompt });
  assert.equal(result.backupCalls, 1);
  await payload(result.response);
});

const failing=(counter:{calls:number})=>new MockLanguageModelV3({
  doStream:async()=>{counter.calls++;return {stream:new ReadableStream({start(controller){controller.enqueue({type:"stream-start",warnings:[]} as LanguageModelV3StreamPart);controller.enqueue({type:"error",error:Object.assign(new Error("synthetic outage"),{statusCode:503})} as LanguageModelV3StreamPart);controller.close();}})};},
  doGenerate:async()=>{counter.calls++;throw Object.assign(new Error("synthetic outage"),{statusCode:503});},
});
const answering=(counter:{calls:number})=>new MockLanguageModelV3({
  doStream:async()=>{counter.calls++;return {stream:new ReadableStream({start(controller){for(const part of [{type:"stream-start",warnings:[]},{type:"text-start",id:"b"},{type:"text-delta",id:"b",delta:"Answer"},{type:"text-end",id:"b"},finish]) controller.enqueue(part as LanguageModelV3StreamPart);controller.close();}})};},
  doGenerate:async()=>{counter.calls++;return {content:[{type:"text",text:"Answer"}],finishReason:finish.finishReason,usage:finish.usage,warnings:[]};},
});
async function inRequest<T>(work:()=>Promise<T>){
  let value!:T;
  const endpoint=protectDataOperation(async request=>{await requireLocalWorkspace(request);value=await work();return Response.json({ok:true});});
  assert.equal((await endpoint(req("/api/chat","POST",{}))).status,200);
  return value;
}
const streamOnce=async(model:ReturnType<typeof observeLanguageModel>)=>{const result=await model.doStream({prompt:[{role:"user",content:[{type:"text",text:"Hello"}]}]});for await(const _part of result.stream);};

test("a vision fallback already answering a text-only model's turn can receive the generated image", async t => {
  skipRetryWaits(t);
  const primaryRef = ref("deepseek/deepseek-v4-flash");
  const settings = await getModelPreferences();
  settings.chat.fallback = ref("google/gemini-3-flash-preview");
  await saveModelPreferences(settings);
  const primary = { calls: 0 }, backup = { calls: 0 };
  await inRequest(async () => {
    const model = observeLanguageModel(failing(primary), primaryRef, () => answering(backup));
    await streamOnce(model);
    const result = await model.doStream({ prompt: [{ role: "tool", content: [{
      type: "tool-result", toolCallId: "picture", toolName: "generateImage",
      output: { type: "content", value: [{ type: "image-data", data: testPng.toString("base64"), mediaType: "image/png" }] },
    }] }] });
    for await (const _part of result.stream);
  });
  assert.equal(backup.calls, 2);
});

const quickAttempts = async () => 1 + (await import("@/lib/models/model-retry")).QUICK_RETRIES;

test("one-shot calls such as summaries and reviews fall back like streamed chat",async t=>{
  skipRetryWaits(t);const attempts=await quickAttempts();
  const settings=await getModelPreferences();settings.chat.fallback=ref("google/gemini-3-flash-preview");await saveModelPreferences(settings);
  const primary={calls:0},backup={calls:0};
  const result=await inRequest(async()=>observeLanguageModel(failing(primary),chatModelRef,()=>answering(backup)).doGenerate({prompt:[{role:"user",content:[{type:"text",text:"Summarize"}]}]}));
  assert.deepEqual(result.content,[{type:"text",text:"Answer"}]);
  assert.equal(primary.calls,attempts);assert.equal(backup.calls,1);
  const recorded=await usageSummary();assert.equal(recorded.recent.filter(row=>row.fallback).length,1);
});

test("a failed model stays degraded across requests until its window ends or it answers again",async t=>{
  skipRetryWaits(t);const attempts=await quickAttempts();
  const settings=await getModelPreferences();settings.chat.fallback=ref("google/gemini-3-flash-preview");await saveModelPreferences(settings);
  const primary={calls:0},backup={calls:0};
  await inRequest(()=>streamOnce(observeLanguageModel(failing(primary),chatModelRef,()=>answering(backup))));
  assert.deepEqual([primary.calls,backup.calls],[attempts,1]);
  // The next request goes to the fallback first and does not wait on the failed model.
  const switched:unknown[]=[];
  await inRequest(()=>streamOnce(observeLanguageModel(failing(primary),chatModelRef,()=>answering(backup),{onSwitch:async to=>{switched.push(to);return undefined;}})));
  assert.deepEqual([primary.calls,backup.calls],[attempts,2]);
  assert.deepEqual(switched,[ref("google/gemini-3-flash-preview")]);
  // If the fallback fails during the window, the selected model is still tried, and the caller re-plans back to it.
  const healthy={calls:0},broken={calls:0};const back:unknown[]=[];
  await inRequest(()=>streamOnce(observeLanguageModel(answering(healthy),chatModelRef,()=>failing(broken),{onSwitch:async to=>{back.push(to);return undefined;}})));
  assert.equal(broken.calls,attempts);assert.equal(healthy.calls,1);
  assert.deepEqual(back,[ref("google/gemini-3-flash-preview"),chatModelRef]);
  // It answered, so the degradation is over: the next request tries it first.
  await inRequest(()=>streamOnce(observeLanguageModel(answering(healthy),chatModelRef,()=>answering(backup))));
  assert.equal(healthy.calls,2);assert.equal(backup.calls,2);
  // A degradation that is never cleared by a success ends with its window.
  await inRequest(()=>streamOnce(observeLanguageModel(failing(primary),chatModelRef,()=>answering(backup))));
  assert.equal(backup.calls,3);
  const now=Date.now();t.mock.method(Date,"now",()=>now+DEGRADED_FOR_MS+1);
  await inRequest(()=>streamOnce(observeLanguageModel(answering(healthy),chatModelRef,()=>answering(backup))));
  assert.equal(healthy.calls,3);assert.equal(backup.calls,3);
});

test("once the fallback takes over, the rest of the request stays on it and the step is re-planned for it",async t=>{
  skipRetryWaits(t);const attempts=await quickAttempts();
  const settings=await getModelPreferences();settings.chat.fallback=ref("google/gemini-3-flash-preview");await saveModelPreferences(settings);
  let primaryCalls=0;const backupPrompts:unknown[]=[];const switched:unknown[]=[];
  const answer=()=>({stream:new ReadableStream({start(controller){for(const part of [{type:"stream-start",warnings:[]},{type:"text-start",id:"b"},{type:"text-delta",id:"b",delta:"Backup"},{type:"text-end",id:"b"},finish]) controller.enqueue(part as LanguageModelV3StreamPart);controller.close();}})});
  const backup=new MockLanguageModelV3({doStream:async options=>{backupPrompts.push(options.prompt);return answer();}});
  const primary=new MockLanguageModelV3({doStream:async()=>{primaryCalls++;return {stream:new ReadableStream({start(controller){controller.enqueue({type:"stream-start",warnings:[]} as LanguageModelV3StreamPart);controller.enqueue({type:"error",error:Object.assign(new Error("synthetic outage"),{statusCode:503})} as LanguageModelV3StreamPart);controller.close();}})};}});
  const refitted=[{role:"user" as const,content:[{type:"text" as const,text:"Re-planned for the fallback"}]}];
  const endpoint=protectDataOperation(async request=>{
    await requireLocalWorkspace(request);
    const model=observeLanguageModel(primary,chatModelRef,()=>backup,{onSwitch:async ref=>{switched.push(ref);return refitted;}});
    const tools=[{type:"function" as const,name:"task",inputSchema:{}}];
    for(const text of ["First step","Second step"]){
      const result=await model.doStream({prompt:[{role:"user",content:[{type:"text",text}]}],tools});
      for await(const _part of result.stream);
    }
    return Response.json({ok:true});
  });
  assert.equal((await endpoint(req("/api/chat","POST",{}))).status,200);
  // The primary was tried, with its retries, for the first step only.
  assert.equal(primaryCalls,attempts);
  assert.deepEqual(switched,[ref("google/gemini-3-flash-preview")]);
  // The step it took over was sent as re-planned; the next went to it directly as prepared.
  assert.deepEqual(backupPrompts[0],refitted);
  assert.equal(JSON.stringify(backupPrompts[1]).includes("Second step"),true);
});

test("failed streams retain late provider usage and usage retention stays bounded in the workspace",async()=>{
  const result=await languageCall([{type:"text-start",id:"p"},{type:"text-delta",id:"p",delta:"Partial"},{type:"error",error:new Error("Late failure")},{...finish,providerMetadata:{openrouter:{cost:0.12}}}]);
  await payload(result.response);const row=(await usageSummary()).recent[0];assert.equal(row.status,"error");assert.equal(row.inputTokens,10);assert.equal(row.costUsd,0.12);assert.equal(row.costSource,"provider");
  await db.modelRequest.create({data:{requestId:randomUUID(),mode:"chat",modelId:"old/model",modelProvider:"openrouter",status:"success",durationMs:1,costSource:"unknown",createdAt:new Date(0)}});
  await recordModelAttempt({ mode:"chat",modelId:"new/model",modelProvider:"openrouter",started:Date.now()});
  assert.equal(await db.modelRequest.count({where:{ modelId:"old/model"}}),0);assert.equal(await db.modelRequest.count({where:{}}),2);
  assert.ok((await usageSummary()).recent.length >= 1);
});
test("media fallback records actual selected models, respects defaults and leaves library regeneration on its original model",async t=>{
  const settings=await getModelPreferences();settings.image.model=ref("google/gemini-3.1-flash-image-preview");settings.image.fallback=ref("google/gemini-2.5-flash-image");settings.rates["openrouter:google/gemini-2.5-flash-image"]={inputPerMillion:null,outputPerMillion:null,perRequest:0.03};await saveModelPreferences(settings);
  const model=getImageModel({providerId:"openrouter",modelId:"google/gemini-3.1-flash-image-preview"},undefined), original=model.doGenerate.bind(model);let calls=0;
  t.mock.method(model,"doGenerate",async options=>{if(calls++===0)throw Object.assign(new Error("Unavailable"),{statusCode:404});return original(options);});
  const result=await payload(await imageRoute.POST(req("/api/image","POST",{prompt:"Fallback"})));
  assert.equal(result.modelId,settings.image.fallback.modelId);assert.equal(result.modelProvider,"openrouter");assert.equal(calls,2);
  const asset=await db.mediaAsset.findUnique({where:{id:result.asset.assetId}});
  // `generation` is stored as a JSON column; the fields read here are the ones
  // the generator wrote.
  const generation=asset.generation as unknown as {modelId:string;modelProvider:string};
  assert.equal(generation.modelId,settings.image.fallback.modelId);assert.equal(generation.modelProvider,"openrouter");
  const report=await usageSummary();assert.equal(report.totals.requests,2);assert.equal(report.recent.find(row=>row.fallback).costUsd,0.03);
  t.mock.method(model,"doGenerate",async()=>{calls++;throw new Error("Outage");});
  const regenerate=await import("@/app/api/media/[id]/regenerate/route");const before=calls;
  assert.equal((await regenerate.POST(req(`/api/media/${asset.id}/regenerate`,"POST",{confirm:true}),{params:Promise.resolve({id:asset.id})})).status,502);assert.equal(calls-before,1);
  assert.deepEqual(await (await import("@/lib/media/storage")).readMediaAsset(asset),testPng);
});
test("image edits skip a primary without reference support and use only the compatible fallback", async () => {
  const settings = await getModelPreferences();
  const primary = ref("google/gemini-3.1-flash-image-preview");
  const fallback = ref("google/gemini-2.5-flash-image");
  settings.image = { model: primary, fallback };
  settings.rates["openrouter:google/gemini-2.5-flash-image"] = { inputPerMillion: null, outputPerMillion: null, perRequest: 0.03 };
  settings.library = settings.library.map(item => item.modelId === primary.modelId ? { ...item, endpointImageInput: null } : item);
  const storeSettings = () => db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  await storeSettings();
  const { createMediaAsset } = await import("@/lib/media/storage");
  const input = await createMediaAsset({ bytes: testPng, kind: "attachment", mediaType: "image/png" });
  const inputImages = [{ url: `/api/media/${input.id}`, mediaType: "image/png" }];
  const edit = { prompt: "Change the background", aspectRatio: "4:3", inputImages };
  const result = await payload(await imageRoute.POST(req("/api/image", "POST", edit)));
  assert.equal(result.modelId, fallback.modelId);
  assert.equal(providerState.imageCalls.length, 1);
  assert.equal(providerState.imageCalls[0].aspectRatio, "4:3");
  assert.ok(testPng.equals(providerState.imageCalls[0].files[0].data));
  const asset = await db.mediaAsset.findUniqueOrThrow({ where: { id: result.asset.assetId } });
  assert.deepEqual(asset.generation, {
    version: 1, type: "image", modelId: fallback.modelId, modelProvider: fallback.providerId,
    prompt: edit.prompt, aspectRatio: edit.aspectRatio, inputImages: [{ assetId: input.id, mediaType: "image/png" }],
  });
  const { recent } = await usageSummary();
  assert.equal(recent.length, 1);
  assert.equal(recent[0].modelId, fallback.modelId);
  assert.equal(recent[0].fallback, true);
  assert.equal(recent[0].costUsd, 0.03);

  const textOnly = await payload(await imageRoute.POST(req("/api/image", "POST", { prompt: "Draw a tree" })));
  assert.equal(textOnly.modelId, primary.modelId);
  settings.library = settings.library.map(item => item.modelId === fallback.modelId ? { ...item, endpointImageInput: false } : item);
  await storeSettings();
  await payload(await imageRoute.POST(req("/api/image", "POST", edit)), 400);
  assert.equal(providerState.imageCalls.length, 2);
  assert.equal((await usageSummary()).totals.requests, 2);
});

test("model APIs enforce the local access credential, Origin, quotas and removed-model warnings without returning prompts or secrets",async()=>{
  assert.equal((await models.GET(req("/api/models","GET",undefined,""))).status,401);
  assert.equal((await models.PUT(req("/api/models","PUT",{},cookie,{origin:"https://outside.invalid"}))).status,403);
  const settings = defaultModelPreferences();
  await db.workspacePreference.upsert({ where: { id: "local" }, create: { id: "local", settings }, update: { settings } });
  const data = await payload(await models.GET(req("/api/models"))); assert.equal(data.data.library.length, 0); assert.deepEqual(data.availability,{});
  await recordModelAttempt({ mode:"chat",modelId:"removed/model",modelProvider:"openrouter",started:Date.now(),error:Object.assign(new Error("Private prompt"),{statusCode:404})});
  const report=await payload(await usageRoute.GET(req("/api/usage")));assert.equal(report.data.recent[0].errorCode,"MODEL_UNAVAILABLE");assert.equal(JSON.stringify(report).includes("Private prompt"),false);
  for(let i=0;i<20;i++)await models.PUT(req("/api/models","PUT",defaultModelPreferences()));assert.equal((await models.PUT(req("/api/models","PUT",defaultModelPreferences()))).status,429);
  assert.equal((await patchPreferences([{ path: ["backupMaxCount"], before: 10, after: 5 }])).status, 429);
  assert.equal((await usageRoute.GET(req("/api/usage","GET",undefined,""))).status,401);
});
test("library availability separates unconfigured, unchecked, unreachable and delisted models",async()=>{
  const { resolveLibraryAvailability }=await import("@/lib/models/availability");
  const at=new Date().toISOString();
  const row={providerId:"openrouter",modelId:"acme/present",name:"Present",description:"",modes:["chat"],supportsImageInput:false,endpointImageInput:null,supportsTools:false,contextLength:null,pricing:{}};
  // A read that succeeded carries a timestamp; one that never ran does not.
  const read=(mode,models,{failure=null,fetchedAt=at}:{failure?:CatalogFailureReason|null;fetchedAt?:string|null}={}):CatalogState=>({providerId:"openrouter",mode,models,fetchedAt,stale:false,source:failure?"empty":"live",error:failure?"unreadable":null,failure,skipped:0});
  const neverRead=mode=>read(mode,[],{fetchedAt:null});
  const catalogs=chat=>Object.fromEntries(["chat","image","embedding"].map(mode=>[mode,chat(mode)]));
  await storeSnapshot("chat",[row]);
  const current=await addCatalogModel("acme/present",["chat"]).then(()=>getModelPreferences());
  const key="openrouter:acme/present";
  // A catalog that was read successfully and still lists the model is ready.
  assert.deepEqual(resolveLibraryAvailability(current,{openrouter:catalogs(mode=>mode==="chat"?read(mode,[row]):read(mode,[]))})[key],{state:"ready",reason:null});
  // A catalog that was read successfully and no longer lists the model is a
  // delisting, which is a fact about the model rather than about the read.
  assert.deepEqual(resolveLibraryAvailability(current,{openrouter:catalogs(mode=>read(mode,[]))})[key],{state:"notInCatalog",reason:null});
  // A category that was never read says nothing about the model at all, so it
  // must not be reported as removed either.
  assert.deepEqual(resolveLibraryAvailability(current,{openrouter:catalogs(neverRead)})[key],{state:"notChecked",reason:null});
  assert.deepEqual(resolveLibraryAvailability(current,{openrouter:{chat:read("chat",[],{fetchedAt:null})}})[key],{state:"notChecked",reason:null});
  // A read that failed is reported as unreachable, with the reason preserved,
  // so a temporary outage is never shown as every model being removed.
  for(const failure of ["http","unauthorized","network"] as CatalogFailureReason[]) {
    const failed=catalogs(mode=>mode==="chat"?read(mode,[],{failure}):read(mode,[]));
    assert.deepEqual(resolveLibraryAvailability(current,{openrouter:failed})[key],{state:"catalogUnavailable",reason:failure});
  }
  // Without a credential nothing can be called, so nothing is reported as ready.
  const stored=process.env.OPENROUTER_API_KEY;process.env.OPENROUTER_API_KEY="";
  try { assert.deepEqual(resolveLibraryAvailability(current,{openrouter:catalogs(mode=>mode==="chat"?read(mode,[row]):read(mode,[]))})[key],{state:"unconfigured",reason:null}); }
  finally { process.env.OPENROUTER_API_KEY=stored; }
});
test("GET /api/models reports availability beside the library without fetching a catalog",async t=>{
  const calls=[];
  t.mock.method(globalThis,"fetch",async input=>{calls.push(String(input));throw new Error("the settings page must not fetch a catalog");});
  await storeSnapshot("chat",[catalogRow(CHAT_MODEL_REF.modelId,["chat"])]);
  const data=await payload(await models.GET(req("/api/models")));
  assert.deepEqual(Object.keys(data.availability).sort(),data.data.library.map(item=>`${item.providerId}:${item.modelId}`).sort());
  assert.deepEqual(data.availability[`openrouter:${CHAT_MODEL_REF.modelId}`],{state:"ready",reason:null});
  // Every registered provider is listed, whether or not this instance has a key
  // for it: an unconfigured one is something the user can go and configure.
  assert.deepEqual(data.providers.map(provider=>provider.providerId),providerIds);
  for (const [providerId, displayName] of Object.entries({ openrouter: "OpenRouter", deepseek: "DeepSeek", openai: "OpenAI", anthropic: "Anthropic" })) {
    assert.deepEqual(data.providers.find(provider=>provider.providerId===providerId), { providerId, displayName, configured: providerId==="openrouter" });
  }
  assert.equal(calls.length,0);
});
test("entry reindexing counts stale vectors, rebuilds them and is a safe no-op without a model",async()=>{
  assert.deepEqual(await staleEmbeddingSummary(),{total:0,stale:0,embedding:null});
  for(const [index,row] of [["a","SQLite"],["b","旅行"]].entries()) {
    await db.memory.create({data:{key:row[1],value:`Value ${index}`,score:0.5,embedding:[1,0,0],embeddingModelId:"old/embed",embeddingModelProvider:"openrouter"}});
  }
  await db.memory.create({data:{key:"fresh",value:"Current",score:0.5,embedding:[1,0,0],embeddingModelId:"openai/text-embedding-3-small",embeddingModelProvider:"openrouter"}});
  await addCatalogModel("openai/text-embedding-3-small",["embedding"]);
  await saveModelPreferences({...await getModelPreferences(),embedding:ref("openai/text-embedding-3-small")});
  // Vectors written by a different model are not comparable with the ones the
  // current model would produce, so they count as stale even though they exist.
  const staleReport=await staleEmbeddingSummary();
  assert.equal(staleReport.total,3);assert.equal(staleReport.stale,2);assert.equal(staleReport.embedding,"openrouter:openai/text-embedding-3-small");
  const rebuilt=await reindexStaleEmbeddings();
  assert.equal(rebuilt.reindexed,2);assert.equal(rebuilt.remaining,0);assert.equal(rebuilt.embedding,"openrouter:openai/text-embedding-3-small");
  assert.equal((await staleEmbeddingSummary()).stale,0);
  assert.deepEqual((await db.memory.findMany({where:{}})).map(row=>row.embeddingModelProvider),["openrouter","openrouter","openrouter"]);
  // A second rebuild has nothing to do and spends nothing.
  assert.deepEqual(await reindexStaleEmbeddings(),{reindexed:0,remaining:0,embedding:"openrouter:openai/text-embedding-3-small"});
});
test("reindexing without a configured embedding model does nothing and calls no provider",async t=>{
  for(const key of [["a","SQLite"],["b","旅行"]]) await db.memory.create({data:{key:key[1],value:"Value",score:0.5}});
  const calls=[];
  t.mock.method(globalThis,"fetch",async input=>{calls.push(String(input));throw new Error("no provider call is allowed");});
  assert.deepEqual(await staleEmbeddingSummary(),{total:2,stale:2,embedding:null});
  const result=await reindexStaleEmbeddings();
  // With no embedding model selected the rebuild is refused as a no-op: the
  // rows stay without vectors, keyword scoring still finds them, and nothing is
  // spent on a model the user did not choose.
  assert.deepEqual(result,{reindexed:0,remaining:2,embedding:null});
  assert.equal(calls.length,0);
  assert.deepEqual((await db.memory.findMany({where:{}})).map(row=>row.embeddingModelId),[null,null]);
});

test("saved image models respect reference ranges and supported output formats across catalog refreshes", async t => {
  const { addModel } = await import("@/lib/models/preferences");
  const { getCatalog, readCachedCatalog } = await import("@/lib/models/catalog");
  const { imageGenerationModels, generateStoredImage } = await import("@/lib/media/generation");
  const image = ref("acme/paint"), edit = ref("acme/editor"), vector = ref("acme/vector");
  const settings = await getModelPreferences();
  await saveModelPreferences({ ...settings, image: { model: null, fallback: null } });
  let restricted = true;
  t.mock.method(globalThis, "fetch", async input => {
    if (String(input).endsWith("/endpoints")) return Response.json({ endpoints: [
      { supported_parameters: { input_references: { min: 0, max: 5 } } },
    ] });
    return Response.json({ data: [
      { id: image.modelId, supported_parameters: { output_format: { values: ["png", "svg"] } } },
      { id: edit.modelId, supported_parameters: { input_references: { min: restricted ? 1 : 0, max: restricted ? 1 : 3 } } },
      { id: vector.modelId, supported_parameters: { output_format: { values: ["svg"] } } },
    ] });
  });
  const live = await getCatalog("openrouter", "image", true);
  assert.equal(live.source, "live");
  assert.deepEqual((await readCachedCatalog("openrouter", "image")).models.map(item => item.imageConstraints),
    [{ outputSupported: true }, { minReferences: 1, maxReferences: 1 }, { outputSupported: false }]);
  await assert.rejects(addModel(vector), { code: "VALIDATION_ERROR" });
  assert.deepEqual((await addModel(edit)).defaulted, []);
  assert.equal((await getModelPreferences()).image.model, null);
  assert.deepEqual((await addModel(image)).defaulted, ["image"]);
  await assert.rejects(generateStoredImage({ model: edit, prompt: "draw" }, new AbortController().signal), { code: "VALIDATION_ERROR" });
  await assert.rejects(imageGenerationModels(2, edit), { code: "VALIDATION_ERROR" });
  assert.equal(await db.modelRequest.count({ where: { mode: "image" } }), 0);
  assert.deepEqual((await imageGenerationModels(1, edit)).candidates, [edit]);
  await saveModelPreferences({ ...await getModelPreferences(), image: { model: edit, fallback: image } });
  assert.deepEqual((await imageGenerationModels(0)).candidates, [image]);
  assert.deepEqual((await imageGenerationModels(2)).candidates, [image]);
  await assert.rejects(imageGenerationModels(0, edit, false), { code: "VALIDATION_ERROR" });
  restricted = false;
  assert.equal((await getCatalog("openrouter", "image", true)).libraryChanged, true);
  assert.deepEqual((await imageGenerationModels(2)).candidates, [edit, image]);
  assert.deepEqual((await imageGenerationModels(0, edit, false)).candidates, [edit]);
  assert.deepEqual((await getModelPreferences()).image, { model: edit, fallback: image });
});

test("adding an editor requires a feasible reference count and a verified endpoint", async t => {
  const { addModel } = await import("@/lib/models/preferences");
  const { MEDIA_LIMITS } = await import("@/lib/media/limits");
  const editor = ref("acme/limited-editor");
  const before = await getModelPreferences();
  let probes = 0;
  t.mock.method(globalThis, "fetch", async () => {
    probes++;
    return Response.json({ endpoints: [{ supported_parameters: { input_references: { max: 0 } } }] });
  });
  for (const [minReferences, maxReferences] of [[MEDIA_LIMITS.referenceCount + 1, 10], [2, 1], [1, 1]]) {
    await storeSnapshot("image", [{ ...catalogRow(editor.modelId, ["image"]), imageConstraints: { minReferences, maxReferences } }]);
    await assert.rejects(addModel(editor), { code: "VALIDATION_ERROR" });
    assert.deepEqual(await getModelPreferences(), before);
  }
  assert.equal(probes, 1, "an impossible reference count never starts an endpoint check");
});

test("chat reclassification and image refresh keep the same limits in either order", async t => {
  const { getCatalog } = await import("@/lib/models/catalog");
  const { imageGenerationModels } = await import("@/lib/media/generation");
  const chat = CHAT_MODEL_REF;
  const limits = { minReferences: 1, maxReferences: 2, outputSupported: false };
  t.mock.method(globalThis, "fetch", async input => {
    if (String(input).endsWith("/endpoints")) return Response.json({ endpoints: [] });
    return Response.json({ data: [{ id: chat.modelId, output_modalities: ["image"], supported_parameters: {
      input_references: { min: 1, max: 2 }, output_format: { values: ["svg"] },
    } }] });
  });
  for (const order of [["chat", "image"], ["image", "chat"]] as const) {
    await db.modelCatalogSnapshot.deleteMany({});
    await seedTestModelPreferences(db);
    for (const mode of order) assert.equal((await getCatalog("openrouter", mode, true)).source, "live");
    const item = (await getModelPreferences()).library.find(item => item.modelId === chat.modelId);
    assert.deepEqual(item?.modes, ["image"]);
    assert.deepEqual(item?.imageConstraints, limits);
    await assert.rejects(imageGenerationModels(0, chat, false), { code: "VALIDATION_ERROR" });
  }
});

test("a price-only image cache refreshes once before choosing a default", async t => {
  const { getCatalog } = await import("@/lib/models/catalog");
  const { addModel } = await import("@/lib/models/preferences");
  const editor = ref("acme/editor");
  await saveModelPreferences({ ...await getModelPreferences(), image: { model: null, fallback: null } });
  await storeSnapshot("image", [{ ...catalogRow(editor.modelId, ["image"]), priceInfo: { rates: [], updatedAt: null, error: false } }]);
  t.mock.method(globalThis, "fetch", async input => String(input).endsWith("/endpoints")
    ? Response.json({ endpoints: [{ supported_parameters: { input_references: { min: 1, max: 1 } } }] })
    : Response.json({ data: [{ id: editor.modelId, supported_parameters: { input_references: { min: 1, max: 1 } } }] }));
  assert.equal((await getCatalog("openrouter", "image")).source, "live");
  assert.equal((await getCatalog("openrouter", "image")).source, "cache");
  assert.deepEqual((await addModel(editor)).defaulted, []);
});

test("image editing support cannot grant chat vision or replace chat limits and reasoning", async t => {
  const { addModel } = await import("@/lib/models/preferences");
  const { imageGenerationModels } = await import("@/lib/media/generation");
  const id = "acme/separate-endpoints";
  const reasoning = { mandatory: true, efforts: ["high"] };
  await storeSnapshot("chat", [{ ...catalogRow(id, ["chat"]), outputs: ["text"], supportsTools: true,
    contextLength: 32_768, maxOutputTokens: 4_096, reasoning }]);
  await db.modelCatalogSnapshot.updateMany({ where: { mode: "chat" }, data: { fetchedAt: new Date(0) } });
  await storeSnapshot("image", [{ ...catalogRow(id, ["image"]), outputs: ["image"], supportsImageInput: true }]);
  t.mock.method(getModelProvider("openrouter"), "probeImageInput", async () => true);
  const { data } = await addModel(ref(id));
  assert.deepEqual([...data.modes].sort(), ["chat", "image"]);
  assert.equal(data.endpointImageInput, true);
  assert.deepEqual((await imageGenerationModels(1, ref(id))).candidates, [ref(id)]);
  assert.equal(data.supportsImageInput, false);
  assert.equal(data.supportsTools, true);
  assert.equal(data.contextLength, 32_768);
  assert.equal(data.maxOutputTokens, 4_096);
  assert.deepEqual(data.reasoning, reasoning);
  const model = new MockLanguageModelV3();
  const observed = observeLanguageModel(model, ref(id), () => model);
  await assert.rejects(async () => observed.doStream({ prompt: [{ role: "user", content: [
    { type: "file", mediaType: "image/png", data: testPng },
  ] }] }), { code: "VALIDATION_ERROR" });
  assert.equal(model.doStreamCalls.length, 0);
  assert.equal(await db.modelRequest.count(), 0);
});

test("adding an image model cannot undo a chat catalog correction made during its endpoint check", async t => {
  const { getCatalog } = await import("@/lib/models/catalog");
  const { addModel } = await import("@/lib/models/preferences");
  const id = "acme/mixed";
  await storeSnapshot("chat", [{ ...catalogRow(id, ["chat"]), outputs: ["text"] }]);
  await storeSnapshot("image", [catalogRow(id, ["image"])]);
  t.mock.method(globalThis, "fetch", async input => {
    assert.match(String(input), /models\?output_modalities=text$/);
    return Response.json({ data: [{ id, architecture: { output_modalities: ["text", "image", "video"] } }] });
  });
  const probe = t.mock.method(getModelProvider("openrouter"), "probeImageInput", async () => {
    const fresh = await getCatalog("openrouter", "chat", true);
    assert.equal(fresh.source, "live");
    assert.deepEqual(fresh.models, []);
    return true;
  });
  const added = await addModel(ref(id));
  assert.equal(probe.mock.callCount(), 1);
  assert.deepEqual(added.data.modes, ["image"]);
  assert.equal(added.data.endpointImageInput, true);
  await assert.rejects(preferredModel("chat", ref(id)), { code: "CONFIGURATION_ERROR" });
});

test("old media snapshots cannot advertise or re-add video generators during an offline refresh", async t => {
  const { getCatalog, readCachedCatalogs } = await import("@/lib/models/catalog");
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("offline", { status: 503 }));
  await storeSnapshot("video", [
    catalogRow("acme/legacy", ["video"]),
    catalogRow("acme/video-only", ["video"]),
    catalogRow("acme/text-only", ["video"]),
  ]);
  await storeSnapshot("chat", [
    catalogRow("acme/legacy", ["chat"]),
    { ...catalogRow("acme/camera", ["chat"]), outputs: ["text", "video"] },
    { ...catalogRow("acme/text-first", ["chat"]), outputs: ["text"] },
    { ...catalogRow("acme/text-first", ["chat"]), outputs: ["video"] },
    { ...catalogRow("acme/video-first", ["chat"]), outputs: ["text", "VIDEO"] },
    { ...catalogRow("acme/video-first", ["chat"]), outputs: ["text"] },
    { ...catalogRow("acme/text-only", ["chat"]), outputs: ["text"] },
  ]);
  await storeSnapshot("image", [
    { ...catalogRow("acme/mixed", ["image", "video"]), outputs: ["image", "video"] },
    { ...catalogRow("acme/video-only", ["image"]), outputs: ["video"] },
    { ...catalogRow("acme/text-in-image", ["image"]), outputs: ["text"] },
  ]);
  await storeSnapshot("embedding", [
    { ...catalogRow("acme/text-in-embedding", ["embedding"]), outputs: ["text"] },
    { ...catalogRow("acme/vector", ["embedding"]), outputs: ["embeddings", "video"] },
  ]);
  const cached = (await readCachedCatalogs()).openrouter;
  assert.ok(!("video" in cached));
  assert.deepEqual(cached.chat.models.map(model => model.modelId), ["acme/text-only"]);
  assert.deepEqual(cached.image.models.map(model => [model.modelId, model.modes]), [["acme/mixed", ["image"]]]);
  assert.deepEqual(cached.embedding.models.map(model => model.modelId), ["acme/vector"]);
  for (const id of ["acme/legacy", "acme/camera", "acme/video-only", "acme/text-first", "acme/video-first", "acme/text-in-image", "acme/text-in-embedding"]) {
    await payload(await libraryRoute.POST(req("/api/models/library", "POST", { action: "add", model: ref(id) })), 404);
  }
  const allowed = await payload(await libraryRoute.POST(req("/api/models/library", "POST", { action: "add", model: ref("acme/text-only") })));
  assert.deepEqual(allowed.data.modes, ["chat"]);
  assert.equal(fetch.mock.callCount(), 0);
  const stale = await getCatalog("openrouter", "chat", true);
  assert.equal(stale.source, "cache");
  assert.equal(stale.failure, "http");
  assert.deepEqual(stale.models, cached.chat.models);
  assert.equal(fetch.mock.callCount(), 1);
  assert.match(String(fetch.mock.calls[0].arguments[0]), /models\?output_modalities=text$/);
});

test("a conflicting video output in the same chat response overrides text in either order", async t => {
  const { getCatalog, readCachedCatalog } = await import("@/lib/models/catalog");
  const { addModel } = await import("@/lib/models/preferences");
  let data: unknown[] = [];
  t.mock.method(globalThis, "fetch", async () => Response.json({ data }));
  for (const providerId of ["openrouter", "deepseek"] as const) {
    const id = (slug: string) => providerId === "openrouter" ? `acme/${slug}` : slug;
    const row = (slug: string, ...output_modalities: string[]) => providerId === "openrouter"
      ? { id: id(slug), architecture: { output_modalities } }
      : { id: id(slug), output_modalities };
    const selected = { providerId, modelId: id("text-first") };
    data = [row("text-first", "text")];
    assert.equal((await getCatalog(providerId, "chat", true)).source, "live");
    assert.deepEqual((await addModel(selected)).data.modes, ["chat"]);
    data = [
      row("text-first", "text"), row("text-first", "video"),
      row("video-first", "text", "VIDEO"), row("video-first", "text"),
      row("normal", "text"),
    ];
    const live = await getCatalog(providerId, "chat", true);
    assert.equal(live.source, "live");
    assert.equal(live.libraryChanged, true);
    assert.deepEqual(live.models.map(model => model.modelId), [id("normal")]);
    const cache = await readCachedCatalog(providerId, "chat");
    assert.deepEqual(cache.models.map(model => model.modelId), [id("normal")]);
    for (const slug of ["text-first", "video-first"]) {
      await assert.rejects(addModel({ providerId, modelId: id(slug) }), { code: "NOT_FOUND" });
    }
  }
});

test("dynamic catalog snapshots preserve stale data and explicit membership controls model use",async t=>{
  let failImageRefresh=false, unauthorizedChatRefresh=false, invalidImageRefresh=false, includeValidImageRow=false, chatRows:Record<string,any>[]=[{id:"acme/vision",name:"Vision",description:"Chat vision",architecture:{input_modalities:["text","image"],output_modalities:["text"]},supported_parameters:["tools"],context_length:64000,pricing:{prompt:"0.000001"}}];
  t.mock.method(globalThis,"fetch",async input=>{
    const url=String(input);
    if(url.endsWith("/images/models/acme/paint/endpoints")) return Response.json({endpoints:[{supported_parameters:{input_references:{type:"range",min:0,max:2}}},{supported_parameters:{input_references:{type:"range",min:0,max:1}}}]});
    if(url.endsWith("/images/models/acme/no-input/endpoints")) return Response.json({endpoints:[{supported_parameters:{input_references:{type:"range",min:0,max:0}}}]});
    if(url.endsWith("/images/models")&&failImageRefresh) return new Response("unavailable",{status:503});
    if(url.endsWith("/images/models")&&invalidImageRefresh) return Response.json({data:[{id:"acme/"+"x".repeat(201),name:"Invalid",description:"x".repeat(2001),architecture:{input_modalities:["text"],output_modalities:["image"]}},{id:"acme/price",name:"Price",description:"Invalid pricing",architecture:{input_modalities:["text"],output_modalities:["image"]},pricing:{["p".repeat(41)]:"v".repeat(81)}},...(includeValidImageRow?[{id:"acme/paint",name:"Paint",description:"Image generation",architecture:{input_modalities:["text","image"],output_modalities:["image"]}}]:[])]});
    if(url.endsWith("/images/models")) return Response.json({data:[{id:"acme/paint",name:"Paint",description:"Image generation",architecture:{input_modalities:["text","image"],output_modalities:["image"]},supported_parameters:{input_references:{type:"range",min:0,max:2}}},{id:"acme/no-input",name:"No input",description:"Image generation",architecture:{input_modalities:["text"],output_modalities:["image"]},supported_parameters:{input_references:{type:"range",min:0,max:0}}}]});
    if(url.includes("/models?output_modalities=text")) return unauthorizedChatRefresh?new Response("denied",{status:401}):Response.json({data:chatRows});
    return Response.json({data:[{id:"acme/embed",name:"Embed",description:"Embedding",architecture:{input_modalities:["text"],output_modalities:["embeddings"]},pricing:{prompt:"0.00001"}}]});
  });
  const openrouterCatalog=response=>response.catalogs.openrouter;
  const cachedImage = await payload(await catalogRoute.POST(req("/api/models/catalog", "POST", { mode: "image" })));
  assert.equal(openrouterCatalog(cachedImage).image.stale, false);
  assert.equal(openrouterCatalog(cachedImage).image.providerId,"openrouter");
  await payload(await libraryRoute.POST(req("/api/models/library","POST",{action:"add",model:ref("acme/paint")})));
  await payload(await libraryRoute.POST(req("/api/models/library","POST",{action:"add",model:ref("acme/no-input")})));
  failImageRefresh=true;
  const stale=await payload(await catalogRoute.POST(req("/api/models/catalog","POST",{mode:"image",providerId:"openrouter"})));
  assert.equal(openrouterCatalog(stale).image.stale,true);assert.equal(openrouterCatalog(stale).image.models[0].modelId,"acme/paint");
  failImageRefresh=false;
  // A failed refresh keeps the last good copy and says why, rather than
  // reporting an empty catalog that reads as "every model was removed".
  assert.equal(openrouterCatalog(stale).image.failure,"http");assert.equal(openrouterCatalog(stale).image.source,"cache");
  invalidImageRefresh = true; includeValidImageRow = true;
  const invalidImage = await payload(await catalogRoute.POST(req("/api/models/catalog", "POST", { mode: "image" })));
  // A feed with a few malformed rows is not a failed fetch. The live snapshot is
  // kept, the bad rows are dropped, and the count travels back as `skipped`;
  // `stale` is reserved for a refresh that actually fell back to cache. This
  // used to assert stale===true, which described the old all-or-nothing
  // behaviour where one bad row discarded the whole catalog.
  assert.equal(openrouterCatalog(invalidImage).image.stale, false);
  assert.equal(openrouterCatalog(invalidImage).image.source, "live");
  // Only one row is actually malformed: an id past the 200-character bound.
  assert.equal(openrouterCatalog(invalidImage).image.skipped, 1);
  assert.equal(openrouterCatalog(invalidImage).image.models.some(row => row.modelId === "acme/paint"), true);
  // Over-long legacy price keys/values are omitted without rejecting a usable
  // model. Structured media quotes are independent of that library price map.
  assert.equal(openrouterCatalog(invalidImage).image.models.some(row => row.modelId === "acme/price"), true);
  // The one genuinely malformed row is the only thing dropped.
  assert.equal(openrouterCatalog(invalidImage).image.models.some(row => row.modelId.startsWith("acme/xxx")), false);
  const settings=await getModelPreferences();
  assert.equal(settings.library.find(row=>row.modelId==="acme/paint").endpointImageInput,true);
  assert.equal(settings.library.find(row=>row.modelId==="acme/no-input").endpointImageInput,false);
  settings.image.model=ref("acme/paint");await payload(await models.PUT(req("/api/models","PUT",settings)));
  await assert.rejects(()=>preferredModel("image",ref("acme/unadded")),/不在“我的模型”/);
  await payload(await libraryRoute.POST(req("/api/models/library","POST",{action:"remove",model:ref("acme/paint")})));
  const removed=await getModelPreferences();assert.equal(removed.image.model,null);assert.equal(removed.image.fallback,null);
  await assert.rejects(()=>preferredModel("image",ref("acme/paint")),/不在“我的模型”/);
  // A rejected read is reported as a rejected read, and the last good copy
  // stays browsable rather than being presented as "every model is gone".
  unauthorizedChatRefresh=true;
  await storeSnapshot("chat",[catalogRow(CHAT_MODEL_REF.modelId,["chat"])]);
  const before=await payload(await models.GET(req("/api/models")));
  assert.deepEqual(before.availability[`openrouter:${CHAT_MODEL_REF.modelId}`],{state:"ready",reason:null});
  const rejectedCatalog=await payload(await catalogRoute.POST(req("/api/models/catalog","POST",{mode:"chat"})));
  assert.equal(openrouterCatalog(rejectedCatalog).chat.failure,"unauthorized");
  assert.equal(openrouterCatalog(rejectedCatalog).chat.source,"cache");
  // The settings page reads stored snapshots only, so it never claims a
  // delisting on the strength of a read it did not make. It does still report
  // the reason the last refresh failed, so a rejected credential survives a
  // page reload instead of being forgotten and shown as "still fine".
  const rejected=await payload(await models.GET(req("/api/models")));
  assert.deepEqual(rejected.availability[`openrouter:${CHAT_MODEL_REF.modelId}`],{state:"denied",reason:null});
  assert.equal(rejected.data.library.find(item=>item.modelId===CHAT_MODEL_REF.modelId).accessDenied.chat,"key");
  await assert.rejects(preferredModel("chat",CHAT_MODEL_REF),{code:"CONFIGURATION_ERROR"});
  // A different credential with a successful, nonempty catalog has its own
  // advisory listing. Its omissions do not revoke the stored selection.
  const previousKey=process.env.OPENROUTER_API_KEY!;
  t.after(()=>{process.env.OPENROUTER_API_KEY=previousKey;});
  process.env.OPENROUTER_API_KEY="offline-new-catalog";
  unauthorizedChatRefresh=false;chatRows=[{id:"acme/other",name:"Other",description:"Chat",architecture:{input_modalities:["text"],output_modalities:["text"]}}];
  const delistedCatalog=await payload(await catalogRoute.POST(req("/api/models/catalog","POST",{mode:"chat"})));
  assert.equal(openrouterCatalog(delistedCatalog).chat.failure,null);
  assert.equal(openrouterCatalog(delistedCatalog).chat.models.some(row=>row.modelId===CHAT_MODEL_REF.modelId),false);
  assert.deepEqual((await payload(await models.GET(req("/api/models")))).availability[`openrouter:${CHAT_MODEL_REF.modelId}`],{state:"notInCatalog",reason:null});
  assert.deepEqual(await preferredModel("chat",CHAT_MODEL_REF),CHAT_MODEL_REF);
});
test("media prices upgrade cached catalogs, survive reloads and retain prior quotes after endpoint failure", async t => {
  const { getCatalog } = await import("@/lib/models/catalog");
  let reads = 0, failure = false, empty = false;
  await storeSnapshot("image", [catalogRow("price-fixture/image", ["image"])]);
  t.mock.method(globalThis, "fetch", async input => {
    reads++;
    if (String(input).endsWith("/images/models")) return Response.json({ data: [{ id: "price-fixture/image" }] });
    return failure ? new Response("failed", { status: 503 }) : Response.json({ endpoints: [{ provider_name: "Fixture", pricing: empty ? [] : [{ billable: "output_image", unit: "image", cost_usd: 0.04, variant: "2k" }] }] });
  });
  const upgraded = await getCatalog("openrouter", "image");
  assert.equal(upgraded.source, "live");
  const prior = upgraded.models[0].priceInfo;
  assert.equal(prior.rates[0].costUsd, "0.04");
  assert.equal(reads, 2);
  const cached = await getCatalog("openrouter", "image");
  assert.equal(cached.source, "cache");
  assert.deepEqual(cached.models[0].priceInfo, prior);
  assert.equal(reads, 2);
  const added = await (await import("@/lib/models/preferences")).addModel(ref("price-fixture/image"));
  assert.equal(added.data.modelId, "price-fixture/image");
  assert.equal("priceInfo" in added.data, false);
  failure = true;
  const failed = await getCatalog("openrouter", "image", true);
  assert.equal(failed.models.length, 1);
  assert.deepEqual(failed.models[0].priceInfo, { ...prior, error: true });
  assert.deepEqual((await getCatalog("openrouter", "image")).models[0].priceInfo, { ...prior, error: true });
  failure = false; empty = true;
  const cleared = await getCatalog("openrouter", "image", true);
  assert.equal(cleared.models[0].priceInfo.rates.length, 0);
  assert.equal(cleared.models[0].priceInfo.error, false);
});

test("a provider-searching model is recognised from the catalog rather than left to the invoice",async()=>{
  await storeSnapshot("chat",[
    {...catalogRow("acme/online-search",["chat"]),providerSearch:true},
    {...catalogRow("acme/search-priced",["chat"]),pricing:{prompt:"0.001",search_context_cost:"0.01"}},
    {...catalogRow("acme/plain",["chat"]),providerSearch:false},
  ]);
  await (await import("@/lib/models/preferences")).addModel(ref("acme/online-search"));
  const settings=await getModelPreferences();
  assert.equal(settings.library.find(item=>item.modelId==="acme/online-search").providerSearch,true);
  // A library entry written before the field existed is "not known", and is
  // never presented as a model that searches on its own.
  const plain=await (await import("@/lib/models/preferences")).addModel(ref("acme/plain"));
  assert.equal(plain.data.providerSearch,false);
  const view=await payload(await models.GET(req("/api/models")));
  assert.equal(view.data.library.find(item=>item.modelId==="acme/plain").providerSearch,false);
});
test("the first model added for a mode becomes its default, and later additions leave that choice alone",async t=>{
  t.mock.method(globalThis, "fetch", async () => Response.json({ endpoints: [] }));
  // A fresh installation: nothing added, nothing selected.
  await saveModelPreferences(defaultModelPreferences());
  await storeSnapshot("chat",[catalogRow("acme/first",["chat","embedding"]),catalogRow("acme/second",["chat"])]);
  await storeSnapshot("image",[catalogRow("acme/paint",["image"])]);
  const add=async(modelId)=>payload(await libraryRoute.POST(req("/api/models/library","POST",{action:"add",model:ref(modelId)})));
  const first=await add("acme/first");
  assert.deepEqual(first.defaulted,["chat"]);
  let settings=await getModelPreferences();
  assert.deepEqual(settings.chat.model,ref("acme/first"));
  // Choosing an embedding model starts indexing, so that stays a deliberate step.
  assert.equal(settings.embedding,null);
  assert.deepEqual((await add("acme/second")).defaulted,[]);
  assert.deepEqual((await add("acme/paint")).defaulted,["image"]);
  const again=await add("acme/first");
  assert.equal(again.alreadyAdded,true);assert.deepEqual(again.defaulted,[]);
  settings=await getModelPreferences();
  assert.deepEqual(settings.chat.model,ref("acme/first"));assert.deepEqual(settings.image.model,ref("acme/paint"));assert.ok(!("video" in settings));
});
test("a cached read is priced as a cached read, not as a fresh input token",()=>{
  const {usageCost}=usageCostModule;
  const rate={inputPerMillion:10,outputPerMillion:20,perRequest:null,cacheReadPerMillion:1,cacheWritePerMillion:4};
  // 1,000 tokens of which 900 came from the cache.
  const used=usageCost("chat",{inputTokens:{total:1000,noCache:100,cacheRead:900,cacheWrite:0},outputTokens:{total:100,text:100}},{},rate);
  // 100 fresh at 10 + 900 cached at 1 + 100 output at 20, per million.
  assert.equal(used.costUsd,0.0039);
  // An unset cache rate means the input rate, which is what an older
  // configuration meant before the split existed.
  const unset=usageCost("chat",{inputTokens:{total:1000,noCache:100,cacheRead:900,cacheWrite:0},outputTokens:{total:100,text:100}},{},{inputPerMillion:10,outputPerMillion:20,perRequest:null});
  assert.equal(unset.costUsd,0.012);
  // A zero cache rate is an explicit free cache, and is honoured as one.
  assert.equal(usageCost("chat",{inputTokens:{total:1000,noCache:100,cacheRead:900,cacheWrite:0},outputTokens:{total:100,text:100}},{},{inputPerMillion:10,outputPerMillion:20,perRequest:null,cacheReadPerMillion:0,cacheWritePerMillion:0}).costUsd,0.003);
  // No split reported: charged as ordinary input, never as zero.
  assert.equal(usageCost("chat",{inputTokens:{total:1000},outputTokens:{total:100}},{},rate).costUsd,0.012);
});

test("historical not-found receipts stay in usage and cannot report a refusal for the current key",async()=>{
  const failure=(ref:{providerId:string;modelId:string},createdAt:Date)=>db.modelRequest.create({data:{requestId:randomUUID(),mode:"chat",modelId:ref.modelId,modelProvider:ref.providerId,status:"error",errorCode:"MODEL_UNAVAILABLE",durationMs:1,costSource:"unknown",createdAt}});
  const day=86_400_000,now=Date.now();
  await failure(CHAT_MODEL_REF,new Date(now-3*day));
  await failure(CHAT_MODEL_REF,new Date(now-day));
  // Removed entries and old receipts also remain unchanged.
  await failure({providerId:"openrouter",modelId:"removed/model"},new Date(now-day));
  await failure(IMAGE_MODEL_REF,new Date(now-40*day));
  const {data,recentFailures}=await payload(await models.GET(req("/api/models")));
  assert.equal(recentFailures,undefined);
  assert.ok(data.library.every(item=>!item.accessDenied));
  assert.equal(await db.modelRequest.count({where:{errorCode:"MODEL_UNAVAILABLE"}}),4);
});

test("a chat refresh keeps text-only outputs, corrects image generators and removes unsupported video generators",async t=>{
  // The chat catalog lists a vision chat model, an image model that also writes text, and one that writes only text but is in the image catalog as well.
  const chatRows=[
    {id:"acme/vision",name:"Vision",description:"Chat that reads images",architecture:{input_modalities:["text","image"],output_modalities:["text"]},supported_parameters:["tools"]},
    {id:"google/nano-lite",name:"Nano Lite",description:"Image generation",architecture:{input_modalities:["text","image"],output_modalities:["image","text"]},supported_parameters:["tools"]},
    {id:"acme/camera",architecture:{input_modalities:["text"],output_modalities:["text","video"]}},
    {id:"acme/video-only",architecture:{modality:"text->video"}},
    {id:"acme/video-reader",architecture:{modality:"text+video->text"}},
    {id:"acme/mixed",architecture:{output_modalities:["text","image","video"]}},
    {id:"acme/mixed",architecture:{output_modalities:["video"]}},
    {id:"acme/mixed",architecture:{output_modalities:["text"]}},
    {id:"acme/both",name:"Both",description:"Chat, and pictures through the image endpoint",architecture:{input_modalities:["text"],output_modalities:["text"]},supported_parameters:["tools"]},
  ];
  const imageRows=[
    {id:"google/nano-lite",name:"Nano Lite",description:"Image generation",architecture:{input_modalities:["text","image"],output_modalities:["image"]}},
    {id:"acme/both",name:"Both",description:"Image generation",architecture:{input_modalities:["text"],output_modalities:["image"]}},
  ];
  let chatAvailable=true;
  t.mock.method(globalThis,"fetch",async input=>{
    const url=String(input);
    if(url.includes("/endpoints")) return Response.json({endpoints:[]});
    if(url.endsWith("/images/models")) return Response.json({data:imageRows});
    if(url.includes("/models?output_modalities=text")) return chatAvailable?Response.json({data:chatRows}):new Response("unavailable",{status:503});
    return Response.json({data:[]});
  });
  // An entry added before the catalog said what it outputs: the old merge made it a chat model too, and the chat default.
  const legacy=await getModelPreferences();
  const now=new Date().toISOString();
  legacy.library=[...legacy.library,{providerId:"openrouter",modelId:"google/nano-lite",name:"Nano Lite",description:"",modes:["chat","image"],supportsImageInput:true,endpointImageInput:null,supportsTools:true,contextLength:null,pricing:{},addedAt:now,lastSeenAt:now}];
  legacy.library.push({ ...legacy.library.at(-1)!, modelId: "acme/camera", name: "Camera", modes: ["chat"] });
  legacy.library.push({ ...legacy.library.at(-1)!, modelId: "acme/mixed", modes: ["chat", "embedding"] });
  legacy.chat={model:ref("google/nano-lite"),fallback:ref("acme/camera")};
  legacy.auxiliary=ref("acme/camera");
  legacy.embedding=ref("acme/mixed");
  await db.workspacePreference.update({where:{id:"local"},data:{settings:legacy as never}});
  // With no chat catalog read yet, nothing is guessed: the entry stays as it is.
  chatAvailable=false;
  await payload(await catalogRoute.POST(req("/api/models/catalog","POST",{mode:"chat"})));
  assert.deepEqual((await getModelPreferences()).library.find(item=>item.modelId==="google/nano-lite")?.modes,["chat","image"]);

  chatAvailable=true;
  const chat=(await payload(await catalogRoute.POST(req("/api/models/catalog","POST",{mode:"chat"})))).catalogs.openrouter.chat;
  // Left out of the chat list on purpose, not counted as a skipped row.
  assert.deepEqual(chat.models.map(model=>model.modelId).sort(),["acme/both","acme/video-reader","acme/vision"]);
  assert.equal(chat.skipped,0);
  const corrected=await getModelPreferences();
  assert.deepEqual(corrected.library.find(item=>item.modelId==="google/nano-lite")?.modes,["image"]);
  assert.equal(corrected.library.some(item=>item.modelId==="acme/camera"),false);
  assert.deepEqual(corrected.library.find(item=>item.modelId==="acme/mixed")?.modes,["embedding","image"]);
  assert.deepEqual(corrected.embedding,ref("acme/mixed"));
  assert.equal(corrected.chat.fallback,null);
  assert.equal(corrected.auxiliary,null);
  assert.equal(chat.libraryChanged,true);
  for(const id of ["acme/camera","acme/video-only"]) {
    await payload(await libraryRoute.POST(req("/api/models/library","POST",{action:"add",model:ref(id)})),404);
  }
  assert.equal(corrected.chat.model,null,"the chat default that named it is cleared, so a chat model is asked for");
  // The server refuses it for chat, as the message box no longer offers it.
  await assert.rejects(preferredModel("chat",ref("google/nano-lite")),(error:{code?:string})=>error.code==="CONFIGURATION_ERROR");

  // Added again from the image catalog: image only. A vision chat model is chat; one in both catalogs that writes only text is both.
  await payload(await catalogRoute.POST(req("/api/models/catalog","POST",{mode:"image"})));
  for(const modelId of ["google/nano-lite","acme/vision","acme/both"]) await payload(await libraryRoute.POST(req("/api/models/library","POST",{action:"add",model:ref(modelId)})));
  const library=new Map((await getModelPreferences()).library.map(item=>[item.modelId,item]));
  assert.deepEqual(library.get("google/nano-lite")?.modes,["image"]);
  assert.equal(library.get("google/nano-lite")?.supportsTools,false);
  assert.deepEqual(library.get("acme/vision")?.modes,["chat"]);
  assert.equal(library.get("acme/vision")?.supportsImageInput,true);
  assert.deepEqual([...(library.get("acme/both")?.modes??[])].sort(),["chat","image"]);
  // Choosing the image model for chat is refused; for pictures it is accepted.
  const settings=await getModelPreferences();
  assert.equal((await models.PUT(req("/api/models","PUT",{...settings,chat:{model:ref("google/nano-lite"),fallback:null}}))).status,400);
  await payload(await models.PUT(req("/api/models","PUT",{...settings,chat:{model:ref("acme/vision"),fallback:null},image:{model:ref("google/nano-lite"),fallback:null}})));
  assert.deepEqual(await preferredModel("image"),ref("google/nano-lite"));
});
