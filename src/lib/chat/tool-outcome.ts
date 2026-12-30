import type { ModelMessage, UIMessage } from "ai";
import { workspacePathKey } from "@/lib/project-files/relative-name";

export type ToolCall = { toolCallId?: string; toolName: string; input?: unknown; output?: unknown; state?: string; shownReportMatches?: number };

/** The tool calls in model messages, in order, each with its result when it has one. */
export function toolCallsIn(messages: readonly ModelMessage[], shownReportMatches?: (id: string) => number | undefined) {
  const calls: (ToolCall & { batch: number })[] = [];
  const pending = new Map<string, ToolCall>();
  for (const [batch, message] of messages.entries()) if (typeof message.content !== "string") for (const part of message.content) {
    if (part.type === "tool-call") {
      const call = { batch, toolCallId: part.toolCallId, toolName: part.toolName, input: part.input };
      calls.push(call);
      pending.set(part.toolCallId, call);
    }
    if (part.type !== "tool-result") continue;
    const call = pending.get(part.toolCallId);
    if (!call || call.toolName !== part.toolName) continue;
    pending.delete(part.toolCallId);
    if (part.toolName === "checkSubagents" && shownReportMatches) call.shownReportMatches = shownReportMatches(part.toolCallId);
    if (part.output.type === "json" || part.output.type === "text" || part.output.type === "error-text") call.output = part.output.value;
    // Projected image receipts become content parts even when the pixels
    // cannot be sent. Retain their kind without carrying any image bytes.
    if (part.toolName === "readProjectFile" && part.output.type === "content") call.output = { kind: "local-file-image" };
  }
  return calls;
}

const failures = new Set(["failed", "conflict", "partial", "incomplete", "cancelled", "stopped", "timed-out", "error", "unavailable"]);
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function workspaceTarget(value: unknown) {
  const item = record(value);
  if (typeof item.path !== "string") return value;
  return { ...item, path: workspacePathKey(item.path),
    ...(typeof item.destination === "string" ? { destination: workspacePathKey(item.destination) } : {}) };
}

/** Identity for receipts, retries and progress checks. Never change the
 * submitted arguments or infer equivalence from a shared answer. */
export function operationInput(tool: string, input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  if (tool === "readProjectFile" || tool === "editProjectFile" || tool === "readProjectDiff" || tool === "navigateProjectCode") {
    // The optional check runs after publication and does not change the write.
    if (tool === "editProjectFile" && "deferDiagnostics" in input && typeof input.deferDiagnostics === "boolean") {
      const { deferDiagnostics: _deferred, ...edit } = input;
      return workspaceTarget(edit);
    }
    return workspaceTarget(input);
  }
  if ((tool === "listProjectDirectory" || tool === "searchProjectFiles") && "directory" in input && typeof input.directory === "string") {
    return { ...input, directory: workspacePathKey(input.directory) };
  }
  if (tool === "editProjectFiles" && "changes" in input && Array.isArray(input.changes)) {
    return { ...input, changes: input.changes.map(workspaceTarget) };
  }
  if (tool === "organizeProjectFile") {
    const changes = "additional" in input && Array.isArray(input.additional)
      ? { ...input, additional: input.additional.map(workspaceTarget) } : input;
    return workspaceTarget(changes);
  }
  if (tool === "checkSubagents" || tool === "analyzeReport") {
    const query = record(input);
    const keys = Object.keys(query).sort();
    return Object.fromEntries(keys.flatMap<[string, unknown]>(key => {
      const value = query[key];
      // The repair declaration links attempts without changing a scan.
      if (tool === "analyzeReport" && key === "retryExtract" && typeof value === "boolean" && query.extract) return [];
      if (tool === "analyzeReport" && key === "exactReply" && typeof value === "boolean") return [];
      if (tool === "checkSubagents" && value === 0 && query.id
        && (key === "offset" && query.search === undefined || key === "searchOffset" && query.search)) return [];
      // Each list is a conjunction (or a set of exclusions). Its position
      // in the query matters but ordering terms within the list does not.
      if (tool === "analyzeReport" && ["where", "exclude", "previous", "next"].includes(key)
        && Array.isArray(value) && value.length <= 8 && value.every(term => typeof term === "string")) {
        return [[key, [...new Set(value)].sort()]];
      }
      if (tool === "analyzeReport" && key === "splitOn" && typeof value === "string" && value.length <= 32) {
        // Each code point splits independently. Preserve whitespace and case.
        return [[key, [...new Set(value)].sort().join("")]];
      }
      return [[key, value]];
    }));
  }
  if (tool !== "runTerminalCommand") return input;
  // Retries have their own session and approval verdict.
  const { binding, autoReview: _review, alternativeTo: _alternative, deliverables: _deliverables, ...request } = record(input);
  const { sessionId: _session, ...target } = record(binding);
  // Both flags default to false. Interactive commands always run in the background.
  if (request.interactive === false) delete request.interactive;
  if (request.runInBackground === false || (request.interactive === true && request.runInBackground === true)) delete request.runInBackground;
  // Omitted cwd means the workspace root. Keep the command and the
  // authorized directory identity intact, including on approval resume.
  if (typeof request.cwd === "string") {
    const cwd = workspacePathKey(request.cwd);
    if (cwd === ".") delete request.cwd;
    else request.cwd = cwd;
  }
  // Stored and streamed arguments may order the same fields differently.
  const ordered = (value: Record<string, unknown>) => Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  return { ...ordered(request), binding: ordered(target) };
}

export function operationKey(name: string, input: unknown) {
  return name + "/" + JSON.stringify(operationInput(name, input));
}

export function skippedToolCall(part: { state: string; approval?: { approved?: boolean }; output?: unknown }) {
  const output = record(part.output);
  return part.state === "output-denied" || part.approval?.approved === false || output.status === "skipped"
    || typeof output.skipped === "string" || output.skipped === true;
}

/** An approval or a synthetic skip receipt does not show that the tool ran. */
export function completedToolName(part: UIMessage["parts"][number]) {
  if (!("toolCallId" in part) || part.state !== "output-available" || part.preliminary || skippedToolCall(part)) return;
  return part.type === "dynamic-tool" ? part.toolName : part.type.slice(5);
}

// These receipts describe the outcome of the operation, not just the SDK's
// receipt of an output. Interpret completeness where the tool defines it.
// A cursor on an ordinary paged read, or arbitrary fields inside an extension's
// result, do not establish that the requested operation was incomplete.
export function reportedOutcome(tool: string, output: Record<string, unknown>): "failed" | "partial" | "scheduled" | undefined {
  const { status } = output;
  switch (tool) {
    case "readProjectDiff":
      if (status === "git-unavailable" || status === "not-a-repository" || status === "outside-workspace"
        || status === "git-read-incomplete" || status === "run-unavailable") return "failed";
      if (status === "ok" && output.complete === false) return "partial";
      break;
    case "listProjectDirectory":
    case "searchProjectFiles":
    case "findExternalProjectFiles":
      if (status === "truncated" || status === "incomplete") return "partial";
      if (status === "unavailable") return "failed";
      break;
    case "navigateProjectCode":
      if (output.partial === true || output.truncated === true) return "partial";
      break;
    case "readProjectFile":
    case "readExternalProjectFile":
      if (status === "out-of-range") return "failed";
      if ((output.kind === "local-file-table" && output.complete === false)
        || (Array.isArray(output.lines) && output.lines.some(line => record(line).truncated === true))) return "partial";
      break;
    case "readTerminalLog":
      if (output.complete === false) return "partial";
      break;
    case "readWorkspaceActivity":
      if (record(output.facts).complete === false) return "partial";
      break;
    case "extractMemory":
      if (status === "scheduled") return "scheduled";
      break;
  }
  // The extension transport wraps its response and explicitly marks bounded
  // output. Its nested result can contain domain-specific statuses and flags.
  if (typeof output.extension === "string" && typeof output.tool === "string" && Object.hasOwn(output, "result")
    && output.truncated === true) return "partial";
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

/** A stopped command is a valid receipt when the user asked to stop it. */
export function failedOperation(tool: string, output: Record<string, unknown>, reported: ReturnType<typeof reportedOutcome>) {
  const stopped = (tool === "stopTerminalCommand" || tool === "checkTerminalCommand") && output.status === "stopped";
  return output.success === false || output.ok === false || reported === "failed"
    || (!reported && !stopped && typeof output.status === "string" && failures.has(output.status));
}
