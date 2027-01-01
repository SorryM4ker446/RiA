import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import sharp from "sharp";
import { t as translate } from "@/lib/locale";
import { GENERATED_IMAGE_RESPONSE_BYTES } from "@/lib/media/limits-constants";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
delete process.env.RIA_TEST_PROVIDER;
process.env.OPENAI_API_KEY = "images-test-only";
const { db } = await import("@/db");
const { generateStoredImage } = await import("@/lib/media/generation");
const { getCatalog } = await import("@/lib/models/catalog");
const { addModel, getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { getMediaAsset, createMediaAsset, readMediaAsset } = await import("@/lib/media/storage");
const { getMediaDetail } = await import("@/lib/media/library");
const signal = new AbortController().signal;
const model = { providerId: "openai", modelId: "gpt-image-1.5" } as const;
const fallback = { providerId: "openai", modelId: "gpt-image-1" } as const;
const png = (alpha = 1, width = 32) => sharp({ create: { width, height: 32, channels: 4, background: { r: 200, g: 25, b: 0, alpha } } }).png().toBuffer();
const attach = async (bytes: Buffer) => {
  const asset = await createMediaAsset({ bytes, kind: "attachment", mediaType: "image/png" });
  return { url: "/api/media/" + asset.id, mediaType: asset.mediaType };
};
beforeEach(() => { globalThis.__riaRateLimitStore?.clear(); });
after(async () => { await db.$disconnect(); cleanup(); });

test("OpenAI alone offers separate models and persists text-to-image, multi-reference and masked edit results", async t => {
  const bytes = await png();
  const receipt = { data: [{ b64_json: bytes.toString("base64") }], created: 100,
    usage: { input_tokens: 23, output_tokens: 87, total_tokens: 110 } };
  const submitted: (FormData | Record<string, string>)[] = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer images-test-only");
    assert.equal(init.redirect, "error");
    if (String(url).endsWith("/models")) return Response.json({ data: [model.modelId, fallback.modelId, "gpt-4.1", "text-embedding-3-small"].map(id => ({ id })) });
    if (init.body instanceof FormData) {
      assert.equal(url, "https://api.openai.com/v1/images/edits");
      submitted.push(init.body);
    } else {
      assert.equal(url, "https://api.openai.com/v1/images/generations");
      submitted.push(JSON.parse(init.body));
    }
    return Response.json(receipt);
  });

  const selections = { chat: ["gpt-4.1"], image: [model.modelId, fallback.modelId], embedding: ["text-embedding-3-small"] };
  for (const mode of ["chat", "image", "embedding"] as const) {
    const catalog = await getCatalog("openai", mode, true);
    assert.deepEqual(catalog.models.map(row => row.modelId), selections[mode]);
    for (const row of catalog.models) await addModel({ providerId: "openai", modelId: row.modelId });
  }
  const settings = await getModelPreferences();
  assert.deepEqual(settings.image.model, model);
  assert.equal(settings.chat.model.modelId, "gpt-4.1");
  settings.image.fallback = fallback;
  settings.embedding = { providerId: "openai", modelId: "text-embedding-3-small" };
  await saveModelPreferences(settings);
  const generated = await generateStoredImage({ model, prompt: "sample", aspectRatio: "3:2", quality: "low", outputFormat: "png" }, signal);
  assert.equal(generated.modelProvider, "openai");
  assert.deepEqual(await readMediaAsset(await getMediaAsset(generated.asset.assetId)), bytes);
  assert.equal((submitted[0] as Record<string,string>).size, "1536x1024");
  assert.equal((submitted[0] as Record<string,string>).quality, "low");
  assert.equal((submitted[0] as Record<string,string>).output_format, "png");

  const first = { url: generated.asset.url, mediaType: generated.asset.mediaType };
  const another = await attach(await png(0.7));
  const mask = await attach(await png(0));
  for (const [index, inputImages] of [[first], [first, another], [first, another, mask]].entries()) {
    const options = index === 2 ? { maskIndex: 2 } : {};
    const result = await generateStoredImage({ model, prompt: "edit", inputImages, ...options }, signal);
    const form = submitted[index + 1] as FormData;
    assert.equal(form.get("model"), model.modelId);
    const files = [...form.entries()].filter(([name]) => name === "image" || name === "image[]");
    assert.equal(files.length, Math.min(index + 1, 2));
    assert.equal(form.has("mask"), index === 2);
    const detail = await getMediaDetail(result.asset.assetId);
    assert.equal(detail.regenerationUnavailable, null);
    assert.equal(detail.generation.type, "image");
    if (detail.generation.type === "image") assert.equal(detail.generation.maskIndex, options.maskIndex);
  }
  const usage = await db.modelRequest.findMany({ where: { modelProvider: "openai", mode: "image" } });
  assert.equal(usage.length, 4);
  assert.ok(usage.every(row => row.inputTokens === 23 && row.outputTokens === 87 && row.costUsd === null && row.costSource === "unknown"));

  for (const overrides of [
    { inputImages: [{ url: "/api/media/missing" }] },
    { inputImages: [first, await attach(await png(0, 48))], maskIndex: 1 },
    { inputImages: [first], maskIndex: 1 },
    { inputImages: [first, first], maskIndex: 1 },
    { inputImages: [await attach(bytes.subarray(0, 32))] },
    { aspectRatio: "4:3" }, { quality: "invalid" }, { outputFormat: "gif" },
  ]) await assert.rejects(generateStoredImage({ model, prompt: "edit", ...overrides }, signal));
  assert.equal(submitted.length, 4);
});

async function configureFallback(t: TestContext) {
  if (!(await getModelPreferences()).image.model) {
    const catalog = t.mock.method(globalThis, "fetch", async () => Response.json({ data: [model, fallback].map(row => ({ id: row.modelId })) }));
    await getCatalog("openai", "image", true);
    await addModel(model);
    await addModel(fallback);
    const settings = await getModelPreferences();
    settings.image.fallback = fallback;
    await saveModelPreferences(settings);
    catalog.mock.restore();
  }
}

test("masked edits preserve source order, edit settings and output encoding", async t => {
  await configureFallback(t);
  const source = await png(), reference = await png(0.8, 48);
  const mask = await png(0);
  const inputImages = await Promise.all([source, mask, reference].map(attach));
  const webp = await sharp(source).webp().toBuffer();
  const calls = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/images/edits");
    const form = init.body as FormData;
    assert.equal(form.get("quality"), "medium");
    assert.equal(form.get("output_format"), "webp");
    assert.equal(form.get("size"), "1024x1536");
    const files = [...form.entries()].filter(([name]) => name === "image" || name === "image[]");
    assert.deepEqual(await Promise.all(files.map(async ([, file]) => Buffer.from(await (file as File).arrayBuffer()))), [source, reference]);
    assert.deepEqual(Buffer.from(await (form.get("mask") as File).arrayBuffer()), mask);
    return Response.json({ data: [{ b64_json: webp.toString("base64") }] });
  });
  const options = { maskIndex: 1, quality: "medium", outputFormat: "webp", aspectRatio: "2:3" };
  const result = await generateStoredImage({ prompt: "edit", model, inputImages, ...options }, signal);
  assert.equal(result.asset.mediaType, "image/webp");
  const detail = await getMediaDetail(result.asset.assetId);
  assert.deepEqual(detail.generation, { ...options, version: 1, type: "image", prompt: "edit",
    inputImages: inputImages.map(item => ({ assetId: item.url.split("/").at(-1), mediaType: item.mediaType })),
    modelProvider: "openai", modelId: model.modelId });
  for (const body of [
    { inputImages: inputImages.slice(0, 1), prompt: "   " },
    { inputImages: [inputImages[0], await attach(await png(0.7))], prompt: "edit", maskIndex: 1 },
    { inputImages: [inputImages[0], await attach(source.subarray(0, 31))], prompt: "edit" },
  ]) await assert.rejects(generateStoredImage({ model, ...body }, signal), { code: "VALIDATION_ERROR" });
  assert.equal(calls.mock.callCount(), 1);
});

test("OpenAI retains image usage and rejects ambiguous failures before fallback", async t => {
  await configureFallback(t);
  const b64_json = (await png()).toString("base64");
  const error = { type: "server_error", message: "Request failed" };
  const usage = { input_tokens: 11, output_tokens: 22, total_tokens: 33 };
  const measured = [
    Response.json({ data: [{ b64_json: "!!!!" + b64_json }], usage }),
    Response.json({ data: [{ url: "https://example.invalid/image.png" }], usage }),
    Response.json({ error, usage }, { status: 500 }),
    Response.json({ error, usage }, { status: 402 }),
    Response.json({ error, data: [{ b64_json }], usage }, { status: 429 }),
  ];
  const unknown = [
    Response.json({ error, data: [{ b64_json }] }, { status: 404 }),
    new Response("incomplete", { status: 429 }),
    new Response("{}", { headers: { "content-length": String(GENERATED_IMAGE_RESPONSE_BYTES + 1) } }),
  ];
  const charged = Response.json({ error, usage: { cost: 0.03 } }, { status: 429 });
  const success = Response.json({ data: [{ b64_json }] });
  const responses = [...measured, ...unknown, charged, Response.json({ error }, { status: 429 }), success];
  const calls = t.mock.method(globalThis, "fetch", async () => responses.shift()!);
  const assets = await db.mediaAsset.count();
  const run = () => generateStoredImage({ prompt: "sample", model }, signal);
  for (let i = 0; i < measured.length + unknown.length; i++) {
    await assert.rejects(run(), { code: "UPSTREAM_FAILED", message: translate("lib.media.imageChargeUnknown") });
    assert.equal(calls.mock.callCount(), i + 1);
  }
  assert.equal(await db.modelRequest.count({ where: { status: "error", modelId: model.modelId, inputTokens: 11, outputTokens: 22 } }), measured.length);
  await assert.rejects(run(), { code: "UPSTREAM_FAILED", message: translate("lib.media.chargedNoImage") });
  assert.equal(await db.modelRequest.count({ where: { status: "error", modelId: model.modelId, costUsd: 0.03 } }), 1);
  assert.equal(await db.mediaAsset.count(), assets);
  assert.equal((await run()).modelId, fallback.modelId);
  assert.equal(responses.length, 0);
});

test("OpenAI does not store or repeat a billed image when its response also reports a failure", async t => {
  await configureFallback(t);
  const b64_json = (await png()).toString("base64");
  const error = { type: "server_error", message: "Request failed" };
  const usage = { cost: 0.029, input_tokens: 39, output_tokens: 24 };
  const responses = [
    Response.json({ error, data: [{ b64_json }], usage }),
    Response.json({ data: [{ b64_json, error }], usage }),
    Response.json({ status: "failed", data: [{ b64_json }], usage }),
  ];
  const calls = t.mock.method(globalThis, "fetch", async () => responses.shift()!);
  const assets = await db.mediaAsset.count();
  for (let i = 1; i <= 3; i++) {
    await assert.rejects(generateStoredImage({ model, prompt: "sample" }, signal),
      { code: "UPSTREAM_FAILED", message: translate("lib.media.chargedNoImage") });
    assert.equal(calls.mock.callCount(), i);
  }
  assert.equal(await db.mediaAsset.count(), assets);
  assert.equal(await db.modelRequest.count({ where: { status: "error", modelId: model.modelId,
    inputTokens: 39, outputTokens: 24, costUsd: 0.029, costSource: "provider" } }), 3);
});

test("image receipts retain explicit prices for valid and undecodable outputs", async t => {
  await configureFallback(t);
  const b64_json = (await png()).toString("base64");
  const replies = [0, 0.012, 0.023].map((cost, index) => Response.json({
    data: [{ b64_json: index === 2 ? "corrupt" : b64_json }], usage: { cost, input_tokens: 31, output_tokens: 18 },
  }));
  const calls = t.mock.method(globalThis, "fetch", async () => replies.shift()!);
  const run = () => generateStoredImage({ model, prompt: "sample" }, signal);
  await run();
  await run();
  await assert.rejects(run(), { code: "UPSTREAM_FAILED", message: translate("lib.media.chargedNoImage") });
  assert.equal(calls.mock.callCount(), 3);
  const rows = await db.modelRequest.findMany({ where: { modelId: model.modelId, inputTokens: 31 }, orderBy: { costUsd: "asc" } });
  assert.deepEqual(rows.map(row => [row.status, row.costSource, row.costUsd]), [
    ["success", "provider", 0], ["success", "provider", 0.012], ["error", "provider", 0.023],
  ]);
});

test("uncertain or malformed image successes cannot trigger a second generation", async t => {
  await configureFallback(t);
  const bytes = await png();
  let calls = 0;
  let cancelOnSubmit: (() => void) | undefined;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (cancelOnSubmit) {
      cancelOnSubmit();
      return Response.json({ created: 1, data: [{ b64_json: bytes.toString("base64") }],
        usage: { input_tokens: 17, output_tokens: 12, total_tokens: 29 } });
    }
    if (calls === 1) throw new Error("connection lost after submission");
    return Response.json({ created: 1, data: [{ b64_json: bytes.subarray(0, 32).toString("base64") }],
      usage: { input_tokens: 8, output_tokens: 12, total_tokens: 20 } });
  });
  for (let i = 1; i <= 2; i++) {
    await assert.rejects(generateStoredImage({ model, prompt: "sample" }, signal), { code: "UPSTREAM_FAILED" });
    assert.equal(calls, i);
  }
  assert.equal(await db.modelRequest.count({ where: { status: "error", modelId: model.modelId, inputTokens: 8 } }), 1);
  for (const name of ["AbortError", "TimeoutError"]) {
    const stop = new AbortController();
    stop.abort(new DOMException(name, name));
    await assert.rejects(generateStoredImage({ model, prompt: "sample" }, stop.signal), { name });
  }
  assert.equal(calls, 2);
  const assets = await db.mediaAsset.count();
  for (const name of ["AbortError", "TimeoutError"]) {
    const stop = new AbortController();
    cancelOnSubmit = () => stop.abort(new DOMException(name, name));
    await assert.rejects(generateStoredImage({ model, prompt: "cancel while waiting" }, stop.signal), { name });
  }
  assert.equal(calls, 4);
  assert.equal(await db.mediaAsset.count(), assets);
  assert.equal(await db.modelRequest.count({ where: { modelId: model.modelId, inputTokens: 17 } }), 2);
});
