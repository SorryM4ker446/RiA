import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createTestDatabase } from "../helpers/database";
import { chatModelPreferencesSchema, readChatModelPreferences } from "@/lib/chat/model-preferences";
import { preferencePatch } from "@/lib/models/preference-edits";
import { defaultModelPreferences, preferencesSchema, upgradeModelPreferences, type ModelRef } from "@/lib/models/preferences-schema";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { getModelPreferences, writeModelPreferences } = await import("@/lib/models/preferences");
after(async () => { await db.$disconnect(); cleanup(); });

const video = { providerId: "openrouter", modelId: "shared" } as const;
const chat = { providerId: "deepseek", modelId: "shared" } as const;
const mixed = { providerId: "openrouter", modelId: "mixed" } as const;
const image = { providerId: "openrouter", modelId: "image" } as const;
const date = "2026-08-30T00:00:00.000Z";
const withoutKeys = (library: readonly object[]) => library.map(entry => ({ ...entry, unconfigured: true }));
function item(ref: ModelRef, ...modes: string[]) {
  return { ...ref, name: ref.modelId, description: "", modes, supportsTools: false, supportsImageInput: false,
    endpointImageInput: null, contextLength: null, pricing: {}, addedAt: date, lastSeenAt: date };
}

const settings = {
  ...defaultModelPreferences(), version: 3, defaultMode: "video",
  library: [item(video, "video"), item(chat, "chat"), item(mixed, "image", "video", "embedding"), item(image, "image")],
  video: { model: video, fallback: mixed }, chat: { model: chat, fallback: null },
  image: { model: mixed, fallback: image }, embedding: mixed, auxiliary: chat,
  legacyCandidates: [{ mode: "video", ref: video }, { mode: "chat", ref: chat }],
  backupRetentionDays: 45, backupMaxCount: 12, thinking: { enabled: true, effort: "high" },
  persona: { name: "Ada", language: "en", answerStyle: "brief", notes: "Retain" },
  rates: { "openrouter:shared": { inputPerMillion: null, outputPerMillion: null, perRequest: 1.5 } },
  contextLimits: { "deepseek:shared": { contextLength: 8192, maxOutputTokens: 2048 } },
  callLimits: { ...defaultModelPreferences().callLimits, maxConcurrent: 3, imageRequestsPerMinute: 7 },
};

test("reading, editing and reopening a workspace preserves independent model selections and settings", async () => {
  await db.workspacePreference.create({ data: { id: "local", settings } });
  const snapshot = structuredClone(settings);
  const { video: _removed, ...kept } = settings;
  const expected = { ...kept, version: 4, defaultMode: "chat", legacyCandidates: [{ mode: "chat", ref: chat }],
    library: [item(chat, "chat"), item(mixed, "image", "embedding"), item(image, "image")] };
  assert.deepEqual(upgradeModelPreferences(settings), expected);
  assert.deepEqual(settings, snapshot);
  const [first, second] = await Promise.all([getModelPreferences(), getModelPreferences()]);
  const visible = { ...expected, library: withoutKeys(expected.library) };
  assert.deepEqual(first, visible);
  assert.deepEqual(second, visible);
  assert.deepEqual((await db.workspacePreference.findUniqueOrThrow({ where: { id: "local" } })).settings, expected);
  assert.deepEqual(upgradeModelPreferences(first), first);
  await writeModelPreferences({ changes: [{ path: ["backupMaxCount"], before: 12, after: 9 }] }, "patch");
  await db.$disconnect();
  assert.deepEqual(await getModelPreferences(), { ...visible, backupMaxCount: 9, legacyCandidates: [] });
  assert.equal(await db.modelRequest.count(), 0);
});

test("retiring a video-only library selects no replacement, including for an old generator listed as chat", () => {
  const old = { ...defaultModelPreferences(), version: 3, defaultMode: "video", video: { model: video, fallback: null },
    library: [item(video, "video")] };
  assert.deepEqual(upgradeModelPreferences(old), defaultModelPreferences());
  const generator = { ...old, library: [item(video, "chat", "video")], chat: { model: video, fallback: null }, auxiliary: video };
  assert.deepEqual(upgradeModelPreferences(generator), defaultModelPreferences());
  const withFallback = upgradeModelPreferences({ ...generator, library: [...generator.library, item(chat, "chat")], chat: { model: video, fallback: chat } });
  assert.deepEqual(withFallback.chat, { model: null, fallback: chat });
  const withImage = upgradeModelPreferences({ ...generator, library: [{ ...item(video, "chat", "video", "image"), supportsTools: true }],
    image: { model: video, fallback: null }, chat: { model: null, fallback: video } });
  assert.deepEqual(withImage.library, [item(video, "image")]);
  assert.deepEqual(withImage.image, { model: video, fallback: null });
  assert.deepEqual(withImage.chat, { model: null, fallback: null });
});

test("a separate text-only chat listing preserves existing mixed-library chat selections across upgrades", async t => {
  const main = { providerId: "openrouter", modelId: "acme/main" } as const;
  const fallback = { providerId: "openrouter", modelId: "acme/fallback" } as const;
  const auxiliary = { providerId: "openrouter", modelId: "acme/auxiliary" } as const;
  const refs = [main, fallback, auxiliary];
  // A model accepting a video frame could set the old flag even if its chat endpoint was text-only.
  const library = [...refs.map(ref => ({ ...item(ref, "chat", "video"), supportsTools: true, supportsImageInput: true })), item(video, "video")];
  const previous = { ...defaultModelPreferences(), version: 3, video: { model: main, fallback: video },
    chat: { model: main, fallback }, auxiliary, library };
  const v2 = { version: 2, defaultMode: "chat", chat: { modelId: main.modelId, fallbackId: fallback.modelId },
    image: { modelId: null, fallbackId: null }, video: { modelId: main.modelId, fallbackId: video.modelId },
    embeddingModelId: null, library, rates: {}, backupRetentionDays: 30, backupMaxCount: 10 };
  t.after(async () => { await db.modelCatalogSnapshot.deleteMany(); });
  await db.modelCatalogSnapshot.create({ data: { providerId: "openrouter", mode: "chat",
    models: [...refs, video].map(ref => ({ ...item(ref, "chat"), outputs: ["TEXT"], supportsImageInput: ref === fallback })) } });
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected network call"); });
  for (const saved of [v2, previous]) {
    // A detached backup cannot rely on the destination workspace's cache.
    assert.deepEqual(upgradeModelPreferences(saved), defaultModelPreferences());
    await db.workspacePreference.upsert({ where: { id: "local" }, create: { id: "local", settings: saved }, update: { settings: saved } });
    const expected = { ...defaultModelPreferences(), chat: previous.chat, auxiliary: saved === previous ? auxiliary : null,
      library: refs.map(ref => ({ ...item(ref, "chat"), supportsTools: true, supportsImageInput: ref === fallback })) };
    assert.deepEqual(await getModelPreferences(), { ...expected, library: withoutKeys(expected.library) });
  }
  await db.modelCatalogSnapshot.deleteMany();
  assert.deepEqual((await getModelPreferences()).auxiliary, auxiliary);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(await db.modelRequest.count(), 0);
});

test("a later video listing only affects matching old chat entries and keeps verified image endpoints", async t => {
  const standalone = { providerId: "openrouter", modelId: "acme/chat" } as const;
  const verified = { providerId: "openrouter", modelId: "acme/verified" } as const;
  const plain = { ...item(standalone, "chat"), supportsImageInput: true };
  const endpoint = { ...item(mixed, "chat", "image", "video"), supportsImageInput: true, endpointImageInput: true };
  const previous = { ...defaultModelPreferences(), version: 3, video: { model: mixed, fallback: null },
    library: [item(video, "chat"), item(chat, "chat"), item(verified, "chat"), plain, endpoint],
    chat: { model: video, fallback: verified }, auxiliary: video, image: { model: mixed, fallback: null } };
  t.after(async () => { await db.modelCatalogSnapshot.deleteMany(); });
  await db.modelCatalogSnapshot.createMany({ data: [
    { providerId: "openrouter", mode: "video", models: [item(video, "video"), item(verified, "video")] },
    { providerId: "openrouter", mode: "chat", models: [item(video, "chat"),
      { ...item(verified, "chat"), outputs: ["text"] }, { ...item(mixed, "chat"), outputs: ["text"] }] },
  ] });
  await db.workspacePreference.upsert({ where: { id: "local" }, create: { id: "local", settings: previous }, update: { settings: previous } });
  // Only the image editing endpoint accepts a reference. Its capability must
  // not authorize sending an image to the independent text chat endpoint.
  assert.deepEqual(await getModelPreferences(), { ...defaultModelPreferences(), chat: { model: null, fallback: verified },
    image: previous.image, library: withoutKeys([item(chat, "chat"), item(verified, "chat"), plain,
      { ...endpoint, modes: ["chat", "image"], supportsImageInput: false }]) });
  // A backup has no independent video catalog and keeps ordinary chat entries as saved.
  assert.deepEqual(upgradeModelPreferences(previous).chat, previous.chat);
});

test("an old editor's reference support alone cannot authorize chat images after a portable restore", () => {
  const editor = { ...item(mixed, "chat", "image"), supportsImageInput: true, endpointImageInput: true };
  const vision = { ...item(chat, "chat", "image"), supportsImageInput: true, endpointImageInput: false };
  const previous = { ...defaultModelPreferences(), version: 3, video: { model: null, fallback: null },
    library: [editor, vision], chat: { model: mixed, fallback: chat }, auxiliary: mixed, image: { model: mixed, fallback: chat } };
  const upgraded = upgradeModelPreferences(previous);
  assert.deepEqual(upgraded.library, [{ ...editor, supportsImageInput: false }, vision]);
  assert.deepEqual(upgraded.chat, previous.chat);
  assert.deepEqual(upgraded.image, previous.image);
  assert.deepEqual(upgraded.auxiliary, mixed);
  assert.deepEqual(upgradeModelPreferences(upgraded), upgraded);
});

test("a legacy image generator needs a separate chat output when the cached listing only generates media", async t => {
  const editors = ["generator", "text-first", "text-last"].map(modelId =>
    ({ ...item({ providerId: "openrouter", modelId }, "chat", "image"), supportsTools: true, endpointImageInput: true }));
  const ref = ({ providerId, modelId }: ModelRef) => ({ providerId, modelId });
  const [generator, first, last] = editors.map(ref);
  const previous = { ...defaultModelPreferences(), version: 3, video: { model: null, fallback: null }, library: editors,
    chat: { model: generator, fallback: last }, auxiliary: generator, image: { model: generator, fallback: first } };
  const media = editors.map(entry => ({ ...entry, outputs: ["text", "IMAGE"] }));
  const text = { ...item(first, "chat"), outputs: ["text"] };
  const vision = { ...item(last, "chat"), outputs: ["text"], supportsImageInput: true };
  t.after(async () => { await db.modelCatalogSnapshot.deleteMany(); });
  await db.modelCatalogSnapshot.create({ data: { providerId: "openrouter", mode: "chat", models: [text, ...media, vision] } });
  await db.workspacePreference.upsert({ where: { id: "local" }, create: { id: "local", settings: previous }, update: { settings: previous } });
  const upgraded = await getModelPreferences();
  assert.deepEqual(upgraded.chat, { model: null, fallback: last });
  assert.equal(upgraded.auxiliary, null);
  assert.deepEqual(upgraded.image, previous.image);
  assert.deepEqual(upgraded.library, withoutKeys([
    { ...editors[0], modes: ["image"], supportsTools: false, supportsImageInput: true },
    editors[1], { ...editors[2], supportsImageInput: true },
  ]));
});

test("cached chat outputs correct older entries even without a separate video catalog", async t => {
  const { addModel } = await import("@/lib/models/preferences");
  const retired = { providerId: "openrouter", modelId: "acme/retired" } as const;
  const fallback = { providerId: "openrouter", modelId: "acme/fallback" } as const;
  const editor = { ...item(mixed, "chat", "image"), supportsImageInput: true, endpointImageInput: true };
  const previous = { ...defaultModelPreferences(), version: 3, video: { model: null, fallback: null },
    library: [item(retired, "chat"), item(fallback, "chat"), editor],
    chat: { model: retired, fallback }, auxiliary: retired };
  t.after(async () => { await db.modelCatalogSnapshot.deleteMany(); });
  await db.workspacePreference.upsert({ where: { id: "local" }, create: { id: "local", settings: previous }, update: { settings: previous } });
  await db.modelCatalogSnapshot.create({ data: { providerId: "openrouter", mode: "chat", models: [
    { ...item(retired, "chat"), outputs: ["text", "video"] }, { ...item(retired, "chat"), outputs: ["text"] },
    { ...item(fallback, "chat"), outputs: ["text"] }, { ...item(mixed, "chat"), outputs: ["text"] },
  ] } });
  const expected = { model: null, fallback };
  const settings = await getModelPreferences();
  assert.deepEqual(settings.chat, expected);
  assert.equal(settings.auxiliary, null);
  assert.deepEqual(settings.library, withoutKeys([item(fallback, "chat"), { ...editor, supportsImageInput: false }]));
  // Syncing the retained backup model cannot promote it to both roles.
  assert.deepEqual((await addModel(fallback)).defaulted, []);
  assert.deepEqual((await getModelPreferences()).chat, expected);
});

test("refreshing before the first settings read preserves existing chat evidence and applies new corrections", async t => {
  const { getCatalog } = await import("@/lib/models/catalog");
  const omitted = { providerId: "openrouter", modelId: "acme/omitted" } as const;
  const corrected = { providerId: "openrouter", modelId: "acme/updated" } as const;
  const previous = { ...defaultModelPreferences(), version: 3, video: { model: omitted, fallback: null },
    library: [item(omitted, "chat", "video"), item(corrected, "chat", "video")],
    chat: { model: omitted, fallback: corrected }, auxiliary: omitted };
  const oldKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "offline";
  t.after(async () => {
    if (oldKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = oldKey;
    await db.modelCatalogSnapshot.deleteMany();
  });
  let data: unknown[];
  t.mock.method(globalThis, "fetch", async () => Response.json({ data }));
  for (const correction of [false, true]) {
    await db.workspacePreference.upsert({ where: { id: "local" }, create: { id: "local", settings: previous }, update: { settings: previous } });
    await db.modelCatalogSnapshot.deleteMany();
    await db.modelCatalogSnapshot.create({ data: { providerId: "openrouter", mode: "chat",
      models: [omitted, corrected].map(ref => ({ ...item(ref, "chat"), outputs: ["text"] })) } });
    data = [{ id: "acme/other", architecture: { output_modalities: ["text"] } }];
    if (correction) data.push({ id: corrected.modelId, architecture: { output_modalities: ["image", "video"] } });
    const refreshed = await getCatalog("openrouter", "chat", true);
    assert.equal(refreshed.source, "live");
    const saved = await getModelPreferences();
    assert.deepEqual(saved.chat, { model: omitted, fallback: correction ? null : corrected });
    assert.deepEqual(saved.auxiliary, omitted);
    assert.deepEqual(saved.library, [item(omitted, "chat"), item(corrected, correction ? "image" : "chat")]);
    assert.equal(Boolean(refreshed.libraryChanged), correction);
  }
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: previous } });
  await db.modelCatalogSnapshot.deleteMany();
  data = [{ id: omitted.modelId, architecture: { output_modalities: ["text"] } }];
  assert.equal((await getCatalog("openrouter", "chat", true)).source, "live");
  assert.deepEqual((await getModelPreferences()).chat, { model: omitted, fallback: null });
});

test("mixed-library chat requires unambiguous text output from the same provider and model", async t => {
  const id = (modelId: string): ModelRef => ({ providerId: "openrouter", modelId });
  const row = (modelId: string, outputs: string[]) => ({ ...item(id(modelId), "chat"), outputs });
  const refs = [video, chat, ...["missing", "empty", "image", "video", "audio", "duplicate", "reversed", "wrong-mode", "uncached"].map(id)];
  const previous = { ...defaultModelPreferences(), version: 3, video: { model: video, fallback: null },
    library: refs.map(ref => item(ref, "chat", "video")), chat: { model: video, fallback: id("missing") }, auxiliary: id("video") };
  t.after(async () => { await db.modelCatalogSnapshot.deleteMany(); });
  await db.modelCatalogSnapshot.createMany({ data: [
    { providerId: "deepseek", mode: "chat", models: [{ ...item(chat, "chat"), outputs: ["text"] }] },
    { providerId: "openrouter", mode: "image", models: [row("uncached", ["text"])] },
    { providerId: "openrouter", mode: "chat", models: [
      { ...item(chat, "chat"), outputs: ["text"] }, item(id("missing"), "chat"), row("empty", []),
      row("image", ["text", "image"]), row("video", ["text", "video"]), row("audio", ["text", "audio"]),
      row("duplicate", ["text"]), row("duplicate", ["video"]), row("reversed", ["video"]), row("reversed", ["text"]),
      { ...row("wrong-mode", ["text"]), modes: ["image"] },
    ] },
  ] });
  await db.workspacePreference.upsert({ where: { id: "local" }, create: { id: "local", settings: previous }, update: { settings: previous } });
  assert.deepEqual(await getModelPreferences(), { ...defaultModelPreferences(), library: withoutKeys([item(chat, "chat")]) });
});

test("earlier formats drop only retired selections and never promote a candidate", () => {
  const old = { defaultMode: "video", video: { modelId: video.modelId, fallbackId: null },
    chat: { modelId: "text", fallbackId: null }, image: { modelId: image.modelId, fallbackId: null },
    rates: {}, backupRetentionDays: 30, backupMaxCount: 10 };
  const text = { providerId: "openrouter", modelId: "text" } as const;
  assert.deepEqual(upgradeModelPreferences({ ...old, version: 1 }), { ...defaultModelPreferences(),
    legacyCandidates: [{ mode: "chat", ref: text }, { mode: "image", ref: image }] });
  const library = [item(text, "chat"), item(image, "image")];
  const upgraded = upgradeModelPreferences({ ...old, version: 2, embeddingModelId: null, library: [...library, item(video, "video")] });
  assert.deepEqual(upgraded, { ...defaultModelPreferences(), library, chat: { model: text, fallback: null }, image: { model: image, fallback: null } });
});

test("unknown and corrupt stored settings fail without being overwritten, including corrupt retired references", async () => {
  for (const invalid of [{ ...settings, version: 5 }, { ...settings, video: { model: chat, fallback: null } },
    { ...settings, chat: { model: chat, fallback: chat } }, { ...settings, extra: true }]) {
    await db.workspacePreference.upsert({ where: { id: "local" }, create: { id: "local", settings: invalid }, update: { settings: invalid } });
    await assert.rejects(getModelPreferences(), { code: "CONFIGURATION_ERROR" });
    assert.deepEqual((await db.workspacePreference.findUniqueOrThrow({ where: { id: "local" } })).settings, invalid);
  }
});

test("old conversations keep explicit nulls and partial selections while new writes reject retired fields", () => {
  const active = { modelMode: "chat", selectedChatModel: chat, selectedImageModel: null };
  const previous = { ...active, modelMode: "video", selectedVideoModel: video };
  assert.deepEqual(readChatModelPreferences(previous), active);
  assert.deepEqual(readChatModelPreferences({ selectedVideoModel: null, selectedChatModel: chat }), { selectedChatModel: chat });
  assert.deepEqual(readChatModelPreferences({ ...active, modelMode: "image", selectedVideoModel: null }), { ...active, modelMode: "image" });
  assert.equal(readChatModelPreferences({ ...previous, unknown: true }), null);
  assert.deepEqual(chatModelPreferencesSchema.parse(active), active);
  assert.equal(chatModelPreferencesSchema.safeParse({ ...active, selectedVideoModel: null }).success, false);
  assert.equal(chatModelPreferencesSchema.safeParse({ ...active, modelMode: "video" }).success, false);
  assert.equal(preferencesSchema.safeParse(settings).success, false);
  assert.equal(preferencesSchema.safeParse({ ...defaultModelPreferences(), video: settings.video }).success, false);
  assert.equal(preferencePatch.safeParse({ changes: [{ path: ["video", "model"], before: null, after: video }] }).success, false);
  assert.equal(preferencePatch.safeParse({ changes: [{ path: ["defaultMode"], before: "chat", after: "video" }] }).success, false);
});
