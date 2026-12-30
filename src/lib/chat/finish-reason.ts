import { completesReportRetry } from "./compaction-report-search";
import { failedOperation, operationKey, reportedOutcome, toolStepState } from "./tool-outcome";
import { TerminalOutcomes } from "./terminal-outcomes";
import { reportWithHeldActions } from "@/lib/agents/report-status";
import { isTerminalOutputTool } from "@/lib/terminal/model-output";
import { TerminalArtifacts } from "./terminal-artifacts";
import { confirmedPlan, type UpdatePlanInput } from "@/tools/definitions/update-plan";
import type { Completion, TurnResult } from "./turn-result";

export { toolStepState };
export { completedGeneration as completedChatFinish } from "@/lib/models/response-finish";
export type { Completion, TurnExecution, TurnResult } from "./turn-result";

/** Only persisted dispositions supply this note. Never replay free-form errors as instructions. */
export function deliveryNote(completion?: Completion) {
  switch (completion?.delivery) {
    case "stopped": return "[RiA: this response was stopped. Verify any effects before continuing.]";
    case "incomplete": return "[RiA: this response was incomplete. Do not treat its partial text as a completed result.]";
    case "blocked": return "[RiA: an operation was not approved. Do not assume it ran.]";
    case "unverified": return "[RiA: this turn left work unverified. Check subsequent evidence before claiming completion.]";
    default: return "";
  }
}

export function reportFailure(reason: unknown, text: string) {
  if (reason === "length") return "output-limit";
  if (reason === "content-filter") return "content-filter";
  if (reason === "tool-calls") return "unfinished-tools";
  if (reason !== "stop") return "provider-error";
  return text.trim() ? undefined : "empty-report";
}

type Operation = { toolName: string; input?: unknown; state: string; output?: unknown; errorText?: string; shownReportMatches?: number };
function rejectedSearchCursor(errorText?: string) {
  if (!errorText) return;
  try {
    const error = JSON.parse(errorText)?.error;
    if (error?.code !== "VALIDATION_ERROR" || error.details?.reason !== "unknown-report-cursor") return;
    const next = error.details.nextSearchOffset;
    return { next: typeof next === "number" && Number.isSafeInteger(next) && next > 0 ? next : undefined };
  } catch { return; }
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

// A read receipt can show that content was inspected, never that it met the user's requirements.
function observedContent(value: Record<string, unknown>) {
  if (value.status === "ok") return !!value.notebook || (Array.isArray(value.lines)
    && value.lines.some(line => String(record(line).text ?? "").trim()));
  if (value.kind === "local-file-image") return !!value.imageId;
  if (value.kind === "local-file-document") return Array.isArray(value.excerpts)
    && value.excerpts.some(excerpt => String(record(excerpt).text ?? "").trim());
  if (value.kind === "local-file-table") return Array.isArray(value.cells)
    && value.cells.some(cell => !["blank", "error"].includes(String(record(cell).type)));
  return false;
}

/** Project searches issue single-use cursors. Walk back from a clean end so
 * an abandoned page, a gap or another search in the same folder stays open. */
function supportedSearchPages(operations: Operation[]) {
  const completed = new Set<Operation>();
  const continuations = new Map<string, "available" | "closed">();
  const reads = new Map<string, number>();
  const source = (grant: unknown, revision: unknown, path: unknown, hash?: unknown, line?: unknown) =>
    JSON.stringify([grant, revision, path, hash, line]);
  const sampling = operations.some(op => op.toolName === "searchProjectFiles" && record(op.output).exampleOnly === true);
  for (let i = operations.length - 1; i >= 0; i--) {
    const operation = operations[i];
    if (sampling && operation.toolName === "readProjectFile" && operation.state === "output-available") {
      const read = record(operation.output);
      if (typeof read.grantRevision !== "string" || typeof read.path !== "string" || read.grantId !== record(operation.input).grantId
        || read.error || toolStepState(operation.toolName, read) !== "done" || failedOperation(operation.toolName, read, undefined)
        || !observedContent(read)) continue;
      // Filename searches have no line or digest. Structured reads identify
      // the same resolved workspace entry without exposing raw text lines.
      reads.set(source(read.grantId, read.grantRevision, read.relativePath ?? read.path), 1);
      if (read.status !== "ok" || !Array.isArray(read.lines) || typeof read.hash !== "string") continue;
      for (const raw of read.lines) {
        const line = record(raw);
        if (typeof line.line !== "number" || typeof line.text !== "string" || !line.text.trim() || line.truncated) continue;
        const key = source(read.grantId, read.grantRevision, read.path, read.hash, line.line);
        reads.set(key, Math.min(reads.get(key) ?? Infinity, Number(line.startColumn ?? 1)));
      }
    }
    if (operation.toolName !== "searchProjectFiles" || operation.state !== "output-available") continue;
    const { grantId, cursor } = record(operation.input);
    const page = record(operation.output);
    if (typeof grantId !== "string" || !grantId || page.grantId !== grantId || typeof page.directory !== "string"
      || page.unavailable !== 0 || page.skipped !== 0 || !Array.isArray(page.matches) || page.success === false || page.ok === false) continue;
    const link = (token: string) => JSON.stringify([grantId, page.directory, page.grantRevision, page.exampleOnly, token]);
    const previous = typeof cursor === "string" && cursor ? link(cursor) : undefined;
    if (previous && continuations.has(previous)) {
      // Two stored results for a single-use cursor cannot prove which page followed.
      continuations.set(previous, "closed");
      continue;
    }
    if (page.status === "truncated") {
      if (typeof page.nextCursor !== "string" || !page.nextCursor) continue;
      const next = link(page.nextCursor);
      // A positive example can end an explicitly limited search. Its receipt
      // stays truncated and cannot close a different or exhaustive walk.
      if (continuations.get(next) !== "available" && !(page.exampleOnly === true && typeof page.grantRevision === "string"
        && (previous || record(operation.input).exampleOnly === true) && page.matches.some(raw => {
          const hit = record(raw);
          const start = reads.get(source(grantId, page.grantRevision, hit.path, hit.hash, hit.line));
          return start !== undefined && (hit.line === undefined || (typeof hit.column === "number" && hit.column >= start));
        }))) continue;
      continuations.set(next, "closed");
      completed.add(operation);
    } else if ((page.status !== "found" && page.status !== "not-found") || page.nextCursor !== null) continue;
    if (previous) continuations.set(previous, "available");
  }
  return completed;
}

// Search and fragment receipts omit the body. A valid search without
// matches is different from a search of a missing report.
function agentReportMissing(tool: string, value: Record<string, unknown>) {
  return (tool === "checkSubagents" || tool === "runSubagent") && value.status === "done"
    && (value.emptyReport === true || ("report" in value && (typeof value.report !== "string" || !value.report.trim())));
}

/** A successful repeat can resolve the same operation, never a different one.
 * Reported means a report exists. Its semantic correctness needs independent evidence. */
export function deliveryEvidence(operations: Operation[], unverified = false, received: readonly string[] = []): Completion {
  const unresolved = new Set<string>();
  const completedPages = supportedSearchPages(operations);
  const linkedPages = new Map<string, Set<number>>();
  const rejectedQueries = new Set<string>();
  const commands = new TerminalOutcomes();
  const artifacts = new TerminalArtifacts();
  const agents = new Set<string>();
  const finishedAgents = new Set<string>();
  // Include the launch in a resumed reply even if the corresponding check
  // was delivered out of order. Reading a prior report is a separate task.
  const launched = new Set(operations.filter(op => op.toolName === "runSubagent").map(op => record(op.output).id));
  let plan: UpdatePlanInput | undefined;
  for (const operation of operations) {
    const { toolName, input, state, output, errorText } = operation;
    const value = record(output);
    if (value.skipped === "user-instruction-changed") continue;
    const reading = toolName === "checkSubagents" || toolName === "analyzeReport";
    const previousHold = reading && state === "output-available" && typeof value.id === "string" && value.id.length > 0
      && value.id === record(input).id && !launched.has(value.id) && reportWithHeldActions(value);
    const held = (Array.isArray(value.notRun) && value.notRun.length)
      || (reading && typeof value.notRunCount === "number" && value.notRunCount > 0);
    if (state === "output-denied" || value.notRun === true || (held && !previousHold)) {
      return { delivery: "blocked", reason: "operation-denied" };
    }
    // A rejected offset does not invalidate earlier pages of the same
    // immutable report. Require a linked end page after the rejection.
    if (toolName === "checkSubagents" && record(input).search) {
      const { id, search, searchOffset } = record(input);
      const query = JSON.stringify([id, search]);
      const positions = linkedPages.get(query) ?? new Set([0]);
      linkedPages.set(query, positions);
      const rejected = state === "output-error" && rejectedSearchCursor(errorText);
      if (rejected) {
        rejectedQueries.add(query);
        // A prior turn can own the prefix. The reader revalidates a suggested
        // cursor against that exact search. It can start a retry chain, but
        // supplies neither a page nor evidence of the earlier contents.
        if (rejected.next && typeof searchOffset === "number" && Number.isSafeInteger(searchOffset)
          && searchOffset > 0 && searchOffset !== rejected.next) positions.add(rejected.next);
        continue;
      }
      if (state === "output-available") {
        const empty = value.id === id && value.status === "done" && (!value.error || previousHold) && value.searchOffset === 0
          && (value.search === undefined || value.search === search) && value.nextSearchOffset === undefined
          && !searchOffset && value.more === false && value.literalHits === 0 && Array.isArray(value.matches) && !value.matches.length;
        if (empty || completesReportRetry(positions, operation)) rejectedQueries.delete(query);
      }
    }
    if (isTerminalOutputTool(toolName)) {
      if (toolName === "runTerminalCommand") artifacts.launch(input, value);
      const outcome = commands.observe(toolName, input, value, state === "output-available");
      // A repeated check must not invalidate a later read. Failed and
      // stopped commands can leave files even if another attempt succeeds.
      if (outcome !== "completed" && outcome !== "failed") continue;
      if (record(value.fileChanges).complete === false) unverified = true;
      artifacts.terminal(input, value, outcome === "completed");
      continue;
    }
    if (state === "output-available" && ["editProjectFile", "editProjectFiles", "organizeProjectFile",
      "editExternalProjectFile", "organizeExternalProjectFile"].includes(toolName)) artifacts.edit(input, value);
    const key = operationKey(toolName, input);
    if (agentReportMissing(toolName, value)) unverified = true;
    const agent = toolName === "runSubagent" || reading;
    if (agent) {
      const id = typeof value.id === "string" ? value.id : key;
      // Concurrent checks can finish out of order. A stale running
      // observation must not replace a final result, including a failure.
      if (value.status === "running") {
        if (finishedAgents.has(id)) continue;
        agents.add(id);
      } else if (["done", "completed", "failed", "timed-out", "stopped", "interrupted"].includes(String(value.status))) {
        finishedAgents.add(id);
        agents.delete(id);
      }
    }
    // Identical filters can start independent walks. A fresh search cannot
    // discharge another walk's open cursor through its shared operation key.
    if (toolName === "searchProjectFiles" && state === "output-available" && value.status === "truncated" && !completedPages.has(operation)) {
      unverified = true;
      continue;
    }
    const receipt = completedPages.has(operation) ? undefined : reportedOutcome(toolName, value);
    if (state !== "output-available" || output === undefined || toolStepState(toolName, output) !== "done"
      || receipt === "partial" || receipt === "scheduled" || failedOperation(toolName, value, receipt)
      || (agent && ((value.error && !previousHold) || value.status === "interrupted"))) {
      // A second child with the same brief cannot repair a finished child's
      // failure. A failed launch without an ID can still be retried. Only the
      // scan policy can link report errors to a later verified correction.
      if ((toolName === "runSubagent" && typeof value.id === "string" && value.id)
        || (toolName === "analyzeReport" && state === "output-error")) unverified = true;
      else unresolved.add(key);
      continue;
    }
    unresolved.delete(key);
    if (toolName === "updatePlan") {
      const confirmed = confirmedPlan(input, value, plan?.deliverables);
      if (confirmed) plan = confirmed;
      else unresolved.add(key);
      continue;
    }
    if (toolName === "readProjectFile" && observedContent(value)) artifacts.read(input, value);
  }
  const unfinished = plan?.items.some(item => item.status !== "completed") || (plan?.deliverables && !artifacts.supports(plan.deliverables));
  if (unverified || commands.pending.size || commands.unresolved || unresolved.size || artifacts.pending || unfinished
    || rejectedQueries.size) {
    return { delivery: "unverified", reason: "awaiting-verification" };
  }
  for (const id of received) agents.delete(id);
  if (agents.size) return { delivery: "unverified", reason: "awaiting-subagents" };
  return { delivery: "reported" };
}

export function classifyAnswer(input: {
  stopped: boolean; errorCode?: string; refusal?: string | null; waiting: boolean; finishReason: unknown;
  text: string; operations: Operation[]; unverified?: boolean; blocked?: boolean; received?: readonly string[];
}): TurnResult {
  if (input.stopped) return { outcome: "stopped", completion: { delivery: "stopped", reason: "stopped-by-user" } };
  if (input.refusal) return { outcome: "failed", errorCode: input.refusal, completion: { delivery: "incomplete", reason: input.refusal } };
  if (!input.errorCode && input.waiting) return { outcome: "waiting_approval", completion: {
    delivery: "waiting_approval", reason: "awaiting-approval", ...(input.unverified ? { missingEvidence: true } : {}),
    ...(input.blocked ? { heldActions: true } : {}),
  } };
  const failure = input.errorCode ? (input.errorCode === "CONTEXT_LIMIT" ? "context-limit" : "provider-error") : reportFailure(input.finishReason, input.text);
  if (failure) return { outcome: "failed", errorCode: input.errorCode ?? "UPSTREAM_FAILED", completion: { delivery: "incomplete", reason: failure } };
  if (input.blocked) return { outcome: "succeeded", completion: { delivery: "blocked", reason: "operation-denied" } };
  return { outcome: "succeeded", completion: deliveryEvidence(input.operations, input.unverified, input.received) };
}
