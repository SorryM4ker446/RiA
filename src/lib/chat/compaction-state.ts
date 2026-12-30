import type { ModelMessage } from "ai";
import { z } from "zod";
import { projectChangeItemsSchema } from "@/lib/project-files/changes";
import { workspacePathKey } from "@/lib/project-files/relative-name";
import { isTerminalOutputTool } from "@/lib/terminal/model-output";
import { terminalFileChangesSchema, terminalLogReferenceSchema, type BackgroundTerminalOutcome } from "@/lib/terminal/schema";
import { historyTextExcerpt, unexecutedReceipt } from "./tool-history";
import { failedOperation, reportedOutcome } from "./tool-outcome";
import { reportSearchProgress, reportSearchesSchema } from "./compaction-report-search";

const terminalObservationSchema = z.object({
  id: z.uuid(),
  status: z.enum(["running", "completed", "failed", "stopped", "timed-out"]),
  exitCode: z.number().int().nullable().optional(),
  cwd: z.string().max(4000).optional().catch(undefined),
  startedAt: z.iso.datetime().optional(),
  background: z.literal(true).optional(),
  log: terminalLogReferenceSchema.pick({ id: true, expiresAt: true }).optional().catch(undefined),
});
const terminalRecordSchema = terminalObservationSchema.extend({
  command: z.string().optional(),
  toolCallId: z.string().optional(),
  outputToolCallId: z.string().optional(),
});
type TerminalRecord = z.infer<typeof terminalRecordSchema>;

const restoredContextSchema = z.object({ version: z.literal(2), workspaceId: z.string().nullable(), text: z.string(),
  inputTokens: z.number().int().nonnegative().optional(),
  /** The path excluded when its full text was supplied as AGENTS.md. */
  projectInstructionsPath: z.string().optional() });
export type RestoredContextSnapshot = z.infer<typeof restoredContextSchema>;

const userStatement = z.object({
  messageId: z.string().min(1).max(256),
  appliedUserUpdate: z.number().int().positive().optional(),
  text: z.string().max(512),
});
type UserStatement = z.infer<typeof userStatement>;

/** Keep the first and latest requests plus recent in-turn revisions, in source order.
 * An update is looked up on the reply that stores it, by its applied-only ordinal. */
export function userHistoryAfter(previous: UserStatement[] = [], added: UserStatement[]) {
  const statements = [...previous, ...added];
  const requests = statements.filter(item => !item.appliedUserUpdate);
  const first = requests[0], latest = requests.at(-1);
  const updates = statements.filter(item => item.appliedUserUpdate).slice(-3);
  return statements.filter(item => item === first || item === latest || updates.includes(item))
    .map(item => ({ ...item, text: historyTextExcerpt(item.text, 512) }));
}

/**
 * What goes with a conversation's summary besides its text: the tool calls it stands in
 * for in messages the summary does not otherwise cover, what the model was working with,
 * and an exact record of what was done, which no model wrote and so none can lose.
 */
const summaryStateSchema = z.object({
  /** Only set for handoffs made exclusively from plain conversation turns.
   * A live fold may mix in private references and drops this provenance. */
  textOnly: z.literal(true).optional().catch(undefined),
  userHistory: z.array(userStatement).max(5).optional().catch(undefined),
  reportSearches: reportSearchesSchema.optional().catch(undefined),
  calls: z.array(z.string()).default([]),
  files: z.array(z.object({ grantId: z.string(), path: z.string(), hash: z.string().optional(), version: z.string().optional() })).default([]),
  skills: z.array(z.string()).default([]),
  log: z.array(z.union([z.string(), terminalRecordSchema])).default([]),
  /**
   * The file references and skills put back under this summary.
   * Reused while the file grant still matches. Snapshots from earlier restore
   * rules are rebuilt from the recorded files and skills.
   */
  restored: restoredContextSchema.optional().catch(undefined),
  /** The task checklist as the model last stated it, so a long task keeps its plan after a fold. */
  plan: z.array(z.object({ content: z.string(), status: z.string() })).optional(),
});
export type SummaryState = z.infer<typeof summaryStateSchema>;
export const EMPTY_SUMMARY_STATE: SummaryState = { calls: [], files: [], skills: [], log: [] };

/** Bounds on what is remembered; older entries are the first to go. */
const MAX_CALLS = 1000, MAX_FILES = 20, MAX_SKILLS = 20, MAX_LOG = 40, LOG_LINE_CHARACTERS = 240;

export function readSummaryState(stored: string | null | undefined): SummaryState {
  if (!stored) return EMPTY_SUMMARY_STATE;
  try { return summaryStateSchema.parse(JSON.parse(stored)); } catch { return EMPTY_SUMMARY_STATE; }
}

type ToolCall = { toolCallId?: string; toolName: string; input?: unknown; output?: unknown; state?: string; shownReportMatches?: number };

/** Only a completed file operation puts a file in view. Older summary
 * references without a call ID or state can still name a file to restore. */
export function workspaceFileObservation(call: ToolCall) {
  if (call.toolName !== "readProjectFile" && call.toolName !== "editProjectFile") return;
  if (call.state !== undefined && call.state !== "output-available") return;
  const input = call.input as { grantId?: unknown; path?: unknown } | undefined;
  const result = call.output as Record<string, unknown> | undefined;
  if (result === undefined) {
    if (call.toolCallId !== undefined || call.state !== undefined) return;
  } else if (!result || typeof result !== "object" || Array.isArray(result) || unexecutedReceipt(result)
    || failedOperation(call.toolName, result, reportedOutcome(call.toolName, result))
    || (input?.grantId !== undefined && result.grantId !== undefined && result.grantId !== input.grantId)
    || result.kind === "local-file-image" || result.kind === "local-file-document" || result.kind === "local-file-table") return;
  // A long edit may retain only an input excerpt. Its successful receipt
  // still identifies the workspace, the resolved file and the published version.
  const path = input?.path ?? result?.path;
  if (typeof path !== "string") return;
  const requested = workspacePathKey(path);
  return { grantId: input?.grantId ?? result?.grantId, requested, file: {
    path: typeof result?.path === "string" ? result.path : requested,
    ...(typeof result?.hash === "string" ? { hash: result.hash } : {}),
    ...(typeof result?.version === "string" ? { version: result.version } : {}),
  } };
}

/** The tool calls in model messages, in order, each with its result when it has one. */
export function toolCallsIn(messages: ModelMessage[], shownReportMatches?: (id: string) => number | undefined) {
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

/** Newest last, each entry once. */
const latestFirstSeen = <T>(items: T[], key: (item: T) => string, limit: number) => {
  const seen = new Map<string, T>();
  for (const item of items) { seen.delete(key(item)); seen.set(key(item), item); }
  return [...seen.values()].slice(-limit);
};

/** A batch can stop partway through. Only completed writes establish file versions.
 * Long calls may have only an input excerpt left, but the result identifies the grant. */
export function writtenBatchFiles(input: unknown, output: unknown,
  items = projectChangeItemsSchema.safeParse((output as { items?: unknown } | undefined)?.items).data): SummaryState["files"] {
  const request = input as { grantId?: unknown } | undefined;
  const result = output as { grantId?: unknown; fileChanges?: unknown } | undefined;
  const grantId = request?.grantId ?? result?.grantId;
  if (!items || typeof grantId !== "string" || (result?.grantId !== undefined && result.grantId !== grantId)) return [];
  const changes = terminalFileChangesSchema.safeParse(result?.fileChanges).data;
  const versions = new Map(changes?.files.map(file => [file.path, file.after]));
  return items.flatMap(item => {
    if (item.outcome !== "written") return [];
    const after = versions.get(item.path);
    return [{ grantId, path: item.path, ...(after?.hash ? { hash: after.hash } : {}), ...(after?.version ? { version: after.version } : {}) }];
  });
}

const loggedFileActions = new Set([
  "editProjectFile", "editExternalProjectFile",
  "editProjectFiles", "organizeProjectFile", "organizeExternalProjectFile",
]);

/** What a call did, for those whose effects outlast the conversation. */
function logLine({ toolCallId, toolName, input, output }: ToolCall, files: SummaryState["files"], observedPath?: string): string | null {
  const fields = (input ?? {}) as { path?: unknown; command?: unknown };
  const result = (output ?? {}) as { exitCode?: unknown; status?: unknown; created?: unknown; added?: unknown; removed?: unknown; path?: unknown };
  if (toolName === "runTerminalCommand" && typeof fields.command === "string") {
    const outcome = typeof result.exitCode === "number" ? `exit ${result.exitCode}` : typeof result.status === "string" ? result.status.slice(0, 80) : "no result recorded";
    const prefix = typeof result.exitCode === "number" || typeof result.status === "string" ? "ran: " : "requested: ";
    const suffix = ` -> ${outcome}${toolCallId && toolCallId.length <= 128 ? `; toolCallId=${toolCallId}` : ""}`;
    return prefix + fields.command.slice(0, LOG_LINE_CHARACTERS - prefix.length - suffix.length) + suffix;
  }
  if (toolName === "organizeExternalProjectFile" || toolName === "organizeProjectFile" || toolName === "editProjectFiles") {
    const batch = toolName === "editProjectFiles";
    const request = input as { operation?: unknown } | undefined;
    const operation = batch ? "batch edit" : request?.operation;
    if (typeof operation !== "string" || (!batch && typeof fields.path !== "string")) return null;
    const change = output as { items?: unknown; runId?: unknown } | undefined;
    const items = projectChangeItemsSchema.safeParse(change?.items).data;
    if (batch && items) files.push(...writtenBatchFiles(input, output, items));
    const results = items?.map(item => `${item.outcome} ${item.path}`).join(", ") ?? fields.path ?? "no result recorded";
    const status = typeof result.status === "string" ? result.status : "outcome unknown";
    const run = typeof change?.runId === "string" ? `; runId=${change.runId}` : "";
    return `${operation} (${status}${run}): ${results}`.slice(0, LOG_LINE_CHARACTERS);
  }
  if (toolName === "editProjectFile" || toolName === "editExternalProjectFile") {
    const path = fields.path ?? observedPath;
    if (typeof path !== "string") return null;
    if (typeof result.path !== "string" || (toolName === "editProjectFile" && !observedPath)) return `edit of ${path} did not complete`.slice(0, LOG_LINE_CHARACTERS);
    return `${result.created ? "created" : "edited"}: ${path} (+${String(result.added ?? 0)} -${String(result.removed ?? 0)})`.slice(0, LOG_LINE_CHARACTERS);
  }
  return null;
}

function terminalRecord(call: ToolCall): TerminalRecord | undefined {
  if (!isTerminalOutputTool(call.toolName)) return;
  const result = terminalObservationSchema.safeParse(call.output).data;
  if (!result) return;
  const input = call.input as { id?: unknown; command?: unknown; runInBackground?: unknown } | undefined;
  const streams = call.output as { stdout?: unknown; stderr?: unknown; newStdout?: unknown; newStderr?: unknown };
  const launch = call.toolName === "runTerminalCommand";
  if (!launch && input?.id !== result.id) return;
  const toolCallId = call.toolCallId && call.toolCallId.length <= 128 ? call.toolCallId : undefined;
  const hasOutput = [streams.stdout, streams.stderr, streams.newStdout, streams.newStderr].some(value => typeof value === "string" && value.length > 0);
  return {
    ...result,
    background: result.background ?? (input?.runInBackground === true || result.status === "running" ? true : undefined),
    command: launch && typeof input?.command === "string" ? input.command.slice(0, LOG_LINE_CHARACTERS) : undefined,
    toolCallId,
    outputToolCallId: hasOutput ? toolCallId : undefined,
  };
}

/** Adds what these calls worked with and did, and the calls now folded. What was put back goes, as it belonged to the summary before. */
export function foldIntoState(state: SummaryState, change: { calls?: string[]; toolCalls?: ToolCall[]; retiredCalls?: ReadonlySet<string> }): SummaryState {
  const files: SummaryState["files"] = [], skills: string[] = [];
  const log = new Map<string | symbol, SummaryState["log"][number]>(state.log.map(entry => [typeof entry === "string" ? Symbol() : entry.id, entry]));
  let planCall: ToolCall | undefined;
  for (const call of change.toolCalls ?? []) {
    const receipt = unexecutedReceipt(call.output);
    if (receipt) {
      // An unexecuted request supplies neither a file version nor a new plan.
      // Keep a reference for inspection without copying its proposed payload.
      if (isTerminalOutputTool(call.toolName) || loggedFileActions.has(call.toolName)) {
        const reason = receipt.reason ?? receipt.skipped;
        const id = call.toolCallId && /^[\w.:-]{1,128}$/.test(call.toolCallId) ? `; toolCallId=${call.toolCallId}` : "";
        log.set(Symbol(), `${call.toolName} not run${typeof reason === "string" ? ` (${reason})` : ""}${id}`);
      }
      continue;
    }
    if (call.toolName === "updatePlan") planCall = call;
    const fields = (call.input ?? {}) as { packageId?: unknown };
    const observation = workspaceFileObservation(call);
    if (observation && typeof observation.grantId === "string") {
      files.push({ grantId: observation.grantId, ...observation.file });
    }
    if (call.toolName === "readPluginSkill" && typeof fields.packageId === "string") skills.push(fields.packageId);
    const terminal = terminalRecord(call);
    if (terminal) {
      const previous = log.get(terminal.id);
      if (previous && typeof previous !== "string") {
        // A launch may be folded again after a check or stop has already recorded the end.
        const earlierObservation = previous.status !== "running" && terminal.status === "running";
        if (earlierObservation) {
          terminal.status = previous.status;
          terminal.exitCode = previous.exitCode;
          terminal.log = previous.log ?? terminal.log;
        }
        terminal.startedAt ??= previous.startedAt;
        terminal.background ??= previous.background;
        terminal.log ??= previous.log;
        terminal.cwd ??= previous.cwd;
        if (call.toolName !== "runTerminalCommand") terminal.toolCallId = previous.toolCallId ?? terminal.toolCallId;
        if (earlierObservation || call.toolName === "runTerminalCommand") terminal.outputToolCallId = previous.outputToolCallId ?? terminal.outputToolCallId;
        terminal.outputToolCallId ??= previous.outputToolCallId;
        terminal.command ??= previous.command;
      }
      log.delete(terminal.id);
      log.set(terminal.id, terminal);
    } else {
      const line = logLine(call, files, observation?.file.path);
      if (line) log.set(Symbol(), line);
    }
  }
  const planItems = (planCall?.input as { items?: unknown } | undefined)?.items;
  const plan = Array.isArray(planItems)
    ? planItems.flatMap(item => typeof item?.content === "string" && typeof item?.status === "string" ? [{ content: item.content.slice(0, 200), status: item.status }] : []).slice(0, 20)
    : state.plan;
  const { searches: reportSearches } = reportSearchProgress(state.reportSearches, change.toolCalls);
  return {
    ...(state.userHistory ? { userHistory: state.userHistory } : {}),
    ...(reportSearches.length ? { reportSearches } : {}),
    ...(plan?.length ? { plan } : {}),
    calls: [...new Set([...state.calls, ...(change.calls ?? [])])].filter(id => !change.retiredCalls?.has(id)).slice(-MAX_CALLS),
    files: latestFirstSeen([...state.files, ...files], file => `${file.grantId}\n${file.path}`, MAX_FILES),
    skills: latestFirstSeen([...state.skills, ...skills], skill => skill, MAX_SKILLS),
    log: [...log.values()].slice(-MAX_LOG),
  };
}

function terminalLine(entry: TerminalRecord, outcome: BackgroundTerminalOutcome | undefined, processStartedAt: number) {
  const status = outcome?.status ?? entry.status;
  const exitCode = outcome ? outcome.exitCode : entry.exitCode;
  const command = entry.command ?? outcome?.command;
  const cwd = outcome?.cwd ?? entry.cwd;
  const log = outcome?.log ?? entry.log;
  const interrupted = status === "running" && entry.startedAt && Date.parse(entry.startedAt) < processStartedAt;
  const state = interrupted ? "outcome unknown after service restart (last observed running)"
    : status === "running" ? "last observed running" : status;
  const logText = log && (Date.parse(log.expiresAt) <= Date.now() ? `saved log ${log.id} expired`
    : `saved log ${log.id} (readTerminalLog; availability and completeness are checked when read)`);
  const toolCallId = entry.outputToolCallId ?? entry.toolCallId;
  const initialRef = entry.toolCallId && entry.toolCallId !== toolCallId ? `initialToolCallId=${entry.toolCallId}` : "";
  return [`Terminal command ${entry.id}: ${state}`, typeof exitCode === "number" ? `exit code ${exitCode}` : "",
    command ? `command ${JSON.stringify(command)}` : "", cwd ? `cwd ${JSON.stringify(cwd)}` : "", toolCallId ? `toolCallId=${toolCallId}` : "", initialRef, logText].filter(Boolean).join("; ");
}

/** The exact record that travels under a summary. */
export function recordedFacts(state: Pick<SummaryState, "log"> & Partial<Pick<SummaryState, "plan">>,
  outcomes?: ReadonlyMap<string, BackgroundTerminalOutcome>, processStartedAt = 0): string {
  const mark = { completed: "x", in_progress: ">", pending: " " } as Record<string, string>;
  return [
    state.log.length ? `Recorded by the application as it happened, not written by a model:\n${state.log.map(entry =>
      `- ${typeof entry === "string" ? entry : terminalLine(entry, outcomes?.get(entry.id), processStartedAt)}`).join("\n")}` : "",
    state.plan?.length ? `Your task checklist as you last stated it (updatePlan):\n${state.plan.map(item => `- [${mark[item.status] ?? " "}] ${item.content}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}
