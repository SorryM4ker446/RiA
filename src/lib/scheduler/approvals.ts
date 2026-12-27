import { db } from "@/db";
import { awaitsApproval } from "@/lib/conversations/query";
import { announceSchedulerChange } from "@/lib/conversations/events";

/**
 * Tasks that stopped for an approval the user has since answered.
 *
 * The conversation is the record of whether a request is still open: the user
 * answers it there, or gives it up, or moves on with another message. A task
 * left saying "needs approval" after that would be describing a conversation
 * that is no longer in that state, and its notice would stay unread for nothing.
 */
export async function reconcileTaskApproval(jobId: string | null, chatId: string, lastRunAt?: Date | null): Promise<boolean> {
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
