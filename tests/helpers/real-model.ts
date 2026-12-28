import { test as base, expect, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TEST_ACCESS_TOKEN, openWorkspace } from "./workspace-entry";
import { browserApi, browserData } from "./browser-api";
import { browserWorkspaceEnvironment, getE2ERun } from "./e2e-run";
import { charges, checkEvaluationBudget, realBudget, reconcile, requestLog } from "./real-budget";
import { EVAL_PLAN, remainingEvaluations } from "./eval-records";

/*
 * Scenarios against a real model provider (`npm run test:real`).
 *
 * The provider, model and key come with each run (scripts/on-demand.mjs); none
 * of them is kept in the repository. Each scenario gets its own service with
 * its own database, the key in that service's environment only, and the model
 * added to its library and chosen for chat. Each outbound request reserves
 * funds before dispatch. Reconcile against the application's usage records
 * and, where available, the provider's key-level usage before the next test.
 */

const KEY_VARIABLES = { openrouter: "OPENROUTER_API_KEY", deepseek: "DEEPSEEK_API_KEY" } as const;
type Provider = keyof typeof KEY_VARIABLES;

export type Usage = { requests: number; inputTokens: number; outputTokens: number; costUsd: number; unknownCostRequests: number };
export type RealModel = {
  shouldEvaluate(scenario: string, run: number): boolean;
  origin: string;
  /** The isolated service's SQLite file for read-only execution evidence. */
  database: string;
  provider: Provider;
  modelId: string;
  chatImageInput: boolean;
  /** The image model chosen as the default, when the run was given one (`--image-model`). */
  imageModelId: string | null;
  /** Restarts only this scenario's service while retaining its temporary database. */
  restart(): Promise<void>;
  /** Simulates an unavailable vision input path in this scenario's temporary library. */
  disableChatImageInput(): void;
  /** The model's usage in this scenario's service so far. */
  usage(page: Page): Promise<Usage>;
};

function settings() {
  const provider = process.env.RIA_REAL_PROVIDER as Provider | undefined;
  const modelId = process.env.RIA_REAL_MODEL;
  const key = process.env.RIA_REAL_API_KEY;
  const maxUsd = Number(process.env.RIA_REAL_MAX_USD ?? "0.05");
  const imageModelId = process.env.RIA_REAL_IMAGE_MODEL?.trim() || null;
  if (!provider || !(provider in KEY_VARIABLES) || !modelId || !key) throw new Error("Run real-model scenarios with `npm run test:real -- --provider <id> --model <id>`, which asks for the key.");
  if (!(maxUsd > 0) || !Number.isFinite(maxUsd)) throw new Error("Invalid real-model budget");
  return { provider, modelId, imageModelId, key, maxUsd };
}

async function startService(provider: Provider, key: string, limit: number) {
  const parent = resolve(".desktop-data/test");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "real-"));
  const database = join(root, "app.db");
  const log = requestLog(database);
  mkdirSync(dirname(log), { recursive: true });
  const listener = createServer();
  await new Promise<void>(done => listener.listen(0, "127.0.0.1", done));
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>(done => listener.close(() => done()));
  // Migrations inherit the isolated workspace. Only start() adds the selected provider's key.
  const env: NodeJS.ProcessEnv = {
    ...process.env, ...browserWorkspaceEnvironment(root), NODE_ENV: "production", NODE_OPTIONS: "",
    LOCAL_ACCESS_TOKEN: TEST_ACCESS_TOKEN, DESKTOP_SERVER_HOST: "", DESKTOP_SESSION_TOKEN: "",
    HOSTNAME: "127.0.0.1", PORT: String(port), DATABASE_URL: `file:${database.replaceAll("\\", "/")}`,
    RIA_HTTP_FIXTURE: "0", DEEPSEEK_BASE_URL: "", RIA_EXTENSION_KEY: randomBytes(32).toString("base64"),
  };
  const origin = `http://localhost:${port}`;
  let server: ChildProcess | undefined;
  async function start() {
    const child = spawn(process.execPath, ["--require", resolve("tests/helpers/real-preload.ts"), ".desktop-runtime/server.js"], {
      env: { ...env, [KEY_VARIABLES[provider]]: key, RIA_REQUEST_LOG: log, RIA_REQUEST_LIMIT_USD: String(limit) },
      windowsHide: true, stdio: "ignore",
    });
    server = child;
    let launchError: Error | undefined;
    child.on("error", error => { launchError = error; });
    await expect.poll(() => {
      if (launchError) throw launchError;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("Isolated model server exited before readiness");
      return fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(2000) }).then(response => response.status).catch(() => 0);
    }, { timeout: 30_000 }).toBe(200);
  }
  async function stop() {
    const child = server;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Isolated model server did not stop")), 10_000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
      child.kill();
    });
  }
  try {
    execFileSync(process.execPath, ["scripts/run-with-local-db.mjs", "--migrate", "node", "--version"], { env, windowsHide: true, stdio: "pipe" });
    await start();
  } catch (error) {
    await stop();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    origin, database, stop, log,
    async restart() { await stop(); await start(); },
    async close() {
      await stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function readUsage(page: Page, origin: string): Promise<Usage> {
  const totals = (await browserData(page, `${origin}/api/usage`) as { totals: { requests: number; inputTokens: number | null; outputTokens: number | null; costUsd: number | null; unknownCostRequests: number } }).totals;
  return { requests: totals.requests, inputTokens: totals.inputTokens ?? 0, outputTokens: totals.outputTokens ?? 0, costUsd: totals.costUsd ?? 0, unknownCostRequests: totals.unknownCostRequests };
}

function settledUsage(database: string) {
  const db = new DatabaseSync(database, { readOnly: true, timeout: 5000 });
  try {
    const totals = db.prepare(`SELECT count(*) AS requests, total(inputTokens) AS inputTokens,
      total(outputTokens) AS outputTokens, total(costUsd) AS costUsd,
      count(*) - count(costUsd) AS unknownCostRequests FROM model_requests`).get() as Usage;
    const rows = db.prepare("SELECT id, costUsd FROM model_requests").all();
    return { ...totals, costs: new Map(rows.map(row => [String(row.id), row.costUsd as number | null])) };
  } finally { db.close(); }
}

async function quota(key: string) {
  const status = await fetch("https://openrouter.ai/api/v1/key", {
    headers: { Authorization: `Bearer ${key}` }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12_000),
  });
  expect(status.status, "OpenRouter key status").toBe(200);
  const { data } = await status.json();
  if (!Number.isFinite(data.usage) || data.usage < 0) throw new Error("OpenRouter key usage unavailable");
  return { usage: Number(data.usage), left: typeof data.limit_remaining === "number" ? data.limit_remaining : Infinity };
}

export const test = base.extend<{ real: RealModel }>({
  real: async ({ page }, runTest, info) => {
    const { provider, modelId, imageModelId, key, maxUsd } = settings();
    const pending = remainingEvaluations();
    const remaining = pending && ((scenario: string, run: number) => pending(info.testId, info.repeatEachIndex, scenario, run));
    if (remaining) {
      const entry = info.annotations.find(a => a.type === EVAL_PLAN);
      const plan = entry?.description && JSON.parse(entry.description);
      test.skip(info.retry > 0 || !plan || !plan.scenarios.some((scenario: string) => {
        for (let run = 1; run <= plan.repeats; run++) if (remaining(scenario, run)) return true;
        return false;
      }), "No unstarted evaluations for this test");
    }
    const budget = realBudget((await getE2ERun()).directory, info.config.workers);
    test.skip(budget.usd >= maxUsd, `The run has spent $${budget.usd.toFixed(4)}, at or over its $${maxUsd} cap.`);
    test.skip(Boolean(budget.stopped || budget.unknown), "Check the previous request ledger before sending more calls.");
    const initial = provider === "openrouter" ? await quota(key) : undefined;
    const opening = budget.opening ?? initial?.usage;
    const lag = initial ? budget.usd - (initial.usage - opening!) : 0;
    if (lag < -1e-8 || lag > budget.usd + 1e-8) throw new Error("Check unexpected changes to the provider's usage counter");
    const limit = Math.min(maxUsd - budget.usd, (initial?.left ?? Infinity) - Math.max(0, lag));
    expect(limit, "Provider and run have remaining quota").toBeGreaterThan(0);
    budget.begin();
    const service = await startService(provider, key, limit);
    try {
      await openWorkspace(page, service.origin);
      const model = { providerId: provider, modelId };
      const catalog = await browserApi(page, `${service.origin}/api/models/catalog`, "POST", { providerId: provider, mode: "chat" });
      expect(catalog.status, "the catalog request reached the isolated service").toBe(200);
      // The catalog endpoint also returns 200 for an empty or stale fallback.
      // Report the refresh failure before an add would obscure it with a 404.
      const listing = catalog.body.catalogs[provider].chat;
      expect(listing.failure, `${provider} chat catalog refresh`).toBeNull();
      expect(listing.models.some((row: { modelId: string }) => row.modelId === modelId),
        `${modelId} is listed in the ${provider} chat catalog`).toBe(true);
      const registered = await browserApi(page, `${service.origin}/api/models/library`, "POST", { action: "add", model });
      expect(registered.status, `${modelId} is offered by ${provider}`).toBe(200);
      const preferences = (await browserApi(page, `${service.origin}/api/models`)).body.data;
      preferences.chat.model = model;
      if (provider === "deepseek" && (process.env.RIA_REAL_INPUT_PER_MILLION || process.env.RIA_REAL_OUTPUT_PER_MILLION)) {
        // DeepSeek's model list has no quote. Use explicit rates for token
        // receipts, never treat these estimates as upstream charges.
        const inputPerMillion = Number(process.env.RIA_REAL_INPUT_PER_MILLION);
        const outputPerMillion = Number(process.env.RIA_REAL_OUTPUT_PER_MILLION);
        if (![inputPerMillion, outputPerMillion].every(n => Number.isFinite(n) && n > 0)) {
          throw new Error("Set RIA_REAL_INPUT_PER_MILLION and RIA_REAL_OUTPUT_PER_MILLION for DeepSeek spending estimates");
        }
        preferences.rates[`${provider}:${modelId}`] = { inputPerMillion, outputPerMillion, perRequest: null };
      }
      if (imageModelId) {
        const image = { providerId: provider, modelId: imageModelId };
        expect((await browserApi(page, `${service.origin}/api/models/catalog`, "POST", { providerId: provider, mode: "image" })).status, "the provider's image catalog could be read").toBe(200);
        expect((await browserApi(page, `${service.origin}/api/models/library`, "POST", { action: "add", model: image })).status, `${imageModelId} is offered by ${provider}`).toBe(200);
        // The library changed: chosen again on the settings as they now are.
        Object.assign(preferences, (await browserApi(page, `${service.origin}/api/models`)).body.data);
        preferences.chat.model = model;
        preferences.image.model = image;
      }
      expect((await browserApi(page, `${service.origin}/api/models`, "PUT", preferences)).status).toBe(200);
      await runTest({ origin: service.origin, database: service.database, provider, modelId, imageModelId, chatImageInput: registered.body.data.supportsImageInput === true,
        restart: service.restart,
        shouldEvaluate(scenario, run) {
          if (remaining && !remaining(scenario, run)) return false;
          checkEvaluationBudget(service.log, limit);
          return true;
        },
        usage: target => readUsage(target, service.origin),
        disableChatImageInput() {
          const db = new DatabaseSync(service.database, { timeout: 5000 });
          try {
            const result = db.prepare(`UPDATE account_preferences
              SET settings = json_set(settings, (
                SELECT '$.library[' || item.key || '].supportsImageInput' FROM json_each(settings, '$.library') item
                WHERE json_extract(item.value, '$.providerId') = ? AND json_extract(item.value, '$.modelId') = ?
              ), json('false')) WHERE id = 'local'`).run(provider, modelId);
            expect(result.changes).toBe(1);
          } finally { db.close(); }
        },
      });
    } finally {
      try {
        await service.stop();
        const usage = settledUsage(service.database);
        const wire = charges(service.log);
        const final = initial && wire.requests.size ? await quota(key).catch(() => null) : initial;
        const billed = final ? final.usage - opening! : undefined;
        const accounting = reconcile(usage, wire, budget.usd, billed);
        if (final === null) accounting.stopped ??= "balance-unavailable";
        const spent = budget.settle(accounting, opening);
        await info.attach("accounting", { body: JSON.stringify({ ...accounting, billed, observedUsd: wire.usd,
          observedRequests: wire.requests.size, ledger: service.log }), contentType: "application/json" });
        const line = `${usage.requests} calls, ${usage.inputTokens} tokens in / ${usage.outputTokens} out, $${usage.costUsd.toFixed(5)}${usage.unknownCostRequests ? ` (+${usage.unknownCostRequests} calls of unknown cost)` : ""}; run so far $${spent.usd.toFixed(5)}${spent.unknown ? ` (+${spent.unknown} unknown)` : ""}`;
        console.log(`[${info.title}] ${line}`);
        await info.attach("usage", { body: line, contentType: "text/plain" });
        expect(accounting.stopped, "Check request receipts and provider billing before resuming").toBeUndefined();
      } finally { await service.close(); }
    }
  },
});
export { expect };
