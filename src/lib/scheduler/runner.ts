import { db } from "@/db";
import { settingsHref } from "@/lib/settings/sections";
import { createAccountBackup } from "@/lib/backups/archive";
import { isArchiveExtension, listBackupFiles } from "@/lib/backups/files";
import { claimDueTask, claimTaskNow, completeTask, noteUnrecordedRun, releaseInterruptedTasks, taskNotice, TASK_LIMITS, withTaskOwnership, type ClaimedTask, type TaskOutcome } from "@/lib/scheduler/jobs";
import { raiseNotice } from "@/lib/scheduler/notices";
import { runBackgroundDataOperation } from "@/lib/server/data-operations";
import { ApiError } from "@/lib/server/api-error";
import { pruneScheduledHistory, scheduledErrorCode } from "@/lib/scheduler/history";
import { isTaskTurnSettling } from "@/lib/chat/live-turns";
import { awaitsApproval } from "@/lib/conversations/query";
import { admitBackgroundRun } from "@/lib/models/call-controls";
import { interfaceLocale, wordTask } from "@/lib/scheduler/task-wording";
import { announceConversationsChanged, announceSchedulerChange } from "@/lib/conversations/events";

import { t } from "@/lib/locale";
/*
 * Carrying out a task that is due.
 *
 * A prompt is one turn in the task's own conversation, with the tools and
 * permissions that conversation has. Every run continues the same conversation,
 * so what the task did last time is there for it to read, and the user finds
 * all of it in one place. The built-in actions involve no model.
 */

/** How stale a backup may get before a reminder is worth raising. */
export const BACKUP_REMINDER_AFTER_DAYS = 7;

async function runBackupReminder(now: Date): Promise<TaskOutcome> {
  // The reminder is about backups this workspace created, which are files on
  // disk. A backup the user downloaded and keeps elsewhere does not age here,
  // and counting it would silence a reminder the workspace still needs.
  const backups = (await listBackupFiles()).filter((file) => isArchiveExtension(file.extension));
  const newest = backups[0];
  const ageDays = newest ? (now.getTime() - Date.parse(newest.createdAt)) / (24 * 60 * 60 * 1000) : Infinity;
  // Raised when a backup is actually due. Raising it on every run would leave an
  // unread reminder standing over a backup taken the day before.
  if (Number.isFinite(ageDays) && ageDays <= BACKUP_REMINDER_AFTER_DAYS) return { status: "succeeded" };
  const detail = Number.isFinite(ageDays) ? `No backup for ${Math.floor(ageDays)} days.` : "No backup has been created yet.";
  // Raised into the app rather than only onto the screen, so a notification the
  // system refuses still leaves the message somewhere the user can find it.
  await raiseNotice({ kind: "backupReminder", title: "backup-due", detail, href: settingsHref("backups"), fingerprint: "backup-reminder" });
  return { status: "succeeded" };
}

async function runScheduledBackup(): Promise<TaskOutcome> {
  try {
    // A backup reads the one database and media store for as long as it takes.
    // It holds the read gate rather than the exclusive one, so a conversation in
    // progress cannot cost the user a backup, and a restore can neither overlap
    // it nor begin while it runs.
    const created = await createAccountBackup();
    // A successful backup clears the reminder rather than replacing it.
    const cleared = await db.appNotice.updateMany({ where: { fingerprint: "backup-reminder", readAt: null }, data: { readAt: new Date() } })
      .catch(() => { console.error("scheduler.notice.update_failed"); });
    if (cleared && cleared.count) announceSchedulerChange("notices");
    return { status: "succeeded", backupId: created.id };
  } catch (error) {
    // A failure is recorded and the task continues. One that stopped itself on
    // the first error would go quiet exactly when the user most needs to know
    // backups are failing.
    await raiseNotice({ kind: "backupReminder", title: "backup-failed", detail: scheduledErrorCode(error), href: settingsHref("backups"), fingerprint: "backup-reminder" })
      .catch(() => { console.error("scheduler.notice.write_failed"); });
    return { status: "failed", error: scheduledErrorCode(error) };
  }
}

/**
 * The task's one conversation, started the first time it is needed or after the
 * user deleted it.
 *
 * Whether it uses long-term memory is the task's choice, off unless the user
 * turned it on: a task repeats the same instruction on its own, and what it
 * says is not something the user said about themselves.
 */
async function taskConversation(task: ClaimedTask, signal: AbortSignal): Promise<string> {
  const current = await db.scheduledJob.findUnique({ where: { id: task.id }, select: { chatId: true } });
  if (current?.chatId) return current.chatId;
  const { createChat } = await import("@/lib/chat/store");
  signal.throwIfAborted();
  // While linked, the task owns this setting. Deleting it copies the latest choice.
  const chat = await createChat({ title: task.title, ephemeral: !task.usesMemory });
  // Kept only while the task still has none, so two runs cannot each leave one behind.
  const kept = await db.scheduledJob.updateMany({ where: { id: task.id, chatId: null }, data: { chatId: chat.id } });
  if (kept.count === 1) {
    announceSchedulerChange("tasks");
    return chat.id;
  }
  await db.chat.delete({ where: { id: chat.id } }).catch(() => null);
  const winner = await db.scheduledJob.findUnique({ where: { id: task.id }, select: { chatId: true } });
  if (!winner?.chatId) throw new ApiError({ code: "NOT_FOUND", message: t("server.tasks.notFound") });
  return winner.chatId;
}

/**
 * What a late run is told, with the request's other reference data: when it
 * was due, how late it is, and how many later times passed. A brief written
 * three hours late, or after a week away, can then say so and cover the gap
 * rather than describe the day as if it were still morning.
 */
export function lateRunNote(task: ClaimedTask, now = new Date()): string | null {
  if (!task.late || !task.scheduledFor) return null;
  const due = new Intl.DateTimeFormat("en-CA", { timeZone: task.timeZone, dateStyle: "short", timeStyle: "short", hourCycle: "h23" }).format(task.scheduledFor);
  const minutes = Math.round((now.getTime() - task.scheduledFor.getTime()) / 60_000);
  const missed = task.missedBefore ? ` ${task.missedBefore} later scheduled time(s) of this task also passed; they will not run separately, so this run stands in for them.` : "";
  return `Scheduled task run: this run was due at ${due} (${task.timeZone}) and is starting about ${minutes} minutes late, because RiA was not running or the task could not start at the time.${missed}`;
}

async function runPrompt(task: ClaimedTask, signal: AbortSignal): Promise<TaskOutcome> {
  if (!task.prompt) return { status: "failed", error: "VALIDATION_ERROR" };
  const note = lateRunNote(task);
  const existing = (await db.scheduledJob.findUnique({ where: { id: task.id }, select: { chatId: true } }))?.chatId ?? null;
  signal.throwIfAborted();
  // An approval still open from the last run is the user's to answer. Sending
  // another message past it would leave that request unanswered in the middle
  // of the conversation, so this run says it is waiting and does nothing else.
  if (existing && await reconcileTaskApproval(task.id, existing)) {
    return { status: "waiting_approval", chatId: existing };
  }
  // A run that started on its own takes a place in the day's background
  // allowance before anything is sent; one the user started is theirs to pay for.
  const background = task.trigger === "scheduled";
  signal.throwIfAborted();
  if (background && !(await admitBackgroundRun()).admitted) {
    return { status: "skipped", error: "BACKGROUND_LIMIT", ...(existing ? { chatId: existing } : {}) };
  }
  signal.throwIfAborted();
  // The poller and approval reconciliation also run on an idle desktop. Load
  // the turn executor only for an admitted prompt, before creating its chat.
  const { runTaskWithReports } = await import("@/lib/chat/unattended");
  signal.throwIfAborted();
  const chatId = existing ?? await taskConversation(task, signal);
  if (signal.aborted) return { status: "failed", error: "ABORTED", chatId };
  const outcome = await runTaskWithReports({ chatId, taskRunId: task.runId, text: task.prompt, signal,
    callSource: background ? "scheduled" : "chat", ...(note ? { requestNote: note } : {}) });
  const status = outcome.status === "succeeded" && (outcome.delivery === "blocked" || outcome.delivery === "unverified")
    ? "unverified" : outcome.status;
  return { status, chatId, ...(status === "failed" ? { error: outcome.errorCode ?? "INTERNAL_ERROR" } : {}) };
}

/**
 * Tasks that stopped for an approval the user has since answered.
 *
 * The conversation is the record of whether a request is still open: the user
 * answers it there, or gives it up, or moves on with another message. A task
 * left saying "needs approval" after that would be describing a conversation
 * that is no longer in that state, and its notice would stay unread for nothing.
 */
async function reconcileTaskApproval(jobId: string | null, chatId: string, lastRunAt?: Date | null): Promise<boolean> {
  const result = await db.$transaction(async tx => {
    if (await awaitsApproval(chatId, tx)) return { waiting: true };
    // Claiming the next invocation already changed the job to running. Close
    // the previous waits before this invocation can ask for a new approval.
    const history = await tx.scheduledRun.updateMany({ where: { jobId, chatId, status: "waiting_approval" }, data: { status: "approval_closed" } });
    const settled = jobId === null || lastRunAt === undefined ? null : await tx.scheduledJob.updateMany({
      where: { id: jobId, chatId, lastRunAt, lastStatus: "waiting_approval" }, data: { lastStatus: "approval_closed", lastError: null },
    });
    if (!history.count && !settled?.count) return { waiting: false };
    const owner = jobId === null ? { kind: "taskRun", href: `/chat?conversationId=${chatId}` } : { fingerprint: `task:${jobId}` };
    const notices = await tx.appNotice.updateMany({ where: { ...owner, title: "task-needs-approval", readAt: null }, data: { readAt: new Date() } });
    return { waiting: false, changed: true, notices: notices.count };
  });
  if (result.changed) announceSchedulerChange("tasks");
  if (result.notices) announceSchedulerChange("notices");
  return result.waiting;
}

export async function settleAnsweredApprovals(chatId?: string): Promise<void> {
  const waiting = await db.scheduledJob.findMany({ where: {
    chatId: chatId ?? { not: null },
    OR: [{ lastStatus: "waiting_approval" }, { runs: { some: { status: "waiting_approval" } } }],
  }, select: { id: true, chatId: true, lastRunAt: true } });
  for (const task of waiting) {
    if (task.chatId) await reconcileTaskApproval(task.id, task.chatId, task.lastRunAt);
  }
  // Deleting a task leaves its conversation and pending request answerable.
  const detached = await db.scheduledRun.findMany({
    where: { jobId: null, chatId: chatId ?? { not: null }, status: "waiting_approval" },
    distinct: ["chatId"], select: { chatId: true },
  });
  for (const run of detached) {
    if (run.chatId) await reconcileTaskApproval(null, run.chatId);
  }
}

type TaskExecution = { runId: string; controller: AbortController; interruptible: boolean };
const shared = globalThis as typeof globalThis & {
  schedulerTimer?: ReturnType<typeof setInterval>;
  /** Looks for due tasks again at once, rather than at the next poll. */
  schedulerWake?: () => void;
  /** What stops each task that is running, by task id. */
  taskRuns?: Map<string, TaskExecution>;
  /** The built-in actions run one after another: two backups at once would be two archives of the same thing. */
  builtInQueue?: Set<() => void>;
};
const running = () => shared.taskRuns ??= new Map<string, TaskExecution>();

/** The first entry owns the built-in operation. Cancellation removes a waiter
 * immediately. Once an archive or reminder starts it must finish its write. */
function queued<T>(execution: TaskExecution, work: () => Promise<T>): Promise<T> {
  const queue = shared.builtInQueue ??= new Set<() => void>();
  const { signal } = execution.controller;
  return new Promise<T>((resolve, reject) => {
    function cancel() {
      queue.delete(begin);
      reject(signal.reason);
    }
    function begin() {
      signal.removeEventListener("abort", cancel);
      execution.interruptible = false;
      void work().then(resolve, reject).finally(() => {
        queue.delete(begin);
        queue.values().next().value?.();
      });
    }
    signal.throwIfAborted();
    queue.add(begin);
    if (queue.size === 1) begin();
    else signal.addEventListener("abort", cancel, { once: true });
  });
}

/** Runs a claimed task to its end and records the result. Never throws. */
async function execute(claimed: ClaimedTask, now: Date): Promise<TaskOutcome> {
  const started = Date.now();
  const controller = new AbortController();
  const execution = { controller, runId: claimed.runId, interruptible: true };
  running().set(claimed.id, execution);
  let task = claimed;
  let outcome: TaskOutcome;
  try {
    // Worded once, in the interface language as it is now: its name for the
    // conversation and the notice, its prompt for the model.
    task = wordTask(claimed, await interfaceLocale());
    controller.signal.throwIfAborted();
    // A late run of a task set not to catch up does nothing: its time has
    // passed, and it waits for the next one. The user is told it was missed.
    if (task.late && !task.catchUp) {
      const chatId = (await db.scheduledJob.findUnique({ where: { id: task.id }, select: { chatId: true } }))?.chatId ?? null;
      outcome = { status: "missed", ...(chatId ? { chatId } : {}) };
    } else outcome = task.kind === "prompt" ? await runPrompt(task, controller.signal)
      : task.kind === "scheduledBackup" ? await queued(execution, runScheduledBackup)
      : task.kind === "backupReminder" ? await queued(execution, () => runBackupReminder(now))
      // A kind this version does not know is skipped, not guessed at, and is
      // recorded so it is not picked up again on every poll.
      : { status: "failed", error: "UNSUPPORTED_KIND" };
    if (controller.signal.aborted) outcome = { status: "failed", error: "ABORTED", chatId: outcome.chatId };
  } catch (error) {
    outcome = { status: "failed", error: controller.signal.aborted ? "ABORTED" : scheduledErrorCode(error) };
  } finally {
    execution.interruptible = false;
  }
  const finishedAt = new Date(now.getTime() + Math.max(0, Date.now() - started));
  let recorded = false;
  try {
    recorded = await completeTask(task.id, outcome, finishedAt, task.runId, taskNotice(task, outcome));
  } catch {
    console.error("scheduler.complete.failed");
    // The invocation may already have performed its work. Close only the
    // still-open claim as failed, without running the operation again.
    outcome = { ...outcome, status: "failed", error: "OUTCOME_UNKNOWN" };
    recorded = await completeTask(task.id, outcome, finishedAt, task.runId, taskNotice(task, outcome))
      .catch(() => {
        console.error("scheduler.complete.unrecorded");
        noteUnrecordedRun(task.runId, task.id, outcome.backupId);
        return false;
      });
  } finally {
    if (running().get(task.id) === execution) running().delete(task.id);
    announceConversationsChanged();
  }
  if (!recorded) return { status: "failed", error: "OUTCOME_UNKNOWN" };
  return outcome;
}

type Started = { task: ClaimedTask; finished: Promise<TaskOutcome> };

/**
 * Claims a task and starts it, answering as soon as it has started.
 *
 * The run holds the workspace's read gate until it ends, so a restore can
 * neither overlap it nor begin while it is saving an answer.
 */
function start(claim: () => Promise<ClaimedTask | null>, now: Date): Promise<Started | null> {
  return new Promise((resolve, reject) => {
    runBackgroundDataOperation(() => withTaskOwnership(async () => {
      const task = await claim();
      if (!task) { resolve(null); return; }
      announceConversationsChanged();
      announceSchedulerChange("tasks");
      const finished = execute(task, now);
      resolve({ task, finished });
      await finished;
    }), { kind: "scheduler" }).catch(reject);
  });
}

/**
 * Starts one task that is due, if any. With `prompts: false` only built-in
 * actions are taken and due prompts stay due. Null while a restore owns the
 * workspace: the next poll looks again.
 */
export async function startDueTask(now = new Date(), options: { prompts?: boolean } = {}): Promise<Started | null> {
  try {
    return await start(() => claimDueTask(now, options), now);
  } catch (error) {
    if (error instanceof ApiError && error.code === "SERVICE_UNAVAILABLE") return null;
    throw error;
  }
}

/** Runs one task that is due to its end. */
export async function runDueTask(now = new Date()): Promise<{ task: ClaimedTask; outcome: TaskOutcome } | null> {
  const started = await startDueTask(now);
  return started ? { task: started.task, outcome: await started.finished } : null;
}

/** Starts a task now because the user asked: its calls go first, as the person's do. */
export async function startTaskNow(id: string, now = new Date()): Promise<Started> {
  return (await start(async () => {
    await releaseInterruptedTasks(now, id);
    return claimTaskNow(id, now);
  }, now))!;
}

/** Stops a task that is running. Its run is recorded as stopped; what it had already done stays done. */
export function stopTask(id: string, runId: string): boolean | "finishing" {
  const execution = running().get(id);
  if (!execution || execution.runId !== runId) return false;
  if (execution.controller.signal.aborted) return true;
  if (!execution.interruptible || isTaskTurnSettling(runId)) return "finishing";
  execution.controller.abort();
  return true;
}

/**
 * The poller the desktop service runs.
 *
 * Each look starts every task that has come due and waits for none of them: a
 * prompt can take minutes, and a backup due meanwhile should not wait behind
 * it. Their model calls queue behind the person's for the call places (see
 * call-slots). It never throws, because a background timer that dies on the
 * first error stops every later task silently.
 */
export function startScheduler(options: { now?: () => Date } = {}) {
  const readNow = options.now ?? (() => new Date());
  let pruneOnStart = true;
  let looking = false;
  // A wake that arrives mid-look is not lost: the look goes round once more.
  let again = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  return {
    async tick(): Promise<void> {
      if (looking) { again = true; return; }
      looking = true;
      try {
        do {
          again = false;
          // Recheck on every poll, even with no work due. A failed startup
          // write or an approval answered without opening Tasks can recover.
          await runBackgroundDataOperation(async () => {
            await releaseInterruptedTasks(readNow()).catch(() => console.error("scheduler.recovery.failed"));
            await settleAnsweredApprovals().catch(() => console.error("task.approval.settle_failed"));
            if (pruneOnStart) {
              try {
                await db.$transaction(tx => pruneScheduledHistory(tx, readNow()));
                pruneOnStart = false;
              } catch { console.error("scheduler.history.prune_failed"); }
            }
          }, { kind: "scheduler" });
          while (await startDueTask(readNow()));
        } while (again);
      } catch {
        // Swallowed on purpose: the next look is the retry, and an unhandled
        // rejection here would take the process with it.
      } finally {
        looking = false;
      }
    },
    start(): void {
      if (timer) return;
      // Process-wide, because `register()` can run more than once in a process
      // and two schedulers would be two sets of claims for the same tasks. The
      // live timer itself is the marker, not a flag: a flag at module scope is
      // cleared by the next evaluation of this module while the first timer is
      // still running, and the next start would add a second one.
      if (shared.schedulerTimer) return;
      void this.tick();
      timer = setInterval(() => void this.tick(), TASK_LIMITS.pollIntervalMs);
      shared.schedulerTimer = timer;
      shared.schedulerWake = () => void this.tick();
      // The timer must not be what keeps the process alive. A service that is
      // shutting down should be able to exit with a task pending.
      timer.unref?.();
    },
    stop(): void {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
      shared.schedulerTimer = undefined;
      shared.schedulerWake = undefined;
    }
  };
}
