import { test as base, expect, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TEST_ACCESS_TOKEN, openWorkspace } from "./workspace-entry";
import { browserApi, browserData } from "./browser-api";
import { getE2ERun } from "./e2e-run";
import { realBudget } from "./real-budget";

/*
 * Scenarios against a real model provider (`npm run test:real`).
 *
 * The provider, model and key come with each run (scripts/on-demand.mjs); none
 * of them is kept in the repository. Each scenario gets its own service with
 * its own database, the key in that service's environment only, and the model
 * added to its library and chosen for chat. What each scenario spent is read
 * from the application's own usage records, so it works for any provider; once
 * the run has spent more than its cap the remaining scenarios are skipped.
 */

const KEY_VARIABLES = { openrouter: "OPENROUTER_API_KEY", deepseek: "DEEPSEEK_API_KEY" } as const;
type Provider = keyof typeof KEY_VARIABLES;

export type Usage = { requests: number; inputTokens: number; outputTokens: number; costUsd: number; unknownCostRequests: number };
export type RealModel = {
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
  /** Seed fixed, finished evidence only in this scenario's temporary service. */
  addBackgroundReports(chatId: string, reports: { title: string; text: string }[]): string[];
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
  return { provider, modelId, imageModelId, key, maxUsd };
}

async function startService(provider: Provider, key: string) {
  const parent = resolve(".desktop-data/test");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "real-"));
  const database = join(root, "app.db");
  const listener = createServer();
  await new Promise<void>(done => listener.listen(0, "127.0.0.1", done));
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>(done => listener.close(() => done()));
  // Only what this service needs: the real key goes here and nowhere else.
  const { RIA_REAL_API_KEY: _key, ...inherited } = process.env;
  void _key;
  const env: NodeJS.ProcessEnv = {
    ...inherited, NODE_ENV: "production", NODE_OPTIONS: "", APP_RUNTIME: "test", APP_ORIGIN: "",
    LOCAL_ACCESS_TOKEN: TEST_ACCESS_TOKEN, DESKTOP_SERVER_HOST: "", DESKTOP_SESSION_TOKEN: "",
    HOSTNAME: "127.0.0.1", PORT: String(port), LOCAL_DATABASE_FILE: database,
    DATABASE_URL: `file:${database.replaceAll("\\", "/")}`, MEDIA_DIRECTORY: join(root, "media"), LEGACY_VIDEO_DIRECTORY: join(root, "legacy-videos"),
    OPENROUTER_API_KEY: "", DEEPSEEK_API_KEY: "",
    RIA_HTTP_FIXTURE: "0", RIA_EXTENSION_KEY: randomBytes(32).toString("base64"),
  };
  const origin = `http://localhost:${port}`;
  let server: ChildProcess | undefined;
  async function start() {
    const child = spawn(process.execPath, [".desktop-runtime/server.js"], {
      env: { ...env, [KEY_VARIABLES[provider]]: key }, windowsHide: true, stdio: "ignore",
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
    origin, database,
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

export const test = base.extend<{ real: RealModel }>({
  real: async ({ page }, runTest, info) => {
    const { provider, modelId, imageModelId, key, maxUsd } = settings();
    const budget = realBudget((await getE2ERun()).directory, info.config.workers);
    test.skip(budget.usd >= maxUsd, `The run has spent $${budget.usd.toFixed(4)}, at or over its $${maxUsd} cap.`);
    if (provider === "openrouter") {
      const status = await fetch("https://openrouter.ai/api/v1/key", {
        headers: { Authorization: `Bearer ${key}` }, redirect: "error", signal: AbortSignal.timeout(12_000),
      });
      expect(status.status, "OpenRouter key status before model calls").toBe(200);
      const { data } = await status.json();
      if (typeof data.limit_remaining === "number") {
        expect(data.limit_remaining, "OpenRouter key has remaining quota").toBeGreaterThan(0);
      }
    }
    const service = await startService(provider, key);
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
      budget.begin();
      await runTest({ origin: service.origin, database: service.database, provider, modelId, imageModelId, chatImageInput: registered.body.data.supportsImageInput === true,
        restart: service.restart,
        usage: target => readUsage(target, service.origin),
        addBackgroundReports(chatId, reports) {
          const db = new DatabaseSync(service.database, { timeout: 5000 });
          try {
            const insert = db.prepare(`INSERT INTO subagent_runs
              (id, chatId, toolCallId, title, task, background, status, report, finishedAt)
              VALUES (?, ?, ?, ?, 'Review delivery receipts', 1, 'done', ?, CURRENT_TIMESTAMP)`);
            return reports.map(({ title, text }, i) => {
              const id = "sa_" + String(i).padStart(12, "0");
              insert.run(id, chatId, "review-" + i, title, text);
              return id;
            });
          } finally { db.close(); }
        },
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
        const usage = await readUsage(page, service.origin);
        const spent = budget.settle(usage);
        const line = `${usage.requests} calls, ${usage.inputTokens} tokens in / ${usage.outputTokens} out, $${usage.costUsd.toFixed(5)}${usage.unknownCostRequests ? ` (+${usage.unknownCostRequests} calls of unknown cost)` : ""}; run so far $${spent.usd.toFixed(5)}${spent.unknown ? ` (+${spent.unknown} unknown)` : ""}`;
        console.log(`[${info.title}] ${line}`);
        await info.attach("usage", { body: line, contentType: "text/plain" });
      } finally { await service.close(); }
    }
  },
});
export { expect };
