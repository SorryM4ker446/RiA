import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import type { Prisma } from "@prisma/client";
import { NextRequest } from "next/server";
import { t as translate } from "@/lib/locale";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";

const cleanup = createTestDatabase();
delete process.env.RIA_TEST_PROVIDER;
delete process.env.DESKTOP_SMOKE_TEST;
const { db } = await import("@/db");
const { POST: verify } = await import("@/app/api/models/verify/route");
const { POST: gateway } = await import("@/app/api/models/gateway/route");
const { addModel, getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { runInTurn } = await import("@/lib/agent/turn-context");
const { activeAttemptIds, slotUsage } = await import("@/lib/models/call-slots");
const { MODEL_ACCESS_ID } = await import("@/lib/models/access");
const { documentIndexingSettled } = await import("@/lib/documents/auto-index");

const draft = {
  id: "gateway-12345678-1234-1234-1234-123456789012", revision: "original", name: "Offline",
  baseURL: "https://offline.invalid/v1", protocol: "responses",
  embeddingModelId: "test-embedding", imageModelId: "test-image", imageEditing: true,
} as const;
const embedding = { providerId: draft.id, modelId: draft.embeddingModelId };
const image = { providerId: draft.id, modelId: draft.imageModelId };
function configure(revision = "original") {
  process.env.RIA_MODEL_GATEWAYS = JSON.stringify([{ ...draft, revision, apiKey: "fixture-" + revision }]);
}

beforeEach(async () => {
  await documentIndexingSettled();
  configure();
  globalThis.__riaRateLimitStore?.clear();
  await db.workspacePreference.deleteMany();
  await db.modelRequest.deleteMany();
  await db.memory.deleteMany();
  await addModel(embedding);
  await addModel(image);
  const settings = await getModelPreferences();
  await saveModelPreferences({ ...settings, embedding, image: { model: image, fallback: null },
    callLimits: { ...settings.callLimits, imageRequestsPerMinute: 1 } });
});
after(async () => { await documentIndexingSettled(); await db.$disconnect(); cleanup(); });

function request(path: string, body: unknown, signal?: AbortSignal) {
  return new NextRequest("http://localhost/api/models/" + path, { method: "POST", signal,
    headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body) });
}

for (const phase of ["settlement", "access write"] as const) for (const event of ["cancel", "rotate"] as const) {
  test(`${event === "cancel" ? "cancellation" : "key rotation"} during verification ${phase} keeps the receipt without restoring access or starting indexing`, async t => {
    const controller = new AbortController();
    const check = () => verify(request("verify", { mode: "embedding", model: embedding }, controller.signal));
    const state = async () => (await getModelPreferences()).library.find(item => item.modelId === embedding.modelId)!;
    const transaction = db.$transaction;
    t.after(() => { db.$transaction = transaction; });
    let pending: string | undefined;
    let interrupted = false;
    function interrupt() {
      if (interrupted) return;
      interrupted = true;
      db.$transaction = transaction;
      if (event === "cancel") controller.abort();
      else configure("replacement");
    }
    const inputs: string[][] = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      assert.equal(String(url), draft.baseURL + "/embeddings");
      inputs.push(JSON.parse(String(init.body)).input);
      if (inputs.length === 1) return Response.json({ error: { code: "invalid_api_key", message: "Invalid key" } }, { status: 401 });
      if (inputs.length === 2) {
        pending = (await db.modelRequest.findFirstOrThrow({ where: { status: "pending" } })).id;
        db.$transaction = (async (write: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
          transaction.call(db, async tx => {
            if (phase === "settlement") interrupt();
            else {
              // The statement has run, but the application has not regained
              // control or committed the access change yet.
              const upsert = tx.workspacePreference.upsert;
              tx.workspacePreference.upsert = (async (args: Prisma.WorkspacePreferenceUpsertArgs) => {
                const row = await upsert(args);
                if (args.where.id === MODEL_ACCESS_ID) interrupt();
                return row;
              }) as typeof upsert;
            }
            return write(tx);
          })) as typeof transaction;
      }
      return Response.json({ object: "list", model: embedding.modelId,
        data: [{ index: 0, embedding: [1, 0] }], usage: { prompt_tokens: 3, total_tokens: 3, cost: 0.001 } });
    });
    assert.equal((await check()).ok, false);
    assert.equal((await state()).accessDenied?.embedding, "key");
    await db.memory.create({ data: { key: "private", value: "pending content" } });
    const response = await check();
    await documentIndexingSettled();
    assert.ok(pending);
    assert.equal(interrupted, true);
    assert.deepEqual(await db.modelRequest.findUniqueOrThrow({ where: { id: pending },
      select: { inputTokens: true, costSource: true, costUsd: true } }), { inputTokens: 3, costSource: "provider", costUsd: 0.001 });
    assert.equal(response.ok, false);
    if (event === "rotate") {
      assert.equal(response.status, 409);
      assert.equal((await state()).verifiedModes, undefined);
      configure();
    }
    assert.equal((await state()).accessDenied?.embedding, "key");
    assert.equal(inputs.length, 2);
    assert.deepEqual(inputs[0], inputs[1]);
    assert.equal((await db.memory.findFirstOrThrow()).embedding, null);
    assert.equal(await db.modelRequest.count({ where: { status: "pending" } }), 0);
    assert.equal(activeAttemptIds().size, 0);
    assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
  });
}

for (const entry of ["verify", "gateway"] as const) {
  test(entry + " cannot restore a refused model using text mixed with an unsolicited tool call", async t => {
    const connection = { ...draft, protocol: "chat-completions", modelId: "test-chat" } as const;
    process.env.RIA_MODEL_GATEWAYS = JSON.stringify([{ ...connection, apiKey: "fixture-original" }]);
    const model = { providerId: draft.id, modelId: connection.modelId };
    await addModel(model);
    let submissions = 0;
    const check = () => verify(request("verify", { mode: "chat", model }));
    const item = async () => (await getModelPreferences()).library.find(row => row.modelId === model.modelId)!;
    t.mock.method(globalThis, "fetch", async () => {
      if (++submissions === 1) return Response.json({ error: { code: "model_access_denied" } }, { status: 403 });
      if (submissions > 2) return Response.json({ error: { message: "Unexpected sample" } }, { status: 503 });
      const tool_calls = [{ type: "function", id: "A", function: { name: "unrequested", arguments: "{}" } }];
      return Response.json({ id: "mixed", model: model.modelId, created: 123,
        choices: [{ index: 0, message: { role: "assistant", content: "OK", tool_calls }, finish_reason: "stop" }],
        usage: { prompt_tokens: 8, completion_tokens: 6, total_tokens: 14, cost: 0.012 } });
    });
    assert.equal((await check()).ok, false);
    assert.equal((await item()).accessDenied?.chat, "model");
    if (entry === "verify") assert.equal((await check()).ok, false);
    else assert.ok((await (await gateway(request("gateway", { action: "test", draft: connection }))).json()).error);
    assert.equal((await item()).accessDenied?.chat, "model");
    assert.equal(submissions, 2);
    assert.equal(await db.modelRequest.count({ where: { modelId: model.modelId, costUsd: 0.012 } }), 1);
  });
}

test("a newer key refusal stops subsequent paid gateway samples and preserves both submitted receipts", async t => {
  const connection = { ...draft, protocol: "chat-completions", modelId: "test-chat" } as const;
  process.env.RIA_MODEL_GATEWAYS = JSON.stringify([{ ...connection, apiKey: "fixture-original" }]);
  const chat = { providerId: draft.id, modelId: connection.modelId };
  await addModel(chat);
  const settings = await getModelPreferences();
  await saveModelPreferences({ ...settings, callLimits: { ...settings.callLimits, maxConcurrent: 1 } });
  const paths: string[] = [];
  let onQueued!: () => void;
  const queued = new Promise<void>(resolve => { onQueued = resolve; });
  let refusal: Promise<Response> | undefined;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = String(url).slice(draft.baseURL.length);
    paths.push(path);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-original");
    if (path === "/embeddings") {
      return Response.json({ error: { code: "invalid_api_key", message: "Invalid key" },
        usage: { prompt_tokens: 6, total_tokens: 6, cost: 0.006 } }, { status: 401 });
    }
    if (paths.length !== 1) return Response.json({ error: { message: "Unexpected paid sample" } }, { status: 503 });
    assert.equal(JSON.parse(String(init.body)).model, chat.modelId);
    // A second user request queues behind the first sample, ahead of the
    // next. Only wait for it to queue, never for a slot the sample holds.
    refusal = runInTurn({
      ended: false, notify: notice => { if (notice.state === "queued") onQueued(); },
    }, () => verify(request("verify", { mode: "embedding", model: embedding })));
    await Promise.race([queued, refusal.then(() => assert.fail("The independent verification did not queue"))]);
    return Response.json({ id: "basic", model: chat.modelId, created: 123,
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12, cost: 0.011 } });
  });
  const result = await (await gateway(request("gateway", { action: "test", draft: connection }))).json();
  assert.ok(refusal);
  assert.equal((await refusal).ok, false);
  assert.deepEqual(await db.modelRequest.findMany({
    where: { modelProvider: draft.id, costSource: "provider" }, orderBy: { mode: "asc" },
    select: { modelId: true, status: true, inputTokens: true, outputTokens: true, costUsd: true },
  }), [
    { modelId: chat.modelId, status: "success", inputTokens: 11, outputTokens: 1, costUsd: 0.011 },
    { modelId: embedding.modelId, status: "error", inputTokens: 6, outputTokens: null, costUsd: 0.006 },
  ]);
  assert.deepEqual(paths, ["/chat/completions", "/embeddings"]);
  assert.ok(result.error);
  assert.equal(result.checks, undefined);
  const current = await getModelPreferences();
  assert.equal(current.library.find(row => row.modelId === chat.modelId)?.accessDenied?.chat, "key");
  assert.equal(await db.modelRequest.count({ where: { status: "pending" } }), 0);
  assert.equal(activeAttemptIds().size, 0);
  assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
});

type ImageCheck = "verify" | "image" | "edit";
async function imageCheck(entry: ImageCheck) {
  const response = entry === "verify"
    ? await verify(request("verify", { mode: "image", model: image }))
    : await gateway(request("gateway", { action: entry, draft }));
  const body = await response.json();
  return entry === "verify" ? body.error?.message : body.error;
}

for (const [first, next, charged] of [
  ["verify", "image", true], ["verify", "edit", false], ["image", "verify", false], ["edit", "verify", true],
] as const) {
  test(`${first} reports ${charged ? "a confirmed" : "an uncertain"} image charge and shares its limit with ${next}`, async t => {
    const paths: string[] = [];
    t.mock.method(globalThis, "fetch", async url => {
      paths.push(String(url));
      if (!charged) throw new TypeError("Connection closed after submission");
      return Response.json({ error: { message: "No output" },
        usage: { input_tokens: 9, output_tokens: 6, total_tokens: 15, cost: 0.3 } }, { status: 502 });
    });
    assert.equal(await imageCheck(first), translate(charged ? "lib.media.chargedNoImage" : "lib.media.imageChargeUnknown"));
    assert.equal(await imageCheck(next), translate("lib.server.rateLimited"));
    assert.deepEqual(paths, [draft.baseURL + (first === "edit" ? "/images/edits" : "/images/generations")]);
    assert.deepEqual(await db.modelRequest.findMany({ select: { status: true, fallback: true, costUsd: true, costSource: true } }), [
      { status: "error", fallback: false, costUsd: charged ? 0.3 : null, costSource: charged ? "provider" : "unknown" },
    ]);
    assert.equal(await db.mediaAsset.count(), 0);
    assert.equal(activeAttemptIds().size, 0);
    assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
  });
}
