import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Playwright replaces the worker after a failed test. Keep the running total
// in the run's temporary directory, which outlives those workers.
export function realBudget(directory: string, workers: number) {
  if (workers !== 1) throw new Error("Real-model scenarios share a spending limit and require --workers=1");
  const file = join(directory, "real-usage.json");
  const previous = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { usd: 0, unknown: 0 };
  if (!Number.isFinite(previous?.usd) || previous.usd < 0 || !Number.isSafeInteger(previous.unknown) || previous.unknown < 0) {
    throw new Error("The previous scenario did not settle its usage. Check the provider balance before starting another run.");
  }
  return {
    usd: previous.usd as number,
    begin() { writeFileSync(file, "null"); },
    settle(usage: { costUsd: number; unknownCostRequests: number }) {
      const total = { usd: previous.usd + usage.costUsd, unknown: previous.unknown + usage.unknownCostRequests };
      writeFileSync(file, JSON.stringify(total));
      return total;
    },
  };
}
