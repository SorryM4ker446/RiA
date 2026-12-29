import type { UIMessage } from "ai";
import { differentConditions } from "@/lib/agents/report-context";
import { stepsOfMessage, type PersistedAssistantToolItem } from "@/lib/ai/ui-message";
import { analyzeReportInput, type ReportAnalysisInput } from "@/tools/definitions/analyze-report";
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
  try { error = JSON.parse(call.errorText)?.error; } catch { return; }
  if (error?.code !== "VALIDATION_ERROR") return;
  const reason = error.details?.reason;
  const original = analyzeReportInput.safeParse(call.input).data;
  if (reason === "invalid-report-extract" && original && correctsPattern(original, "pattern", repair)) {
    return { query: original, kind: "pattern" };
  }
  if (reason !== "invalid-report-input" || original || !call.input || typeof call.input !== "object") return;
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

/** Keep every receipt for storage. Only consecutive, single-call steps
 * can establish a repair for the delivery decision. Reused tool IDs are
 * matched by position, and an incomplete step history proves nothing. */
export function reportDeliveryOperations<T extends Scan>(calls: T[], parts: UIMessage["parts"], steering: readonly SteeringRecord[] = []) {
  if (!calls.some(call => call.toolName === "analyzeReport" && call.state === "output-error")) return calls;
  const steps = stepsOfMessage(parts);
  if (!steps) return calls;
  const updates = new Set(steering.filter(entry => entry.state === "applied").map(entry => entry.toolCount));
  if (updates.has(undefined)) return calls;
  const resolved = new Set<number>();
  let end = calls.length;
  let retry: Repair | undefined;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (updates.has(end)) retry = undefined;
    const ids = steps[i].calls;
    end -= ids.length;
    if (end < 0 || ids.some((id, j) => calls[end + j].toolCallId !== id)) return calls;
    const call = calls[end];
    if (ids.length !== 1 || call.toolName !== "analyzeReport" || call.dynamic || skippedToolCall(call)) {
      retry = undefined;
      continue;
    }
    if (call.state === "output-error") {
      retry = retry && rejectedQuery(call, retry);
      if (retry) resolved.add(end);
      continue;
    }
    const query = analyzeReportInput.safeParse(call.input).data;
    const result = call.output as { status?: string; error?: unknown; id?: string; operation?: string;
      answer?: unknown; scope?: { values?: number }; notRun?: unknown } | undefined;
    const complete = query && call.state === "output-available" && result?.id === query.id && result.operation === query.operation
      && result.status === "done" && !result.error && !result.notRun && Number.isSafeInteger(result.scope?.values);
    // A syntactically valid correction can still lack a unit or a value.
    // It can link two explicit corrections, never certify the scan itself.
    if (complete && typeof result.answer === "string" && result.answer.trim()) retry = { query, kind: "result" };
    else if (complete && result.answer === null && query.retryExtract && retry && correctsPattern(query, "inconclusive", retry)) {
      retry = { query, kind: "inconclusive" };
    } else retry = undefined;
  }
  return end === 0 && resolved.size ? calls.filter((_, i) => !resolved.has(i)) : calls;
}
