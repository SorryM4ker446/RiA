import { failedOperation, reportedOutcome, skippedToolCall } from "@/lib/chat/tool-outcome";
import { TerminalOutcomes } from "@/lib/chat/terminal-outcomes";
import { terminalBindingSchema } from "@/lib/terminal/schema";
import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { formatList, t, tf, type Locale } from "@/lib/locale";

export type ToolActivityLine = { id: string; text: string; active: boolean; batchDone?: boolean; tone?: "warning" | "error" };
type Activity = { lines: ToolActivityLine[]; answered: boolean; warning: string | null; fallback: string | null };
type Call = Extract<UIMessage["parts"][number], { toolCallId: string }>;

const maxLines = 5;
const separate = new Set(["runSubagent", "checkSubagents", "askUser", "updatePlan"]);
const hasCard = (tool: string, imagePreview = false) => separate.has(tool) || (tool === "generateImage" && imagePreview);

const batch = new Set(["editProjectFiles", "organizeProjectFile", "organizeExternalProjectFile"]);
const fileTools = new Set(["readProjectFile", "readExternalProjectFile", "editProjectFile", "editExternalProjectFile",
  "readProjectDiff", "navigateProjectCode", ...batch]);
const terminal = new Set(["runTerminalCommand", "checkTerminalCommand", "stopTerminalCommand"]);
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function filename(value: unknown) {
  if (typeof value !== "string") return "";
  const leaf = value.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  if (!/^[\p{L}\p{M}\p{N}_.() -]+$/u.test(leaf) || !/[^. ]/.test(leaf)) return "";
  return leaf.length <= 42 ? leaf : "…" + Array.from(leaf).slice(-41).join("");
}

function targets(first: string, last: string, directory: boolean) {
  const suffix = directory ? "/" : "";
  if (!first || !last || first === last) return (first || last) ? (first || last) + suffix : "";
  return first + suffix + " … " + last + suffix;
}

function targetName(tool: string, input: Record<string, unknown>, output: Record<string, unknown>, mkdir: boolean) {
  if (tool === "listProjectDirectory" || tool === "searchProjectFiles") return targets(filename(input.directory), "", true);
  if (tool === "readDocument" || tool === "convertDocument") return filename(output.filename);
  if (!fileTools.has(tool)) return "";
  const entries = tool === "editProjectFiles" && Array.isArray(input.changes) ? input.changes
    : tool === "organizeProjectFile" && Array.isArray(input.additional) ? [input, ...input.additional] : [input];
  return targets(filename(record(entries[0]).path), filename(record(entries.at(-1)).path), mkdir);
}

// The caller supplies one reply. A replay can repeat an earlier phase of a
// call, but must never turn a finished operation back into a live one.
function phase(part: Call) {
  switch (part.state) {
    case "input-streaming": return 0;
    case "input-available": return 1;
    case "approval-requested": return 2;
    case "approval-responded": return 3;
    case "output-available": return part.preliminary ? 4 : 5;
    default: return 5;
  }
}

// The process can exit before its final file snapshot is available.
function terminalPhase(output: Record<string, unknown>) {
  return output.status === "running" ? 0 : output.finishedAt === null ? 1 : 2;
}

// A failed command or check may have no output. Keep a bound session
// distinct when the provider reuses a call ID, but ignore partial input.
function runIdentity(part: Call, tool: string) {
  const output = record(part.output);
  if (!terminal.has(tool)) return output.runId;
  if (typeof output.id === "string" && output.id) return JSON.stringify([tool, output.id]);
  if (part.state === "input-streaming") return output.runId;
  const input = record(part.input);
  const candidate = tool === "runTerminalCommand" ? record(input.binding).sessionId : input.id;
  const id = typeof candidate === "string" && terminalBindingSchema.shape.sessionId.safeParse(candidate).data;
  return id ? JSON.stringify([tool, id]) : output.runId;
}

function callsOf(parts: UIMessage["parts"], imagePreview?: boolean) {
  const calls = new Map<string, Call>();
  const firstRun = new Map<string, string>();
  let answered = false, restart: string | undefined;
  for (const part of parts) {
    if (part.type === "text" && part.text.trim()) answered = true;
    if (!isToolUIPart(part)) continue;
    const tool = getToolName(part);
    const run = runIdentity(part, tool);
    const key = part.toolCallId;
    // Preserve the original slot when a live call first learns its run ID.
    if (typeof run === "string" && !firstRun.has(key)) firstRun.set(key, run);
    const id = typeof run === "string" && run !== firstRun.get(key) ? JSON.stringify([run, key]) : key;
    const existing = calls.get(id);
    if (existing && phase(existing) >= phase(part)) {
      if (!terminal.has(tool) || part.state !== "output-available" || part.preliminary
        || terminalPhase(record(existing.output)) >= terminalPhase(record(part.output))) continue;
    }
    if (answered && !existing && !hasCard(tool, imagePreview)) {
      restart = id;
      answered = false;
    }
    calls.set(id, part);
  }
  return { calls, answered, restart };
}

/** Settled calls only. A receipt describes the outcome (including a
 * refusal or a skipped call), never the contents of the command or result. */
export function stageReceipts(parts: UIMessage["parts"], toolName: (id: string) => string | null,
  options: { imagePreview?: boolean; locale?: Locale }) {
  const receipts: ToolActivityLine[] = [];
  for (const [id, call] of callsOf(parts).calls) {
    if (phase(call) < 5 && call.approval?.approved !== false) continue;
    const line = toolActivity([call], toolName, options).lines[0];
    if (line && !line.active) receipts.push({ ...line, id });
  }
  return receipts;
}

/** A bounded projection of existing receipts. No inputs, logs or errors are
 * copied into the answer. Counts refer to operations, never distinct files. */
export function toolActivity(parts: UIMessage["parts"], toolName: (id: string) => string | null,
  { imagePreview, locale }: { imagePreview?: boolean; locale?: Locale } = {}): Activity {
  const { calls, answered, restart } = callsOf(parts, imagePreview);
  const lines: ToolActivityLine[] = [];
  let current: ToolActivityLine | undefined, busy = 0, waiting = false;
  let written = 0, directories = 0, check = 0, notRun = 0, unknown = false;
  let group: { tool: string; mkdir: boolean; count: number; first: string } | undefined;
  let continuing = false;
  const issues = new Set<string>();
  const commands = new TerminalOutcomes();
  const changes = (count: number, mkdir: boolean) => tf(mkdir ? "activity.directories" : "activity.changes", { count }, locale);
  for (const [id, part] of calls) {
    // A later step starts a fresh display, but warnings cover the whole reply.
    if (id === restart) {
      lines.length = 0;
      current = group = undefined;
      continuing = false;
      busy = 0;
    }
    const tool = getToolName(part);
    if (part.state === "approval-requested") waiting = true;
    if (hasCard(tool, imagePreview)) continue;
    if (part.state === "approval-requested") continue;
    const input = record(part.input);
    const output = record(part.output);
    const preparing = part.state === "input-streaming";
    const creating = tool === "organizeProjectFile" && input.operation === "mkdir"
      && (!Array.isArray(input.additional) || input.additional.every(op => record(op).operation === "mkdir"));
    const name = toolName(tool) || t("activity.tool", locale);
    const file = preparing ? "" : targetName(tool, input, output, creating);
    const label = file ? name + " · " + file : name;
    const status = output.status;
    const skipped = skippedToolCall(part);
    if (!skipped && phase(part) < 5) {
      const key = preparing ? "activity.preparing" : creating ? "activity.creating" : "activity.running";
      const action = !preparing && creating ? file : label;
      current ??= { id, text: tf(key, { name: action }, locale).trim(), active: true };
      continuing = group?.tool === tool && (preparing || group.mkdir === creating);
      busy++;
      continue;
    }

    const background = status === "running";
    let settling = false, observedExit: number | undefined;
    const terminalStopped = (tool === "stopTerminalCommand" || tool === "checkTerminalCommand") && status === "stopped";
    const receipt = reportedOutcome(tool, output);
    const reported = receipt ? `activity.${receipt}` as const : undefined;
    let failed = part.state === "output-error" || failedOperation(tool, output, receipt);
    let count = 0, mkdir = false, first = "", last = "";
    if (batch.has(tool) && !skipped) {
      const items = Array.isArray(output.items) ? output.items : [];
      const operations = [input, ...(Array.isArray(input.additional) ? input.additional.map(record) : [])];
      mkdir = tool === "organizeProjectFile" && items.length > 0 && (items.every(item => record(item).action === "mkdir")
        || (items.every(item => record(item).action === undefined) && operations.length === items.length && operations.every(op => op.operation === "mkdir")));
      first = filename(record(items[0]).path);
      last = filename(record(items.at(-1)).path);
      let incomplete = false;
      for (const item of items) {
        const outcome = record(item).outcome;
        if (outcome === "written") count++;
        else {
          incomplete = true;
          if (outcome === "needs-check") check++;
          else if (outcome === "not-run") notRun++;
          else unknown = true;
        }
      }
      if (!items.length || (!incomplete && (status !== "done" || failed))) unknown = true;
      failed ||= incomplete || status !== "done" || !items.length;
      written += count;
      if (mkdir) directories += count;
    } else if (terminal.has(tool) && !skipped) {
      const outcome = commands.observe(tool, part.input, output, part.state === "output-available");
      if (outcome === "stale") continue;
      settling = outcome === "pending" && !background;
      failed = outcome === "error" || (tool === "runTerminalCommand" && (outcome === "failed" || (outcome === "repeated" && failed)));
      if (tool !== "runTerminalCommand" && !failed && !terminalStopped && !background && typeof output.exitCode === "number") {
        observedExit = output.exitCode;
      }
    } else if (failed && fileTools.has(tool) && tool.startsWith("edit")) {
      issues.add(tf("activity.failed", { name: label }, locale));
    }
    const key = skipped ? "activity.skipped" : failed ? "activity.failed" : background ? "activity.background"
      : settling ? "activity.commandSettling" : terminalStopped ? "activity.stopped" : reported ?? "activity.done";
    continuing = false;
    if (count && key === "activity.done") {
      const prior = group?.tool === tool && group.mkdir === mkdir ? lines.pop() : undefined;
      if (!group || !prior) group = { tool, mkdir, count: 0, first };
      group.count += count;
      const target = targets(group.first, last, mkdir) || file;
      const text = changes(group.count, mkdir) + (target ? " · " + target : "");
      lines.push({ id: prior?.id ?? id, text, active: false, batchDone: true });
    } else {
      group = undefined;
      const tone = key === "activity.failed" ? "error" : key === "activity.partial" ? "warning" : undefined;
      const text = observedExit === undefined ? tf(key, { name: label }, locale)
        : tf(settling ? "activity.commandExitSettling" : "activity.commandExit", { name: label, code: observedExit }, locale);
      lines.push({ id, text, active: false, tone });
    }
    if (lines.length > maxLines) lines.shift();
  }
  if (current && !waiting) {
    if (busy > 1) current.text = tf("activity.parallel", { count: busy }, locale);
    // Keep one slot throughout consecutive batches, including the input phase.
    else if (continuing) current.id = lines.pop()!.id;
    lines.push(current);
  }
  if (check) issues.add(tf("activity.check", { count: check }, locale));
  if (notRun) issues.add(tf("activity.notRun", { count: notRun }, locale));
  if (unknown) issues.add(t("activity.unknown", locale));
  if (commands.pending.size) issues.add(t("activity.backgroundPending", locale));
  for (const { tool } of commands.failures.values()) issues.add(tf("activity.failed", { name: toolName(tool) || t("activity.tool", locale) }, locale));
  const notices = [...issues];
  if (notices.length > 3) notices.splice(2, notices.length, tf("activity.more", { count: notices.length - 2 }, locale));
  const warning = formatList(notices, locale) || null;
  const fallback = warning || waiting || !calls.size ? null
    : written && !busy ? changes(written, directories === written) : t("activity.noAnswer", locale);
  return { lines: lines.slice(-maxLines), answered, warning, fallback };
}
