import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { t as translate } from "@/lib/locale";
import { MODEL_CALL_DEADLINE_MS } from "@/lib/models/call-deadlines";
import { modelRefKey } from "@/lib/models/preferences-schema";
import { createTestDatabase } from "../helpers/database";
import { IMAGE_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { testPng } from "../helpers/model-provider";

const cleanup = createTestDatabase();
// Exercise the actual adapter, with only the HTTP boundary replaced.
delete process.env.RIA_TEST_PROVIDER;
process.env.OPENROUTER_API_KEY = "offline-image-fixture";
const { db } = await import("@/db");
const { getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { generateStoredImage, imageGenerationModels } = await import("@/lib/media/generation");
const { createMediaAsset } = await import("@/lib/media/storage");
const fallback = { providerId: "openrouter", modelId: "google/gemini-3.1-flash-image-preview" } as const;
const generate = (signal = new AbortController().signal) => generateStoredImage({ prompt: "offline test" }, signal);
const refusal = { error: { code: 503, message: "Unavailable" } };
const unavailable = (body: unknown) => Response.json(body, { status: 503 });
const success = () => Response.json({ data: [{ b64_json: testPng.toString("base64") }], usage: { cost: 0.02 } });
const ledger = () => db.modelRequest.findMany({
  where: { mode: "image" }, orderBy: { fallback: "asc" },
  select: { modelId: true, fallback: true, status: true, costUsd: true, costSource: true },
});
const primaryError = { modelId: IMAGE_MODEL_REF.modelId, fallback: false, status: "error", costUsd: null, costSource: "unknown" };

beforeEach(async () => {
  globalThis.__riaRateLimitStore?.clear();
  await db.modelRequest.deleteMany({});
  await db.mediaAsset.deleteMany({});
  const settings = await seedTestModelPreferences(db);
  settings.image.fallback = fallback;
  settings.rates[modelRefKey(IMAGE_MODEL_REF)] = { inputPerMillion: null, outputPerMillion: null, perRequest: 0.04 };
  await saveModelPreferences(settings);
});
after(async () => { await db.$disconnect(); cleanup(); });

test("image selection resolves both candidates from the same admitted settings", async () => {
  const admitted = await getModelPreferences();
  const newer = structuredClone(admitted);
  newer.image = { model: fallback, fallback: null };
  await saveModelPreferences(newer);
  assert.deepEqual((await imageGenerationModels(0, undefined, true, admitted)).candidates, [IMAGE_MODEL_REF, fallback]);
  assert.deepEqual((await imageGenerationModels(0)).candidates, [fallback]);
});

test("an interrupted response or an uncertain generation charge never starts a second image request", async t => {
  const responses = [
    () => { throw new TypeError("connection lost after upload"); },
    () => new Response(new ReadableStream<Uint8Array>({
      start(stream) { stream.enqueue(new TextEncoder().encode('{"usage":{"cost":0.01},')); },
      pull(stream) { stream.error(new TypeError("terminated")); },
    }), { status: 503 }),
    () => unavailable({ error: { message: "x".repeat(65536) }, usage: { cost: 0.01 } }),
    () => new Response("incomplete", { status: 503, headers: { "content-length": "80000" } }),
    () => new Response("not JSON", { status: 503 }),
    () => Response.json({ error: { code: 504, message: "Timeout" } }, { status: 504 }),
    () => Response.json({ error: { code: 524, message: "Timeout" } }, { status: 524 }),
    () => unavailable({ ...refusal, usage: { prompt_tokens: 3, completion_tokens: 9 } }),
    () => unavailable({ ...refusal, usage: { cost: null } }),
    () => unavailable({ ...refusal, usage: { cost: "0" } }),
    () => unavailable({ ...refusal, data: [{ b64_json: testPng.toString("base64") }] }),
    () => Response.json({ data: [] }),
  ];
  let index = 0;
  const calls = t.mock.method(globalThis, "fetch", async () => responses[index]());
  for (; index < responses.length; index++) {
    await assert.rejects(generate(), { code: "UPSTREAM_FAILED", message: translate("lib.media.imageChargeUnknown") });
    assert.equal(calls.mock.callCount(), index + 1);
  }
  assert.deepEqual(await ledger(), responses.map(() => primaryError));
  assert.equal(await db.modelRequest.count({ where: { inputTokens: 3, outputTokens: 9 } }), 1);
  assert.equal(await db.mediaAsset.count(), 0);
});

for (const [status, code] of [[408, 408], [500, 500], [502, 502], [503, 502]]) {
  test(`a missing upstream result (HTTP ${status}, code ${code}) cannot authorize another image`, async t => {
    const calls = t.mock.method(globalThis, "fetch", async () => Response.json({ error: { code, message: "No response" } }, { status }));
    await assert.rejects(generate(), { code: "UPSTREAM_FAILED", message: translate("lib.media.imageChargeUnknown") });
    assert.equal(calls.mock.callCount(), 1);
    assert.deepEqual(await ledger(), [primaryError]);
    assert.equal(await db.mediaAsset.count(), 0);
  });
}

test("zero price with a timeout or damaged output still does not authorize a second image", async t => {
  const usage = { cost: 0 };
  const responses = [
    Response.json({ error: { code: 504, message: "Timeout" }, usage }, { status: 504 }),
    unavailable({ ...refusal, data: [{ b64_json: "bad" }], usage }),
  ];
  const calls = t.mock.method(globalThis, "fetch", async () => responses.shift()!);
  for (let index = 1; index <= 2; index++) {
    await assert.rejects(generate(), { code: "UPSTREAM_FAILED", message: translate("lib.media.imageChargeUnknown") });
    assert.equal(calls.mock.callCount(), index);
  }
  assert.deepEqual(await ledger(), Array(2).fill({ ...primaryError, costUsd: 0, costSource: "provider" }));
});

test("a corrupt local reference is rejected before either OpenRouter endpoint can receive it", async t => {
  const source = await createMediaAsset({ bytes: testPng.subarray(0, 28), mediaType: "image/png", kind: "attachment" });
  const calls = t.mock.method(globalThis, "fetch", async () => success());
  await assert.rejects(generateStoredImage({ prompt: "edit", inputImages: [{ url: "/api/media/" + source.id }] },
    new AbortController().signal), { code: "VALIDATION_ERROR", message: translate("lib.media.invalidReferenceImage") });
  assert.equal(calls.mock.callCount(), 0);
});

test("a billed error or corrupt image records the charge without saving a broken asset or trying another model", async t => {
  const usage = { cost: 0.013 };
  const responses = [
    unavailable({ ...refusal, usage }),
    Response.json({ ...refusal, data: [{ b64_json: testPng.toString("base64") }], usage }),
    Response.json({ data: [{ b64_json: testPng.toString("base64"), ...refusal }], usage }),
    Response.json({ status: "in_progress", data: [{ b64_json: testPng.toString("base64") }], usage }),
    Response.json({ data: [{ b64_json: testPng.subarray(0, 8).toString("base64") }], usage }),
    Response.json({ data: [{ b64_json: testPng.subarray(0, 50).toString("base64") }], usage }),
    Response.json({ data: [{ b64_json: testPng.toString("base64"), media_type: "image/jpeg" }], usage }),
  ];
  const calls = t.mock.method(globalThis, "fetch", async () => responses.shift()!);
  const count = responses.length;
  for (let index = 0; index < count; index++) {
    await assert.rejects(generate(), { code: "UPSTREAM_FAILED", message: translate("lib.media.chargedNoImage") });
    assert.equal(calls.mock.callCount(), index + 1);
  }
  assert.deepEqual(await ledger(), Array(count).fill({ ...primaryError, costUsd: 0.013, costSource: "provider" }));
  assert.equal(await db.mediaAsset.count(), 0);
});

test("an explicit service refusal or zero-cost failure permits one compatible image fallback", async t => {
  const responses = [unavailable(refusal), success(), unavailable({ ...refusal, usage: { cost: 0 } }), success()];
  const calls = t.mock.method(globalThis, "fetch", async () => responses.shift()!);
  for (const first of [primaryError, { ...primaryError, costUsd: 0, costSource: "provider" }]) {
    await db.modelRequest.deleteMany({});
    assert.equal((await generate()).modelId, fallback.modelId);
    assert.deepEqual(await ledger(), [first, { modelId: fallback.modelId, fallback: true, status: "success", costUsd: 0.02, costSource: "provider" }]);
  }
  assert.equal(calls.mock.callCount(), 4);
  assert.equal(await db.mediaAsset.count(), 2);
});

test("caller cancellation and the image call deadline interrupt the HTTP body without fallback", async t => {
  const caller = new AbortController(), deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", ms => ms === MODEL_CALL_DEADLINE_MS ? deadline.signal : timeout(ms));
  const calls = t.mock.method(globalThis, "fetch", async (_url, init) => {
    const signal = init?.signal;
    assert.ok(signal);
    return new Response(new ReadableStream({
      start(stream) {
        signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
        if (!caller.signal.aborted) caller.abort();
        else deadline.abort(new DOMException("deadline", "TimeoutError"));
      },
    }), { status: 503 });
  });
  await assert.rejects(generate(caller.signal), { name: "AbortError" });
  await assert.rejects(generate(), { name: "TimeoutError" });
  assert.equal(calls.mock.callCount(), 2);
  assert.equal(await db.modelRequest.count({ where: { status: "aborted", errorCode: "ABORTED", fallback: false } }), 1);
  assert.equal(await db.modelRequest.count({ where: { status: "error", errorCode: "TIMEOUT", fallback: false } }), 1);
});
