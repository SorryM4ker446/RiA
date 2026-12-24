import { failedOperation, reportedOutcome } from "./tool-outcome";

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

type Operation = { toolName: string; input?: unknown; state: string; output?: unknown };
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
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
  if (name === "runTerminalCommand") {
    // Each retry has its own process identity and approval verdict.
    const { binding, autoReview: _review, ...request } = record(input);
    const { sessionId: _session, ...target } = record(binding);
    input = { ...request, binding: target };
  }
  return name + "/" + JSON.stringify(input);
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
  const pending = new Set<string>();
  const finishedCommands = new Set<string>();
  const agents = new Set<string>();
  const finishedAgents = new Set<string>();
  const files = new Set<string>();
  let plan: boolean | undefined;
  let evidence = received.length > 0;
  for (const { toolName, input, state, output } of operations) {
    const value = record(output);
    if (value.skipped === "user-instruction-changed") continue;
    if (state === "output-denied" || value.notRun === true || (Array.isArray(value.notRun) && value.notRun.length)
      || (toolName === "checkSubagents" && typeof value.notRunCount === "number" && value.notRunCount > 0)) {
      return { delivery: "blocked", reason: "operation-denied" };
    }
    const key = operationKey(toolName, input);
    const terminal = toolName === "runTerminalCommand" || toolName === "checkTerminalCommand";
    const agent = toolName === "runSubagent" || toolName === "checkSubagents";
    const id = typeof value.id === "string" ? value.id : key;
    if (terminal || agent || toolName === "stopTerminalCommand") {
      // Concurrent checks can finish out of order. A stale running
      // observation must not replace a final result, including a failure.
      const active = agent ? agents : pending;
      const finished = agent ? finishedAgents : finishedCommands;
      if (value.status === "running") {
        if (finished.has(id)) continue;
        active.add(id);
      } else if (["done", "completed", "failed", "timed-out", "stopped", "interrupted"].includes(String(value.status))) {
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
    if (value.status === "running" || toolName === "findExtensionTools"
      || (toolName === "checkSubagents" && (!value.id || (Array.isArray(value.matches) && !value.matches.length)))) continue;
    const fileKey = (path: string) => JSON.stringify([value.grantId ?? record(input).grantId, path]);
    if (terminal) {
      const changes = record(value.fileChanges);
      if (changes.complete === false) unverified = true;
      if (Array.isArray(changes.files)) for (const file of changes.files) {
        const path = record(file).path;
        if (typeof path === "string") files.add(fileKey(path));
      }
    }
    if (toolName === "readProjectFile" && observedContent(value)) {
      const path = value.kind === "local-file-image" || value.kind === "local-file-document" ? record(input).path : value.path;
      if (typeof path === "string") files.delete(fileKey(path));
    }
    evidence = true;
  }
  if (unverified || pending.size || unresolved.size || files.size || (plan !== undefined && (!plan || !evidence))) {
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
