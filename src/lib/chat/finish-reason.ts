import { completesReportRetry } from "./compaction-report-search";
import { failedOperation, operationInput, reportedOutcome } from "./tool-outcome";
import { isTerminalOutputTool } from "@/lib/terminal/model-output";
import { workspaceFileKey } from "@/lib/terminal/file-change-summary";

/** The model's finish describes generation. Delivery depends on the final
 * step's content and on evidence from the operations in this turn. */
export function completedChatFinish(reason: unknown): boolean {
  return reason === "stop" || reason === "tool-calls";
}

export type Completion = {
  delivery: "reported" | "unverified" | "blocked" | "incomplete" | "waiting_approval" | "stopped";
  reason?: string;
  offeredTools?: string[];
};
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

export type TurnResult = {
  outcome: "succeeded" | "failed" | "waiting_approval" | "stopped";
  errorCode?: string;
  completion?: Completion;
};
export type TurnExecution = { response: Response; result: Promise<TurnResult> };

export function reportFailure(reason: unknown, text: string) {
  if (reason === "length") return "output-limit";
  if (reason === "content-filter") return "content-filter";
  if (reason === "tool-calls") return "unfinished-tools";
  if (reason !== "stop") return "provider-error";
  return text.trim() ? undefined : "empty-report";
}

type Operation = { toolName: string; input?: unknown; state: string; output?: unknown; errorText?: string; shownReportMatches?: number };
function rejectedSearchCursor(errorText?: string) {
  if (!errorText) return false;
  try {
    const error = JSON.parse(errorText)?.error;
    return error?.code === "VALIDATION_ERROR" && error.details?.reason === "unknown-report-cursor";
  } catch { return false; }
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

/** Only an explicit exact-answer check constrains wording. A null answer
 * means that the calculation could not establish a result. */
export function reportAnswerExpectation(output: unknown) {
  const value = record(output);
  if (value.answer === null) return null;
  if (typeof record(value.verification).matches === "boolean" && typeof value.answer === "string") return value.answer;
}

/** A check can successfully observe a failed process. Only the call
 * that actually ran it inherits its failure in the step log. */
export function toolStepState(name: string, output: unknown) {
  const value = record(output);
  if (typeof value.skipped === "string" || value.skipped === true || value.status === "skipped" || value.notRun === true) return "skipped";
  if (reportedOutcome(name, value) === "failed") return "failed";
  if (["editProjectFiles", "organizeProjectFile", "organizeExternalProjectFile"].includes(name)) {
    if (value.status === "cancelled") return "cancelled";
    if (value.status === "partial") return "failed";
  }
  if (name === "runTerminalCommand" || name === "runSubagent") {
    if (value.status === "stopped") return "cancelled";
    if (value.status === "failed" || value.status === "timed-out"
      || (name === "runTerminalCommand" && typeof value.exitCode === "number" && value.exitCode !== 0)) return "failed";
  }
  return "done";
}

function operationKey(name: string, input: unknown) {
  return name + "/" + JSON.stringify(operationInput(name, input));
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

/** A successful repeat can resolve the same operation, never a different one.
 * Reported means a report exists. Its semantic correctness needs independent evidence. */
export function deliveryEvidence(operations: Operation[], unverified = false, received: readonly string[] = []): Completion {
  const unresolved = new Set<string>();
  const restarted = new Map<string, Set<number>>();
  const pending = new Set<string>();
  const finishedCommands = new Set<string>();
  const launches = new Map<string, string>();
  const roots = new Map<unknown, string>();
  const agents = new Set<string>();
  const finishedAgents = new Set<string>();
  const files = new Set<string>();
  let plan: boolean | undefined;
  let evidence = received.length > 0;
  for (const operation of operations) {
    const { toolName, input, state, output, errorText } = operation;
    const value = record(output);
    if (value.skipped === "user-instruction-changed") continue;
    if (state === "output-denied" || value.notRun === true || (Array.isArray(value.notRun) && value.notRun.length)
      || ((toolName === "checkSubagents" || toolName === "analyzeReport") && typeof value.notRunCount === "number" && value.notRunCount > 0)) {
      return { delivery: "blocked", reason: "operation-denied" };
    }
    let key = operationKey(toolName, input);
    // Recovery from a rejected offset necessarily changes the input. Only
    // a new, complete scan of that report and term closes this specific gap.
    if (toolName === "checkSubagents" && record(input).search) {
      const { id, search } = record(input);
      const query = JSON.stringify([id, search]);
      if (state === "output-error" && rejectedSearchCursor(errorText)) {
        restarted.set(query, new Set([0]));
        continue;
      }
      const retried = restarted.get(query);
      if (retried && state === "output-available") {
        const empty = value.id === id && value.status === "done" && !value.error && value.searchOffset === 0
          && !record(input).searchOffset && value.more === false && value.literalHits === 0 && Array.isArray(value.matches) && !value.matches.length;
        if (empty || completesReportRetry(retried, operation)) restarted.delete(query);
      }
    }
    const terminal = isTerminalOutputTool(toolName);
    const agent = toolName === "runSubagent" || toolName === "checkSubagents" || toolName === "analyzeReport";
    const id = typeof value.id === "string" ? value.id : key;
    const grant = value.grantId ?? record(input).grantId;
    const fileKey = (path: string) => JSON.stringify([grant, workspaceFileKey(roots.get(grant), path)]);
    if (toolName === "runTerminalCommand" && typeof value.id === "string") launches.set(id, key);
    if (terminal || agent) {
      // Concurrent checks can finish out of order. A stale running
      // observation must not replace a final result, including a failure.
      const active = agent ? agents : pending;
      const finished = agent ? finishedAgents : finishedCommands;
      // Exit can precede the final directory snapshot. Older receipts may
      // omit finishedAt entirely, but an explicit null means still settling.
      if (value.status === "running" || (terminal && value.finishedAt === null)) {
        if (finished.has(id)) continue;
        active.add(id);
        if (terminal && state === "output-available" && !value.error) {
          if (toolName !== "runTerminalCommand") unresolved.delete(key);
          continue;
        }
      } else if (["done", "completed", "failed", "timed-out", "stopped", "interrupted"].includes(String(value.status))) {
        // A successful query resolves its own error, even for a process
        // launched in an earlier turn. Track the exit separately so observing
        // it again cannot clear a failed command or reopen a verified one.
        if (terminal && state === "output-available" && typeof value.id === "string") {
          if (toolName !== "runTerminalCommand") {
            unresolved.delete(key);
            // Stopping a retry completes the stop request. Only a successful
            // execution can resolve the previous attempt's failure.
            if (value.status !== "stopped") key = launches.get(id) ?? `terminal/${id}`;
          }
          if (finished.has(id)) continue;
        }
        // Check and stop return the same snapshot as the command. Observing
        // it again does not invalidate a later read. Failed commands can also
        // leave files behind, even when the next attempt succeeds.
        if (terminal) {
          const root = value.workspaceRoot ?? value.cwd;
          if (typeof root === "string") roots.set(grant, root);
          const changes = record(value.fileChanges);
          if (changes.complete === false) unverified = true;
          if (Array.isArray(changes.files)) for (const file of changes.files) {
            const path = record(file).path;
            if (typeof path === "string") files.add(fileKey(path));
          }
        }
        finished.add(id);
        active.delete(id);
      }
    }
    const receipt = reportedOutcome(toolName, value);
    if (state !== "output-available" || toolStepState(toolName, output) !== "done"
      || receipt === "partial" || receipt === "scheduled" || failedOperation(toolName, value, receipt)
      || ((terminal || agent) && (value.error || value.status === "interrupted"))) {
      unresolved.add(key);
      continue;
    }
    unresolved.delete(key);
    if (toolName === "updatePlan") {
      plan = typeof value.total === "number" && value.completed === value.total;
      continue;
    }
    if (value.status === "running" || toolName === "findExtensionTools" || (toolName === "analyzeReport" && value.answer == null)
      || (toolName === "checkSubagents" && (!value.id || (Array.isArray(value.matches) && !value.matches.length)))) continue;
    if (toolName === "readProjectFile" && observedContent(value)) {
      const media = value.kind === "local-file-image" || value.kind === "local-file-document";
      const path = media && (!roots.has(grant) || typeof value.path !== "string") ? record(input).path : value.path;
      if (typeof path === "string") files.delete(fileKey(path));
    }
    evidence = true;
  }
  if (unverified || pending.size || unresolved.size || files.size || (plan !== undefined && (!plan || !evidence))
    || restarted.size) {
    return { delivery: "unverified", reason: "awaiting-verification" };
  }
  for (const id of received) agents.delete(id);
  if (agents.size) return { delivery: "unverified", reason: "awaiting-subagents" };
  return { delivery: "reported" };
}

export function classifyAnswer(input: {
  stopped: boolean; errorCode?: string; waiting: boolean; finishReason: unknown;
  text: string; operations: Operation[]; unverified?: boolean; received?: readonly string[];
}): TurnResult {
  if (input.stopped) return { outcome: "stopped", completion: { delivery: "stopped", reason: "stopped-by-user" } };
  if (!input.errorCode && input.waiting) return { outcome: "waiting_approval", completion: { delivery: "waiting_approval", reason: "awaiting-approval" } };
  const failure = input.errorCode ? (input.errorCode === "CONTEXT_LIMIT" ? "context-limit" : "provider-error") : reportFailure(input.finishReason, input.text);
  if (failure) return { outcome: "failed", errorCode: input.errorCode ?? "UPSTREAM_FAILED", completion: { delivery: "incomplete", reason: failure } };
  return { outcome: "succeeded", completion: deliveryEvidence(input.operations, input.unverified, input.received) };
}
