import { notifyObserver } from "@/lib/agent/observer";
import { retainDataOperation } from "@/lib/server/data-operations";
import { randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "@/db";
import { checkedWrite, type WriteAccess } from "@/db/checked-write";
import { currentTurn } from "@/lib/agent/turn-context";
import { liveSubagents, stopLiveSubagent, type LiveSubagent } from "./live-subagents";
import type { subagentHistory } from "./subagent-history";
import type { TaskRequest, Delegation } from "./task-runtime";
import { readTaskContextInfo, type TaskContextRecord } from "./context-info";
import { ApiError, failComponentLoad } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { hasHeldActions, reportWithHeldActions, type ReportEvidence } from "./report-status";
import { receiptCount, reportNotice, reportPreview, type NotRun, type ReportPreview, type SubagentReport, type SubagentStatus } from "./report-context";
export type { SubagentStatus } from "./report-context";
export { formatReports } from "./report-context";

/*
 * The task sub-agents of each conversation, while they run and after.
 *
 * A sub-agent runs in the foreground, the step that started it waiting for its
 * report, or in the background, the turn going on without it. Either way it has
 * a record (subagent_runs), which is what the conversation's card shows, and a
 * stop of its own here, apart from the turn's: its card can stop it alone.
 *
 * A background sub-agent outlives the step that started it, so its report is
 * kept until the model has been given it ("delivered"): by a turn still going,
 * which takes it before its next step and counts it given once its answer is
 * saved, by checkSubagents, or in a turn started for it once the conversation
 * is idle, whose notice is saved together with the mark
 * (subagent-continuation.ts).
 *
 * Stopping a turn stops the sub-agents it started. The registry
 * lives as long as the service process: a record still marked running that this
 * process is not running was cut off by a restart, and reads as interrupted. It
 * is not run again.
 */

export type SubagentView = SubagentReport & {
  previousId?: string;
  contextInfo?: TaskContextRecord;
  chatId: string; runId: string | null; toolCallId: string; background: boolean;
  startedAt: string; finishedAt: string | null; currentStep: string | null; toolCalls: number;
};
export type SubagentEvent = { chatId: string; id: string; toolCallId: string; status: SubagentStatus; currentStep: string | null; contextInfo?: TaskContextRecord };
export type SubagentOutcome = { status: "done" | "failed" | "stopped"; report: string; notRun: NotRun[]; toolCalls: number; error?: string; contextInfo?: TaskContextRecord };

type Registry = {
  listeners: Set<(event: SubagentEvent) => void>;
  finished: Set<(chatId: string, outcome: SubagentOutcome, background: boolean) => void>;
  /** Retained until the invocation has accounted for its last report. */
  taskReports: Map<string, { taskRunId: string; finished: Promise<void>; retirementFailed?: boolean }>;
};
const registry: Registry = ((globalThis as { __riaSubagents?: Registry }).__riaSubagents ??= { listeners: new Set(), finished: new Set(), taskReports: new Map() });

/** Hears every sub-agent start, step and end until the returned function is called. */
export function onSubagentEvent(listener: (event: SubagentEvent) => void): () => void {
  registry.listeners.add(listener);
  return () => { registry.listeners.delete(listener); };
}
/** Hears every sub-agent that ends, with how it ended. */
export function onSubagentFinished(listener: (chatId: string, outcome: SubagentOutcome, background: boolean) => void): () => void {
  registry.finished.add(listener);
  return () => { registry.finished.delete(listener); };
}
function emit(event: SubagentEvent) {
  for (const listener of registry.listeners) void notifyObserver("subagent.listener_failed", () => listener(event));
}

const newId = () => `sa_${randomBytes(6).toString("hex")}`;
const json = (value: unknown) => value === undefined ? Prisma.DbNull : (value as Prisma.InputJsonValue);

export type StartSubagent = TaskRequest & {
  previousId?: string;
  chatId: string; title: string; background: boolean;
  /** An explicit stop applies only to children of the turn that received it. */
  turnSignal?: AbortSignal;
  /** Only the handoff requires the launching tool's reservation. */
  writeRefusal?: WriteAccess["writeRefusal"];
};

/**
 * Starts a sub-agent and gives back its id at once, with its outcome to come.
 * The outcome never rejects: a stop, from its card or with the conversation's
 * turn, is an outcome like the others.
 */
export async function startSubagent(params: StartSubagent): Promise<{ id: string; outcome: Promise<SubagentOutcome> }> {
  if (params.previousId !== undefined && params.context !== undefined) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.subagent.contextConflict") });
  }
  const id = newId();
  const controller = new AbortController();
  const live: LiveSubagent = { id, chatId: params.chatId, runId: params.runId, taskRunId: currentTurn()?.taskRunId,
    toolCallId: params.parentToolCallId, background: params.background, controller, currentStep: null };
  // In the registry before the record exists, so nothing reads the record as one this process is not running.
  const release = retainDataOperation("subagent");
  liveSubagents.set(id, live);
  let finishTaskReport: (() => void) | undefined;
  if (live.taskRunId && live.background) {
    const finished = new Promise<void>(resolve => { finishTaskReport = resolve; });
    registry.taskReports.set(id, { taskRunId: live.taskRunId, finished });
  }
  const stopWithTurn = () => controller.abort(params.turnSignal?.reason);
  if (params.turnSignal?.aborted) stopWithTurn();
  else params.turnSignal?.addEventListener("abort", stopWithTurn, { once: true });
  let history: Awaited<ReturnType<typeof subagentHistory>> | undefined;
  let delegation: Delegation;
  // A brief alone needs no model-specific fitting. Other decisions are made
  // when the child knows its window, and can change if the model switches.
  const requested = params.context ?? "fresh";
  let contextInfo: TaskContextRecord | undefined = params.previousId ? undefined
    : requested === "fresh" ? { requested, actual: requested } : { requested };
  try {
    const { subagentScope, subagentHistory } = await import("./subagent-history").catch(failComponentLoad);
    controller.signal.throwIfAborted();
    const scope = await subagentScope(params);
    delegation = scope.delegation;
    if (params.previousId) {
      await settleInterrupted(params.chatId);
      history = await subagentHistory(params.chatId, params.previousId, scope.scopeHash, visibleToTurn);
    }
    controller.signal.throwIfAborted();
    await checkedWrite({ signal: controller.signal, writeRefusal: params.writeRefusal }, delegation.scope.verifyStoredAccess,
      tx => tx.subagentRun.create({ data: {
        id, previousId: params.previousId, scopeHash: scope.scopeHash, contextInfo,
        scheduled: params.scheduled ?? params.unattended ?? false,
        chatId: params.chatId, runId: params.runId ?? null, toolCallId: params.parentToolCallId,
        title: params.title, task: params.task, background: params.background,
      } }));
    if (params.background) currentTurn()?.noticeReports?.add(id);
  } catch (error) {
    release();
    liveSubagents.delete(id);
    registry.taskReports.delete(id);
    finishTaskReport?.();
    params.turnSignal?.removeEventListener("abort", stopWithTurn);
    if (params.previousId && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new ApiError({ code: "CONFLICT", message: t("server.subagent.alreadyContinued") });
    }
    throw error;
  }
  emit({ chatId: params.chatId, id, toolCallId: live.toolCallId, status: "running", currentStep: null });

  const outcome = (async (): Promise<SubagentOutcome> => {
    let result: SubagentOutcome;
    try {
      const { title: _title, background: _background, turnSignal: _turnSignal, writeRefusal: _writeRefusal, ...task } = params;
      const { runTaskAgent } = await import("./task").catch(failComponentLoad);
      controller.signal.throwIfAborted();
      const ran = await runTaskAgent({ ...task, subagentId: id, history, chatId: params.chatId, signal: controller.signal,
        onContext: params.previousId || requested === "fresh" ? undefined : async info => {
          controller.signal.throwIfAborted();
          const decision = readTaskContextInfo(info);
          if (!decision || decision.requested !== requested) {
            throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.subagent.contextRequired") });
          }
          try {
            await db.subagentRun.update({ where: { id, status: "running" }, data: { contextInfo: decision } });
          } catch (cause) {
            throw new Error("persistence-error", { cause });
          }
          contextInfo = decision;
          emit({ chatId: params.chatId, id, toolCallId: live.toolCallId, status: "running", currentStep: live.currentStep, contextInfo });
        },
        onToolCount: count => { live.toolCalls = count; },
        onStep: tool => {
          live.currentStep = tool;
          emit({ chatId: params.chatId, id, toolCallId: live.toolCallId, status: "running", currentStep: tool });
        },
      }, delegation);
      result = controller.signal.aborted ? { ...ran, status: "stopped" } : ran;
    } catch (error) {
      const toolCalls = live.toolCalls ?? 0;
      result = controller.signal.aborted ? { status: "stopped", report: "", notRun: [], toolCalls }
        : { status: "failed", report: "", notRun: [], toolCalls, error: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
    } finally {
      live.settling = true;
      params.turnSignal?.removeEventListener("abort", stopWithTurn);
    }
    if (contextInfo) result = { ...result, contextInfo };
    // A foreground report goes straight back to the step waiting for it, so it is delivered as it ends.
    try {
      await db.subagentRun.update({ where: { id }, data: {
        status: result.status, report: result.report || null, notRun: json(result.notRun.length ? result.notRun : undefined), toolCalls: result.toolCalls,
        error: result.error ?? null, finishedAt: new Date(), ...(params.background ? {} : { delivered: true }),
      } });
    } catch {
      // Never publish a successful report that could disappear on reload.
      console.error("subagent.record.update_failed");
      result = { ...result, status: "failed", error: "persistence-error" };
      await db.subagentRun.updateMany({ where: { id, status: "running" }, data: {
        status: "failed", error: result.error, toolCalls: result.toolCalls, finishedAt: new Date(), delivered: !params.background,
      } }).catch(() => console.error("subagent.record.failure_unsaved"));
    }
    // Out of the registry only once the record says how it ended: a record still "running" that the
    // registry does not hold reads as cut off by a restart, and its report would be lost.
    liveSubagents.delete(id);
    emit({ chatId: params.chatId, id, toolCallId: live.toolCallId, status: result.status, currentStep: null, contextInfo });
    for (const listener of registry.finished) void notifyObserver("subagent.listener_failed", () => listener(params.chatId, result, params.background));
    return result;
  })().finally(() => { finishTaskReport?.(); release(); });
  return { id, outcome };
}

/** Stops one sub-agent of a conversation. Whether it was running. */
export function stopSubagent(chatId: string, id: string): boolean {
  const live = liveSubagents.get(id);
  if (!live || live.chatId !== chatId) return false;
  return stopLiveSubagent(live);
}

export function stopTaskSubagents(taskRunId: string) {
  for (const live of liveSubagents.values()) {
    if (live.taskRunId === taskRunId) stopLiveSubagent(live);
  }
}

export async function waitForTaskSubagents(taskRunId: string) {
  const owned = [...registry.taskReports.values()].filter(report => report.taskRunId === taskRunId);
  await Promise.all(owned.map(report => report.finished));
  return owned.length;
}

/** A follow-up can read a child started in an earlier turn of this task,
 * before that child's report fits in a batch of automatic notices. */
export function taskReportHasHeldActions(taskRunId: string, output: unknown) {
  const report = output as { id?: unknown; notRun?: unknown; notRunCount?: unknown } | undefined;
  return typeof report?.id === "string" && registry.taskReports.get(report.id)?.taskRunId === taskRunId && hasHeldActions(report);
}

export async function releaseTaskReports(taskRunId: string, stopped: boolean) {
  const ids = [...registry.taskReports].filter(([, report]) => report.taskRunId === taskRunId).map(([id]) => id);
  // A cancelled task must not donate a completed report to the next turn.
  // Keep ownership until the database acknowledges retirement.
  if (stopped && ids.length) {
    try {
      await retireTaskReports(ids);
    } catch (error) {
      for (const id of ids) {
        const report = registry.taskReports.get(id);
        if (report) report.retirementFailed = true;
      }
      throw error;
    }
  }
  for (const id of ids) registry.taskReports.delete(id);
}

async function retireTaskReports(ids: string[]) {
  await db.subagentRun.updateMany({ where: { id: { in: ids }, delivered: false }, data: { delivered: true } });
}

/** Records this process is not running cannot still be running: a restart cut them off. */
async function settleInterrupted(chatId?: string) {
  const retiring = [...registry.taskReports].filter(([, report]) => report.retirementFailed).map(([id]) => id);
  if (retiring.length) {
    try {
      await retireTaskReports(retiring);
      for (const id of retiring) registry.taskReports.delete(id);
    } catch { console.error("subagent.retirement_failed"); }
  }
  const running = await db.subagentRun.findMany({ where: { status: "running", ...(chatId ? { chatId } : {}) }, select: { id: true } });
  const orphans = running.filter(row => !liveSubagents.has(row.id)).map(row => row.id);
  if (orphans.length) await db.subagentRun.updateMany({ where: { id: { in: orphans }, status: "running" }, data: { status: "interrupted", finishedAt: new Date() } });
}

type Row = Awaited<ReturnType<typeof db.subagentRun.findMany>>[number];
const notRunOf = (value: unknown): NotRun[] => Array.isArray(value) ? value as NotRun[] : [];
function view(row: Row): SubagentView {
  const live = row.status === "running" ? liveSubagents.get(row.id) : undefined;
  const contextInfo = !row.previousId && readTaskContextInfo(row.contextInfo);
  return {
    ...(row.previousId ? { previousId: row.previousId } : {}),
    ...(contextInfo && { contextInfo }),
    id: row.id, chatId: row.chatId, runId: row.runId, toolCallId: row.toolCallId, title: row.title, background: row.background, status: row.status as SubagentStatus,
    startedAt: row.startedAt.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null, currentStep: live?.currentStep ?? null,
    toolCalls: live?.toolCalls ?? row.toolCalls, report: row.report, notRun: notRunOf(row.notRun), error: row.error,
  };
}

/** While a task is active, only its own model calls may read its outstanding
 * reports. The desktop cards and already delivered history stay visible. */
function canReceiveReport(id: string) {
  const turn = currentTurn();
  return registry.taskReports.get(id)?.taskRunId === turn?.taskRunId && (!turn?.noticeReports || turn.noticeReports.has(id));
}

function visibleToTurn(row: Pick<Row, "id" | "background" | "delivered">) {
  return !currentTurn() || !row.background || row.delivered || canReceiveReport(row.id);
}

/** Check a summary's references without loading report bodies or marking delivery. */
export async function visibleReportIds(chatId: string, ids: string[]) {
  const rows = await db.subagentRun.findMany({
    where: { chatId, id: { in: ids }, status: "done", OR: [{ error: null }, { error: "operation-denied" }], report: { not: null } },
    select: { id: true, background: true, delivered: true, status: true, error: true, notRun: true },
  });
  return new Set(rows.filter(row => visibleToTurn(row) && (!row.error || reportWithHeldActions(row))).map(row => row.id));
}

/** The conversation's sub-agents, newest last. */
export async function listSubagents(chatId: string): Promise<SubagentView[]> {
  await settleInterrupted(chatId);
  return (await db.subagentRun.findMany({ where: { chatId }, orderBy: { startedAt: "asc" } })).filter(visibleToTurn).map(view);
}

/** One sub-agent of a conversation, or null. Reading a finished one's report gives it to the model. */
export async function readSubagent(chatId: string, id: string): Promise<SubagentView | null> {
  await settleInterrupted(chatId);
  const row = await db.subagentRun.findFirst({ where: { id, chatId } });
  if (!row || !visibleToTurn(row)) return null;
  return view(row);
}

type ActiveNotice = { runId: string | null; noticeReports: ReadonlySet<string>; scheduled: boolean; task: boolean };

/** A late report can start a turn only if its parent saved a successful
 * answer. Check both records together: a stop can race the child's write.
 * Older reports without a run link retain their original wake behavior.
 * A notice already running can also receive its own children. */
function wakeCandidates(chatId: string, activeRunId?: string | null) {
  const active = activeRunId ? Prisma.sql`OR (parent.id = ${activeRunId} AND parent.status = 'running' AND parent.finishedAt IS NULL)` : Prisma.empty;
  return db.$queryRaw<Array<Pick<Row, "id" | "runId" | "status" | "scheduled">>>(Prisma.sql`
    SELECT child.id, child.runId, child.status, child.scheduled FROM subagent_runs AS child
    WHERE child.chatId = ${chatId} AND child.background = 1 AND child.delivered = 0
      AND child.status IN ('done', 'failed')
      AND (child.runId IS NULL OR EXISTS (
        SELECT 1 FROM agent_runs AS parent
        WHERE parent.id = child.runId AND parent.chatId = child.chatId
          AND ((parent.status = 'succeeded' AND parent.finishedAt IS NOT NULL) ${active})
      ))
    ORDER BY child.finishedAt, child.id
  `);
}

export async function hasReportToContinue(chatId: string): Promise<boolean> {
  return (await wakeCandidates(chatId)).some(row => !registry.taskReports.has(row.id));
}

export type PendingReports = ReportEvidence & { scheduled?: boolean | null; ids: string[]; text: string; titles: string[]; previews: ReportPreview[]; running: number };

/** Legacy rows only record the conversation. Its task association
 * determines the spending limits until an explicit launch source is known. */
export function scheduledReportBatch(reports: Pick<PendingReports, "scheduled">, task: boolean) {
  return reports.scheduled ?? task;
}

/**
 * The reports of the conversation's background sub-agents that have ended since
 * the model last heard, without taking them: they count as given only once the
 * conversation has saved what carries them (deliverSubagentReports), so a turn
 * that fails, is stopped or stops for an approval leaves them for the next one.
 * Filter by ownership and spending limits before allocating preview space.
 * A normal turn can still read all reports available to that task.
 */
export async function pendingSubagentReports(chatId: string, except: Iterable<string> = [], taskRunId: string | null = currentTurn()?.taskRunId ?? null,
  prior: ReportPreview[] = [], mode: "pending" | "wake" | ActiveNotice | { manualRunIds: readonly string[] } = "pending"): Promise<PendingReports> {
  const manual = typeof mode === "object" && "manualRunIds" in mode ? mode.manualRunIds : undefined;
  const notice = typeof mode === "object" && "noticeReports" in mode ? mode : undefined;
  if (mode === "pending" || manual) await settleInterrupted(chatId);
  const held = new Set(except);
  const where = { chatId, background: true, delivered: false, status: { not: "running" } };
  const orderBy = [{ finishedAt: "asc" }, { id: "asc" }] satisfies Prisma.SubagentRunOrderByWithRelationInput[];
  const visible = ({ id, runId }: Pick<Row, "id" | "runId">) => !held.has(id)
    && (registry.taskReports.get(id)?.taskRunId ?? null) === taskRunId
    && (!notice?.runId || runId !== notice.runId || notice.noticeReports.has(id));
  let rows = (mode === "pending" || manual
    ? await db.subagentRun.findMany({ where, orderBy, select: { id: true, runId: true, status: true, scheduled: true } })
    : await wakeCandidates(chatId, notice?.runId)).filter(visible);
  // A stricter incoming batch waits for its own notice. Children already
  // started under this notice's budget can still finish the current answer.
  if (notice && !notice.scheduled && rows.some(row => scheduledReportBatch(row, notice.task))) {
    rows = rows.filter(row => notice.runId && row.runId === notice.runId && !scheduledReportBatch(row, notice.task));
  }
  const count = receiptCount(rows.map(row => `${row.id}: ${row.status}`), prior);
  const ids = rows.slice(0, count).map(row => row.id);
  const candidates = ids.length ? (await db.subagentRun.findMany({ where: { ...where, id: { in: ids } }, orderBy })).filter(visible) : [];
  const running = [...liveSubagents.values()].filter(live => live.chatId === chatId && live.background && (live.taskRunId ?? null) === taskRunId).length;
  const previews = candidates.map(row => reportPreview(view(row)));
  previews.length = receiptCount(previews.map(item => item.label), prior);
  const batch = candidates.slice(0, previews.length);
  // A mixed batch retains the stricter budget. For older reports only the
  // conversation is known, so keep the original task-based fallback.
  const scheduled = rows.some(row => row.scheduled) ? true : rows.some(row => row.scheduled === null) ? null : false;
  // A manual question can be the first time an older report is shown.
  // Keep its approval notice, but only charge this reply with its own
  // unfinished work. Approval continuations retain all earlier run IDs.
  const blocked = batch.some(row => {
    const earlier = !taskRunId && manual?.length && (!row.runId || !manual.includes(row.runId));
    return hasHeldActions(row) && !(earlier && reportWithHeldActions(row));
  });
  const unverified = blocked || previews.some(item => !item.analyzable);
  return { scheduled, unverified, blocked, ids: batch.map(row => row.id), previews, running,
    get text() { return reportNotice(previews, running); }, titles: batch.map(row => row.title) };
}

/** Another reader saved these reports into the conversation first. */
export class ReportsAlreadyDelivered extends Error {
  constructor() { super("Sub-agent reports were already given to the conversation"); this.name = "ReportsAlreadyDelivered"; }
}

/**
 * Marks reports as given to the model, inside the transaction that saves what
 * carries them, each once: when any of them was marked by another reader
 * first, nothing is marked and the save is refused, so a report is never
 * delivered twice.
 */
export async function deliverSubagentReports(client: Pick<Prisma.TransactionClient, "subagentRun">, ids: string[], chatId: string) {
  if (!ids.length) return;
  const marked = await client.subagentRun.updateMany({
    where: { chatId, id: { in: ids }, background: true, status: { not: "running" }, delivered: false },
    data: { delivered: true },
  });
  if (marked.count !== new Set(ids).size) throw new ReportsAlreadyDelivered();
}

/** Return the deferred Prisma statement so it can commit in the answer's batch.
 * Reports already saved by another reader stay theirs. */
export function settleHeldSubagentReports(ids: string[], client: Pick<Prisma.TransactionClient, "subagentRun"> = db, chatId?: string) {
  const owned = ids.filter(canReceiveReport);
  if (owned.length) return client.subagentRun.updateMany({ where: { chatId, id: { in: owned }, delivered: false }, data: { delivered: true } });
}

/** How many of these reports the model has not been given yet. */
export async function undeliveredSubagentReports(ids: string[]): Promise<number> {
  return ids.length ? db.subagentRun.count({ where: { id: { in: ids }, delivered: false } }) : 0;
}
