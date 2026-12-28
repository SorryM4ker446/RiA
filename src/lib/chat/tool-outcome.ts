import type { UIMessage } from "ai";

const failures = new Set(["failed", "conflict", "partial", "incomplete", "cancelled", "stopped", "timed-out", "error", "unavailable"]);
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Identity for receipts, retries and progress checks. Never change the
 * submitted arguments or infer equivalence from a shared answer. */
export function operationInput(tool: string, input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  if (tool === "checkSubagents" || tool === "analyzeReport") {
    const query = record(input);
    const keys = Object.keys(query).sort();
    return Object.fromEntries(keys.flatMap<[string, unknown]>(key => {
      const value = query[key];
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
  const { binding, autoReview: _review, ...request } = record(input);
  const { sessionId: _session, ...target } = record(binding);
  return { ...request, binding: target };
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
