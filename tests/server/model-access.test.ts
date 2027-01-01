import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import type { LibraryMode, ModelRef } from "@/lib/models/preferences-schema";

const cleanup = createTestDatabase();
delete process.env.RIA_TEST_PROVIDER;
delete process.env.DESKTOP_SMOKE_TEST;
const { db } = await import("@/db");
const { GET } = await import("@/app/api/models/route");
const { POST: changeLibrary } = await import("@/app/api/models/library/route");
const { POST: verify } = await import("@/app/api/models/verify/route");
const { POST: probe } = await import("@/app/api/models/gateway/route");
const { getChatModel } = await import("@/lib/ai/client");
const { addModel, removeModel, getModelPreferences, portablePreferences, preferredModel, saveModelPreferences } = await import("@/lib/models/preferences");
const { libraryModel, savedLibraryModel, modelRefKey } = await import("@/lib/models/preferences-schema");
const { getCatalog } = await import("@/lib/models/catalog");
const { generateStoredImage } = await import("@/lib/media/generation");
const { clearChatDegradations } = await import("@/lib/models/observe-language");
const { providerAccessFailure } = await import("@/lib/models/provider-errors");
const { runInternalAgent } = await import("@/lib/agents/internal");
const { credentialRevision } = await import("@/lib/models/catalog-snapshot");
const { MODEL_ACCESS_ID } = await import("@/lib/models/access");
const primary = { providerId: "gateway-aaaaaaaa-1111-2222-3333-444444444444", modelId: "family/model" } as const;
const other = { ...primary, providerId: "gateway-bbbbbbbb-1111-2222-3333-444444444444" } as const;
const second = { ...primary, modelId: "family/second" };
const gateway = { id: primary.providerId, name: "First", protocol: "chat-completions", baseURL: "https://offline.invalid/v1",
  revision: "initial", modelId: primary.modelId, imageModelId: primary.modelId, embeddingModelId: primary.modelId, apiKey: "fixture-first",
  modelChecks: [{ modelId: second.modelId, checks: { basic: true, stream: true, tools: false, result: false, image: false } }] };
function configure(apiKey: string, alternateKey = "fixture-other") {
  process.env.RIA_MODEL_GATEWAYS = JSON.stringify([{ ...gateway, apiKey: apiKey || undefined, revision: apiKey === gateway.apiKey ? "initial" : "replacement" },
    { ...gateway, id: other.providerId, name: "Other", baseURL: "https://other.invalid/v1", apiKey: alternateKey }]);
}
after(async () => { await db.$disconnect(); cleanup(); });
beforeEach(async () => {
  configure(gateway.apiKey);
  globalThis.__riaRateLimitStore?.clear();
  clearChatDegradations();
  await db.workspacePreference.deleteMany();
  await db.modelRequest.deleteMany();
  await db.modelCallDay.deleteMany();
  await db.modelCatalogSnapshot.deleteMany();
  for (const ref of [primary, second, other]) await addModel(ref);
  const settings = await getModelPreferences();
  await saveModelPreferences({ ...settings, chat: { model: primary, fallback: other }, image: { model: primary, fallback: other },
    auxiliary: primary, rates: { [modelRefKey(primary)]: { inputPerMillion: 3, outputPerMillion: 4, perRequest: 0.2 } } });
});

function request(path: string, body?: unknown) {
  return new NextRequest("http://localhost/api/models" + path, { method: body === undefined ? "GET" : "POST",
    headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body) });
}
const check = (mode: LibraryMode = "chat", model: ModelRef = primary) => verify(request("/verify", { model, mode }));
const modelDenial = () => Response.json({ error: { type: "invalid_request_error", code: "model_not_found", message: "private provider detail" } }, { status: 404 });
const keyDenial = () => Response.json({ error: { type: "authentication_error", message: "private provider detail" } }, { status: 401 });
const ok = (content = "OK") => Response.json({ id: "test", model: primary.modelId, created: 123,
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1 } });
const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "private conversation" }] }];
const generate = (ref: ModelRef = primary) => Promise.resolve(getChatModel(ref).doGenerate({ prompt }));
const denied = (reason: "model" | "key") => (error: unknown) => providerAccessFailure(error) === reason;
async function state(ref: ModelRef = primary) {
  return (await getModelPreferences()).library.find(row => modelRefKey(row) === modelRefKey(ref))!;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test("an interrupted library transaction rolls back without replaying a write or logging model data", async t => {
  await removeModel(second);
  const before = await getModelPreferences();
  const diagnostic = t.mock.method(console, "error", () => {});
  const original = db.$transaction;
  let writes = 0;
  db.$transaction = (async operation => original.call(db, async tx => {
    await operation(tx);
    writes++;
    throw Object.assign(new Error("private transaction data"), { name: "PrismaClientKnownRequestError", code: "P2028" });
  })) as typeof original;
  const add = () => changeLibrary(request("/library", { action: "add", model: second }));
  try {
    const response = await add();
    assert.equal(response.status, 500);
    const { error } = await response.json();
    assert.equal(error.code, "INTERNAL_ERROR");
    assert.match(error.message, /刷新模型列表/);
    assert.doesNotMatch(JSON.stringify(error), /private transaction data/);
  } finally { db.$transaction = original; }
  assert.equal(writes, 1);
  assert.deepEqual(diagnostic.mock.calls.map(call => call.arguments), [["models.library.failed", { code: "P2028" }]]);
  assert.deepEqual(await getModelPreferences(), before);
  assert.equal((await add()).status, 200);
  assert.deepEqual((await getModelPreferences()).chat, before.chat);
});

test("removing a model between a refusal and another provider's verification cannot reset permission", async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(String(url));
    return String(url).startsWith(gateway.baseURL) ? modelDenial() : ok();
  });
  await assert.rejects(generate(), denied("model"));
  await removeModel(primary);
  assert.equal((await check("chat", other)).status, 200);
  const added = await addModel(primary);
  assert.equal(added.data.accessDenied?.chat, "model");
  assert.equal(added.defaulted.includes("chat"), false);
  await assert.rejects(generate(), denied("model"));
  assert.equal(calls.length, 2);
});

test("a saved connection can re-verify a removed model before adding it again", async t => {
  let restored = false;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (!restored) return modelDenial();
    if (!JSON.parse(init.body).stream) return ok();
    const frame = { id: "test", choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] };
    return new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  });
  await assert.rejects(generate(), denied("model"));
  await removeModel(primary);
  restored = true;
  const response = await probe(request("/gateway", { action: "test", draft: gateway }));
  const result = await response.json();
  assert.equal(result.error, undefined);
  assert.equal(result.checks.stream, true);
  const added = await addModel(primary);
  assert.deepEqual(added.data.verifiedModes, ["chat"]);
  assert.equal(added.data.accessDenied, undefined);
  assert.equal((await generate()).finishReason.unified, "stop");
});

test("a saved gateway's explicit rejection before adding a model blocks only that use from defaulting", async t => {
  await removeModel(primary);
  const fetch = t.mock.method(globalThis, "fetch", async () => modelDenial());
  const response = await probe(request("/gateway", { action: "test", draft: gateway }));
  assert.ok((await response.json()).error);
  const added = await addModel(primary);
  assert.deepEqual(added.data.accessDenied, { chat: "model" });
  assert.equal(added.defaulted.includes("chat"), false);
  assert.equal((await getModelPreferences()).chat.model, null);
  await assert.rejects(generate(), denied("model"));
  assert.equal(fetch.mock.callCount(), 1);
});

test("a missing key keeps the default visible without offering it as a usable destination", async t => {
  const { resolveComposerModel } = await import("@/features/chat/preferences");
  const { isModelSelectable } = await import("@/features/models/model-label");
  const fetches = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected request"));
  configure("");
  const current = await getModelPreferences();
  const entry = savedLibraryModel(current, "chat", primary)!;
  assert.ok(entry);
  assert.deepEqual(current.chat.model, primary);
  assert.equal(isModelSelectable(entry, "chat"), false);
  assert.equal(libraryModel(current, "image", primary), undefined);
  assert.equal(libraryModel(current, "embedding", primary), undefined);
  assert.equal(isModelSelectable(await state(other), "chat"), true);
  const unavailable = (error: unknown) => (error as { details?: { fix?: string } })?.details?.fix === "apiKeys";
  await assert.rejects(preferredModel("chat"), unavailable);
  await assert.rejects(saveModelPreferences({ ...current, chat: { model: second, fallback: other } }), unavailable);
  const hint = resolveComposerModel(primary, "chat", current.library, { attempted: false, fixedByTemplate: false });
  assert.equal(hint.hint?.rejected, "unconfigured");
  assert.deepEqual(await (await GET(request("?view=chat-default"))).json(), {
    data: { hasModel: false, rejected: "unconfigured", canChoose: true, model: entry.name },
  });
  await saveModelPreferences({ ...current, backupRetentionDays: 7 });
  assert.doesNotMatch(JSON.stringify(portablePreferences(current)), /unconfigured/);
  configure(gateway.apiKey);
  assert.deepEqual(await preferredModel("chat"), primary);
  assert.ok(await state());
  assert.equal(fetches.mock.callCount(), 0);
});

test("a model refusal survives unrelated edits and re-add, prevents fallback and is limited to one provider and mode", async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(String(url));
    if (String(url).endsWith("/models")) return Response.json({ data: [{ id: primary.modelId }] });
    return JSON.parse(init.body).model === primary.modelId && String(url).startsWith(gateway.baseURL) ? modelDenial() : ok();
  });
  const original = await getModelPreferences();
  await assert.rejects(generate(), denied("model"));
  await assert.rejects(generate(), denied("model"));
  await assert.rejects(preferredModel("chat"), denied("model"));
  assert.equal(calls.length, 1);
  const blocked = await getModelPreferences();
  assert.deepEqual(blocked.chat, original.chat);
  assert.deepEqual(blocked.rates, original.rates);
  assert.deepEqual((await state()).accessDenied, { chat: "model" });
  assert.ok(!libraryModel(blocked, "chat", primary) && savedLibraryModel(blocked, "chat", primary));
  for (const mode of ["image", "embedding"] as const) assert.ok(libraryModel(blocked, mode, primary));
  assert.ok(libraryModel(blocked, "chat", second) && libraryModel(blocked, "chat", other));
  await saveModelPreferences({ ...original, backupRetentionDays: 5 });
  assert.equal((await state()).accessDenied?.chat, "model");
  assert.equal((await getModelPreferences()).backupRetentionDays, 5);
  await assert.rejects(saveModelPreferences({ ...original, chat: { model: other, fallback: primary } }), denied("model"));
  const row = await db.workspacePreference.findUniqueOrThrow({ where: { id: "local" } });
  const revision = credentialRevision(primary.providerId)!;
  for (const snapshot of [row.settings, portablePreferences(blocked)]) assert.doesNotMatch(JSON.stringify(snapshot), /accessDenied|verifiedModes/);
  assert.ok(!JSON.stringify((await db.workspacePreference.findUniqueOrThrow({ where: { id: MODEL_ACCESS_ID } })).settings).includes(gateway.apiKey));
  assert.ok(!(await (await GET(request(""))).text()).includes(revision));
  await getCatalog(primary.providerId, "chat", true);
  assert.equal((await addModel(primary)).data.accessDenied?.chat, "model");
  await generate(other);
  await generate(second);
  assert.equal(calls.length, 4);
  assert.equal(await db.modelRequest.count(), 3);
  assert.equal(await db.modelRequest.count({ where: { fallback: true } }), 0);
});

test("a key refusal blocks all uses on that connection only and rotation preserves all saved choices", async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const key = new Headers(init.headers).get("authorization")!;
    requests.push(key);
    return key === "Bearer fixture-first" ? keyDenial() : ok();
  });
  const original = await getModelPreferences();
  const old = getChatModel(primary);
  await assert.rejects(async () => old.doStream({ prompt }), denied("key"));
  await assert.rejects(generate(second), denied("key"));
  await assert.rejects(generateStoredImage({ prompt: "blue" }, new AbortController().signal), denied("key"));
  assert.deepEqual((await state()).accessDenied, { chat: "key", image: "key", embedding: "key" });
  assert.ok(!(await state(other)).accessDenied);
  await generate(other);
  configure("fixture-new");
  assert.deepEqual(await getModelPreferences(), original);
  await assert.rejects(async () => old.doGenerate({ prompt }), { code: "CONFLICT" });
  await generate();
  assert.deepEqual(requests, ["Bearer fixture-first", "Bearer fixture-other", "Bearer fixture-new"]);
});

test("only successful explicit verification with a complete, fixed sample releases the corresponding denial", async t => {
  const bodies: string[] = [];
  const answers = [modelDenial(), keyDenial(), ok(""), ok(), ok()];
  t.mock.method(globalThis, "fetch", async (_url, init) => { bodies.push(String(init.body)); return answers.shift(); });
  await assert.rejects(generate(), denied("model"));
  await assert.rejects(generate(second), denied("key"));
  assert.equal((await verify(request("/verify", { mode: "chat", model: primary, prompt: "override" }))).status, 400);
  assert.ok(!(await check("chat", { ...primary, modelId: "not-saved" })).ok);
  assert.ok(!(await check("chat", second)).ok);
  assert.equal((await state()).accessDenied?.chat, "key");
  assert.equal((await check("chat", second)).status, 200);
  assert.deepEqual((await state()).accessDenied, { chat: "model" });
  assert.equal((await check()).status, 200);
  assert.ok(!(await state()).accessDenied);
  assert.deepEqual((await state()).verifiedModes, ["chat"]);
  assert.equal(bodies.length, 5);
  for (const body of bodies.slice(2)) {
    assert.match(body, /Reply with just OK/);
    assert.doesNotMatch(body, /private conversation|override/);
  }
  assert.equal(await db.modelRequest.count({ where: { status: "success", inputTokens: 10 } }), 2);
});

test("a probe for an unsaved credential has no authority over the saved one, and explicit denials stop paid capability checks", async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls.push(new Headers(init.headers).get("authorization")!);
    return Response.json({ error: { type: "invalid_request_error", code: "invalid_api_key", message: "private provider detail" } }, { status: 400 });
  });
  for (const apiKey of ["fixture-draft", gateway.apiKey]) {
    const response = await probe(request("/gateway", { action: "test", draft: { ...gateway, apiKey } }));
    assert.doesNotMatch(await response.text(), /private provider detail|fixture-/);
    assert.equal((await state()).accessDenied?.chat, apiKey === gateway.apiKey ? "key" : undefined);
  }
  assert.deepEqual(calls, ["Bearer fixture-draft", "Bearer fixture-first"]);
});

test("a pending request rechecks access after its final local authorization, before sending", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return modelDenial(); });
  const ready = deferred<void>(), resume = deferred<void>();
  const pending = getChatModel(primary, { scheduled: true, beforeSubmit: async () => { ready.resolve(); await resume.promise; } });
  const stopped = Promise.resolve(pending.doGenerate({ prompt, maxOutputTokens: 1024 }));
  await ready.promise;
  const reserved = async () => (await db.modelCallDay.aggregate({ _sum: { estimatedUsd: true } }))._sum.estimatedUsd ?? 0;
  const held = await reserved();
  assert.ok(held > 0);
  const competing = getChatModel(primary, { scheduled: true });
  await assert.rejects(async () => competing.doGenerate({ prompt, maxOutputTokens: 32 }), denied("model"));
  const submitted = await reserved() - held;
  assert.ok(submitted > 0);
  resume.resolve();
  await assert.rejects(stopped, denied("model"));
  assert.equal(calls, 1);
  assert.equal(await db.modelRequest.count({ where: { status: "pending" } }), 0);
  // Only the one request that reached the service can still cost money.
  assert.ok(Math.abs(await reserved() - submitted) < 1e-10);
});

for (const action of ["replace", "verify", "refuse"] as const) test("late results respect the newer action " + action, async t => {
  const ready = deferred<void>(), delayed = deferred<Response>();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (!calls++) { ready.resolve(); return delayed.promise; }
    return action === "refuse" ? modelDenial() : ok();
  });
  const earlier = action === "refuse" ? check() : assert.rejects(generate(), denied("model"));
  await ready.promise;
  if (action === "replace") configure("fixture-replacement");
  if (action === "verify") assert.equal((await check()).status, 200);
  if (action === "refuse") await assert.rejects(generate(), denied("model"));
  delayed.resolve(action === "refuse" ? ok() : modelDenial());
  const result = await earlier;
  if (action === "refuse") assert.ok(result && !result.ok);
  assert.equal((await state()).accessDenied?.chat, action === "refuse" ? "model" : undefined);
});

for (const mode of ["chat", "image"] as const) {
  for (const action of ["replace-primary", "replace-fallback", "withdraw", "reject"] as const) {
    test(mode + " rechecks the selected route before falling back after " + action, async t => {
      const ready = deferred<void>(), delayed = deferred<Response>();
      const requests: string[] = [];
      t.mock.method(globalThis, "fetch", async url => {
        requests.push(String(url));
        if (requests.length === 1) { ready.resolve(); return delayed.promise; }
        return String(url).startsWith(gateway.baseURL) ? keyDenial() : ok();
      });
      const done = assert.rejects(mode === "chat" ? generate()
        : generateStoredImage({ prompt: "blue" }, new AbortController().signal),
        action === "reject" ? denied("key") : { code: "CONFLICT" });
      await ready.promise;
      if (action === "replace-primary") configure("fixture-new");
      if (action === "replace-fallback") configure(gateway.apiKey, "fixture-new");
      if (action === "withdraw") {
        const settings = await getModelPreferences();
        await saveModelPreferences({ ...settings, [mode]: { model: primary, fallback: null } });
      }
      if (action === "reject") await assert.rejects(generate(second), denied("key"));
      delayed.resolve(Response.json({ error: { type: "insufficient_quota", message: "Out of credit" } }, { status: 402 }));
      await done;
      assert.ok(requests.every(url => url.startsWith(gateway.baseURL)));
      assert.equal(requests.length, action === "reject" ? 2 : 1);
      assert.equal(await db.modelRequest.count({ where: { fallback: true } }), 0);
    });
  }
}

test("a directory outage, moderation response or bare endpoint error cannot revoke access, a rejected credential can", async t => {
  const answers = [403, 404, 503, 401, 200];
  t.mock.method(globalThis, "fetch", async () => {
    const status = answers.shift()!;
    return status === 200 ? Response.json({ data: [{ id: primary.modelId }] }) : Response.json({ error: { code: "permission_error" } }, { status });
  });
  for (const refused of [false, false, false, true, true]) {
    await getCatalog(primary.providerId, "chat", true);
    assert.equal((await state()).accessDenied?.chat, refused ? "key" : undefined);
  }
  assert.equal(answers.length, 0);
});

test("revoking a fallback during its final permission check prevents submission", async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(String(url));
    return Response.json({ error: { type: "insufficient_quota", message: "Out of credit" } }, { status: 402 });
  });
  let checks = 0;
  const model = getChatModel(primary, { beforeSubmit: async () => {
    if (++checks === 2) await saveModelPreferences({ ...await getModelPreferences(), chat: { model: primary, fallback: null } });
  } });
  await assert.rejects(async () => model.doGenerate({ prompt }), { code: "CONFLICT" });
  assert.equal(checks, 2);
  assert.deepEqual(calls, [gateway.baseURL + "/chat/completions"]);
  assert.equal(await db.modelRequest.count({ where: { status: "pending" } }), 0);
});

test("a receipt for a different model cannot rewrite the admitted route or access", async () => {
  const { beforeModelSubmission, captureModelAccess } = await import("@/lib/models/access");
  const { beginModelAttempt } = await import("@/lib/models/call-controls");
  const { recordModelAttempt } = await import("@/lib/models/usage");
  const { id } = await beginModelAttempt({ mode: "chat", ref: primary });
  const access = captureModelAccess(other, "image");
  await beforeModelSubmission(access);
  await recordModelAttempt({ attemptId: id, access, mode: "image", modelProvider: other.providerId, modelId: other.modelId,
    started: Date.now(), fallback: true, error: { statusCode: 401 } });
  const row = await db.modelRequest.findUniqueOrThrow({ where: { id } });
  assert.deepEqual([row.modelProvider, row.mode, row.fallback], [primary.providerId, "chat", false]);
  assert.ok(!(await state()).accessDenied && !(await state(other)).accessDenied);
});

test("a refused internal model cannot cause a second charge on the main model", async t => {
  const selected: string[] = [];
  t.mock.method(globalThis, "fetch", async () => modelDenial());
  const call = () => runInternalAgent(other, async ref => { selected.push(ref.providerId); return generate(ref); });
  await assert.rejects(call(), denied("model"));
  await assert.rejects(call(), denied("model"));
  assert.deepEqual(selected, [primary.providerId]);
});

test("refused task and assistant bindings survive edits but cannot start work or be selected again", async t => {
  const { assistantConfigSchema } = await import("@/lib/assistants/schema");
  const { saveAssistant, resolveAssistant } = await import("@/lib/assistants/store");
  const { createTask, updateTask } = await import("@/lib/scheduler/jobs");
  const { runDueTask } = await import("@/lib/scheduler/runner");
  const config = assistantConfigSchema.parse({ name: "Editor", instructions: "Review", model: primary,
    usesMemory: false, tools: [], collections: [] });
  const assistant = await saveAssistant(config);
  const task = await createTask({ kind: "prompt", title: "Review", prompt: "Read my notes", model: primary,
    enabled: true, timeZone: "UTC", cron: "0 9 * * *" });
  const now = new Date();
  await db.scheduledJob.update({ where: { id: task.id }, data: { nextRunAt: new Date(now.getTime() - 1000) } });
  const fetch = t.mock.method(globalThis, "fetch", async () => modelDenial());
  await assert.rejects(generate(), denied("model"));
  await assert.rejects(resolveAssistant(assistant.id), denied("model"));
  await assert.rejects(saveAssistant(config), denied("model"));
  const renamed = await saveAssistant({ ...config, name: "Editor 2" }, assistant.id, assistant.revision);
  assert.deepEqual(assistantConfigSchema.parse(renamed.config).model, primary);
  const edited = await updateTask(task.id, { model: primary, title: "New title" });
  assert.deepEqual(edited?.model, primary);
  await assert.rejects(createTask({ kind: "prompt", title: "Another", prompt: "Check", model: primary,
    enabled: false, timeZone: "UTC" }), denied("model"));
  const run = await runDueTask(now);
  assert.equal(run?.outcome.status, "failed");
  assert.equal(run?.outcome.error, "CONFIGURATION_ERROR");
  assert.equal((await db.scheduledJob.findUniqueOrThrow({ where: { id: task.id } })).chatId, null);
  assert.equal(await db.chat.count(), 0);
  assert.equal(await db.modelCallDay.count({ where: { calls: { gt: 0 } } }), 0);
  assert.equal(fetch.mock.callCount(), 1);
});

for (const binding of ["removed model", "cleared default"] as const) {
  test(`a scheduled task with a ${binding} uses no daily place and creates no conversation`, async t => {
    const { createTask } = await import("@/lib/scheduler/jobs");
    const { runDueTask } = await import("@/lib/scheduler/runner");
    const fetch = t.mock.method(globalThis, "fetch", async () => ok());
    const task = await createTask({ kind: "prompt", title: "Review", prompt: "Review notes",
      model: binding === "removed model" ? second : null, enabled: true, timeZone: "UTC", cron: "0 9 * * *" });
    // A valid fallback (and, for the removed binding, a valid default) remains.
    if (binding === "removed model") await removeModel(second);
    else {
      const settings = await getModelPreferences();
      await saveModelPreferences({ ...settings, chat: { ...settings.chat, model: null } });
    }
    const now = new Date();
    await db.scheduledJob.update({ where: { id: task.id }, data: { nextRunAt: new Date(now.getTime() - 1000) } });
    const run = await runDueTask(now);
    assert.equal(run?.task.id, task.id);
    assert.equal(run?.outcome.status, "failed");
    assert.equal(run?.outcome.error, "CONFIGURATION_ERROR");
    assert.equal((await db.scheduledJob.findUniqueOrThrow({ where: { id: task.id } })).chatId, null);
    assert.equal(await db.chat.count(), 0);
    assert.equal(await db.modelCallDay.count({ where: { calls: { gt: 0 } } }), 0);
    assert.equal(fetch.mock.callCount(), 0);
  });
}
