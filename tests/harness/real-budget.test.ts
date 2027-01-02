import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { retryDelay } from "../../src/lib/models/model-retry";
import { canFallback } from "../../src/lib/models/usage";
import { charges, checkEvaluationBudget, realBudget, reconcile, remainingBudgetUsd, requestBudget, settledUsage } from "../helpers/real-budget";
import { meteredFetch, requestDetails } from "../helpers/real-transport";
import { realProvider } from "../helpers/real-provider";
import { attemptId, remainingEvaluations } from "../helpers/eval-records";

function ledger(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ria-request-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, file: join(root, "requests.jsonl") };
}

test("usage after service exit recovers the last committed charges from an interrupted transaction", t => {
  const { root, file } = ledger(t);
  const database = join(root, "app.db");
  assert.throws(() => settledUsage(database, new Set()), /Missing/);
  execFileSync(process.execPath, ["-e", `
    const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
    db.exec("PRAGMA journal_mode = DELETE; PRAGMA cache_size = 2;" +
      "CREATE TABLE model_requests (id TEXT, costUsd REAL, inputTokens INTEGER, outputTokens INTEGER);" +
      "INSERT INTO model_requests VALUES ('committed', 0.02, 10, 20);" +
      "INSERT INTO model_requests VALUES ('local', null, null, null);" +
      "BEGIN; UPDATE model_requests SET costUsd = 1;" +
      "CREATE TABLE other (x); INSERT INTO other VALUES (zeroblob(262144));");
    process.exit(0);
  `, database], { windowsHide: true });
  const reserve = requestBudget(file, 0.05);
  reserve("committed", 0.02, {})({ status: 200, costUsd: 0.02, response: {} });
  assert.throws(() => reserve("local", 0.1, {}), /budget/);
  assert.throws(() => reserve("committed", 0.1, {}), /budget/);
  const wire = charges(file);
  assert.deepEqual(wire.refused, new Set(["local"]));
  const usage = settledUsage(database, wire.refused);
  assert.deepEqual(usage, {
    attempts: 2, requests: 1, costUsd: 0.02, inputTokens: 10, outputTokens: 20,
    unknownCostRequests: 0, costs: new Map([["committed", 0.02]]),
  });
  assert.equal(reconcile(usage, wire).stopped, "budget");
  assert.equal(settledUsage(database, new Set()).unknownCostRequests, 1);
});

test("recovery selects only unstarted planned rounds with matching model, scenario and repetition", t => {
  const { file } = ledger(t);
  const env = { ...process.env, RIA_EVAL_RESUME_FROM: file, RIA_REAL_PROVIDER: "openrouter", RIA_REAL_MODEL: "fixture", RIA_REAL_IMAGE_MODEL: "" };
  const suite = { event: "suite", suiteId: "previous", provider: "openrouter", model: "fixture" };
  const row = (event: string, scenario: string, run: number, retry = 0) => {
    const group = "previous/selected/0/" + retry;
    return { event, group, scenario, run, attemptId: attemptId(group, scenario, run) };
  };
  writeFileSync(file, [suite, row("planned", "first", 1), row("planned", "second", 1), row("planned", "first", 2),
    row("started", "first", 1), { ...row("finished", "first", 1), status: "failed" },
    row("planned", "first", 1, 1), row("started", "second", 1)].map(item => JSON.stringify(item)).join("\n"));
  const remaining = remainingEvaluations(env)!;
  assert.equal(remaining("selected", 0, "first", 1), false);
  assert.equal(remaining("selected", 0, "second", 1), false);
  assert.equal(remaining("selected", 0, "first", 2), true);
  assert.equal(remaining("selected", 1, "first", 2), false);
  assert.equal(remaining("different", 0, "first", 2), false);
  assert.equal(remaining("selected", 0, "first", 3), false);
  assert.throws(() => remainingEvaluations({ ...env, RIA_EVAL_OUT: file }), /separate/);
  assert.throws(() => remainingEvaluations({ ...env, RIA_REAL_MODEL: "other" }), /matching/);
  writeFileSync(file, "{");
  assert.throws(() => remainingEvaluations(env));
});

test("a refusal or a fully spent limit leaves subsequent rounds available for recovery", t => {
  const { file } = ledger(t);
  const reserve = requestBudget(file, 1);
  checkEvaluationBudget(file, 1);
  reserve("first", 1, {})({ status: 200, costUsd: 1, response: {} });
  assert.throws(() => checkEvaluationBudget(file, 1), /before the next round: budget/);
  const second = ledger(t).file;
  requestBudget(second, 1)("limited", 0.1, {})({ status: 429, costUsd: 0, response: {} });
  assert.throws(() => checkEvaluationBudget(second, 1), /before the next round: rate-limited/);
});

test("open reservations block the next round without refusing concurrent calls in this round", t => {
  const { file } = ledger(t);
  const reserve = requestBudget(file, 1);
  const first = reserve("first", 0.25, {});
  assert.throws(() => checkEvaluationBudget(file, 1), /before the next round: unsettled-request/);
  const second = reserve("parallel", 0.75, {});
  second({ status: 200, costUsd: 0.5, response: {} });
  assert.throws(() => checkEvaluationBudget(file, 1), /before the next round: unsettled-request/);
  first({ status: 200, costUsd: 0.25, response: {} });
  checkEvaluationBudget(file, 1);
  const unpriced = reserve("next", null, {});
  assert.throws(() => checkEvaluationBudget(file, 1), /before the next round: unsettled-request/);
  unpriced({ status: 200, costUsd: null, response: {} });
  assert.throws(() => checkEvaluationBudget(file, 1), /before the next round: unknown-cost/);
});

test("decimal reservations that fill the cap leave no room for a concurrent call", t => {
  const { file } = ledger(t);
  const reserve = requestBudget(file, 0.05);
  reserve("first", 0.005, {});
  reserve("second", 0.045, {});
  assert.throws(() => reserve("extra", 0, {}), /budget/);
  assert.equal(charges(file).requests.size, 2);
});

test("replacement workers and delayed billing see a fully spent decimal cap", t => {
  const { root } = ledger(t);
  for (const costUsd of [0.005, 0.045]) {
    const worker = realBudget(root, 1);
    worker.begin();
    worker.settle({ costUsd, unknownCostRequests: 0 });
  }
  const spent = realBudget(root, 1).usd;
  assert.equal(remainingBudgetUsd(0.05, spent), 0);
  assert.equal(remainingBudgetUsd(Infinity, spent), Infinity);
  assert.ok(remainingBudgetUsd(0.050000001, spent) > 0);
});

test("a small real balance released by concurrent calls remains available", t => {
  const { file } = ledger(t);
  const reserve = requestBudget(file, 0.05);
  const first = reserve("first", 0.005, {});
  const second = reserve("second", 0.045, {});
  second({ status: 200, costUsd: 0.044999999, response: {} });
  first({ status: 200, costUsd: 0.005, response: {} });
  checkEvaluationBudget(file, 0.05);
  reserve("last", 1e-9, {})({ status: 200, costUsd: 1e-9, response: {} });
  assert.throws(() => checkEvaluationBudget(file, 0.05), /before the next round: budget/);
});

test("concurrent admissions count open reservations and settle once even out of order", t => {
  const { file } = ledger(t);
  const reserve = requestBudget(file, 1);
  const first = reserve("first", 0.5, {});
  const second = reserve("second", 0.5, {});
  assert.equal(charges(file).unknown, 2);
  second({ status: 200, costUsd: 0.25, response: {} });
  second({ status: 200, costUsd: 0, response: {} });
  const third = reserve("third", 0.25, {});
  assert.throws(() => reserve("fourth", 0.01, {}), /budget/);
  third({ status: 200, costUsd: 0.125, response: {} });
  first({ status: 200, costUsd: 0.5, response: {} });
  const result = charges(file);
  assert.deepEqual([result.requests.size, result.unknown, result.usd, result.stopped], [3, 0, 0.875, "budget"]);
  assert.equal(result.requests.get(2)?.receipt?.costUsd, 0.25);
  assert.throws(() => requestBudget(file, 1)("retry", 0.01, {}), /budget/);
});

test("restart restores known costs and an interrupted request prevents another dispatch", t => {
  const { file } = ledger(t);
  requestBudget(file, 1)("completed", 0.75, {})({ status: 200, costUsd: 0.5, response: {} });
  requestBudget(file, 1)("interrupted", null, {});
  const interrupted = charges(file);
  assert.deepEqual([interrupted.usd, interrupted.unknown, interrupted.requests.get(2)?.reservedUsd], [0.5, 1, 0.5]);
  assert.throws(() => requestBudget(file, 1)("retry", 0.01, {}), /unsettled-request/);
  assert.equal(charges(file).requests.size, 2);
});

test("key usage can lag across workers, but excess billing or application disagreement stops the run", t => {
  const { root, file } = ledger(t);
  requestBudget(file, 1)("one", 0.5, {})({ status: 200, costUsd: 0.25, response: {} });
  const wire = charges(file);
  const usage = { requests: 1, costUsd: 0.25, unknownCostRequests: 0 };
  const previous = 0.5;
  const delayed = reconcile(usage, wire, previous, 0);
  assert.deepEqual([delayed.stopped, delayed.costUsd, delayed.balancePending], [undefined, 0.25, true]);
  const caughtUp = reconcile(usage, wire, previous, 0.75);
  assert.deepEqual([caughtUp.stopped, caughtUp.balancePending], [undefined, false]);
  for (const billed of [-0.01, 0.76]) assert.equal(reconcile(usage, wire, previous, billed).stopped, "accounting-mismatch");
  assert.equal(reconcile({ ...usage, requests: 2 }, wire).stopped, "accounting-mismatch");
  assert.equal(reconcile({ ...usage, unknownCostRequests: 1 }, wire).stopped, "unknown-cost");
  const mismatch = reconcile({ ...usage, costUsd: 0.5 }, wire);
  assert.equal(mismatch.stopped, "accounting-mismatch");
  assert.equal(reconcile({ ...usage, costUsd: 0 }, wire).costUsd, 0.25);
  const worker = realBudget(root, 1);
  worker.begin();
  worker.settle(mismatch, 7);
  const replacement = realBudget(root, 1);
  assert.deepEqual([replacement.usd, replacement.opening, replacement.stopped], [0.5, 7, "accounting-mismatch"]);
});

test("equal scenario totals cannot conceal swapped request charges", t => {
  const { file } = ledger(t);
  const reserve = requestBudget(file, 1);
  reserve("a", 0.5, {})({ costUsd: 0.125, response: {}, status: 200 });
  reserve("b", 0.5, {})({ costUsd: 0.25, response: {}, status: 200 });
  const usage = { costUsd: 0.375, unknownCostRequests: 0, requests: 2, costs: new Map([["a", 0.25], ["b", 0.125]]) };
  assert.equal(reconcile(usage, charges(file)).stopped, "accounting-mismatch");
});

test("parallel receipts without IDs must still match the remaining charges including duplicates", t => {
  const { file } = ledger(t);
  const reserve = requestBudget(file, 2);
  const calls = ["known", null, null, null].map(id => reserve(id, 0.5, {}));
  for (const i of [3, 1, 0, 2]) calls[i]({ costUsd: [0.125, 0.25, 0.25, 0.375][i], response: {}, status: 200 });
  const wire = charges(file);
  const compare = (...prices: number[]) => reconcile({ costUsd: 1, unknownCostRequests: 0, requests: 4,
    costs: new Map(["known", "a", "b", "c"].map((id, i) => [id, prices[i]])) }, wire).stopped;
  assert.equal(compare(0.125, 0.375, 0.25, 0.25), undefined);
  assert.equal(compare(0.125, 0.375, 0.1, 0.4), "accounting-mismatch");
  assert.equal(compare(0.25, 0.375, 0.125, 0.25), "accounting-mismatch");
  assert.deepEqual([...wire.requests.values()].map(row => row.requestId), ["known", null, null, null]);
});

test("request quotes use the highest input rate and effective limit, preserving unknown pricing", () => {
  const rates = { prompt: "0.001", input_cache_write: "0.003", input_cache_read: "0.002", completion: "0.004", request: "0.01" };
  const body = { model: "fixture", max_completion_tokens: 10 };
  const priced = requestDetails(body, 20, rates, 100);
  assert.ok(Math.abs(priced.estimate! - 0.11) < 1e-10);
  assert.deepEqual([priced.configuration.sentLimit, priced.configuration.modelLimit], [10, 100]);
  assert.ok(Math.abs(requestDetails({}, 20, rates, 100).estimate! - 0.47) < 1e-10);
  assert.equal(requestDetails(body, 20, { ...rates, prompt: "unknown" }, 100).estimate, null);
  assert.equal(requestDetails({}, 20, rates, null).estimate, null);
  assert.equal(requestDetails({ ...body, modalities: ["text", "image"] }, 20, rates, 100).estimate, null);
});

const endpoint = "https://openrouter.ai/api/v1/chat/completions";
const post = (extra: Record<string, unknown> = {}) => ({
  method: "POST", body: JSON.stringify({ model: "fixture", max_tokens: 5, ...extra }),
});

function transport(t: TestContext, fetch: typeof globalThis.fetch, limit = 1, options?: Parameters<typeof meteredFetch>[4]) {
  const { file, root } = ledger(t);
  const database = join(root, "app.db");
  const db = new DatabaseSync(database);
  try {
    db.exec(`CREATE TABLE model_requests (id TEXT, status TEXT, modelProvider TEXT, modelId TEXT);
      CREATE TABLE account_preferences (id TEXT PRIMARY KEY, settings TEXT);
      INSERT INTO model_requests VALUES ('chat-1', 'pending', 'openrouter', 'fixture');`);
    const library = ["openrouter", "deepseek"].map(providerId => ({
      providerId, modelId: "fixture", maxOutputTokens: 100, pricing: { prompt: "0", completion: "0.01" },
    }));
    db.prepare("INSERT INTO account_preferences VALUES ('local', ?)").run(JSON.stringify({
      thinking: { enabled: true, effort: null }, library,
    }));
  } finally { db.close(); }
  function update(sql: string) {
    const writer = new DatabaseSync(database);
    try { writer.exec(sql); } finally { writer.close(); }
  }
  return { file, database, update, send: meteredFetch(fetch, database, file, limit, options) };
}

const imageEndpoint = "https://openrouter.ai/api/v1/images";
const imagePost = (extra: Record<string, unknown> = {}) => ({
  method: "POST", body: JSON.stringify({ model: "fixture", prompt: "private-image-prompt", n: 1, response_format: "b64_json", ...extra }),
});

test("OpenRouter images reserve the remainder even with text prices and report counts without image data", async t => {
  const observed: unknown[] = [];
  const reference = Buffer.from("private-reference").toString("base64");
  const result = Buffer.from("private-result").toString("base64");
  const { send, file, update } = transport(t, async () => Response.json({
    created: 1, data: [{ b64_json: result, media_type: "image/png" }],
    usage: { prompt_tokens: 8, completion_tokens: 12, total_tokens: 20, cost: observed.length === 1 ? 0.025 : 0 },
  }), 0.25, { imageModel: "fixture", observeImage: call => observed.push(call) });
  const edit = imagePost({ aspect_ratio: "16:9", input_references: [
    { type: "image_url", image_url: { url: "data:image/png;base64," + reference } },
  ] });
  for (const [index, input] of [imagePost(), edit].entries()) {
    update("UPDATE model_requests SET id = 'image-" + index + "'");
    const response = await send(new Request(imageEndpoint, input));
    assert.equal((await response.json()).data[0].b64_json, result);
  }
  assert.deepEqual(observed, [0, 1].map(imageReferences => ({
    type: "provider-call", stream: false, messages: [], toolCount: 0, imageReferences,
  })));
  const wire = charges(file);
  assert.equal(wire.stopped, undefined);
  assert.deepEqual([...wire.requests.values()].map(item => [
    item.requestId, item.reservedUsd, item.configuration.imageReferences, item.receipt?.costUsd, item.receipt?.response.costSource,
  ]), [["image-0", 0.25, 0, 0.025, "provider"], ["image-1", 0.225, 1, 0, "provider"]]);
  const raw = readFileSync(file, "utf8");
  for (const privateData of ["private-", reference, result, "image_url"]) assert.ok(!raw.includes(privateData));
});

test("unselected models, invalid image inputs and lookalike routes never dispatch a metered generation", async t => {
  let sent = 0;
  const fetch = async () => { sent++; return Response.json({}); };
  await assert.rejects(transport(t, fetch, 1, { imageModel: "" }).send(imageEndpoint, imagePost()), /Unexpected image model/);
  const { send, file } = transport(t, fetch, 1, { imageModel: "fixture" });
  await assert.rejects(send(imageEndpoint, imagePost({ model: "other" })), /Unexpected image model/);
  await assert.rejects(send(endpoint, post({ modalities: ["text", "image"] })), /Unexpected image request path/);
  for (const path of [endpoint, imageEndpoint + "/generations", "https://openrouter.ai/other/api/v1/images",
    "https://api.deepseek.com/api/v1/images"]) await assert.rejects(send(path, imagePost()), /request path/);
  for (const invalid of [{ n: 2 }, { response_format: "url" }, { aspect_ratio: "square" }, { prompt: "" },
    { messages: [] }, { modalities: ["image"] }, { stream: true },
    { input_references: [{ type: "image_url", image_url: { url: "https://outside.invalid/private" } }] },
    { input_references: [{ type: "image_url", image_url: { url: "data:image/png;base64,???" } }] },
  ]) await assert.rejects(send(imageEndpoint, imagePost(invalid)), /Invalid image request/);
  await assert.rejects(send(imageEndpoint, { method: "POST", body: "private-invalid-json" }), { message: "Invalid provider request JSON" });
  assert.equal(sent, 0);
  assert.equal(charges(file).requests.size, 0);
});

test("a pending image blocks other requests and budget refusals are never reported as dispatches", async t => {
  let sent = 0, observed = 0;
  const { send, file } = transport(t, async () => { sent++; return Response.json({ usage: { cost: 0.01 } }); }, 0.25,
    { imageModel: "fixture", observeImage: () => { observed++; } });
  const image = await send(imageEndpoint, imagePost());
  await assert.rejects(send(endpoint, post()), /budget/);
  await assert.rejects(send(imageEndpoint, imagePost()), /budget/);
  await image.json();
  assert.deepEqual([sent, observed, charges(file).usd], [1, 1, 0.01]);
});

test("image receipts after a large base64 payload remain visible to the request budget", async t => {
  const { send, file } = transport(t, async () => Response.json({
    data: [{ b64_json: "A".repeat(16 * 1024 * 1024), media_type: "image/png" }], usage: { cost: 0.02 },
  }), 0.25, { imageModel: "fixture" });
  await (await send(imageEndpoint, imagePost())).arrayBuffer();
  const wire = charges(file);
  assert.deepEqual([wire.usd, wire.unknown, wire.stopped], [0.02, 0, undefined]);
});

test("decimal receipts that exhaust a cap stop the next round and unpriced image dispatch", async t => {
  let sent = 0;
  const { send, file } = transport(t, async () => Response.json({ usage: { cost: ++sent === 1 ? 0.005 : 0.045 } }), 0.05,
    { imageModel: "fixture" });
  await (await send(endpoint, post({ max_tokens: 1 }))).json();
  await (await send(imageEndpoint, imagePost())).json();
  assert.throws(() => checkEvaluationBudget(file, 0.05), /before the next round: budget/);
  await assert.rejects(send(imageEndpoint, imagePost()), /budget/);
  assert.equal(sent, 2);
  assert.equal(charges(file).requests.size, 2);
});

test("a standalone DeepSeek search reserves unpriced usage against its tool request without storing the query", async t => {
  const { send, file, update } = transport(t, async () => Response.json({ results: [], usage: { cost: 0.03 } }));
  update(`ALTER TABLE model_requests ADD COLUMN source TEXT;
    INSERT INTO model_requests VALUES ('search', 'pending', 'deepseek', 'fixture', 'tool');`);
  const input = { method: "POST", body: JSON.stringify({ query: "private query", count: 1, need_content: false }) };
  await assert.rejects(send("https://api.deepseek.com/chat/completions", input), /No model/);
  await (await send("https://api.deepseek.com/v1/tools/search", input)).json();
  const { requests, usd } = charges(file);
  assert.deepEqual([requests.size, requests.get(1)?.requestId, requests.get(1)?.reservedUsd, usd], [1, "search", 1, 0.03]);
  assert.doesNotMatch(readFileSync(file, "utf8"), /private query/);
});

test("DeepSeek token receipts can settle against explicit rates without inventing an upstream bill", async t => {
  const { send, file, update } = transport(t, async () => Response.json({ usage: { prompt_tokens: 10, completion_tokens: 2 } }));
  update(`UPDATE account_preferences SET settings = json_set(settings, '$.rates',
    json('{"deepseek:fixture":{"inputPerMillion":1,"outputPerMillion":4}}'))`);
  await (await send("https://api.deepseek.com/chat/completions", post())).json();
  const { receipt } = charges(file).requests.get(1)!;
  assert.equal(receipt?.costUsd, 18 / 1e6);
  assert.equal(receipt?.response.costSource, "configured");
});

test("a local budget refusal survives the provider adapter without network retries or model fallback", async t => {
  let sent = 0;
  const { send, file } = transport(t, async () => { sent++; return Response.json({}); }, 0.01);
  const model = createOpenRouter({ apiKey: "offline", fetch: send }).chat("fixture");
  await assert.rejects(model.doStream({
    maxOutputTokens: 5, prompt: [{ role: "user", content: [{ type: "text", text: "private request" }] }],
  }), error => {
    assert.match(String(error), /stopped: budget/);
    assert.equal(canFallback(error), false);
    assert.equal(retryDelay(error, 0), null);
    return true;
  });
  assert.equal(sent, 0);
  assert.deepEqual([...charges(file).refused], ["chat-1"]);
  const raw = readFileSync(file, "utf8");
  assert.doesNotMatch(raw, /private request/);
  assert.deepEqual(JSON.parse(raw), { event: "refused", requestId: "chat-1", reason: "budget", estimateUsd: 0.05, availableUsd: 0.01 });
});

test("a pending fetch reserves its share before any concurrent or unpriced call can dispatch", async t => {
  let calls = 0;
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const { send, file } = transport(t, async () => { calls++; return pending; }, 0.08, { imageModel: "fixture" });
  const first = send(endpoint, post());
  await assert.rejects(send(imageEndpoint, imagePost()), /budget/);
  assert.equal(calls, 1);
  finish(Response.json({ usage: { cost: 0.02 } }));
  await (await first).json();
  assert.equal(charges(file).usd, 0.02);
});

function events(...parts: string[]) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

const tenant = "gateway-12345678-1234-1234-1234-123456789abc";
const gatewayRoot = "https://gateway.invalid/private-tenant/v1";
const event = (value: unknown) => "data: " + JSON.stringify(value) + "\n\n";
const responseUrl = "https://api.openai.com/v1/responses";
const messageUrl = "https://api.anthropic.com/v1/messages";
const nativeRates = { inputPerMillion: 1, outputPerMillion: 4, perRequest: null };
function selectProvider(update: (sql: string) => void, id: string, rates: object = nativeRates) {
  update(`UPDATE model_requests SET modelProvider = '${id}';
    UPDATE account_preferences SET settings = json_set(settings, '$.rates', json('${JSON.stringify({ [id + ":fixture"]: rates })}'))`);
}

test("the native service preload meters the registered gateway and refuses a different connection at startup", t => {
  const { database, file, update } = transport(t, async () => { throw new Error("No live transport"); });
  const config = { RIA_REAL_PROVIDER: "gateway", RIA_REAL_MODEL: "fixture", RIA_REAL_BASE_URL: gatewayRoot, RIA_REAL_PROTOCOL: "responses" };
  const { provider, gateway } = realProvider(config);
  selectProvider(update, provider);
  const run = (baseURL: string) => execFileSync(process.execPath, ["-e", `
    globalThis.fetch = async () => Response.json({ usage: { cost: 0.01 } });
    require("./tests/helpers/real-preload.ts");
    fetch(process.env.RIA_REAL_BASE_URL + "/responses", {
      method: "POST", body: JSON.stringify({ model: "fixture", max_output_tokens: 5 })
    }).then(response => response.json());
  `], { env: { ...config, RIA_REAL_PROVIDER: provider, APP_RUNTIME: "test", NODE_ENV: "production", RIA_REQUEST_LOG: file,
    LOCAL_DATABASE_FILE: database, RIA_REQUEST_LIMIT_USD: "0.05", RIA_MODEL_GATEWAYS: JSON.stringify([{ ...gateway, baseURL }]) },
    windowsHide: true, stdio: "pipe" });
  assert.throws(() => run(gatewayRoot + "/other"), /selected model connection/);
  assert.equal(charges(file).requests.size, 0);
  run(gatewayRoot);
  const wire = charges(file);
  assert.deepEqual([wire.usd, wire.requests.get(1)?.requestId, wire.requests.get(1)?.configuration.provider], [0.01, "chat-1", provider]);
  assert.doesNotMatch(readFileSync(file, "utf8"), /private-tenant/);
});

for (const [provider, protocol, url] of [
  ["openai", "responses", responseUrl],
  ["anthropic", "messages", messageUrl],
  [tenant, "responses", gatewayRoot + "/responses"],
  [tenant, "messages", gatewayRoot + "/messages"],
  [tenant, "chat-completions", gatewayRoot + "/chat/completions"],
] as const) test(`${provider} ${protocol} settles one streamed receipt from the selected connection`, async t => {
  const parts = protocol === "responses" ? [
    event({ type: "response.created", response: { id: "turn", usage: null } }),
    event({ type: "response.output_item.added", output_index: 0, item: { type: "function_call" } }),
    'event: response.completed\r\ndata: {"type":"response.completed",\r\ndata: "response":{"id":"turn","output":[{"type":"function_call"}],',
    '"usage":{"input_tokens":14,"input_tokens_details":{"cached_tokens":4},"output_tokens":2}}}\r\n\r\n',
  ] : protocol === "messages" ? [
    event({ type: "message_start", message: { id: "turn", usage: { input_tokens: 10, cache_creation_input_tokens: 1, cache_read_input_tokens: 3, output_tokens: 1 } } }),
    event({ type: "content_block_start", index: 1, content_block: { type: "tool_use", name: "private-tool" } }),
    event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } }),
    event({ type: "message_stop" }),
  ] : [
    event({ id: "turn", choices: [{ delta: { tool_calls: [{ index: 0 }] } }] }),
    event({ id: "turn", usage: { prompt_tokens: 14, completion_tokens: 2 } }), "data: [DONE]\n\n",
  ];
  const options = { provider, model: "fixture", gateway: provider === tenant ? { protocol, baseURL: gatewayRoot } : null };
  const { send, file, update } = transport(t, async (_, init) => {
    assert.equal(init?.redirect, "error");
    return events(...parts);
  }, 0.1, options);
  selectProvider(update, provider);
  const request = post({ stream: true, ...(protocol === "responses" ? { max_tokens: undefined, max_output_tokens: 5, input: "private-text" }
    : { messages: [{ role: "user", content: "private-text" }] }) });
  assert.equal(await (await send(url, request)).text(), parts.join(""));
  const wire = charges(file);
  const first = wire.requests.get(1)!;
  assert.deepEqual([wire.stopped, first.configuration.provider, first.requestId, first.receipt?.response.toolCalls],
    [undefined, provider, "chat-1", 1]);
  assert.ok(Math.abs(first.reservedUsd - (Buffer.byteLength(request.body) + 5 * 4) / 1e6) < 1e-12);
  assert.deepEqual([first.receipt?.costUsd, first.receipt?.response.costSource], [22 / 1e6, "configured"]);
  assert.equal(reconcile({ costUsd: 22 / 1e6, unknownCostRequests: 0, requests: 1, costs: new Map([["chat-1", 22 / 1e6]]) }, wire).stopped, undefined);
  assert.doesNotMatch(readFileSync(file, "utf8"), /private-/);
});

test("a gateway on a built-in host cannot fall back to a different tenant, protocol, provider or model", async t => {
  let sent = 0;
  const { send, update, file } = transport(t, async () => {
    sent++;
    return Response.json({ usage: { input_tokens: 10, output_tokens: 5, cost: 0.00001 } });
  }, 0.1, { provider: tenant, gateway: { protocol: "responses", baseURL: "https://api.openai.com/v1" }, model: "fixture" });
  selectProvider(update, tenant);
  for (const path of [responseUrl + "?other=1", responseUrl + "/else", "https://api.openai.com/v1/messages", gatewayRoot + "/responses", messageUrl]) {
    await assert.rejects(send(path, post()), /request path/);
  }
  await assert.rejects(send(responseUrl, post({ model: "other" })), /Unexpected provider model/);
  await (await send(new Request(responseUrl, post()))).json();
  assert.equal(sent, 1);
  const first = charges(file).requests.get(1)!;
  assert.deepEqual([first.requestId, first.configuration.provider, first.receipt?.costUsd, first.receipt?.response.costSource],
    ["chat-1", tenant, 0.00001, "provider"]);
});

test("hosted searches reserve the remaining budget and token rates cannot cover an unreported search fee", async t => {
  for (const [provider, url, type] of [
    ["openai", responseUrl, "web_search"], ["anthropic", messageUrl, "web_search_20250305"],
    ["deepseek", "https://api.deepseek.com/responses", "web_search"], ["openrouter", endpoint, "openrouter:web_search"],
  ] as const) {
    let sent = 0;
    const { send, update, file } = transport(t, async () => Response.json({ usage: {
      input_tokens: 10, output_tokens: 5, ...(sent++ === 0 && { cost: 0.02 }),
    } }), 0.1, { provider, model: "fixture" });
    selectProvider(update, provider);
    const request = post({ tools: [{ type }] });
    await (await send(url, request)).json();
    await (await send(url, request)).json();
    await assert.rejects(send(url, request), /unknown-cost/);
    assert.equal(sent, 2);
    assert.deepEqual([...charges(file).requests.values()].map(call => [call.reservedUsd, call.receipt?.costUsd]), [[0.1, 0.02], [0.08, null]]);
  }
  const { send, update, file } = transport(t, async () => { throw new Error("Search must not dispatch"); }, 0.001, { provider: "openai" });
  selectProvider(update, "openai");
  await assert.rejects(send(responseUrl, post({ max_tokens: undefined, max_output_tokens: 4096, tools: [{ type: "web_search" }] })), /budget/);
  assert.equal(charges(file).requests.size, 0);
});

test("native errors and incomplete or mixed streams stop further calls even when an observed charge survives", async t => {
  for (const [url, reason, cost, frames] of [
    [responseUrl, "rate-limited", 0, [{ type: "response.failed", response: { error: { code: "rate_limit_exceeded" }, usage: { cost: 0 } } }]],
    [messageUrl, "rate-limited", null, [{ type: "error", error: { type: "rate_limit_error" } }]],
    [responseUrl, "provider-error", 0.02, [{ type: "response.failed", response: { status: "failed", usage: { cost: 0.02 } } }]],
    [responseUrl, "unreadable-receipt", 0.02, [{ type: "response.created", response: { id: "first" } },
      { type: "response.completed", response: { id: "other", usage: { cost: 0.02 } } }]],
    [responseUrl, "unreadable-receipt", 0, [{ type: "response.created", response: { usage: { cost: 0 } } },
      { type: "response.completed", response: {} }]],
    [messageUrl, "incomplete-receipt", 0.02, [{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { cost: 0.02 } }]],
  ] as const) {
    const { send, file } = transport(t, async () => events(...frames.map(event)));
    await (await send(url, post({ stream: true }))).text();
    assert.deepEqual([charges(file).stopped, charges(file).requests.get(1)?.receipt?.costUsd], [reason, cost]);
    await assert.rejects(send(url, post()), new RegExp(reason));
  }
});

test("OpenRouter keeps its catalog quote and requires its actual charge even with a stale custom rate", async t => {
  const { send, file, update } = transport(t, async () => Response.json({ usage: { prompt_tokens: 10, completion_tokens: 4 } }));
  selectProvider(update, "openrouter");
  await (await send(endpoint, post())).json();
  const wire = charges(file);
  assert.deepEqual([wire.requests.get(1)?.reservedUsd, wire.stopped], [0.05, "unknown-cost"]);
});

test("OpenAI and gateway images reserve per request and count multipart references without storing private data", async t => {
  for (const provider of ["openai", tenant] as const) {
    const baseURL = provider === tenant ? gatewayRoot : "https://api.openai.com/v1";
    const options = { provider, imageModel: "fixture", model: "chat", gateway: provider === tenant ? { protocol: "chat-completions" as const, baseURL } : null };
    const { send, update, file } = transport(t, async () => Response.json({ data: [{ b64_json: "private-result" }] }), 0.06, options);
    selectProvider(update, provider, { perRequest: 0.03 });
    const generate = baseURL + "/images/generations", edit = baseURL + "/images/edits";
    const form = new FormData();
    form.append("model", "fixture");
    form.append("prompt", "private-prompt");
    form.append("n", "1");
    await assert.rejects(send(edit, { method: "POST", body: form }), /Invalid image request/);
    await assert.rejects(send(generate, imagePost({ n: 2 })), /Invalid image request/);
    await (await send(generate, imagePost({ response_format: undefined }))).json();
    for (let i = 0; i < 2; i++) form.append("image[]", new Blob(["private-reference"], { type: "image/png" }));
    await (await send(new Request(edit, { method: "POST", body: form }))).json();
    await assert.rejects(send(generate, imagePost()), /budget/);
    assert.deepEqual([...charges(file).requests.values()].map(call => [
      call.reservedUsd, call.configuration.imageReferences, call.receipt?.costUsd, call.receipt?.response.costSource,
    ]), [[0.03, 0, 0.03, "configured"], [0.03, 2, 0.03, "configured"]]);
    assert.doesNotMatch(readFileSync(file, "utf8"), /private-/);
  }
});

test("streaming keeps request preferences, sent parameters, provider usage and unique tool calls separate", async t => {
  const parts = [
    ': comment\r\ndata: {"provider":"via/router","model":"fixture-v2","quantization":"fp16","choices":[{"delta":{"tool_calls":[{"index":0}]}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0},{"index":1}],"content":"private-output"}}]}\n\n',
    'data: {"usage":{"cost":0.02,"completion_tokens_details":{"reasoning_',
    'tokens":17}}}\n\ndata: [DONE]\n\n',
  ];
  const { send, file } = transport(t, async () => events(...parts));
  const response = await send(endpoint, { ...post({
    stream: true, messages: [{ role: "user", content: "private-input" }], parallel_tool_calls: true,
    tools: [{ type: "function", function: { name: "private-tool", description: "private-schema" } }],
  }), headers: { "X-Fixture": "private-header" } });
  assert.equal(await response.text(), parts.join(""));
  const request = charges(file).requests.get(1)!;
  const config = request.configuration;
  assert.equal(request.requestId, "chat-1");
  assert.deepEqual(config.preference, { enabled: true, effort: null });
  assert.deepEqual([config.model, config.reasoningEnabled, config.reasoningEffort, config.tools, config.parallelTools],
    ["fixture", null, null, 1, true]);
  assert.match(String(config.toolDigest), /^[0-9a-f]{64}$/);
  assert.equal(request.receipt?.costUsd, 0.02);
  const observed = request.receipt!.response;
  assert.deepEqual([observed.provider, observed.model, observed.quantization, observed.reasoningTokens, observed.toolCalls],
    ["via/router", "fixture-v2", "fp16", 17, 2]);
  assert.doesNotMatch(readFileSync(file, "utf8"), /private-/);
});

test("fallback requests refresh preferences, rates and attribution, leaving concurrent identities unknown", async t => {
  const { send, file, update } = transport(t, async () => Response.json({ usage: { cost: 0.02 } }));
  update(`INSERT INTO model_requests VALUES ('chat-2', 'pending', 'openrouter', 'fixture');
    UPDATE account_preferences SET settings = json_set(settings, '$.thinking.enabled', json('false'));`);
  await (await send(endpoint, post({ reasoning: { enabled: false } }))).json();
  update(`INSERT INTO model_requests VALUES ('fallback', 'pending', 'deepseek', 'fixture');
    UPDATE account_preferences SET settings = json_set(settings, '$.thinking.enabled', json('true'),
      '$.thinking.effort', 'high', '$.library[1].pricing.completion', '0.02');`);
  const request = new Request("https://api.deepseek.com/chat/completions", post({ thinking: { type: "enabled" }, reasoning_effort: "high" }));
  await (await send(request)).json();
  const [first, fallback] = charges(file).requests.values();
  assert.equal(first.requestId, null);
  assert.deepEqual(first.configuration.preference, { enabled: false, effort: null });
  assert.equal(first.configuration.reasoningEnabled, false);
  assert.deepEqual([fallback.requestId, fallback.configuration.provider, fallback.reservedUsd], ["fallback", "deepseek", 0.1]);
  assert.deepEqual(fallback.configuration.preference, { enabled: true, effort: "high" });
  assert.deepEqual([fallback.configuration.reasoningEnabled, fallback.configuration.reasoningEffort], [true, "high"]);
  assert.equal(fallback.receipt?.response.reasoningTokens, null);
});

for (const [name, reason, reply, cost] of [
  ["HTTP 429", "rate-limited", () => Response.json({ error: { message: "private-error" }, usage: { cost: 0 } }, { status: 429 }), 0],
  ["a negative charge", "unknown-cost", () => Response.json({ usage: { cost: -1 } }), null],
  ["an unexpected price increase", "quote-exceeded", () => Response.json({ usage: { cost: 0.08 } }), 0.08],
  ["a malformed event", "unreadable-receipt", () => events("data: malformed\n\n", 'data: {"usage":{"cost":0.03}}\n\n'), 0.03],
  ["conflicting receipts", "unreadable-receipt", () => events('data: {"usage":{"cost":0.04}}\n\n', 'data: {"usage":{"cost":0}}\n\n'), 0.04],
] as const) test(`retain observed spend and block retry after ${name}`, async t => {
  let calls = 0;
  const { send, file } = transport(t, async () => { calls++; return reply(); });
  await (await send(endpoint, post())).text();
  const wire = charges(file);
  assert.equal(wire.requests.get(1)?.receipt?.costUsd, cost);
  assert.equal(wire.stopped, reason);
  await assert.rejects(send(endpoint, post()), new RegExp(reason));
  assert.equal(calls, 1);
  assert.doesNotMatch(readFileSync(file, "utf8"), /private-error/);
});

test("a failed fetch records the attempt without retaining the provider's exception text", async t => {
  const { send, file } = transport(t, async () => { throw new Error("private-transport-detail"); });
  await assert.rejects(send(endpoint, post()), /private-transport-detail/);
  const wire = charges(file);
  assert.deepEqual([wire.requests.size, wire.unknown, wire.stopped], [1, 1, "unknown-cost"]);
  assert.equal(wire.requests.get(1)?.receipt?.failure, "transport");
  assert.doesNotMatch(readFileSync(file, "utf8"), /private-transport-detail/);
  await assert.rejects(send(endpoint, post()), /unknown-cost/);
});

test("cancelling a metered response cancels its source and retains an unknown charge", async t => {
  let cancelled = 0;
  const { send, file } = transport(t, async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("data: {}\n\n")); },
    cancel() { cancelled++; },
  }), { headers: { "Content-Type": "text/event-stream" } }));
  const response = await send(endpoint, post({ stream: true }));
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).done, false);
  await reader.cancel();
  assert.equal(cancelled, 1);
  const wire = charges(file);
  assert.deepEqual([wire.unknown, wire.stopped, wire.requests.get(1)?.receipt?.failure], [1, "unknown-cost", "cancelled"]);
  await assert.rejects(send(endpoint, post()), /unknown-cost/);
});

for (const code of [429, "429"]) test(`a streamed ${typeof code} rate limit blocks retry even with a zero charge`, async t => {
  const { send, file } = transport(t, async () => events(
    "data: " + JSON.stringify({ error: { code, message: "private-error" }, usage: { cost: 0 } }) + "\n\n",
    "data: [DONE]\n\n",
  ));
  await (await send(endpoint, post({ stream: true }))).text();
  const wire = charges(file);
  assert.deepEqual([wire.stopped, wire.requests.get(1)?.receipt?.status, wire.usd], ["rate-limited", 200, 0]);
  await assert.rejects(send(endpoint, post()), /rate-limited/);
  assert.doesNotMatch(readFileSync(file, "utf8"), /private-error/);
});

test("an invalid charge cannot be hidden by another receipt or configured token prices", async t => {
  const observed = transport(t, async () => events('data: {"usage":{"cost":0.03}}\n\n', 'data: {"usage":{"cost":-1}}\n\n'));
  await (await observed.send(endpoint, post({ stream: true }))).text();
  assert.equal(charges(observed.file).usd, 0.03);
  await assert.rejects(observed.send(endpoint, post()), /unreadable-receipt/);

  const configured = transport(t, async () => Response.json({ usage: { cost: -1, prompt_tokens: 10, completion_tokens: 2 } }));
  configured.update(`UPDATE account_preferences SET settings = json_set(settings, '$.rates',
    json('{"deepseek:fixture":{"inputPerMillion":1,"outputPerMillion":4}}'))`);
  const url = "https://api.deepseek.com/chat/completions";
  await (await configured.send(url, post())).text();
  assert.equal(charges(configured.file).unknown, 1);
  await assert.rejects(configured.send(url, post()), /unknown-cost/);
});

for (const end of ["cancelled", "interrupted", "done"]) test(`stream ${end} after a charge releases budget only at completion`, async t => {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const { send, file } = transport(t, async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller;
      const trailer = end === "done" ? "data: [DONE]\n\n" : "";
      controller.enqueue(new TextEncoder().encode('data: {"usage":{"cost":0.02}}\n\n' + trailer));
    },
  }), { headers: { "Content-Type": "text/event-stream" } }));
  const reader = (await send(endpoint, post({ stream: true }))).body!.getReader();
  await reader.read();
  if (end === "interrupted") {
    source.error(new Error("stream disconnected"));
    await assert.rejects(reader.read(), /disconnected/);
  } else await reader.cancel();
  const wire = charges(file);
  assert.equal(wire.usd, 0.02);
  assert.equal(wire.stopped, end === "done" ? undefined : "incomplete-receipt");
  if (end !== "done") await assert.rejects(send(endpoint, post()), /incomplete-receipt/);
});
