import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { GenerationRecipe } from "@/lib/media/generation-recipe";
import type { TestContext } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { distinctPng, testPng, testVideo, providerState, getImageModel } from "../helpers/model-provider";
import { seedTestModelPreferences } from "../helpers/model-library";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");

const { DEFAULT_IMAGE_MODEL } = await import("@/config/model");
const { MEDIA_LIMITS } = await import("@/lib/media/limits");
const { encodePersistedUserMessage } = await import("@/lib/ai/ui-message");
const storage = await import("@/lib/media/storage");
const { saveChatMessage } = await import("@/lib/chat/store");
const { encodeMediaMessage } = await import("@/lib/media/message-codec");
const routes = {
  library: await import("@/app/api/media/library/route"), details: await import("@/app/api/media/[id]/details/route"),
  regenerate: await import("@/app/api/media/[id]/regenerate/route"), media: await import("@/app/api/media/[id]/route"),
  locate: await import("@/app/api/media/[id]/locate/route"),
  image: await import("@/app/api/image/route"),
};
let cookie;
const context = id => ({ params: Promise.resolve({ id }) });
const req = (url, method = "GET", body = undefined, session = cookie, headers = {}) => new NextRequest(`http://localhost${url}`, { method, headers: { cookie: session, "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
async function payload(response, status = 200) { assert.equal(response.status, status, await response.clone().text()); return response.json(); }
// Each a different picture: attaching the same bytes again would reuse the asset.
let pictures = 0;
async function image() { return storage.createMediaAsset({ bytes: distinctPng(++pictures), kind: "attachment", mediaType: "image/png", description: "Uploaded image" }); }
async function chat() { return db.chat.create({ data: { title: "Media source" } }); }
async function generate(body = {}) { return payload(await routes.image.POST(req("/api/image", "POST", { prompt: "Original prompt", ...body }))); }
async function detail(id, session = cookie) { return (await payload(await routes.details.GET(req(`/api/media/${id}/details`, "GET", undefined, session), context(id)))).data; }
async function regenerate(id, body: Record<string, unknown> = { confirm: true }, session = cookie) { return routes.regenerate.POST(req(`/api/media/${id}/regenerate`, "POST", body, session), context(id)); }
beforeEach(async (t: TestContext) => {
  t.mock.method(console, "error", () => {});
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  globalThis.__riaRateLimitStore?.clear();
  providerState.imageCalls.length = 0;
  cookie = localAccessCookie();
  await db.message.deleteMany({});
  await db.chat.deleteMany({});
  await db.memory.deleteMany({});
  await db.scheduledJob.deleteMany({});
  await db.knowledgeDocument.deleteMany({});
  await db.mediaAsset.deleteMany({});
  await db.modelRequest.deleteMany({});
  await db.workspacePreference.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

test("media library paginates equal timestamps, scopes filters and hides foreign or deleted assets", async () => {
  const rows = [];
  for (let i = 0; i < 27; i++) rows.push(await image());
  const video = await storage.createMediaAsset({ bytes: testVideo, kind: "generated-video", mediaType: "video/mp4" });
  await image();
  await db.mediaAsset.updateMany({ where: {}, data: { createdAt: new Date(1000) } });
  await db.mediaAsset.update({ where: { id: rows[0].id }, data: { deletedAt: new Date() } });
  const first = await payload(await routes.library.GET(req("/api/media/library")));
  assert.equal(first.data.length, 24);
  assert.equal(JSON.stringify(first).includes("relativePath"), false);
  assert.equal((await payload(await routes.library.GET(req("/api/media/library?type=video")))).data[0].id, video.id);
  const last = first.data.at(-1).id;
  await storage.deleteMediaAsset(last);
  const second = await payload(await routes.library.GET(req(`/api/media/library?cursor=${first.pageInfo.nextCursor}`)));
  assert.equal(second.data.length, 4);
  assert.equal(new Set([...first.data, ...second.data].map(asset => asset.id)).size, 28);
  assert.deepEqual((await payload(await routes.library.GET(req("/api/media/library?type=video")))).data.map(asset => asset.id), last === video.id ? [] : [video.id]);
  for (const query of ["limit=101", "limit=0", "type=wrong", "type=image&type=video", "kind=unknown", "usage=wrong", "extra=1", `type=video&cursor=${first.pageInfo.nextCursor}`]) assert.equal((await routes.library.GET(req(`/api/media/library?${query}`))).status, 400);
  // A cursor issued for a different filter scope is rejected, and the same
  // request without the local credential never reaches the library.
  assert.equal((await routes.library.GET(req(`/api/media/library?type=video&cursor=${first.pageInfo.nextCursor}`))).status, 400);
  assert.equal((await routes.library.GET(req("/api/media/library", "GET", undefined, ""))).status, 401);
});

test("new generations persist validated parameters, source chats and protected input references", async () => {
  const input = await image(), source = await chat();
  const result = await generate({ prompt: "  Original prompt  ", chatId: source.id, inputImages: [{ url: `/api/media/${input.id}`, mediaType: "image/png" }] });
  const output = await detail(result.asset.assetId);
  assert.equal(output.sourceChat.id, source.id); assert.equal(output.modelId, DEFAULT_IMAGE_MODEL);
  // The recipe records which provider produced the file, so regenerating it
  // later reaches the same endpoint rather than a same-named model elsewhere.
  assert.deepEqual(output.generation, { version: 1, type: "image", prompt: "Original prompt", modelId: DEFAULT_IMAGE_MODEL, modelProvider: "openrouter", inputImages: [{ assetId: input.id, mediaType: "image/png" }] });
  assert.equal(output.regenerationUnavailable, null);
  assert.equal((await detail(input.id)).generationReferenceCount, 1);
  assert.equal((await routes.media.DELETE(req(`/api/media/${input.id}`, "DELETE"), context(input.id))).status, 409);
  const referenced = await payload(await routes.library.GET(req("/api/media/library?usage=referenced")));
  assert.deepEqual(referenced.data.map(asset => asset.id), [input.id]);
  assert.equal((await storage.getMediaStats()).referencedCount, 1);
});

test("a generated image at the output limit can be saved and reused by reference, within the combined limit", async () => {
  const bytes = Buffer.alloc(MEDIA_LIMITS.generatedImageBytes);
  testPng.copy(bytes);
  const input = await storage.createMediaAsset({ bytes, kind: "generated-image", mediaType: "image/png" });
  const reference = { url: `/api/media/${input.id}`, mediaType: "image/png" };
  const source = await chat();
  const message = await saveChatMessage({
    chatId: source.id,
    role: "user",
    content: encodePersistedUserMessage({ type: "user-message", text: "Change the background", files: [reference] }),
  });
  assert.equal(await db.messageMedia.count({ where: { messageId: message.id, assetId: input.id } }), 1);
  const output = await generate({ chatId: source.id, inputImages: [reference] });
  assert.deepEqual((await detail(output.asset.assetId)).generation.inputImages, [{ assetId: input.id, mediaType: "image/png" }]);
  assert.ok(bytes.equals(providerState.imageCalls[0].files[0].data));
  const other = await image();
  await payload(await routes.image.POST(req("/api/image", "POST", {
    prompt: "Combine the pictures",
    inputImages: [reference, { url: `/api/media/${other.id}`, mediaType: "image/png" }],
  })), 400);
  assert.equal(providerState.imageCalls.length, 1);
});

test("image regeneration reuses owned inputs, creates a distinct file and leaves history unchanged", async () => {
  const input = await image(), source = await chat();
  const original = await generate({ chatId: source.id, inputImages: [{ url: `/api/media/${input.id}`, mediaType: "image/png" }] });
  const message = await saveChatMessage({ chatId: source.id, role: "assistant", content: encodeMediaMessage({ type: "image-result", assetId: original.asset.assetId, modelId: DEFAULT_IMAGE_MODEL, text: "Original answer" }) });
  const result = await payload(await regenerate(original.asset.assetId), 201);
  assert.notEqual(result.asset.assetId, original.asset.assetId);
  assert.equal(providerState.imageCalls.length, 2);
  assert.equal(providerState.imageCalls[1].prompt, providerState.imageCalls[0].prompt);
  assert.deepEqual(providerState.imageCalls[1].files, providerState.imageCalls[0].files);
  assert.equal((await db.message.findUnique({ where: { id: message.id } })).content, message.content);
  assert.equal((await detail(original.asset.assetId)).messageReferenceCount, 1);
  assert.equal((await detail(result.asset.assetId)).messageReferenceCount, 0);
  assert.deepEqual((await detail(result.asset.assetId)).generation, (await detail(original.asset.assetId)).generation);
});

async function unopenedVideo() {
  const video = await storage.createMediaAsset({ bytes: testVideo, kind: "generated-video", mediaType: "video/mp4" });
  const source = await chat();
  const content = encodeMediaMessage({ type: "video-result", videoUrl: "/api/media/" + video.id, modelId: "retired", text: "Saved" });
  const message = await db.message.create({ data: { chatId: source.id, role: "assistant", content } });
  await db.mediaAsset.update({ where: { id: video.id }, data: { lastUsedAt: new Date(0) } });
  return { video, source, content, message };
}

test("unopened video links count before filtering and do not turn nearby text or images into references", async () => {
  const { video, source, message, content } = await unopenedVideo();
  const picture = await image();
  const unused = await storage.createMediaAsset({ bytes: testVideo, kind: "generated-video", mediaType: "video/mp4" });
  const invalid = content.replace(video.id, unused.id);
  await db.message.createMany({ data: [
    { chatId: source.id, role: "user", content: invalid },
    ...[content, content.replace(video.id, picture.id), invalid.replace("video-result", "image-result"),
      invalid.replace(unused.id, unused.id + "?download=1"), invalid.slice(0, -2), "Quoted " + invalid,
      "x".repeat(2_000_000) + invalid].map(value => ({ chatId: source.id, role: "assistant" as const, content: value })),
  ] });
  await db.messageMedia.create({ data: { messageId: message.id, assetId: video.id } });
  const list = async (usage: string) => (await payload(await routes.library.GET(req("/api/media/library?usage=" + usage)))).data;
  assert.deepEqual((await list("referenced")).map(item => [item.id, item.referenceCount]), [[video.id, 2]]);
  assert.deepEqual((await list("unused")).map(item => item.id).sort(), [picture.id, unused.id].sort());
  assert.equal((await detail(video.id)).messageReferenceCount, 2);
  assert.equal(await db.message.count({ where: { content } }), 2);
  assert.equal(await db.messageMedia.count(), 2);
  assert.equal((await storage.getMediaStats()).referencedCount, 1);
});

test("direct removal and cleanup each protect unopened video links before the library loads", async () => {
  const first = await unopenedVideo();
  const remove = (id: string) => routes.media.DELETE(req(`/api/media/${id}`, "DELETE"), context(id));
  assert.equal((await remove(first.video.id)).status, 409);
  const second = await unopenedVideo();
  const unused = await storage.createMediaAsset({ bytes: testVideo, kind: "generated-video", mediaType: "video/mp4" });
  await db.mediaAsset.update({ where: { id: unused.id }, data: { lastUsedAt: new Date(0) } });
  assert.deepEqual(await storage.cleanupMedia(), { removedCount: 1, failedCount: 0, freedBytes: unused.byteSize });
  for (const { video } of [first, second]) {
    assert.deepEqual(await storage.readMediaAsset(video), testVideo);
    assert.equal((await detail(video.id)).messageReferenceCount, 1);
  }
  await db.message.delete({ where: { id: first.message.id } });
  assert.equal((await remove(first.video.id)).status, 200);
});

test("a video link is indexed once across concurrent history, details, stats and removal", async () => {
  const { migrateMessageMedia } = await import("@/lib/media/messages");
  const { video, message } = await unopenedVideo();
  const [response, stats, removed, migrated] = await Promise.all([
    routes.details.GET(req(`/api/media/${video.id}/details`), context(video.id)),
    storage.getMediaStats(), routes.media.DELETE(req(`/api/media/${video.id}`, "DELETE"), context(video.id)),
    migrateMessageMedia(message),
  ]);
  assert.equal(removed.status, 409);
  assert.equal((await payload(response)).data.messageReferenceCount, 1);
  assert.equal(stats.referencedCount, 1);
  assert.equal(stats.reclaimableCount, 0);
  assert.equal(await db.messageMedia.count({ where: { assetId: video.id } }), 1);
  assert.match(migrated.content, /"assetId"/);
  assert.deepEqual(await storage.readMediaAsset(video), testVideo);
});

test("unopened video links survive rollback, rowid reuse and a restore with the same message IDs", async () => {
  const { withVideoReferences } = await import("@/lib/media/video-references");
  const { recordWorkspaceVersion } = await import("@/lib/server/workspace-version");
  const first = await unopenedVideo();
  await assert.rejects(withVideoReferences(async tx => {
    assert.equal(await tx.messageMedia.count(), 1);
    throw new Error("rollback");
  }), /rollback/);
  assert.equal(await db.messageMedia.count(), 0);
  assert.equal((await storage.getMediaStats()).referencedCount, 1);
  await db.message.delete({ where: { id: first.message.id } });
  const second = await unopenedVideo();
  assert.equal((await detail(second.video.id)).messageReferenceCount, 1);
  await db.$transaction(async tx => {
    await tx.message.delete({ where: { id: second.message.id } });
    await tx.message.create({ data: second.message });
    await recordWorkspaceVersion(tx, randomUUID());
  });
  assert.equal(await db.messageMedia.count(), 0);
  assert.equal((await detail(second.video.id)).messageReferenceCount, 1);
});

test("historical videos retain their parameters, input links and messages without admitting a new request", async () => {
  const input = await image();
  const source = await chat();
  const generation: GenerationRecipe = { version: 1, type: "video", modelId: "archive/clip", prompt: "Saved clip", aspectRatio: "9:16", duration: 5, fps: 24,
    inputImages: [{ assetId: input.id, mediaType: "image/png" }] };
  const asset = await storage.createMediaAsset({ bytes: testVideo, kind: "generated-video", mediaType: "video/mp4",
    modelId: generation.modelId, sourceChatId: source.id, generation });
  const content = encodeMediaMessage({ type: "video-result", assetId: asset.id, modelId: generation.modelId, text: generation.prompt });
  const message = await saveChatMessage({ chatId: source.id, role: "assistant", content });
  const original = await detail(asset.id);
  assert.deepEqual(original.generation, generation);
  assert.equal(original.messageReferenceCount, 1);
  assert.deepEqual((await detail(input.id)).usedByGenerations, [asset.id]);
  const rejected = await payload(await regenerate(asset.id), 409);
  assert.equal(rejected.error.code, "CONFLICT");
  assert.equal(rejected.error.message, original.regenerationUnavailable);
  assert.deepEqual(await storage.readMediaAsset(await storage.getMediaAsset(asset.id)), testVideo);
  assert.equal((await db.message.findUniqueOrThrow({ where: { id: message.id } })).content, message.content);
  await db.chat.delete({ where: { id: source.id } });
  assert.equal((await detail(asset.id)).sourceChat, null);
  assert.deepEqual((await detail(asset.id)).generation, generation);
  // Even inconsistent metadata must not turn a video into a paid image request.
  await db.mediaAsset.update({ where: { id: asset.id }, data: { generation: { version: 1, type: "image", modelId: DEFAULT_IMAGE_MODEL, prompt: "Old", inputImages: [] } } });
  assert.equal((await regenerate(asset.id)).status, 409);
  assert.equal(providerState.imageCalls.length, 0);
  assert.equal(await db.modelRequest.count(), 0);
  assert.equal(await db.mediaAsset.count(), 2);
  assert.equal(globalThis.__riaRateLimitStore?.size ?? 0, 0);
});

test("cleanup preserves generation dependencies and refreshes their grace period when outputs are deleted", async () => {
  const input = await image();
  const original = await generate({ inputImages: [{ url: `/api/media/${input.id}`, mediaType: "image/png" }] });
  await db.mediaAsset.updateMany({ where: {}, data: { lastUsedAt: new Date(0) } });
  const result = await storage.cleanupMedia();
  assert.equal(result.removedCount, 1);
  assert.equal(result.freedBytes, testPng.length);
  assert.ok((await storage.getMediaAsset(input.id)).lastUsedAt.getTime() > Date.now() - 30_000);
  assert.equal((await storage.cleanupMedia()).removedCount, 0);
  assert.equal(await db.mediaGenerationInput.count({ where: { assetId: original.asset.assetId } }), 0);
  await storage.deleteMediaAsset(input.id);
});

test("legacy media remains browsable without inventing recipes and source deletion leaves generated files intact", async () => {
  const legacy = await storage.createMediaAsset({ bytes: testPng, kind: "generated-image", mediaType: "image/png", modelId: DEFAULT_IMAGE_MODEL, description: "Legacy prompt" });
  assert.equal((await detail(legacy.id)).generation, null);
  assert.equal((await regenerate(legacy.id)).status, 409);
  const source = await chat();
  const generated = await generate({ chatId: source.id });
  await db.chat.delete({ where: { id: source.id } });
  assert.equal((await detail(generated.asset.assetId)).sourceChat, null);
  await db.$disconnect();
  assert.equal((await detail(generated.asset.assetId)).generation.prompt, "Original prompt");
  assert.deepEqual(await storage.readMediaAsset(await storage.getMediaAsset(generated.asset.assetId)), testPng);
});

test("regeneration requires confirmation and validates ownership, body limits and session expiry before model use", async () => {
  const original = await generate();
  const id = original.asset.assetId;
  for (const body of [{}, { confirm: false }, { confirm: true, prompt: "Injected" }]) assert.equal((await regenerate(id, body)).status, 400);
  assert.equal((await regenerate(id, { confirm: true }, "")).status, 401);
  assert.equal((await routes.details.GET(req(`/api/media/${id}/details`, "GET", undefined, ""), context(id))).status, 401);
  assert.equal((await routes.regenerate.POST(req(`/api/media/${id}/regenerate`, "POST", { confirm: true }, cookie, { "content-length": "17000" }), context(id))).status, 413);
  assert.equal(providerState.imageCalls.length, 1);
});

test("regeneration shares generation quotas and enforces desktop Cookie, Host and Origin boundaries", async () => {
  const settings = await seedTestModelPreferences(db);
  settings.callLimits.imageRequestsPerMinute = 3;
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  const original = await generate();
  await payload(await regenerate(original.asset.assetId), 201); await payload(await regenerate(original.asset.assetId), 201);
  const limited = await regenerate(original.asset.assetId);
  assert.equal(limited.status, 429); assert.ok(limited.headers.get("retry-after"));
  assert.equal(providerState.imageCalls.length, 3);
  assert.equal((await routes.regenerate.POST(req(`/api/media/${original.asset.assetId}/regenerate`, "POST", { confirm: true }, cookie, { origin: "https://outside.invalid" }), context(original.asset.assetId))).status, 403);
  process.env.APP_RUNTIME = "desktop"; process.env.DESKTOP_SERVER_HOST = "127.0.0.1:4111"; process.env.DESKTOP_SESSION_TOKEN = "synthetic-desktop-cookie";
  try { assert.equal((await routes.library.GET(req("/api/media/library"))).status, 403); }
  finally { process.env.APP_RUNTIME = "test"; delete process.env.DESKTOP_SERVER_HOST; delete process.env.DESKTOP_SESSION_TOKEN; }
});

test("missing inputs or configuration fail regeneration without replacing files or messages", async () => {
  const input = await image();
  const original = await generate({ inputImages: [{ url: `/api/media/${input.id}`, mediaType: "image/png" }] });
  process.env.OPENROUTER_API_KEY = "";
  assert.equal((await regenerate(original.asset.assetId)).status, 503);
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  unlinkSync(join(process.env.MEDIA_DIRECTORY, input.relativePath));
  assert.equal((await regenerate(original.asset.assetId)).status, 404);
  assert.equal(providerState.imageCalls.length, 1);
  assert.deepEqual(await storage.readMediaAsset(await storage.getMediaAsset(original.asset.assetId)), testPng);
  await db.mediaAsset.update({ where: { id: original.asset.assetId }, data: { generation: { version: 1, type: "image", modelId: "removed/model", prompt: "Old", inputImages: [] } } });
  assert.equal((await regenerate(original.asset.assetId)).status, 409);
});

test("generation rejects a conversation or input asset that does not exist in the workspace", async () => {
  const chatId = randomUUID(), assetId = randomUUID();
  assert.equal((await routes.image.POST(req("/api/image", "POST", { prompt: "No write", chatId }))).status, 404);
  assert.equal((await routes.image.POST(req("/api/image", "POST", { inputImages: [{ url: `/api/media/${assetId}`, mediaType: "image/png" }] }))).status, 404);
  assert.equal(providerState.imageCalls.length, 0);
  assert.equal(await db.mediaAsset.count({ where: {} }), 0);
});

test("upstream regeneration failures retain original files, recipes and message references", async t => {
  const original = await generate();
  const asset = await storage.getMediaAsset(original.asset.assetId);
  const source = await chat();
  const message = await saveChatMessage({ chatId: source.id, role: "assistant", content: encodeMediaMessage({ type: "image-result", assetId: asset.id, modelId: original.modelId, text: "Retained result" }) });
  t.mock.method(getImageModel(undefined, undefined), "doGenerate", async () => { throw new Error("Simulated provider outage"); });
  const failed = await payload(await regenerate(asset.id), 502);
  assert.equal(failed.error.code, "UPSTREAM_FAILED");
  assert.equal(JSON.stringify(failed).includes("Simulated provider outage"), false);
  assert.deepEqual(await storage.readMediaAsset(asset), testPng);
  assert.deepEqual((await storage.getMediaAsset(asset.id)).generation, asset.generation);
  assert.equal((await db.message.findUnique({ where: { id: message.id } })).content, message.content);
  assert.equal((await detail(asset.id)).messageReferenceCount, 1);
  assert.equal(await db.mediaAsset.count({ where: {} }), 1);
});

test("generation tolerates a removed source chat but cannot resurrect an input deleted during the provider call", async t => {
  const source = await chat();
  const model = getImageModel(undefined, undefined), generateImage = model.doGenerate.bind(model);
  const stub = t.mock.method(model, "doGenerate", async options => { await db.chat.delete({ where: { id: source.id } }); return generateImage(options); });
  const created = await generate({ chatId: source.id });
  assert.equal((await detail(created.asset.assetId)).sourceChat, null);
  stub.mock.restore();
  const input = await image();
  t.mock.method(model, "doGenerate", async options => { await storage.deleteMediaAsset(input.id); return generateImage(options); });
  const failed = await routes.image.POST(req("/api/image", "POST", { prompt: "Concurrent deletion", inputImages: [{ url: `/api/media/${input.id}`, mediaType: "image/png" }] }));
  assert.equal(failed.status, 404);
  assert.equal(await db.mediaGenerationInput.count({ where: { inputAssetId: input.id } }), 0);
  assert.ok(await db.mediaAsset.count() >= 1);
});

test("the file of an asset is located for the file manager only after the same checks a read makes", async () => {
  const asset = await image();
  const located = await payload(await routes.locate.POST(req(`/api/media/${asset.id}/locate`, "POST"), context(asset.id)));
  const mediaRoot = await realpath(storage.getMediaDirectory());
  assert.equal(located.data.absolutePath, join(mediaRoot, asset.relativePath.split("/")[0], `${asset.id}.png`));
  // An unknown id, a foreign one and a file missing from disk are all simply not there.
  await payload(await routes.locate.POST(req(`/api/media/${randomUUID()}/locate`, "POST"), context(randomUUID())), 404);
  await payload(await routes.locate.POST(req("/api/media/..%2F..%2Fsecret/locate", "POST"), context("../../secret")), 404);
  unlinkSync(located.data.absolutePath);
  await payload(await routes.locate.POST(req(`/api/media/${asset.id}/locate`, "POST"), context(asset.id)), 404);
  // Without the local credential nothing is said about where files are.
  await payload(await routes.locate.POST(req(`/api/media/${asset.id}/locate`, "POST", undefined, ""), context(asset.id)), 401);
});
