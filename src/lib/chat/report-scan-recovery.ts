import type { UIMessage } from "ai";
import { differentConditions } from "@/lib/agents/report-context";
import { stepsOfMessage, type PersistedAssistantToolItem } from "@/lib/ai/ui-message";
import { analyzeReportInput, reportAnswerLimit, type ReportAnalysisInput } from "@/tools/definitions/analyze-report";
import type { SteeringRecord } from "./steering";
import { skippedToolCall } from "./tool-outcome";

type Scan = Pick<PersistedAssistantToolItem, "toolName" | "toolCallId" | "input" | "output" | "state" | "errorText" | "dynamic" | "approval">;
type Repair = { query: ReportAnalysisInput; kind: "result" | "input" | "pattern" | "inconclusive" };

// Distinct fields can share every row filter. Require an explicit
// correction as well as the same source, operation, range and filters.
function correctsPattern(query: ReportAnalysisInput, kind: "pattern" | "inconclusive", repair: Repair) {
  const retry = repair.query;
  if (!query.extract || query.id !== retry.id || differentConditions({ ...query, extract: retry.extract }, retry).length) return false;
  // A duplicate refusal is covered only if the same refusal immediately
  // following it has already been linked to an explicit, successful fix.
  return retry.extract === query.extract ? repair.kind === kind && query.verify === retry.verify : retry.retryExtract === true;
}

function rejectedQuery(call: Scan, repair: Repair): Repair | undefined {
  if (!call.errorText) return;
  let error;
  try { error = JSON.parse(call.errorText)?.error; } catch { /* Older errors can be plain text. */ }
  const reason = error?.code === "VALIDATION_ERROR" ? error.details?.reason : undefined;
  const original = analyzeReportInput.safeParse(call.input).data;
  if (original) {
    if (reason === "invalid-report-extract") {
      return correctsPattern(original, "pattern", repair) ? { query: original, kind: "pattern" } : undefined;
    }
    // An unchanged retry can recover a transient failure. It still needs
    // a completed scan in the same uninterrupted request.
    if (!reason && repair.kind === "result" && original.id === repair.query.id && original.verify === repair.query.verify
      && !differentConditions(original, repair.query).length) {
      // The explicit correction may be on the attempt that failed transiently.
      return original.retryExtract ? { query: original, kind: "result" } : repair;
    }
    return;
  }
  if (reason !== "invalid-report-input" || !call.input || typeof call.input !== "object") return;
  // The line separator is already implicit. No valid row marker or term
  // may be added or dropped while repairing a rejected argument shape.
  const repaired: Record<string, unknown> = { ...call.input };
  if (typeof repaired.records === "string" && !repaired.records.trim()) delete repaired.records;
  for (const key of ["where", "exclude", "previous", "next"]) {
    const filter = repaired[key];
    if (typeof filter === "string") repaired[key] = [filter];
    if (Array.isArray(filter) && !filter.length) delete repaired[key];
  }
  const query = analyzeReportInput.safeParse(repaired).data;
  if (query && query.id === repair.query.id && !differentConditions(query, repair.query).length) return { query, kind: "input" };
}

function scanEvidence(query: ReportAnalysisInput, output: unknown) {
  const result = output as { status?: string; error?: unknown; id?: string; operation?: string; answer?: unknown;
    scope?: { records: number; qualifyingLines: number; values: number }; notRun?: unknown; notRunCount: number } | undefined;
  if (result?.id !== query.id || result.operation !== query.operation || result.status !== "done"
    || result.error || result.notRun || !result.scope) return;
  const { records, qualifyingLines, values } = result.scope;
  if (![result.notRunCount, records, qualifyingLines, values].every(n => Number.isSafeInteger(n) && n >= 0)
    || qualifyingLines > records || (!qualifyingLines && values) || (!query.extract && !query.splitOn && values !== qualifyingLines)) return;
  // A proposed answer can be wrong even when the calculation succeeded.
  // A null selection or sum can link corrections, never certify the scan.
  const { answer } = result;
  if (answer === null && (query.operation === "sum" || query.operation === "select")) return "inconclusive";
  if (typeof answer !== "string" || !answer.trim() || answer.length > reportAnswerLimit) return;
  switch (query.operation) {
    case "sum": return values > 0 && values === qualifyingLines && /^-?\d+(?:\.\d+)?$/.test(answer) ? "result" : undefined;
    case "select": return (query.nth ? Math.abs(query.nth) <= values : values === 1) ? "result" : undefined;
    case "count": return answer === String(values) ? "result" : undefined;
    case "distinct": {
      const count = Number(answer);
      return Number.isSafeInteger(count) && answer === String(count) && count >= (values ? 1 : 0) && count <= values ? "result" : undefined;
    }
  }
}

/** Keep every receipt for storage. Only consecutive, single-call steps
 * can establish a repair for the delivery decision. Reused tool IDs are
 * matched by position, and an incomplete step history proves nothing. */
export function reportDeliveryOperations<T extends Scan>(calls: T[], parts: UIMessage["parts"], steering: readonly SteeringRecord[] = []) {
  if (!calls.some(call => call.toolName === "analyzeReport" && call.state === "output-error")) return calls;
  const steps = stepsOfMessage(parts);
  if (!steps) return calls;
  const updates = new Set(steering.filter(entry => entry.state === "applied").map(entry => entry.toolCount));
  if ([...updates].some(count => count === undefined || count > calls.length)) return calls;
  const resolved = new Set<number>();
  let end = calls.length;
  let retry: Repair | undefined;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (updates.has(end)) retry = undefined;
    const ids = steps[i].calls;
    end -= ids.length;
    if (end < 0 || ids.some((id, j) => calls[end + j].toolCallId !== id)) return calls;
    const call = calls[end];
    if (ids.length !== 1 || !ids[0] || call.toolName !== "analyzeReport" || call.dynamic || skippedToolCall(call)) {
      retry = undefined;
      continue;
    }
    if (call.state === "output-error") {
      retry = retry && rejectedQuery(call, retry);
      if (retry) resolved.add(end);
      continue;
    }
    const query = call.state === "output-available" && analyzeReportInput.safeParse(call.input).data;
    const kind = query && scanEvidence(query, call.output);
    if (query && kind === "result") retry = { query, kind };
    else if (query && kind === "inconclusive" && query.retryExtract && retry && correctsPattern(query, kind, retry)) {
      retry = { query, kind };
    } else retry = undefined;
  }
  return end === 0 && resolved.size ? calls.filter((_, i) => !resolved.has(i)) : calls;
}
