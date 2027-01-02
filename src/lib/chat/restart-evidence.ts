import type { ModelMessage, UIMessage } from "ai";
import { db } from "@/db";
import { UNKNOWN_STEP_OUTCOME } from "@/lib/agent/run-budget";
import { currentProcessStart, reconcileInterruptedRuns, RESTART_INTERRUPTION } from "@/lib/agent/run-history";
import { resolveRunMessage } from "@/lib/agent/run-messages";
import { decodePersistedAssistantToolMessage, decodePersistedUserMessage } from "@/lib/ai/ui-message";
import { conversationWorkspace, requireConversationWorkspace } from "@/lib/local-files/workspace";
import { readProjectFile } from "@/lib/project-files/service";
import { workspacePathKey } from "@/lib/project-files/relative-name";
import { estimateTextTokens } from "@/lib/models/input-size";
import { projectChangeItemsSchema } from "@/lib/project-files/changes";
import { backgroundLaunchId, backgroundTerminalResultSchema } from "@/lib/terminal/background-records";
import { terminalGrant } from "@/lib/terminal/grant";
import { isTerminalOutputTool, stripLegacyTerminalFields } from "@/lib/terminal/model-output";
import { terminalLogReferenceSchema } from "@/lib/terminal/schema";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { createTaskInputSchema } from "@/tools/definitions/inputs";
import { EXTERNAL_FILE_TOOLS, TERMINAL_COMPANION_TOOLS, TERMINAL_FOLDER_TOOLS, WORKSPACE_FILE_TOOLS } from "@/tools/terminal-companions";
import { REQUEST_CONTEXT_HEADER } from "./context-report";
import { historyTextExcerpt, previousToolOutput } from "./tool-history";

type Reference = { kind: "step" | "command" | "launch"; id: string };
type RunIndex = {
  chatId: string; runId: string; workspaceId?: string; grantRevision?: string;
  records: Reference[]; unknown: number;
};
/** Server-only index for the selected execution. No arguments, results or
 * past approvals are held by the tool set between page reads. */
export type RestartHistory = RunIndex & {
  goal?: string; canReadFiles?: boolean; pageTokens: number;
  /** Additional unconfirmed operations from this reply. These cannot be paged. */
  approvalRuns?: RunIndex[];
  /** null reserves the selection while it loads. Only a ready page can be taken. */
  page?: string | null;
};
export type RestartEvidence = { text: string; workspaceId?: string; grantRevision?: string; sourceRunId?: string; history?: RestartHistory };

const STEPS = 8;
const BATCH = 64;
const STEP_FIELDS = { id: true, position: true, toolName: true, toolCallId: true, parentToolCallId: true, state: true, errorCode: true, input: true, output: true, startedAt: true } as const;
type Step = import("@prisma/client").Prisma.AgentStepGetPayload<{ select: typeof STEP_FIELDS }>;
const workspaceTool = (name: string) => TERMINAL_FOLDER_TOOLS.has(name) || TERMINAL_COMPANION_TOOLS.has(name);
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function excerpt(value: unknown, limit: number) {
  const fields = record(value);
  if (!fields) return "";
  const data = Object.entries(fields).filter(([key, item]) => !["binding", "approval", "autoReview", "fileProof", "content"].includes(key)
    && (item === null || ["string", "number", "boolean"].includes(typeof item)));
  return data.length ? historyTextExcerpt(JSON.stringify(Object.fromEntries(data)), limit) : "";
}

function outcome(step: { state: string; errorCode: string | null }) {
  if (step.errorCode === UNKNOWN_STEP_OUTCOME) return "interrupted; outcome unknown";
  if (step.state !== "cancelled") return step.state;
  if (step.errorCode === "INTERRUPTED") return "interrupted before execution";
  // Existing restart records did not preserve the difference between running and waiting for approval.
  if (!step.errorCode) return "interrupted; outcome unknown";
  return "cancelled; outcome unconfirmed";
}

function previousExchangeResults(messages: ModelMessage[]) {
  const results = new Set<string>();
  let pastCurrentRequest = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user") {
      if (pastCurrentRequest) break;
      pastCurrentRequest = true;
    }
    if (pastCurrentRequest && message.role === "tool") {
      for (const part of message.content) if (part.type === "tool-result") results.add(part.toolCallId);
    }
  }
  return results;
}

function visibleRunResults(reply: { id: string; clientMessageId: string | null } | null, messages: UIMessage[]) {
  const visible = reply && messages.find(message => message.role === "assistant" && (message.id === reply.id || message.id === reply.clientMessageId));
  return new Set(visible ? visible.parts.flatMap(part => "toolCallId" in part && "state" in part && part.state === "output-available" ? [part.toolCallId] : []) : []);
}

const singleFile = (step: { toolName: string | null; input: unknown }) =>
  EXTERNAL_FILE_TOOLS.has(step.toolName ?? "") && record(step.input)?.scope === "single-file";

const stepGrantIds = (step: { toolName: string | null; input: unknown; output: unknown }) =>
  singleFile(step) && !record(step.input)?.requiresWorkspace ? [] : (EXTERNAL_FILE_TOOLS.has(step.toolName ?? "") ? [record(step.input)?.workspaceId]
    : [record(step.input)?.grantId, record(step.output)?.grantId]).filter((id): id is string => typeof id === "string");

async function restartEvidenceWorkspace(chatId: string, evidence: Pick<RestartEvidence, "grantRevision">) {
  const workspace = await conversationWorkspace(chatId);
  if (!workspace) return null;
  if (evidence.grantRevision) {
    const grant = await terminalGrant(workspace.id).catch(() => null);
    if (grant?.updatedAt.toISOString() !== evidence.grantRevision) return null;
  }
  return workspace.id;
}

/** The prompt builder gets the visible page, never the run index or its pending selection. */
export function restartStepInput(chatId: string, evidence: RestartEvidence) {
  const { text, workspaceId, sourceRunId, history } = evidence;
  return {
    text, workspaceId, sourceRunId,
    currentWorkspace: () => restartEvidenceWorkspace(chatId, evidence),
    takePage() {
      if (typeof history?.page !== "string") return;
      const page = history.page;
      delete history.page;
      return page;
    },
  };
}

type Question = { createdAt: Date; id: string };
type ReplyScope = { question: Question; linked: string[]; selectedAt?: Date };
const afterQuestion = ({ createdAt, id }: Question) => ({
  OR: [{ createdAt: { gt: createdAt } }, { createdAt, id: { gt: id } }],
});

// The reply keeps its original timestamp across decisions. Only the links on
// the saved message identify the stages that belong to this answer.
function linkedRuns(content: string, pending = false) {
  const reply = decodePersistedAssistantToolMessage(content);
  if (!reply || (pending && !reply.tools.some(tool => tool.state === "approval-requested" && tool.approval?.id))) return [];
  return [...new Set([...(reply.runIds ?? []), ...(reply.runId ? [reply.runId] : [])])];
}

const beforeReply = ({ createdAt, id }: Question) => ({
  OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }],
});

function questionForReply(chatId: string, reply: Question) {
  return db.message.findFirst({
    where: { chatId, role: "user", ...beforeReply(reply) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { createdAt: true, id: true, content: true },
  });
}

async function replyEnd(chatId: string, question: Question, processStart: Date) {
  const next = await db.message.findFirst({
    where: { chatId, role: "user", ...afterQuestion(question), createdAt: { lt: processStart } },
    orderBy: { createdAt: "asc" }, select: { createdAt: true },
  });
  return next?.createdAt ?? processStart;
}

async function approvalScope(chatId: string, replyId: string) {
  const reply = await db.message.findFirst({
    where: { chatId, role: "assistant", OR: [{ id: replyId }, { clientMessageId: replyId }] },
    select: { createdAt: true, id: true, content: true },
  });
  if (!reply) return;
  const question = await questionForReply(chatId, reply);
  if (!question) return;
  return { question, notice: !!decodePersistedUserMessage(question.content)?.notice,
    linked: question.createdAt.getTime() < currentProcessStart() ? linkedRuns(reply.content, true) : [] };
}

/** A bounded reference for an adjacent turn or an execution explicitly selected by the user. */
export async function readRestartEvidence(chatId: string, messageId: string | undefined, workspaceId: string | undefined, messages: ModelMessage[],
  selection?: { runId: string; visibleHistory: UIMessage[] },
  options: { canReadFiles?: boolean; canPage?: boolean; signal?: AbortSignal; approvalReplyId?: string; inputTokens?: number } = {}): Promise<RestartEvidence | undefined> {
  const approval = options.approvalReplyId ? await approvalScope(chatId, options.approvalReplyId) : undefined;
  // A report notice can have its own unconfirmed work. It never chose a
  // previous execution or continued the preceding user's request.
  const source = approval?.notice ? undefined : selection;
  if (options.approvalReplyId && !approval && !source) return;
  const beforeTurn = approval?.question.createdAt;
  const previous = source || approval?.notice ? null : await db.message.findFirst({
    where: { chatId, role: "user", ...(beforeTurn ? { createdAt: { lt: beforeTurn } } : messageId ? {
      id: { not: messageId }, OR: [{ clientMessageId: null }, { clientMessageId: { not: messageId } }],
    } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { createdAt: true, id: true },
  });
  if (!previous && !source && !approval?.linked.length) return;
  // Recovery also works when the client never opened the execution-history view.
  await reconcileInterruptedRuns(chatId);
  const processStart = currentProcessStart();
  const original = source || previous ? await db.agentRun.findFirst({
    where: { chatId, ...(source ? { id: source.runId } : { startedAt: { gte: previous!.createdAt, lt: beforeTurn } }) },
    orderBy: [{ startedAt: "desc" }, { id: "desc" }],
    select: { id: true, goal: true, status: true, stopReason: true, startedAt: true },
  }) : null;
  if (!original && source) throw new ApiError({ code: "NOT_FOUND", message: t("server.run.recordNotFound") });
  const interrupted = original?.status === "paused" && original.stopReason === RESTART_INTERRUPTION;
  const eligible = original && (interrupted || original.startedAt.getTime() < processStart);
  if (source && !eligible) throw unavailable();
  const scopes: ReplyScope[] = approval?.linked.length ? [approval] : [];
  // An earlier stage may have left background work running even after the
  // final decision succeeded. Only the adjacent reply belongs to this turn.
  if (previous && original && previous.createdAt.getTime() < processStart) {
    const adjacent = await db.message.findFirst({
      where: { chatId, ...afterQuestion(previous) }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { role: true, content: true },
    });
    const linked = adjacent?.role === "assistant" ? linkedRuns(adjacent.content) : [];
    if (linked.some(id => id !== original.id)) scopes.push({ question: previous, linked });
  }
  if (!eligible && !scopes.length) return;
  const current = workspaceId ? await conversationWorkspace(chatId) : null;
  const grant = workspaceId && current?.id === workspaceId ? await terminalGrant(workspaceId).catch(() => null) : null;
  const context = { chatId, workspaceId, grant, signal: options.signal };
  let selected: { index: RunIndex; goal: string } | undefined;
  if (original && eligible) {
    const reply = source ? await resolveRunMessage(chatId, original) : null;
    const visible = source ? visibleRunResults(reply, source.visibleHistory) : previousExchangeResults(messages);
    const index = await indexRun(original.id, context, { interrupted, visible, explicit: !!source });
    if (source && !interrupted && !index.records.length) throw unavailable();
    if (source || index.records.length || (interrupted && original.goal.includes("\n[User update] "))) {
      selected = { index, goal: original.goal };
    }
    // The execution list resumes one stage of a grouped reply. An inferred
    // legacy match can identify visible results, but cannot link other runs.
    if (reply) {
      const linked = linkedRuns(reply.content);
      if (linked.length > 1 && linked.includes(original.id)) {
        const question = await questionForReply(chatId, reply);
        if (question) scopes.push({ question, linked, selectedAt: original.startedAt });
      }
    }
  }

  // Preserve the original page and its offsets. Additional runs can only
  // guard duplicate effects. Use the latest unknown run if no page exists.
  const approvalRuns: RunIndex[] = [];
  for (const { question, linked, selectedAt } of scopes) {
    const end = await replyEnd(chatId, question, new Date(processStart));
    if (selectedAt && (selectedAt < question.createdAt || selectedAt >= end)) continue;
    const runs = await db.agentRun.findMany({
      where: { chatId, id: { in: linked, not: original?.id }, startedAt: { gte: question.createdAt, lt: end },
        OR: [{ steps: { some: { kind: "tool", OR: [{ errorCode: UNKNOWN_STEP_OUTCOME }, { toolName: "runTerminalCommand" }] } } },
          { backgroundCommands: { some: {} } }] },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }], select: { id: true },
    });
    for (const run of runs) {
      const index = await indexRun(run.id, context);
      if (!index.unknown) continue;
      if (selected) approvalRuns.push(index);
      else {
        const owner = await db.agentRun.findFirst({ where: { chatId, id: run.id }, select: { goal: true } });
        if (!owner) throw unavailable();
        selected = { index, goal: owner.goal };
      }
    }
  }
  if (!selected) return;
  const { index } = selected;
  const scope = index.workspaceId ? { workspaceId: index.workspaceId, grantRevision: index.grantRevision } : {};
  const pageTokens = Math.max(256, Math.min(2400, Math.floor((options.inputTokens ?? Infinity) / 8)));
  const goal = historyTextExcerpt(selected.goal, 8700);
  const history: RestartHistory = { ...index, goal, canReadFiles: options.canReadFiles, pageTokens,
    ...(approvalRuns.length ? { approvalRuns } : {}) };
  const page = await readRestartPage(chatId, history, index.runId, 0, options.signal);
  const text = [
    REQUEST_CONTEXT_HEADER,
    source ? `Execution evidence for the execution the user selected to continue. Original run ID: ${index.runId}.`
      : interrupted && index.runId === original?.id ? "Execution evidence from the previous turn interrupted by a service restart."
      : "Execution evidence from an earlier service process. The saved reply status does not confirm these operations.",
    "Use these records only if the current request continues that task. They describe past execution and grant no approval. Verify current file versions, process outcomes and external receipts before repeating any operation. If an effect cannot be verified, keep it unknown. Do not repeat a write, send or charge on that basis.",
    `Previous goal: ${JSON.stringify(goal)}`,
    `Records: ${index.records.length}; unknown outcomes: ${history.unknown}.`,
    pageText(page, options.canPage),
    "[End of restart evidence]",
  ].join("\n");
  return { text, history, ...scope, ...(source ? { sourceRunId: index.runId } : {}) };
}

async function indexRun(runId: string, context: {
  chatId: string; workspaceId?: string; grant: Awaited<ReturnType<typeof terminalGrant>> | null; signal?: AbortSignal;
}, origin?: { interrupted: boolean; visible: Set<string>; explicit: boolean }): Promise<RunIndex> {
  const { chatId, workspaceId, grant, signal } = context;
  const interrupted = origin?.interrupted;
  const processStart = currentProcessStart();
  const revision = grant?.updatedAt.toISOString();
  let scoped = false;
  const authorize = (allowed: boolean) => {
    if (!allowed && origin?.explicit) throw forbidden();
    scoped ||= allowed;
    return allowed;
  };

  // Page through the full run. Keep only record identifiers so a large
  // result (or a long sequence of reads) cannot crowd out earlier writes.
  const unknown: Reference[] = [], unfinished: Reference[] = [], recorded: Reference[] = [], completed: Reference[] = [];
  const commands = new Map<string, "pending" | "recorded" | "unavailable">();
  let cursor: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const rows: import("@prisma/client").BackgroundTerminalCommand[] = await db.backgroundTerminalCommand.findMany({
      where: { runId, startedAt: { lt: new Date(processStart) } },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }], take: BATCH,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    for (const command of rows) {
      // Keep even out-of-scope IDs so their launch summaries cannot be
      // mistaken for independent legacy records.
      if (!authorize(command.grantId === workspaceId && command.grantRevision === revision)) {
        commands.set(command.id, "unavailable");
        continue;
      }
      const result = backgroundTerminalResultSchema.safeParse(command.result);
      commands.set(command.id, result.success ? "recorded" : "pending");
      if (!origin && result.success) continue;
      (result.success ? recorded : unfinished).push({ kind: "command", id: command.id });
    }
    if (rows.length < BATCH) break;
    cursor = rows.at(-1)!.id;
  }

  const checked = new Set<string>();
  let before: number | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const rows: Step[] = await db.agentStep.findMany({
      where: { runId, kind: "tool", toolName: { not: null },
        ...(!interrupted ? { OR: [{ toolName: { in: ["runTerminalCommand", "checkTerminalCommand", "stopTerminalCommand"] } },
          { errorCode: UNKNOWN_STEP_OUTCOME }] } : {}),
        ...(before === undefined ? {} : { position: { lt: before } }) },
      orderBy: { position: "desc" }, take: BATCH, select: STEP_FIELDS,
    });
    for (const step of rows) {
      const name = step.toolName!;
      const result = record(step.output);
      const terminal = isTerminalOutputTool(name);
      const id = terminal && typeof result?.id === "string" ? result.id : undefined;
      const launch = backgroundLaunchId(step);
      const check = id && (name === "checkTerminalCommand" || name === "stopTerminalCommand")
        && (step.state === "done" || step.state === "failed") && step.errorCode !== UNKNOWN_STEP_OUTCOME
        && ["completed", "failed", "stopped", "timed-out"].includes(String(result?.status));
      if (id && commands.has(id) && (!check || commands.get(id) !== "pending")) continue;
      // A settled reply can still be missing a tool receipt.
      const unresolved = step.errorCode === UNKNOWN_STEP_OUTCOME;
      if (!interrupted && !check && !launch && !unresolved) continue;
      const grants = stepGrantIds(step);
      if (grants.length || (workspaceTool(name) && !singleFile(step))) {
        // Missing grant information cannot authorize a replay. Old companion
        // checks sometimes stored just a session id and no workspace.
        if (!grants.length) continue;
        if (!authorize(!!grant && grants.every(value => value === workspaceId) && grant.updatedAt <= step.startedAt
          && (!EXTERNAL_FILE_TOOLS.has(name) || record(step.input)?.workspaceRevision === revision))) continue;
      }
      if (check && id) {
        if (origin && commands.has(id) && !checked.has(id)) completed.push({ kind: "step", id: step.id });
        checked.add(id);
        if (commands.has(id)) continue;
      }
      if (launch) {
        if (!checked.has(launch)) unfinished.push({ kind: "launch", id: step.id });
        continue;
      }
      // Only the parent's own calls can already be visible in the main reply.
      if ((!interrupted && !unresolved) || (!unresolved && step.state === "done" && !step.parentToolCallId && step.toolCallId && origin?.visible.has(step.toolCallId))) continue;
      const pending = unresolved || step.state === "cancelled" && step.errorCode !== "INTERRUPTED"
        || result?.status === "partial" || step.state === "running";
      (pending ? unknown : completed).push({ kind: "step", id: step.id });
    }
    if (rows.length < BATCH) break;
    before = rows.at(-1)!.position;
  }
  const scope = scoped ? { workspaceId, grantRevision: revision } : {};
  // A saved check or stop can confirm a launch even if writing the separate
  // background result failed. The check must pass the same grant checks.
  const pending = unfinished.filter(item => item.kind !== "command" || !checked.has(item.id));
  return { chatId, runId, ...scope, records: [...unknown, ...pending, ...recorded, ...completed],
    unknown: unknown.length + pending.length };
}

function pageText(page: Awaited<ReturnType<typeof readRestartPage>>, canPage = true) {
  if (page.nextOffset === null) return page.text;
  const hint = canPage ? `Read the next records with readConversationHistory ${JSON.stringify({ restartRunId: page.restartRunId, offset: page.nextOffset })}. Read one page at a time; it replaces the previous page.`
    : "Do not assume their outcomes.";
  return `${page.text}\nOther steps are omitted from this excerpt. ${hint}`;
}

const forbidden = () => new ApiError({ code: "FORBIDDEN", message: t("server.run.resumeWorkspace") });
const unavailable = () => new ApiError({ code: "CONFLICT", message: t("server.run.resumeUnavailable") });

async function authorizeHistory(chatId: string, history: RunIndex) {
  if (history.chatId !== chatId || (history.workspaceId && await restartEvidenceWorkspace(chatId, history) !== history.workspaceId)) throw forbidden();
}

/** A shortened record can signal a possible duplicate, never establish that
 * a side effect did not occur. An ambiguous repeat needs a fresh decision. */
export async function matchesUnconfirmedOperation(history: RestartHistory | undefined, toolName: string, input: unknown, signal?: AbortSignal) {
  if (!history) return false;
  for (const index of [history, ...(history.approvalRuns ?? [])]) {
    if (!index.unknown) continue;
    await authorizeHistory(history.chatId, index);
    if (await matchesRun(index, toolName, input, signal)) return true;
  }
  return false;
}

function matchesSummary(toolName: string, input: unknown) {
  const request = record(input);
  const task = toolName === "createTask" ? createTaskInputSchema.safeParse(request).data : undefined;
  return (saved: unknown) => {
    const prior = record(saved);
    if (task) {
      // The run summary holds the whole schedule, even if the prompt was
      // clipped. Older, partial summaries still have only a title to compare.
      const other = createTaskInputSchema.safeParse(prior).data;
      if (other) return task.title === other.title && task.cron === other.cron && task.runAt === other.runAt
        && task.timeZone === other.timeZone && task.prompt.slice(0, 200).trimEnd() === other.prompt.slice(0, 200).trimEnd();
    }
    const field = toolName === "runTerminalCommand" ? "command"
      : toolName === "generateImage" ? "prompt" : toolName === "createTask" ? "title"
      : workspaceTool(toolName) ? "path" : undefined;
    if (!field || typeof prior?.[field] !== "string" || typeof request?.[field] !== "string") return true;
    // A saved path at the summary limit may end midway through a directory.
    // Its last component cannot distinguish the target from another file.
    const priorValue = prior[field];
    if (field === "path" && priorValue.length === 200) return true;
    const key = (value: string) => {
      if (field !== "path") return value.trimStart().slice(0, 200).trimEnd();
      const name = WORKSPACE_FILE_TOOLS.has(toolName) ? workspacePathKey(value) : value.replaceAll("\\", "/");
      return name.split("/").at(-1)!.toLowerCase();
    };
    return key(priorValue) === key(request[field]);
  };
}

/** Neither a user message nor another unanswered proposal settles the
 * previous action. A resumed approval continues its own saved reply. */
async function previousActionReply(chatId: string, signal: AbortSignal, approvalReplyId?: string) {
  let before: Question | undefined;
  for (;;) {
    signal.throwIfAborted();
    const row = await db.message.findFirst({
      where: { chatId, role: "assistant", ...(before && beforeReply(before)) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, clientMessageId: true, createdAt: true, status: true },
    });
    if (!row) return;
    before = row;
    if (approvalReplyId && (row.id === approvalReplyId || row.clientMessageId === approvalReplyId)) continue;
    // Avoid loading a large successful answer on every tool turn. Only
    // decoded tool states can establish a pending decision, including in
    // older replies without a completion field or a run id.
    const stored = await db.message.findFirst({
      where: { chatId, id: row.id, role: "assistant", OR: [
        { status: "error" }, { content: { contains: "approval-requested" } },
      ] },
      select: { content: true },
    });
    const reply = stored && decodePersistedAssistantToolMessage(stored.content);
    if (row.status !== "error" && reply?.tools.some(tool => tool.state === "approval-requested")) continue;
    return { id: row.id, createdAt: row.createdAt, stopped: row.status === "error" ? reply : null };
  }
}

/** A stopped regeneration leaves the previous branch intact. A failed write
 * can also leave no assistant row at all. Check the execution records even
 * then, without attaching the old branch or its approvals to the prompt. */
export function interruptedActionCheck(chatId: string, options: {
  approvalReplyId?: string; workspaceId?: string; signal: AbortSignal;
  replaced?: Question & { role: string; chatId: string; status: string; content: string };
}) {
  const { signal, workspaceId, replaced, approvalReplyId } = options;
  async function read() {
    const previous = await previousActionReply(chatId, signal, approvalReplyId);
    const original = replaced?.chatId === chatId && replaced.role === "assistant" && replaced.status === "error"
      ? decodePersistedAssistantToolMessage(replaced.content) : null;
    const saved = new Map([previous?.stopped, original].flatMap(reply => reply?.runId ? [[reply.runId, reply.tools] as const] : []));
    signal.throwIfAborted();
    // Regeneration can arrive before restart recovery marks an old open
    // step unknown, or after it paused the run. Never match a live owner.
    const interrupted = { status: "paused", stopReason: RESTART_INTERRUPTION };
    const steps = await db.agentStep.findMany({
      where: { kind: "tool", parentToolCallId: null, toolName: { not: null },
        run: { chatId, OR: [{ status: { in: ["cancelled", "failed"] } }, interrupted,
          { startedAt: { lt: new Date(currentProcessStart()) } }],
          ...(previous && { AND: { OR: [{ startedAt: { gte: previous.createdAt } }, { id: { in: [...saved.keys()] } }] } }) },
        OR: [{ errorCode: UNKNOWN_STEP_OUTCOME, state: { not: "skipped" } }, { state: "running", finishedAt: null },
          { state: "cancelled", errorCode: null, run: interrupted }] },
      select: { runId: true, toolName: true, toolCallId: true, startedAt: true, input: true },
    });
    signal.throwIfAborted();
    const grant = workspaceId && steps.some(step => workspaceTool(step.toolName!))
      && (await conversationWorkspace(chatId))?.id === workspaceId
      ? await db.directoryGrant.findFirst({ where: { id: workspaceId, revokedAt: null }, select: { updatedAt: true } }) : null;
    const actions = steps.flatMap(step => {
      const tool = step.toolName!;
      if (workspaceTool(tool) && (!singleFile(step) || record(step.input)?.requiresWorkspace)) {
        const grants = stepGrantIds({ ...step, output: null });
        if (!grant || !grants.length || !grants.every(id => id === workspaceId) || grant.updatedAt > step.startedAt ||
          EXTERNAL_FILE_TOOLS.has(tool) && record(step.input)?.workspaceRevision !== grant.updatedAt.toISOString()) return [];
      }
      const exact = saved.get(step.runId)?.find(item => !item.dynamic && item.toolName === tool && item.toolCallId === step.toolCallId);
      return [{ tool, exact: exact?.input, summary: step.input }];
    });
    return { actions, previous };
  }
  // A successful launch can outlive its reply. A regeneration or another
  // request after an unanswered proposal may have no restart prompt. Inspect
  // only old launch records for this check, without exposing their contents.
  async function background(previous?: Question) {
    const start = new Date(currentProcessStart());
    const original = replaced?.chatId === chatId && replaced.role === "assistant" && replaced.createdAt < start ? replaced : undefined;
    if (!workspaceId || (previous && previous.createdAt >= start && !original)) return [];
    const grant = (await conversationWorkspace(chatId))?.id === workspaceId ? await terminalGrant(workspaceId).catch(() => null) : null;
    if (!grant || grant.updatedAt >= start) return [];
    const ranges: import("@prisma/client").Prisma.AgentRunWhereInput[] = [];
    if (previous && previous.createdAt < start) ranges.push({ startedAt: { gte: previous.createdAt } });
    for (const reply of [previous, original]) {
      if (!previous || !reply || reply.createdAt >= start || (reply === previous && reply.id === original?.id)) continue;
      const row = reply === original ? original : await db.message.findFirst({
        where: { chatId, id: reply.id, role: "assistant" }, select: { content: true },
      });
      if (!row) continue;
      const question = await questionForReply(chatId, reply);
      if (!question) continue;
      const startedAt = { gte: question.createdAt, lt: await replyEnd(chatId, question, start) };
      const linked = linkedRuns(row.content);
      if (!linked.length) {
        // Apply the same single-owner rule as execution history for old replies.
        const run = await db.agentRun.findFirst({ where: { chatId, startedAt }, select: { id: true, startedAt: true } });
        if (!run || (await resolveRunMessage(chatId, run))?.id !== reply.id) continue;
        linked.push(run.id);
      }
      ranges.push({ id: { in: linked }, startedAt });
    }
    const indices: RunIndex[] = [];
    let cursor: string | undefined;
    for (;;) {
      signal.throwIfAborted();
      const runs: { id: string }[] = await db.agentRun.findMany({
        where: { chatId, startedAt: { lt: start }, ...(previous && { OR: ranges }), AND: { OR: [
          { backgroundCommands: { some: { grantId: workspaceId, grantRevision: grant.updatedAt.toISOString() } } },
          { steps: { some: { kind: "tool", toolName: "runTerminalCommand", output: { path: "$.status", equals: "running" } } } },
        ] } },
        select: { id: true }, orderBy: { id: "asc" }, take: BATCH, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      for (const { id } of runs) {
        const index = await indexRun(id, { chatId, workspaceId, grant, signal });
        const records = index.records.slice(0, index.unknown).filter(item => item.kind !== "step");
        if (records.length) indices.push({ ...index, records, unknown: records.length });
      }
      if (runs.length < BATCH) return indices;
      cursor = runs.at(-1)!.id;
    }
  }
  let checks: ReturnType<typeof read> | undefined;
  let launches: ReturnType<typeof background> | undefined;
  return async (toolName: string, input: unknown, sameAction: (saved: unknown) => boolean) => {
    const { actions, previous } = await (checks ??= read());
    signal.throwIfAborted();
    const matches = matchesSummary(toolName, input);
    if (actions.some(step => step.tool === toolName && (step.exact === undefined ? matches(step.summary) : sameAction(step.exact)))) return true;
    if (toolName === "runTerminalCommand" && workspaceId && record(input)?.grantId === workspaceId) {
      const indices = await (launches ??= background(previous));
      if (indices.length && await restartEvidenceWorkspace(chatId, indices[0]) !== workspaceId) return false;
      for (const index of indices) {
        if (await matchesRun(index, toolName, input, signal)) return true;
      }
    }
    return false;
  };
}

async function matchesRun(history: RunIndex, toolName: string, input: unknown, signal?: AbortSignal) {
  const matches = matchesSummary(toolName, input);
  const where = { runId: history.runId, run: { chatId: history.chatId } };
  for (let start = 0; start < history.unknown; start += BATCH) {
    signal?.throwIfAborted();
    const group = history.records.slice(start, Math.min(history.unknown, start + BATCH));
    const commands = group.filter(item => item.kind === "command").map(item => item.id);
    if (toolName === "runTerminalCommand" && commands.length) {
      const rows = await db.backgroundTerminalCommand.findMany({ where: { ...where, id: { in: commands } }, select: { command: true } });
      if (rows.some(matches)) return true;
    }
    const steps = group.filter(item => item.kind !== "command").map(item => item.id);
    if (steps.length) {
      const rows = await db.agentStep.findMany({ where: { ...where, toolName, id: { in: steps } }, select: { input: true } });
      if (rows.some(row => matches(row.input))) return true;
    }
  }
  return false;
}

/** Only the current turn's server-selected run can be paged. Check the
 * conversation and current grant again for each page, including after I/O. */
export async function readRestartPage(chatId: string | null | undefined, history: RestartHistory | undefined,
  runId: string, offset = 0, signal?: AbortSignal) {
  if (!chatId || !history || history.runId !== runId) throw forbidden();
  signal?.throwIfAborted();
  await authorizeHistory(chatId, history);
  const selected = history.records.slice(offset, offset + STEPS);
  const where = { runId, run: { chatId } };
  const commands = new Map((await db.backgroundTerminalCommand.findMany({
    where: { ...where, id: { in: selected.filter(item => item.kind === "command").map(item => item.id) } },
  })).map(command => [command.id, command]));
  const steps = new Map((await db.agentStep.findMany({
    where: { ...where, id: { in: selected.filter(item => item.kind !== "command").map(item => item.id) } }, select: STEP_FIELDS,
  })).map(step => [step.id, step]));
  const lines: string[] = [], backgrounds: string[] = [];
  let remaining = history.pageTokens;
  function include(target: string[], line: string) {
    let tokens = estimateTextTokens(line);
    if (tokens > remaining && (lines.length || backgrounds.length)) return false;
    // Even a single long record must advance the cursor in a small window.
    while (tokens > remaining) {
      line = historyTextExcerpt(line, Math.floor(line.length * 0.8));
      tokens = estimateTextTokens(line);
    }
    target.push(line);
    remaining -= tokens + 1;
    return true;
  }
  for (const item of selected) {
    signal?.throwIfAborted();
    if (item.kind === "command") {
      const command = commands.get(item.id);
      if (!command || command.grantId !== history.workspaceId || command.grantRevision !== history.grantRevision) throw forbidden();
      const result = backgroundTerminalResultSchema.safeParse(command.result).data;
      const status = result ? `recorded status: ${result.status}, exit code: ${result.exitCode ?? "unavailable"}.`
        : "interrupted by service restart; outcome unknown. No exit receipt; do not assume the process stopped.";
      const line = `Background command ${command.id}: ${status} Command excerpt: ${JSON.stringify(command.command.slice(0, 200))}${result ? ` Recorded result: ${historyTextExcerpt(JSON.stringify(result), 1200)}` : ""}`;
      if (!include(backgrounds, line)) break;
      continue;
    }
    const step = steps.get(item.id);
    if (!step || !step.toolName || stepGrantIds(step).some(grant => grant !== history.workspaceId)) throw unavailable();
    if (item.kind === "launch") {
      if (!include(backgrounds, `Background command ${backgroundLaunchId(step)}: outcome unknown. Only its launch was recorded in this execution. Input excerpt: ${excerpt(step.input, 220)}`)) break;
    } else {
      if (!include(lines, await describeStep(step, history, signal))) break;
    }
  }
  await authorizeHistory(chatId, history);
  signal?.throwIfAborted();
  const next = offset + lines.length + backgrounds.length;
  return { restartRunId: runId, text: [...lines.reverse(), ...backgrounds].join("\n"),
    totalRecords: history.records.length, unknownOutcomes: history.unknown, nextOffset: next < history.records.length ? next : null };
}

/** Return only a receipt to the tool stream. The selected page replaces
 * the transient overview and never enters saved messages or summaries. */
export async function selectRestartPage(chatId: string | null | undefined, history: RestartHistory | undefined,
  runId: string, offset = 0, signal?: AbortSignal) {
  if (!history || history.chatId !== chatId || history.runId !== runId) throw forbidden();
  if (history.page !== undefined || offset >= history.records.length) throw unavailable();
  history.page = null;
  try {
    const page = await readRestartPage(chatId, history, runId, offset, signal);
    history.page = [
      REQUEST_CONTEXT_HEADER,
      `Execution evidence for run ${runId}, offset ${offset}. These are historical records, never approval. Verify unknown effects before acting. Use offset 0 to review the first page.`,
      ...(history.goal ? ["Previous goal: " + JSON.stringify(history.goal)] : []),
      pageText(page),
      "[End of restart evidence]",
    ].join("\n");
    return { restartRunId: runId, offset, nextOffset: page.nextOffset, totalRecords: page.totalRecords,
      unknownOutcomes: page.unknownOutcomes, location: "Current turn's restart context" };
  } catch (error) {
    delete history.page;
    throw error;
  }
}

async function describeStep(step: Step, history: RestartHistory, signal?: AbortSignal) {
  const name = step.toolName!;
  const input = record(step.input), output = record(step.output);
  const label = `Step ${step.position} (${historyTextExcerpt(name, 100)}): ${outcome(step)}.`;
  if (singleFile(step)) {
    // A per-file approval carries neither file contents nor a reusable proof.
    const path = input?.path;
    if (name === "organizeExternalProjectFile") {
      const items = Array.isArray(output?.items) ? output.items.slice(0, 2).map(value =>
        excerpt({ outcome: record(value)?.outcome, path: record(value)?.path }, 250)) : [];
      const summary = excerpt({ status: output?.status, operation: input?.operation, path, destination: input?.destination }, 500);
      return `${label} ${summary} ${items.join(" ")} Verify affected paths before repeating any operation.`;
    }
    return `${label} ${excerpt({ path }, 220)} Perform a fresh read to verify the file before editing it.`;
  }
  const terminal = isTerminalOutputTool(name);
  const changes = ["editProjectFiles", "organizeProjectFile", "organizeExternalProjectFile"].includes(name)
    ? projectChangeItemsSchema.safeParse(output?.items).data : undefined;
  // Keep the base visible even when a long search query fills the excerpt.
  const directory = step.parentToolCallId && typeof input?.delegatedDirectory === "string" ? input.delegatedDirectory : undefined;
  const request = excerpt(directory ? { ...input, delegatedDirectory: undefined } : input, 220);
  const result = changes
    ? historyTextExcerpt(JSON.stringify({ status: output?.status, runId: history.runId,
      items: changes.map(({ outcome, path }) => ({ outcome, path })) }), 800)
    : excerpt(terminal ? stripLegacyTerminalFields(step.output) : previousToolOutput(name, step.output), 400);
  const log = terminal ? terminalLogReferenceSchema.safeParse(output?.log).data : undefined;
  const pieces = [label, directory && `Delegated directory: ${historyTextExcerpt(JSON.stringify(directory), 200)}.`,
    request && `Input excerpt: ${request}`, result && `Recorded result excerpt: ${result}`,
    log && `Saved terminal log: ${historyTextExcerpt(JSON.stringify(log), 400)}`];
  if (step.errorCode === "INTERRUPTED") pieces.push("No action or approval is implied. Apply the current approval rule.");
  else if (EXTERNAL_FILE_TOOLS.has(name)) pieces.push("Request a fresh read to verify the external file before editing.");
  else if (history.workspaceId && history.canReadFiles && ["editProjectFile", "editProjectFiles", "organizeProjectFile"].includes(name)) {
    const paths = changes ? changes.filter(change => change.outcome === "needs-check").map(change => change.path)
      : typeof input?.path === "string" && input.path.length < 200 ? [input.path] : [];
    for (const path of paths.slice(0, 2)) {
      pieces.push(await currentFile(history.chatId, history.workspaceId, history.runId, path, output?.hash, signal));
    }
  } else if (step.state === "cancelled" && !terminal && !workspaceTool(name)) {
    pieces.push(output?.requestId || output?.receiptId ? "Check the recorded receipt with the provider before retrying."
      : "No confirmed external receipt. Verify with the provider before retrying.");
  }
  return pieces.filter(Boolean).join(" ");
}

async function currentFile(chatId: string, grantId: string, runId: string, path: string, recordedHash: unknown, signal?: AbortSignal) {
  const label = `Current file ${historyTextExcerpt(JSON.stringify(path), 150)}`;
  try {
    const file = await readProjectFile({ grantId, path, startLine: 1, lineCount: 1 }, signal,
      () => requireConversationWorkspace(chatId, grantId));
    const checkpoint = await db.fileCheckpoint.findFirst({
      where: { chatId, runId, grantId, path: file.path, source: { in: ["edit", "organize"] } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { afterHash: true, undoneAt: true },
    });
    const after = checkpoint?.afterHash?.slice(0, 16) ?? recordedHash;
    const comparison = checkpoint?.undoneAt ? "last recorded change undone"
      : !after ? "no confirmed write receipt" : after === file.hash ? "matches the recorded version" : "differs from the recorded version";
    return `${label}: hash ${file.hash} (${comparison}).`;
  } catch (error) {
    signal?.throwIfAborted();
    return `${label}: ${(error as { reason?: unknown } | null)?.reason === "not-found" ? "missing" : "unverified"}.`;
  }
}
