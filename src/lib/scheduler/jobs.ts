import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "@/db";
import { checkedWrite, type WriteAccess } from "@/db/checked-write";
import { ApiError } from "@/lib/server/api-error";
import { dataRequestContext } from "@/lib/server/data-operations";
import { LATE_AFTER_MS, pruneScheduledHistory } from "@/lib/scheduler/history";
import { raiseNotice } from "@/lib/scheduler/notices";
import { isTimeZone, nextCronOccurrence, parseCron, parseRunTime } from "@/lib/scheduler/cron";
import { interfaceLocale, isWordedTemplate, wordTask, WORDED_TEMPLATES } from "@/lib/scheduler/task-wording";
import { modelRefKey, modelRefSchema, type ModelRef } from "@/lib/models/preferences-schema";
import { getModelPreferences, modelForCall } from "@/lib/models/preferences";
import { assertSelectableWorkspace } from "@/lib/local-files/workspace";
import { approvalRuleSchema, readApprovalRule, type ApprovalRule } from "@/lib/approvals/rules";
import { readTaskEffort, readTaskNotify, taskEffortSchema, taskNotifySchema, taskNotifies, type TaskEffort, type TaskNotify } from "@/lib/scheduler/task-settings";
import { announceConversationsChanged, announceSchedulerChange } from "@/lib/conversations/events";

import { t } from "@/lib/locale";
/*
 * Tasks: work the user asked to happen at a time, without being present.
 *
 * A task is a prompt the model carries out in the task's own conversation, or
 * one of the built-in actions that involve no model at all (a backup, a
 * reminder that one is due). It runs once at a chosen time, or repeats on a
 * cron expression read in the task's time zone.
 *
 * Three rules shape everything here:
 *
 * - Nothing runs until it is switched on. A background process that starts on
 *   its own is one the user did not ask for.
 * - A due task is claimed, not merely seen. The claim changes the row it
 *   matched on, so the same task cannot be running twice.
 * - A machine that was asleep catches up **once**. The next run is recomputed
 *   from the current time rather than advanced occurrence by occurrence, so a
 *   laptop opened after a week owes one run, not seven.
 */

export const TASK_LIMITS = {
  /** Tasks in the workspace. */
  tasks: 200,
  /** How often the poller looks. */
  pollIntervalMs: 60_000,
  lateAfterMs: LATE_AFTER_MS,
  /** Missed times counted for one run; a task due every minute for a week would otherwise be counted ten thousand times over. */
  missedCountLimit: 1000,
} as const;

export const TASK_KINDS = ["prompt", "scheduledBackup", "backupReminder"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

const titleSchema = z.string().trim().min(1).max(120);
// Empty means "the template's name", for a task made from one.
const templateTitleSchema = z.string().trim().max(120);
const promptSchema = z.string().trim().min(1).max(20_000);
const cronSchema = z.string().trim().min(1).max(200).refine(value => parseCron(value) !== null, "Invalid cron expression");
const timeZoneSchema = z.string().min(1).max(100).refine(isTimeZone, "Invalid IANA time zone");
const runAtSchema = z.string().trim().min(1).max(40);
/** Null follows the default chat model at the time of each turn. */
const taskModelSchema = modelRefSchema.nullable();
const workspaceSchema = z.string().trim().min(1).max(200).nullable();

/** Creation. A task repeats on `cron`, runs once at `runAt`, or, with neither, runs only when started by hand. */
export const taskInputSchema = z.strictObject({
  kind: z.enum(TASK_KINDS).default("prompt"),
  /** The template a prompt task was made from; its empty name and missing prompt are worded from it. */
  template: z.enum(WORDED_TEMPLATES).optional(),
  title: templateTitleSchema,
  prompt: promptSchema.nullable().optional(),
  // Off unless the caller says otherwise, so a form that forgets the switch
  // makes a task that does nothing rather than one that starts on its own.
  enabled: z.boolean().default(false),
  cron: cronSchema.nullable().optional(),
  runAt: runAtSchema.nullable().optional(),
  timeZone: timeZoneSchema,
  // A time that passed while RiA could not run it still runs once, unless the user says otherwise.
  catchUp: z.boolean().default(true),
  // What every turn in the task's conversation uses. A built-in action has neither.
  model: taskModelSchema.default(null),
  workspaceGrantId: workspaceSchema.default(null),
  // What the turns may do in the folder without asking; a run stops at the first approval under "ask".
  approvalRule: approvalRuleSchema.default("ask"),
  // A task repeats an instruction by itself, which is not something the user said about themselves.
  usesMemory: z.boolean().default(false),
  notify: taskNotifySchema.default("all"),
  reasoningEffort: taskEffortSchema.default(null),
});

/** Every field optional: a change may touch one thing about a task. Whether the
 * result is coherent depends on the stored row, so `updateTask` checks the
 * merged task rather than the patch. */
export const taskPatchSchema = z.strictObject({
  title: templateTitleSchema.optional(),
  /** Null hands the prompt back to the task's template. */
  prompt: promptSchema.nullable().optional(),
  enabled: z.boolean().optional(),
  cron: cronSchema.nullable().optional(),
  runAt: runAtSchema.nullable().optional(),
  timeZone: timeZoneSchema.optional(),
  catchUp: z.boolean().optional(),
  model: taskModelSchema.optional(),
  workspaceGrantId: workspaceSchema.optional(),
  approvalRule: approvalRuleSchema.optional(),
  usesMemory: z.boolean().optional(),
  notify: taskNotifySchema.optional(),
  reasoningEffort: taskEffortSchema.optional(),
}).refine(value => Object.keys(value).length > 0, "At least one field is required");

export type TaskInput = z.input<typeof taskInputSchema>;
export type TaskPatch = z.infer<typeof taskPatchSchema>;

export type TaskView = {
  id: string;
  kind: string;
  /** Empty while the task uses its template's name. */
  title: string;
  /** Null while the task uses its template's prompt. */
  prompt: string | null;
  template: string | null;
  enabled: boolean;
  cron: string | null;
  timeZone: string;
  chatId: string | null;
  /** Null for a task that runs only when started by hand. */
  nextRunAt: string | null;
  /** A completed one-time occurrence keeps its date for display. */
  timeConsumed?: true;
  lastRunAt: string | null;
  lastStatus: string | null;
  runningRunId?: string;
  lastError: string | null;
  catchUp: boolean;
  /** The model the task's turns use; null follows the default chat model. */
  model: ModelRef | null;
  /** The folder the task's turns work in; null for none. */
  workspaceGrantId: string | null;
  approvalRule: ApprovalRule;
  usesMemory: boolean;
  notify: TaskNotify;
  /** Null follows the app's reasoning setting. */
  reasoningEffort: TaskEffort | null;
};

const taskSelect = {
  runs: { where: { status: "running" }, select: { id: true }, take: 1 },
  id: true, kind: true, title: true, prompt: true, template: true, enabled: true, cron: true, timeZone: true, chatId: true, catchUp: true,
  nextRunAt: true, scheduleClaimed: true, lastRunAt: true, lastStatus: true, lastError: true, modelProvider: true, modelId: true, workspaceGrantId: true,
  approvalRule: true, usesMemory: true, notify: true, reasoningEffort: true,
} as const;

type TaskRow = Prisma.ScheduledJobGetPayload<{ select: typeof taskSelect }>;

/** A stored model reference, or null when either half is missing. */
export function taskModel(row: { modelProvider: string | null; modelId: string | null }): ModelRef | null {
  const parsed = row.modelProvider && row.modelId ? modelRefSchema.safeParse({ providerId: row.modelProvider, modelId: row.modelId }) : null;
  return parsed?.success ? parsed.data : null;
}

function usedOneTime(task: Pick<TaskRow, "enabled" | "cron" | "nextRunAt" | "scheduleClaimed" | "lastRunAt">) {
  return !task.enabled && !task.cron && task.nextRunAt !== null
    && (task.scheduleClaimed ?? (task.lastRunAt !== null && task.nextRunAt <= task.lastRunAt));
}

function toView(task: TaskRow): TaskView {
  const { modelProvider, modelId, runs, scheduleClaimed: _claimed, ...row } = task;
  return {
    ...(usedOneTime(task) ? { timeConsumed: true } : {}),
    ...(row.lastStatus === "running" && runs.length ? { runningRunId: runs[0].id } : {}),
    ...row, model: taskModel({ modelProvider, modelId }), nextRunAt: row.nextRunAt?.toISOString() ?? null, lastRunAt: row.lastRunAt?.toISOString() ?? null,
    approvalRule: readApprovalRule(row.approvalRule), notify: readTaskNotify(row.notify), reasoningEffort: readTaskEffort(row.reasoningEffort),
  };
}

type TurnSettings = { model?: ModelRef | null; workspaceGrantId?: string | null; approvalRule?: ApprovalRule; usesMemory?: boolean; notify?: TaskNotify; reasoningEffort?: TaskEffort | null };

/**
 * What a task decides about its turns, stored once checked. A model must be
 * one added for chat, and a folder one that is granted, so a task cannot be
 * saved pointing at something its first run would be refused. A built-in
 * action has no turns, so it takes none of these beyond their defaults.
 */
async function turnSettings(kind: string, patch: TurnSettings) {
  const data: { modelProvider?: string | null; modelId?: string | null; workspaceGrantId?: string | null; approvalRule?: string; usesMemory?: boolean; notify?: string; reasoningEffort?: string | null } = {};
  const builtIn = kind !== "prompt";
  if (builtIn && ((patch.approvalRule && patch.approvalRule !== "ask") || patch.usesMemory || (patch.notify && patch.notify !== "all") || patch.reasoningEffort)) {
    throw invalid("A built-in action has no conversation to set this for");
  }
  if (patch.approvalRule !== undefined) data.approvalRule = patch.approvalRule;
  if (patch.usesMemory !== undefined) data.usesMemory = patch.usesMemory;
  if (patch.notify !== undefined) data.notify = patch.notify;
  if (patch.reasoningEffort !== undefined) data.reasoningEffort = patch.reasoningEffort;
  if (patch.model !== undefined) {
    if (patch.model && kind !== "prompt") throw invalid("A built-in action uses no model");
    if (patch.model && !modelForCall(await getModelPreferences(), "chat", patch.model)) throw invalid("Choose a model added for chat");
    data.modelProvider = patch.model?.providerId ?? null;
    data.modelId = patch.model?.modelId ?? null;
  }
  if (patch.workspaceGrantId !== undefined) {
    if (patch.workspaceGrantId && kind !== "prompt") throw invalid("A built-in action uses no folder");
    await assertSelectableWorkspace(patch.workspaceGrantId);
    data.workspaceGrantId = patch.workspaceGrantId;
  }
  return data;
}

const invalid = (message: string) => new ApiError({ code: "VALIDATION_ERROR", message });

/**
 * When a schedule next fires.
 *
 * A request that names no time that will ever come is refused here, where the
 * caller can be told, rather than stored as a task that silently never runs.
 */
function firstRun(schedule: { cron: string | null; runAt?: string | null; timeZone: string }, now: Date): Date {
  // Callers ask only for a schedule that names a time; a task run only by hand has none.
  if (schedule.cron) {
    const next = nextCronOccurrence(schedule.cron, schedule.timeZone, now);
    if (!next) throw invalid("This schedule never occurs");
    return next;
  }
  const at = schedule.runAt ? parseRunTime(schedule.runAt, schedule.timeZone) : null;
  if (!at) throw invalid("A task that runs once needs a date and time that exists in its time zone");
  return at;
}

export async function listTasks(): Promise<TaskView[]> {
  const rows = await db.scheduledJob.findMany({ orderBy: [{ createdAt: "desc" }, { id: "asc" }], select: taskSelect });
  return rows.map(toView);
}

export async function getTask(id: string): Promise<TaskView | null> {
  const row = await db.scheduledJob.findUnique({ where: { id }, select: taskSelect });
  return row ? toView(row) : null;
}

export async function createTask(raw: TaskInput, now = new Date(), access?: WriteAccess): Promise<TaskView> {
  const input = taskInputSchema.parse(raw);
  const template = input.kind === "prompt" && input.template ? input.template : null;
  if (input.kind !== "prompt" && input.template) throw invalid("Only a prompt task is made from a wording template");
  if (input.kind === "prompt" && !input.prompt && !template) throw invalid("A task needs a prompt");
  if (input.kind !== "prompt" && input.prompt) throw invalid("A built-in action takes no prompt");
  if (!input.title && !template) throw invalid("A task needs a name");
  if (input.cron && input.runAt) throw invalid("Give either a repeating schedule or a time to run once");
  // With neither a repeat nor a time, the task runs only when started by hand.
  const manual = !input.cron && !input.runAt;
  const nextRunAt = manual ? null : firstRun({ cron: input.cron ?? null, runAt: input.runAt, timeZone: input.timeZone }, now);
  // A time already gone would run the moment the task is saved, which is not
  // what choosing a time means.
  if (!input.cron && nextRunAt && nextRunAt.getTime() < now.getTime()) throw invalid("The time to run has already passed");
  const settings = await turnSettings(input.kind, input);
  const row = await checkedWrite(access, async tx => {
    if (await tx.scheduledJob.count() >= TASK_LIMITS.tasks) throw invalid(t("tasks.error.tooMany"));
  }, tx => tx.scheduledJob.create({
    data: {
      kind: input.kind, title: input.title, template, prompt: input.kind === "prompt" ? input.prompt ?? null : null,
      enabled: input.enabled, cron: input.cron ?? null, timeZone: input.timeZone, nextRunAt, catchUp: input.catchUp, ...settings,
    },
    select: taskSelect,
  }));
  announceConversationsChanged();
  announceSchedulerChange("tasks");
  return toView(row);
}

export async function updateTask(id: string, patch: TaskPatch, now = new Date()): Promise<TaskView | null> {
  const existing = await db.scheduledJob.findUnique({ where: { id }, select: taskSelect });
  if (!existing) return null;
  if (patch.prompt !== undefined && existing.kind !== "prompt") throw invalid("A built-in action takes no prompt");
  // Only a task made from a template can hand its name or prompt back to it.
  if (patch.title === "" && !isWordedTemplate(existing.template)) throw invalid("A task needs a name");
  if (patch.prompt === null && !isWordedTemplate(existing.template)) throw invalid("A task needs a prompt");
  if (patch.cron && patch.runAt) throw invalid("Give either a repeating schedule or a time to run once");
  // Naming a time to run once ends a repeat, and a repeat replaces a single
  // time. Clearing both says the task runs only when started by hand.
  const manual = patch.cron === null && patch.runAt === null;
  const cron = patch.runAt || manual ? null : patch.cron === undefined ? existing.cron : patch.cron;
  const timeZone = patch.timeZone ?? existing.timeZone;
  // Only a change to *when* it fires re-anchors what is owed. A pause, a
  // resume, or an edit that sends the same schedule back does not: recomputing
  // then would push a run that was already due out to its next time, with
  // nothing in the interface to say so.
  const onceAt = patch.runAt ? firstRun({ cron: null, runAt: patch.runAt, timeZone }, now) : null;
  const movedInTime = manual ? existing.nextRunAt !== null : cron !== existing.cron || (cron !== null && timeZone !== existing.timeZone)
    || (onceAt !== null && (existing.cron !== null || onceAt.getTime() !== existing.nextRunAt?.getTime()));
  let nextRunAt = existing.nextRunAt;
  if (movedInTime) {
    nextRunAt = manual ? null : onceAt ?? firstRun({ cron, timeZone }, now);
    if (!cron && nextRunAt && nextRunAt.getTime() < now.getTime()) throw invalid("The time to run has already passed");
  }
  // A task that already ran once has no time left to run at. Switching it back
  // on without choosing one would run it at once, unasked.
  const resumeTime = patch.enabled === true && !existing.enabled && !cron ? nextRunAt : null;
  if (resumeTime && (resumeTime < now || (!movedInTime && usedOneTime(existing)))) {
    throw invalid("Choose a new time before switching this task on");
  }
  const previous = taskModel(existing);
  const sameModel = previous && patch.model && modelRefKey(previous) === modelRefKey(patch.model);
  const settings = await turnSettings(existing.kind, sameModel ? { ...patch, model: undefined } : patch);
  // A full form may echo the schedule while settlement advances the next
  // occurrence or disables a one-time task. Only persist actual changes.
  const toggled = patch.enabled !== undefined && patch.enabled !== existing.enabled;
  const rescheduled = movedInTime || cron !== existing.cron || timeZone !== existing.timeZone;
  const row = await db.$transaction(async tx => {
    const changed = await tx.scheduledJob.updateMany({
      where: {
        id,
        // The transition below must be based on the setting we actually replace.
        ...(patch.usesMemory === undefined ? {} : { usesMemory: existing.usesMemory }),
        // A deliberate schedule edit was validated against this exact schedule.
        ...(rescheduled || toggled ? {
          cron: existing.cron, timeZone: existing.timeZone, nextRunAt: existing.nextRunAt, enabled: existing.enabled,
        } : {}),
        ...(resumeTime && !movedInTime ? { scheduleClaimed: existing.scheduleClaimed } : {}),
      },
      data: {
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.prompt === undefined ? {} : { prompt: patch.prompt }),
        ...(toggled ? { enabled: patch.enabled } : {}),
        ...(patch.catchUp === undefined ? {} : { catchUp: patch.catchUp }),
        ...settings,
        ...(rescheduled ? { cron, timeZone, nextRunAt } : {}),
        // A new time belongs to the next invocation, including if a run
        // started after this form read its snapshot.
        ...(movedInTime ? { scheduleClaimed: false } : {}),
      },
    });
    const current = await tx.scheduledJob.findUnique({ where: { id }, select: taskSelect });
    if (!current) return null;
    if (!changed.count && (rescheduled || toggled || patch.usesMemory !== undefined)) throw new ApiError({ code: "CONFLICT", message: t("tasks.saveFailed") });
    // Memory switched back on reads nothing said while it was off, as in any conversation.
    if (patch.usesMemory === true && !existing.usesMemory && current.chatId) {
      await tx.chat.updateMany({ where: { id: current.chatId }, data: { memoryResumedAt: now } });
    }
    return current;
  });
  if (!row) return null;
  announceConversationsChanged();
  announceSchedulerChange("tasks");
  return toView(row);
}

export async function deleteTask(id: string): Promise<{ deleted: boolean }> {
  // The conversation is kept: what the task did there is the user's to read or delete.
  const deleted = await db.$transaction(async tx => {
    const task = await tx.scheduledJob.findUnique({ where: { id }, select: { chatId: true, usesMemory: true, lastStatus: true } });
    if (!task) return false;
    if (task.lastStatus === "running") throw new ApiError({ code: "CONFLICT", message: t("tasks.error.running") });
    await tx.scheduledJob.delete({ where: { id } });
    if (task.chatId) await tx.chat.update({ where: { id: task.chatId }, data: { ephemeral: !task.usesMemory } });
    return true;
  });
  if (deleted) {
    announceConversationsChanged();
    announceSchedulerChange("tasks");
  }
  return { deleted };
}

export type ClaimedTask = {
  id: string; kind: string; title: string; prompt: string | null; template: string | null; timeZone: string; runId: string; requestId: string; trigger: "scheduled" | "manual";
  /** For a run that started on its own: the time it was due, and whether it starts too long after it. */
  scheduledFor: Date | null;
  late: boolean;
  /** Later times of the same task that passed before this run could start. */
  missedBefore: number;
  catchUp: boolean;
  /** Whether a conversation started for the task begins with memory on. */
  usesMemory: boolean;
  notify: TaskNotify;
};

/**
 * How many times a schedule names after `after` and up to `until`: the times
 * that passed without a run of their own. Counted up to a bound.
 */
export function countOccurrences(cron: string | null, timeZone: string, after: Date, until: Date): number {
  if (!cron) return 0;
  let count = 0;
  let next = nextCronOccurrence(cron, timeZone, new Date(after.getTime() + 1));
  while (next && next.getTime() <= until.getTime() && count < TASK_LIMITS.missedCountLimit) {
    count += 1;
    next = nextCronOccurrence(cron, timeZone, new Date(next.getTime() + 1));
  }
  return count;
}

type ClaimSource = { id: string; kind: string; title: string; prompt: string | null; template: string | null; timeZone: string; cron: string | null; nextRunAt: Date | null; catchUp: boolean; usesMemory: boolean; notify: string };
const claimSelect = { id: true, kind: true, title: true, prompt: true, template: true, timeZone: true, cron: true, nextRunAt: true, catchUp: true, usesMemory: true, notify: true } as const;

// The null branch is explicit because SQLite treats `!= NULL` as unknown, so a
// task that has never run would otherwise match no claim at all.
const notRunning = { OR: [{ lastStatus: null }, { lastStatus: { not: "running" } }] };

async function openRun(tx: Prisma.TransactionClient, task: ClaimSource, trigger: "scheduled" | "manual", now: Date): Promise<ClaimedTask> {
  const scheduledFor = trigger === "scheduled" ? task.nextRunAt : null;
  const missedBefore = scheduledFor ? countOccurrences(task.cron, task.timeZone, scheduledFor, now) : 0;
  const run = await tx.scheduledRun.create({ data: {
    jobId: task.id, kind: task.kind, trigger, startedAt: now, requestId: dataRequestContext()?.requestId ?? randomUUID(),
    scheduledFor, missedCount: missedBefore,
  } });
  return {
    id: task.id, kind: task.kind, title: task.title, prompt: task.prompt, template: task.template, timeZone: task.timeZone, catchUp: task.catchUp,
    usesMemory: task.usesMemory, notify: readTaskNotify(task.notify),
    runId: run.id, requestId: run.requestId, trigger, scheduledFor, missedBefore,
    late: scheduledFor !== null && now.getTime() - scheduledFor.getTime() > TASK_LIMITS.lateAfterMs,
  };
}

/**
 * Take one task that is due, once.
 *
 * The claim and the read are in one transaction, and the update repeats the
 * condition the read used. `lastStatus` is part of that condition because it is
 * the field the claim itself changes: a second caller arriving in between
 * matches nothing. Guarding on `nextRunAt` alone would let two callers both
 * claim, because claiming does not move it.
 */
export async function claimDueTask(now = new Date(), options: { prompts?: boolean } = {}): Promise<ClaimedTask | null> {
  // With `prompts: false` only built-in actions are taken; due prompts stay due
  // until a place frees up, rather than being claimed and left waiting.
  const kind = options.prompts === false ? { kind: { not: "prompt" } } : {};
  return db.$transaction(async tx => {
    const due = await tx.scheduledJob.findFirst({
      where: { enabled: true, nextRunAt: { lte: now }, ...notRunning, ...kind },
      orderBy: [{ nextRunAt: "asc" }, { id: "asc" }],
      select: claimSelect,
    });
    if (!due) return null;
    const claimed = await tx.scheduledJob.updateMany({
      where: { id: due.id, enabled: true, nextRunAt: { lte: now }, ...notRunning },
      data: { lastStatus: "running", lastRunAt: now, lastError: null, scheduleClaimed: true },
    });
    return claimed.count === 1 ? openRun(tx, due, "scheduled", now) : null;
  });
}

/** Start a task now because the user asked, whether or not it is switched on. */
export async function claimTaskNow(id: string, now = new Date()): Promise<ClaimedTask> {
  return db.$transaction(async tx => {
    const task = await tx.scheduledJob.findUnique({ where: { id }, select: {
      ...claimSelect, enabled: true, scheduleClaimed: true, lastRunAt: true,
    } });
    if (!task) throw new ApiError({ code: "NOT_FOUND", message: t("server.tasks.notFound") });
    const scheduleClaimed = usedOneTime(task) || (task.nextRunAt !== null && task.nextRunAt <= now);
    const claimed = await tx.scheduledJob.updateMany({ where: { id, ...notRunning }, data: { lastStatus: "running", lastRunAt: now, lastError: null, scheduleClaimed } });
    if (claimed.count !== 1) throw new ApiError({ code: "CONFLICT", message: t("tasks.error.alreadyRunning") });
    return openRun(tx, task, "manual", now);
  });
}

export type TaskOutcome = {
  /**
   * How the run ended. A run waiting for an approval has stopped, and carries on
   * in its conversation. A skipped run did nothing: a limit the user set held it back.
   * A missed run did nothing either: its time had passed and the task waits for its next.
   */
  status: "succeeded" | "unverified" | "failed" | "waiting_approval" | "skipped" | "missed";
  error?: string;
  chatId?: string;
  backupId?: string;
};

type Settlement = TaskOutcome | { status: "interrupted"; error: "INTERRUPTED"; chatId?: string; backupId?: undefined };
const LAST_STATUS = { interrupted: "interrupted", unverified: "unverified", succeeded: "done", failed: "failed", waiting_approval: "waiting_approval", skipped: "skipped", missed: "missed" } as const;
const NOTICE_TITLES = { interrupted: "task-unverified", unverified: "task-unverified", succeeded: "task-finished", failed: "task-failed", waiting_approval: "task-needs-approval", skipped: "task-skipped", missed: "task-missed" } as const;

/** The notice is replaced only by the invocation that settles the job. */
export function taskNotice(task: Pick<ClaimedTask, "id" | "kind" | "title" | "notify">, { status, chatId }: Settlement) {
  if (task.kind !== "prompt" && status !== "missed") return;
  return {
    kind: "taskRun", title: NOTICE_TITLES[status], detail: task.title,
    href: chatId ? `/chat?conversationId=${chatId}` : "/tasks", fingerprint: `task:${task.id}`,
    announce: taskNotifies(task.notify, NOTICE_TITLES[status]),
  };
}

const settlementSchedule = { cron: true, timeZone: true, nextRunAt: true, lastRunAt: true, scheduleClaimed: true } as const;

function ownsOccurrence(task: { nextRunAt: Date | null; scheduleClaimed: boolean | null }, startedAt: Date, scheduledFor?: Date | null) {
  if (!task.nextRunAt || task.scheduleClaimed === false) return false;
  if (scheduledFor) return task.nextRunAt.getTime() === scheduledFor.getTime();
  // Older builds left no explicit decision. Only settle a time already due
  // when the run began, using the recovery time if neither start survived.
  return task.scheduleClaimed ?? task.nextRunAt <= startedAt;
}

/**
 * Record what happened and what the task now owes.
 *
 * A repeating task's next run is recomputed from now rather than advanced by
 * one occurrence, so a machine that was asleep for a week runs once and then
 * resumes. A task that runs once is switched off: it has done what it was for.
 */
export async function completeTask(id: string, outcome: Settlement, now: Date, runId: string, notice?: Parameters<typeof raiseNotice>[0]): Promise<boolean> {
  if (!runId) return false;
  const completed = await db.$transaction(async tx => {
    const task = await tx.scheduledJob.findUnique({ where: { id }, select: settlementSchedule });
    const run = await tx.scheduledRun.findUnique({ where: { id: runId }, select: { scheduledFor: true, startedAt: true } });
    if (!run || !task) return null;
    // An edit can replace the schedule while a prompt is running. Its new
    // occurrences belong to the next claim, even if recovery happens much later.
    const ownsTime = ownsOccurrence(task, run.startedAt, run.scheduledFor);
    // A clock correction during a run or restart must not reopen a time
    // that the scheduler already claimed.
    const finishedAt = now < run.startedAt ? run.startedAt : now;
    const missedCount = ownsTime && run.scheduledFor ? countOccurrences(task.cron, task.timeZone, run.scheduledFor, finishedAt) : undefined;
    const closed = await tx.scheduledRun.updateMany({ where: { id: runId, jobId: id, status: "running" }, data: {
      status: outcome.status, errorCode: outcome.error ?? (outcome.status === "failed" ? "INTERNAL_ERROR" : null),
      chatId: outcome.chatId ?? null, backupId: outcome.backupId ?? null, finishedAt,
      ...(missedCount === undefined ? {} : { missedCount }),
    } });
    if (!closed.count) return null;
    // The run history can be the only surviving start time on an older
    // workspace. Still require the original running row and no newer claim.
    const missingStart = outcome.status === "interrupted" && task.lastRunAt === null;
    const settled = await tx.scheduledJob.updateMany({ where: {
      id, lastStatus: "running", lastRunAt: missingStart ? null : run.startedAt, runs: { none: { status: "running" } },
    }, data: {
      lastStatus: LAST_STATUS[outcome.status],
      ...(missingStart ? { lastRunAt: run.startedAt } : {}),
      lastError: outcome.error?.slice(0, 500) ?? (outcome.status === "failed" ? "INTERNAL_ERROR" : null),
      ...afterRun(task, finishedAt, ownsTime),
    } });
    await pruneScheduledHistory(tx, now);
    // Publish the notice with this result. A later invocation cannot
    // overtake this one and then have its own notification overwritten.
    if (settled.count && notice) await raiseNotice(notice, tx);
    return !!settled.count;
  });
  // Even if a newer claim owns the job now, this run's history changed.
  if (completed === null) return false;
  announceSchedulerChange("tasks");
  if (completed && notice) announceSchedulerChange("notices");
  return completed;
}

/**
 * What a task owes after a run.
 *
 * A repeating task's next run is strictly after this one: a run finishing
 * exactly on its minute must not leave that occurrence due again.
 */
function afterRun(task: { cron: string | null; timeZone: string }, now: Date, ownsTime: boolean) {
  if (!ownsTime) return { scheduleClaimed: false };
  // A clock correction must not make a used time available again.
  if (!task.cron) return { enabled: false, scheduleClaimed: true };
  const next = nextCronOccurrence(task.cron, task.timeZone, new Date(now.getTime() + 1));
  return { scheduleClaimed: false, ...(next ? { nextRunAt: next } : { enabled: false }) };
}

// The request owns its claim even between the transaction committing and the
// runner installing its stop controller. A concurrent sweep must skip both.
const service = globalThis as typeof globalThis & {
  schedulerOwners?: Set<string>;
  unrecordedRuns?: Map<string, { jobId: string; backupId?: string }>;
};
const owners = service.schedulerOwners ??= new Set<string>();
const unrecorded = service.unrecordedRuns ??= new Map<string, { jobId: string; backupId?: string }>();

export async function withTaskOwnership(work: () => Promise<void>) {
  const requestId = dataRequestContext()!.requestId;
  owners.add(requestId);
  try { await work(); }
  finally { owners.delete(requestId); }
}

export function noteUnrecordedRun(runId: string, jobId: string, backupId?: string) {
  unrecorded.set(runId, { jobId, backupId });
}

/** Reconcile a failed write or a previous process's claim by its original ID.
 * No prompt, reminder or backup is dispatched by recovery. */
export async function releaseInterruptedTasks(now = new Date(), jobId?: string): Promise<number> {
  const before = [...unrecorded].filter(([, pending]) => !jobId || pending.jobId === jobId);
  const runs = await db.scheduledRun.findMany({ where: { status: "running", jobId }, select: {
    id: true, requestId: true, startedAt: true, job: { select: { id: true, chatId: true, kind: true, title: true, template: true, prompt: true, notify: true } },
  } });
  // A commit can be acknowledged late, or a restore can remove the record.
  // Only forget entries already present when this scan began.
  for (const [id] of before) if (!runs.some(run => run.id === id)) unrecorded.delete(id);
  let released = 0;
  let failure: ApiError | undefined;
  for (const run of runs) {
    if (owners.has(run.requestId)) continue;
    const job = run.job;
    try {
      if (!job) {
        const closed = await db.scheduledRun.updateMany({ where: { id: run.id, jobId: null, status: "running" },
          data: { status: "interrupted", errorCode: "INTERRUPTED", finishedAt: now < run.startedAt ? run.startedAt : now } });
        if (closed.count) announceSchedulerChange("tasks");
        continue;
      }
      const pending = unrecorded.get(run.id);
      const chatId = job.chatId ?? undefined;
      const outcome: Settlement = pending
        ? { status: "failed", error: "OUTCOME_UNKNOWN", chatId, backupId: pending.backupId }
        : { status: "interrupted", error: "INTERRUPTED", chatId };
      const task = { ...wordTask(job, await interfaceLocale()), notify: readTaskNotify(job.notify) };
      if (await completeTask(job.id, outcome, now, run.id, taskNotice(task, outcome))) released++;
      unrecorded.delete(run.id);
    } catch {
      // A bad row must not strand unrelated tasks. The next scan reads
      // durable claims again, including any whose transaction rolled back.
      failure ??= new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("tasks.run.unverified"),
        details: { taskId: job?.id, runId: run.id, errorCode: "OUTCOME_UNKNOWN" } });
    }
  }
  // An older workspace can contain a running task with no corresponding
  // history. Recheck the missing claim in the write to spare a new invocation.
  const orphaned = await db.scheduledJob.findMany({ where: { id: jobId, lastStatus: "running", runs: { none: { status: "running" } } },
    select: { id: true, lastRunAt: true } });
  const beforeOrphans = released;
  for (const job of orphaned) {
    // A schedule edit may have committed since the scan. Read the current
    // schedule and settle the interrupted occurrence in one transaction.
    released += await db.$transaction(async tx => {
      const where = { id: job.id, lastStatus: "running", lastRunAt: job.lastRunAt, runs: { none: { status: "running" } } };
      const current = await tx.scheduledJob.findFirst({ where, select: settlementSchedule });
      if (!current) return 0;
      const startedAt = job.lastRunAt ?? now;
      const result = await tx.scheduledJob.updateMany({ where,
        data: { lastStatus: "interrupted", lastError: "INTERRUPTED",
          ...afterRun(current, now < startedAt ? startedAt : now, ownsOccurrence(current, startedAt)) } });
      return result.count;
    });
  }
  if (released > beforeOrphans) announceSchedulerChange("tasks");
  if (released) announceConversationsChanged();
  if (failure) throw failure;
  return released;
}
