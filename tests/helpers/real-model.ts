import { test as base, expect, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gatewayDraft, isGatewayId, modelProviders, normalizeProviderApiKey, type ProviderId } from "../../electron/model-providers";
import { acceptsToolImages, libraryModel, modelRefKey, type GenerationMode, type ModelPreferences, type ModelRef } from "../../src/lib/models/preferences-schema";
import { TEST_ACCESS_TOKEN, openWorkspace } from "./workspace-entry";
import { browserApi, browserData } from "./browser-api";
import { browserWorkspaceEnvironment, getE2ERun } from "./e2e-run";
import { charges, checkEvaluationBudget, realBudget, reconcile, remainingBudgetUsd, requestLog, settledUsage } from "./real-budget";
import { EVAL_PLAN, remainingEvaluations } from "./eval-records";
import { realProvider } from "./real-provider";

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

type Selection = ReturnType<typeof realProvider>;

export type Usage = { requests: number; inputTokens: number; outputTokens: number; costUsd: number; unknownCostRequests: number };
export type RealModel = {
  shouldEvaluate(scenario: string, run: number): boolean;
  origin: string;
  /** The isolated service's SQLite file for read-only execution evidence. */
  database: string;
  provider: ProviderId;
  modelId: string;
  chatImageInput: boolean;
  chatToolImageInput: boolean;
  /** The image model chosen as the default, when the run was given one (`--image-model`). */
  imageModelId: string | null;
  imageRate?: number;
  /** Restarts only this scenario's service while retaining its temporary database. */
  restart(): Promise<void>;
  /** The model's usage in this scenario's service so far. */
  usage(page: Page): Promise<Usage>;
};

function serviceCredentials({ provider, gateway, modelId, imageModelId }: Selection, key: string, textOnlyChat: boolean) {
  if (!isGatewayId(provider)) return { [modelProviders[provider].apiKeyEnv]: key };
  if (gateway?.id !== provider) throw new Error("Missing the selected gateway connection");
  // Gateway capabilities are projected from this connection on every settings
  // read. Withhold both kinds of vision before launching the text-only case.
  const draft = gatewayDraft({
    ...gateway, name: "Evaluation", apiKey: key, modelId, imageModelId: imageModelId ?? undefined,
    modelChecks: textOnlyChat ? gateway.modelChecks?.map(row => ({
      ...row, checks: { ...row.checks, image: false, toolImage: false },
    })) : gateway.modelChecks,
  });
  if (!draft) throw new Error("Invalid evaluation gateway configuration");
  return { RIA_MODEL_GATEWAYS: JSON.stringify([draft]) };
}

async function startService(selection: Selection, key: string, limit: number, textOnlyChat: boolean) {
  const credentials = serviceCredentials(selection, key, textOnlyChat);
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
      env: { ...env, ...credentials, RIA_REQUEST_LOG: log, RIA_REQUEST_LIMIT_USD: String(limit) },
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

async function registerModel(page: Page, url: string, mode: GenerationMode, model: ModelRef) {
  const { providerId, modelId } = model;
  // A gateway offers its explicitly configured IDs through the application's
  // manual library path, including connections without a /models endpoint.
  if (!isGatewayId(providerId)) {
    const catalog = await browserApi(page, url + "/catalog", "POST", { providerId, mode });
    expect(catalog.status, "the catalog request reached the isolated service").toBe(200);
    // An empty or stale catalog fallback can also return 200.
    const listing = catalog.body.catalogs[providerId][mode];
    expect(listing.failure, `${providerId} ${mode} catalog refresh`).toBeNull();
    expect(listing.models.some((row: { modelId: string }) => row.modelId === modelId),
      `${modelId} is listed in the ${providerId} ${mode} catalog`).toBe(true);
  }
  const registered = await browserApi(page, url + "/library", "POST", { action: "add", model });
  expect(registered.status, `${modelId} is offered by ${providerId}`).toBe(200);
}

function disableChatImageInput(database: string, model: ModelRef) {
  const db = new DatabaseSync(database, { timeout: 5000 });
  try {
    const result = db.prepare(`WITH target AS (
        SELECT '$.library[' || item.key || ']' AS path FROM account_preferences prefs, json_each(prefs.settings, '$.library') item
        WHERE prefs.id = 'local' AND json_extract(item.value, '$.providerId') = ? AND json_extract(item.value, '$.modelId') = ?
      ) UPDATE account_preferences SET settings = json_set(settings,
        target.path || '.supportsImageInput', json('false'), target.path || '.supportsToolImageInput', json('false')
      ) FROM target WHERE id = 'local'`).run(model.providerId, model.modelId);
    expect(result.changes).toBe(1);
  } finally { db.close(); }
}

async function readUsage(page: Page, origin: string): Promise<Usage> {
  const totals = (await browserData(page, `${origin}/api/usage`) as { totals: { requests: number; inputTokens: number | null; outputTokens: number | null; costUsd: number | null; unknownCostRequests: number } }).totals;
  return { requests: totals.requests, inputTokens: totals.inputTokens ?? 0, outputTokens: totals.outputTokens ?? 0, costUsd: totals.costUsd ?? 0, unknownCostRequests: totals.unknownCostRequests };
}

export async function quota(key: string) {
  const status = await fetch("https://openrouter.ai/api/v1/key", {
    headers: { Authorization: `Bearer ${key}` }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12_000),
  });
  expect(status.status, "OpenRouter key status").toBe(200);
  const { data } = await status.json();
  if (!Number.isFinite(data.usage) || data.usage < 0) throw new Error("OpenRouter key usage unavailable");
  return { usage: Number(data.usage), left: typeof data.limit_remaining === "number" ? data.limit_remaining : Infinity };
}

export const test = base.extend<{ real: RealModel; textOnlyChat: boolean }>({
  textOnlyChat: false,
  real: async ({ page, textOnlyChat }, runTest, info) => {
    const selection = realProvider();
    const { provider, modelId, imageModelId, rates, imageRate } = selection;
    const key = normalizeProviderApiKey(process.env.RIA_REAL_API_KEY);
    const maxUsd = Number(process.env.RIA_REAL_MAX_USD ?? "0.05");
    if (!key) throw new Error("Run real-model scenarios with `npm run test:real -- --provider <id> --model <id>`, which asks for the key.");
    if (!(maxUsd > 0) || !Number.isFinite(maxUsd)) throw new Error("Invalid real-model budget");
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
    const allowance = remainingBudgetUsd(maxUsd, budget.usd);
    test.skip(!allowance, `The run has spent $${budget.usd.toFixed(4)}, at or over its $${maxUsd} cap.`);
    test.skip(Boolean(budget.stopped || budget.unknown), "Check the previous request ledger before sending more calls.");
    const initial = provider === "openrouter" ? await quota(key) : undefined;
    const opening = budget.opening ?? initial?.usage;
    const lag = initial ? budget.usd - (initial.usage - opening!) : 0;
    if (lag < -1e-8 || lag > budget.usd + 1e-8) throw new Error("Check unexpected changes to the provider's usage counter");
    const limit = Math.min(allowance, remainingBudgetUsd(initial?.left ?? Infinity, Math.max(0, lag)));
    expect(limit, "Provider and run have remaining quota").toBeGreaterThan(0);
    budget.begin();
    const service = await startService(selection, key, limit, textOnlyChat);
    try {
      await openWorkspace(page, service.origin);
      const url = `${service.origin}/api/models`;
      const model = { providerId: provider, modelId };
      const image = imageModelId ? { providerId: provider, modelId: imageModelId } : null;
      await registerModel(page, url, "chat", model);
      if (image) await registerModel(page, url, "image", image);
      if (textOnlyChat && !isGatewayId(provider)) disableChatImageInput(service.database, model);
      const preferences = await browserData(page, url) as ModelPreferences;
      preferences.chat.model = model;
      if (rates) preferences.rates[modelRefKey(model)] = rates;
      if (image) {
        preferences.image.model = image;
        if (imageRate !== undefined) {
          // One model can serve both modes. Keep its token rates as well.
          const id = modelRefKey(image);
          const previous = preferences.rates[id] ?? { inputPerMillion: null, outputPerMillion: null };
          preferences.rates[id] = { ...previous, perRequest: imageRate };
        }
      }
      const saved = await browserApi(page, url, "PUT", preferences);
      expect(saved.status).toBe(200);
      const chat = libraryModel(saved.body.data, "chat", model);
      if (!chat || (image && !libraryModel(saved.body.data, "image", image))) throw new Error("Selected evaluation model unavailable in the library");
      if (textOnlyChat) {
        expect(chat.supportsImageInput).toBe(false);
        expect(acceptsToolImages(chat)).toBe(false);
      }
      await runTest({ origin: service.origin, database: service.database, provider, modelId, imageModelId, imageRate,
        chatImageInput: chat.supportsImageInput === true, chatToolImageInput: acceptsToolImages(chat),
        restart: service.restart,
        shouldEvaluate(scenario, run) {
          if (remaining && !remaining(scenario, run)) return false;
          checkEvaluationBudget(service.log, limit);
          return true;
        },
        usage: target => readUsage(target, service.origin),
      });
    } finally {
      try {
        await service.stop();
        const wire = charges(service.log);
        const usage = settledUsage(service.database, wire.refused);
        const final = initial && wire.requests.size ? await quota(key).catch(() => null) : initial;
        const billed = final ? final.usage - opening! : undefined;
        const accounting = reconcile(usage, wire, budget.usd, billed);
        if (final === null) accounting.stopped ??= "balance-unavailable";
        const spent = budget.settle(accounting, opening);
        await info.attach("accounting", { body: JSON.stringify({ ...accounting, billed, observedUsd: wire.usd,
          observedRequests: wire.requests.size, ledger: service.log }), contentType: "application/json" });
        const line = `${usage.attempts} attempts, ${wire.requests.size} outbound requests, ${usage.inputTokens} tokens in / ${usage.outputTokens} out, $${usage.costUsd.toFixed(5)}${usage.unknownCostRequests ? ` (+${usage.unknownCostRequests} attempts of unknown cost)` : ""}; run so far $${spent.usd.toFixed(5)}${spent.unknown ? ` (+${spent.unknown} unknown)` : ""}`;
        console.log(`[${info.title}] ${line}`);
        await info.attach("usage", { body: line, contentType: "text/plain" });
        expect(accounting.stopped, "Check request receipts and provider billing before resuming").toBeUndefined();
      } finally { await service.close(); }
    }
  },
});
export { expect };
