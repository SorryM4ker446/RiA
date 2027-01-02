import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const QUOTE_TOLERANCE_USD = 1e-12;

// Decimal charges can leave a positive rounding residue at the cap. An
// unpriced request could otherwise reserve that residue and still dispatch.
export function remainingBudgetUsd(limit: number, spent: number) {
  const left = limit - spent;
  return left > QUOTE_TOLERANCE_USD ? left : 0;
}

export function requestLog(database: string) {
  return resolve("test-results", process.env.RIA_E2E_RUN_ID ?? "local", basename(dirname(database)) + ".requests.jsonl");
}

// Only after stopping this test's isolated service. SQLite may need to roll
// back an interrupted transaction before the first read can see committed rows.
export function settledUsage(database: string, refused: ReadonlySet<string>) {
  if (!existsSync(database)) throw new Error("Missing isolated usage database");
  const db = new DatabaseSync(database, { timeout: 5000 });
  try {
    db.exec("PRAGMA query_only = ON");
    const rows = db.prepare("SELECT id, costUsd, inputTokens, outputTokens FROM model_requests").all();
    const costs = new Map<string, number | null>();
    let inputTokens = 0, outputTokens = 0, costUsd = 0, unknownCostRequests = 0;
    for (const row of rows) {
      if (row.costUsd === null && refused.has(String(row.id))) continue;
      costs.set(String(row.id), row.costUsd as number | null);
      inputTokens += Number(row.inputTokens);
      outputTokens += Number(row.outputTokens);
      if (row.costUsd === null) unknownCostRequests++;
      else costUsd += Number(row.costUsd);
    }
    return { attempts: rows.length, requests: costs.size, inputTokens, outputTokens, costUsd, unknownCostRequests, costs };
  } finally { db.close(); }
}

function requestCostsMatch(costs: ReadonlyMap<string, number | null>, wire: ReturnType<typeof charges>) {
  const remaining = new Map(costs);
  const unlinked: number[] = [];
  for (const { requestId, receipt } of wire.requests.values()) {
    if (receipt?.costUsd == null) return false;
    if (!requestId) {
      unlinked.push(receipt.costUsd);
      continue;
    }
    const local = remaining.get(requestId);
    if (local == null || Math.abs(local - receipt.costUsd) > 1e-8) return false;
    remaining.delete(requestId);
  }
  // Concurrent dispatch can leave the ID unknown. Match the amounts with
  // multiplicity, without assigning any of those requests a guessed ID.
  const local = [...remaining.values()].filter((cost): cost is number => cost !== null);
  if (remaining.size !== unlinked.length || local.length !== unlinked.length) return false;
  local.sort((a, b) => a - b);
  unlinked.sort((a, b) => a - b);
  return local.every((cost, index) => Math.abs(cost - unlinked[index]) <= 1e-8);
}

// The key's usage counter may still be catching up with earlier generations.
// Only compare cumulative totals. Never release a per-request charge because
// the balance has not caught up, or attribute someone else's spend to a test.
export function reconcile(usage: { costUsd: number; unknownCostRequests: number; requests: number; costs?: Map<string, number | null> },
  wire: ReturnType<typeof charges>, previous = 0, billed?: number) {
  const costUsd = Math.max(usage.costUsd, wire.usd);
  const unknownCostRequests = Math.max(usage.unknownCostRequests, wire.unknown);
  const mismatched = usage.costs && !requestCostsMatch(usage.costs, wire);
  const conflict = mismatched || wire.requests.size !== usage.requests || Math.abs(usage.costUsd - wire.usd) > 1e-8
    || (billed !== undefined && (billed < -1e-8 || billed > previous + costUsd + 1e-8));
  return { costUsd, unknownCostRequests, balancePending: billed !== undefined && billed < previous + costUsd - 1e-8,
    stopped: wire.stopped ?? (unknownCostRequests ? "unknown-cost" : conflict ? "accounting-mismatch" : undefined) };
}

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
    unknown: previous.unknown as number,
    stopped: previous.stopped as string | undefined,
    opening: previous.opening as number | undefined,
    settle(usage: { costUsd: number; unknownCostRequests: number; stopped?: string }, opening?: number) {
      const total = { usd: previous.usd + usage.costUsd, unknown: previous.unknown + usage.unknownCostRequests,
        ...(opening === undefined ? {} : { opening }),
        ...(usage.stopped ? { stopped: usage.stopped } : {}) };
      writeFileSync(file, JSON.stringify(total));
      return total;
    },
  };
}

// The worker owns one service at a time. The service can have many concurrent
// fetches. Admission is synchronous, before any of those fetches can yield.
// On a restart, an open reservation is a possible charge, never a refund.
type Reservation = {
  event: "reserved"; sequence: number; requestId: string | null; reservedUsd: number;
  configuration: Record<string, unknown>;
};
type Receipt = {
  event: "settled"; sequence: number; status: number | null; costUsd: number | null;
  response: Record<string, unknown>; failure?: string;
};
type Refusal = { event: "refused"; reason: string; requestId: string | null; estimateUsd?: number | null; availableUsd?: number };
type Entry = Reservation | Receipt | Refusal;

function halt(receipt: Receipt, reserved: number) {
  if (receipt.status === 429 || receipt.failure === "rate-limited") return "rate-limited";
  if (receipt.costUsd === null) return "unknown-cost";
  if (receipt.failure === "unreadable") return "unreadable-receipt";
  if (receipt.failure === "cancelled" || receipt.failure === "interrupted") return "incomplete-receipt";
  if (receipt.costUsd > reserved + QUOTE_TOLERANCE_USD) return "quote-exceeded";
  if (receipt.failure === "provider") return "provider-error";
}

export function charges(file: string) {
  const entries: Entry[] = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const requests = new Map<number, Reservation & { receipt?: Receipt }>();
  const refused = new Set<string>();
  let stopped: string | undefined;
  let usd = 0;
  for (const item of entries) {
    if (item.event === "refused") {
      if (!item.reason || typeof item.reason !== "string") throw new Error("Invalid request ledger");
      stopped ??= item.reason;
      if (item.requestId) refused.add(item.requestId);
    } else if (item.event === "reserved" && item.sequence === requests.size + 1 && Number.isFinite(item.reservedUsd) && item.reservedUsd >= 0) {
      requests.set(item.sequence, item);
    } else {
      const request = requests.get(item.sequence);
      if (item.event !== "settled" || !request || request.receipt ||
        (item.costUsd !== null && !(Number.isFinite(item.costUsd) && item.costUsd >= 0))) throw new Error("Invalid request ledger");
      request.receipt = item;
      usd += item.costUsd ?? 0;
      stopped ??= halt(item, request.reservedUsd);
    }
  }
  // A later refusal must never erase an earlier dispatch under the same ID.
  for (const { requestId } of requests.values()) if (requestId) refused.delete(requestId);
  const unknown = [...requests.values()].filter(r => r.receipt?.costUsd == null).length;
  return { requests, refused, usd, unknown, stopped };
}

// A pending charge blocks dispatch in a new round or after a restart. Check
// a fresh snapshot so the active round can still admit concurrent calls.
function priorCharges(file: string) {
  const state = charges(file);
  if (state.unknown) state.stopped ??= "unsettled-request";
  return state;
}

// Check before recording the next round as started.
export function checkEvaluationBudget(file: string, maxUsd: number) {
  const { stopped, usd } = priorCharges(file);
  if (stopped || !remainingBudgetUsd(maxUsd, usd)) throw new Error("Evaluation stopped before the next round: " + (stopped ?? "budget"));
}

export function requestBudget(file: string, maxUsd: number) {
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) throw new Error("Invalid request budget");
  const state = priorCharges(file);
  const append = (entry: Entry) => appendFileSync(file, JSON.stringify(entry) + "\n");
  return (requestId: string | null, estimate: number | null, configuration: Record<string, unknown>, unpricedExtras = false) => {
    const open = [...state.requests.values()].filter(r => !r.receipt);
    const left = remainingBudgetUsd(maxUsd, state.usd + open.reduce((sum, r) => sum + r.reservedUsd, 0));
    // Unpriced calls get exclusive use of the remainder. Missing receipts
    // halt dispatch, including retries and fallbacks inside the same test.
    // A search can carry an extra fee. Check its known token quote as
    // well, even though it needs the rest of the budget to itself.
    const exclusive = estimate === null || unpricedExtras;
    const reservedUsd = exclusive ? left : estimate;
    const reason = state.stopped ?? (left <= 0 || (estimate !== null && (!Number.isFinite(estimate) ||
      estimate < 0 || estimate > left + QUOTE_TOLERANCE_USD)) || (exclusive && open.length) ? "budget" : null);
    if (reason) {
      append({ event: "refused", requestId, reason, estimateUsd: estimate, availableUsd: Math.max(0, left) });
      state.stopped = reason;
      // A local refusal cannot recover through network backoff or fallback.
      throw new DOMException("Real model request stopped: " + reason, "AbortError");
    }
    const sequence = state.requests.size + 1;
    const request: Reservation & { receipt?: Receipt } = { event: "reserved", sequence, requestId, reservedUsd, configuration };
    append(request);
    state.requests.set(sequence, request);
    return (result: Omit<Receipt, "event" | "sequence">) => {
      if (request.receipt) return;
      const receipt: Receipt = { ...result, event: "settled", sequence };
      append(receipt);
      request.receipt = receipt;
      state.usd += receipt.costUsd ?? 0;
      state.stopped ??= halt(receipt, reservedUsd);
    };
  };
}
