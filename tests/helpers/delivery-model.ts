import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { expect, type TestInfo } from "@playwright/test";
import { browserApi, browserData } from "./browser-api";
import { startDesktopWindow } from "./desktop-window";
import { charges, realBudget, reconcile, remainingBudgetUsd, requestLog, settledUsage } from "./real-budget";
import { quota } from "./real-model";
import { getE2ERun } from "./e2e-run";

export function verifyDeliveryBaseline(directory: string) {
  const summary = execFileSync(process.execPath, ["--import", "./tests/helpers/register-typescript.ts",
    "tests/helpers/delivery-baseline.ts", "verify", resolve(directory)], { encoding: "utf8", windowsHide: true });
  const record = JSON.parse(summary);
  if (record.action !== "verify" || typeof record.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(record.sha256)) {
    throw new Error("Missing verified build identity");
  }
  return record.sha256 as string;
}

type DeliveryAccounting = ReturnType<typeof reconcile> & {
  billed: number | undefined; requests: number; total: number;
};

// The renderer may crash after the service has already dispatched a request.
// Stop the service before reading SQLite, and publish the bill before disposing
// of the workspace or propagating the original shutdown error.
export async function closeMeteredDelivery(
  session: { quit(): Promise<void>; server: { root: string; stop(): Promise<void>; close(): Promise<void> } },
  billing: {
    log: string; budget: ReturnType<typeof realBudget>; opening: number; initialUsage: number;
    readUsage(): Promise<number>; publish(record: DeliveryAccounting): Promise<void>;
  },
) {
  const failures: unknown[] = [];
  let record: DeliveryAccounting | undefined;
  try { await session.quit(); } catch (error) { failures.push(error); }
  try {
    await session.server.stop();
    const wire = charges(billing.log);
    const settled = settledUsage(join(session.server.root, "app.db"), wire.refused);
    const final = wire.requests.size ? await billing.readUsage().catch(() => null) : billing.initialUsage;
    const billed = final === null ? undefined : final - billing.opening;
    const accounting = reconcile(settled, wire, billing.budget.usd, billed);
    if (final === null) accounting.stopped ??= "balance-unavailable";
    if (failures.length) accounting.stopped ??= "desktop-shutdown-failed";
    const total = billing.budget.settle(accounting, billing.opening);
    record = { ...accounting, billed, requests: wire.requests.size, total: total.usd };
    await billing.publish(record);
  } catch (error) { failures.push(error); }
  try { await session.server.close(); } catch (error) { failures.push(error); }
  if (failures.length > 1) throw new AggregateError(failures, "Delivery shutdown or accounting failed");
  if (failures.length) throw failures[0];
  return record!;
}

export async function meteredDelivery(info: TestInfo) {
  if (info.retry || info.project.retries) throw new Error("Paid deliveries require retries disabled");
  const run = await getE2ERun();
  const { RIA_REAL_API_KEY: key, RIA_REAL_MODEL: modelId, RIA_DELIVERY_BASELINE: directory } = process.env;
  const cap = Number(process.env.RIA_REAL_MAX_USD);
  if (!directory || !key || !modelId || !Number.isFinite(cap) || cap <= 0 || process.env.RIA_REAL_PROVIDER !== "openrouter") {
    throw new Error("Select a verified baseline, OpenRouter model, key and spending limit");
  }
  mkdirSync(run.directory, { recursive: true });
  const budget = realBudget(run.directory, info.config.workers);
  if (budget.stopped || budget.unknown) throw new Error("A previous delivery attempt needs reconciliation");
  const initial = await quota(key);
  const opening = budget.opening ?? initial.usage;
  const lag = budget.usd - (initial.usage - opening);
  if (lag < -1e-8 || lag > budget.usd + 1e-8) throw new Error("Unexpected concurrent account usage");
  const limit = Math.min(remainingBudgetUsd(cap, budget.usd), remainingBudgetUsd(initial.left, Math.max(0, lag)));
  if (!(limit > 0)) throw new Error("Insufficient delivery budget");
  budget.begin();
  const session = await startDesktopWindow("full", { key, limit });
  const database = join(session.server.root, "app.db");
  const close = (onSettled?: (accounting: DeliveryAccounting) => void) => closeMeteredDelivery(session, {
    log: requestLog(database), budget, opening, initialUsage: initial.usage,
    readUsage: async () => (await quota(key)).usage,
    async publish(record) {
      onSettled?.(record);
      await info.attach("accounting", { body: JSON.stringify(record), contentType: "application/json" });
      console.log("[delivery billing]", record);
    },
  });
  try {
    const { page } = session;
    const model = { providerId: "openrouter", modelId };
    const listing = await browserApi(page, "/api/models/catalog", "POST", { providerId: model.providerId, mode: "chat" });
    expect(listing.body.catalogs.openrouter.chat.failure).toBeNull();
    expect((await browserApi(page, "/api/models/library", "POST", { action: "add", model })).status).toBe(200);
    const preferences = await browserData(page, "/api/models");
    preferences.chat.model = model;
    preferences.thinking = { enabled: true, effort: null };
    preferences.contextLimits["openrouter:" + modelId] = { contextLength: 96_000, maxOutputTokens: 8192 };
    expect((await browserApi(page, "/api/models", "PUT", preferences)).status).toBe(200);
    await page.reload();
    return { session, close };
  } catch (error) {
    await close();
    throw error;
  }
}
