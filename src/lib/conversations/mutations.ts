import { z } from "zod";
import { db } from "@/db";
import { pruneTerminalLogs } from "@/lib/terminal/logs";
import { activeTerminalSessionIds, stopTerminalCommandsForChat } from "@/lib/terminal/live-sessions";
import { ApiError } from "@/lib/server/api-error";
import { truncateTitle } from "@/lib/ai/ui-message";
import { awaitsApproval, chatTagSchema, conversationInclude, conversationSummary } from "@/lib/conversations/query";
import { Prisma } from "@prisma/client";
import { assistantText } from "@/lib/assistants/defaults";
import { assistantIdSchema, readAssistantSnapshot, templateLocaleSchema } from "@/lib/assistants/schema";
import { resolveAssistant } from "@/lib/assistants/store";
import { assertSelectableWorkspace } from "@/lib/local-files/workspace";
import { approvalRuleSchema } from "@/lib/approvals/rules";
import { announceConversationsChanged, announceSchedulerChange } from "@/lib/conversations/events";
import { detachTaskConversations } from "@/lib/scheduler/history";
import { withConversationDeletion } from "@/lib/chat/live-turns";
import { hasRunningBackgroundSubagents } from "@/lib/agents/live-subagents";

import { warmFileSnapshot } from "@/lib/terminal/file-changes";
import { terminalRuntimeAllowed } from "@/lib/terminal/schema";
import { t } from "@/lib/locale";
import { chatModelPreferencesSchema } from "@/lib/chat/model-preferences";
export const updateConversationSchema = z.strictObject({
  title: z.string().trim().min(1).max(200).optional(),
  // A title the page made from the first message, which a model-written one may still replace; any other is the user's.
  titleSource: z.literal("auto").optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  ephemeral: z.boolean().optional(),
  // One granted folder, or null to work without one.
  workspaceGrantId: z.string().trim().min(1).max(200).nullable().optional(),
  approvalRule: approvalRuleSchema.optional(),
  assistantTemplateId: assistantIdSchema.nullable().optional(),
  templateLocale: templateLocaleSchema.optional(),
  modelPreferences: chatModelPreferencesSchema.optional(),
  tags: z.array(chatTagSchema).max(8).transform(tags => [...new Set(tags)].sort()).optional(),
  // Opening a conversation reads what arrived in it; only the service marks it unread.
  unread: z.literal(false).optional(),
  readThrough: z.strictObject({ lastMessageAt: z.iso.datetime(), messageCount: z.int().nonnegative() }).optional(),
}).refine(value => Object.keys(value).length > 0, "At least one field is required")
  .refine(value => !value.templateLocale || value.assistantTemplateId != null, "A template language needs an assistant template")
  .refine(value => !value.readThrough || (value.unread === false && Object.keys(value).length === 2), "Send the read position only with unread: false")
  .refine(value => value.assistantTemplateId === undefined || value.ephemeral === undefined, "Apply a template separately from memory overrides");

export const bulkDeleteSchema = z.strictObject({
  ids: z.array(z.string().min(1).max(200)).min(1).max(50).refine(ids => new Set(ids).size === ids.length, "Duplicate conversation IDs"),
  confirm: z.literal(true),
});

export async function updateConversation(id: string, input: z.infer<typeof updateConversationSchema>) {
  const position = input.readThrough;
  if (position) {
    // Check the same message position the window opened. A reply can finish
    // before this request reaches us, even after the user has switched away.
    const { summary, changed } = await db.$transaction(async tx => {
      const chat = await tx.chat.findUnique({ where: { id }, include: conversationInclude });
      if (!chat) throw new ApiError({ code: "NOT_FOUND", message: t("server.conversation.notFound") });
      const changed = chat.unread && chat.lastMessageAt.getTime() === Date.parse(position.lastMessageAt)
        && chat._count.messages === position.messageCount;
      if (changed) {
        const receipt = await tx.chat.update({ where: { id }, data: { unread: false }, select: { updatedAt: true, unread: true } });
        Object.assign(chat, receipt);
      }
      return { summary: conversationSummary(chat, await awaitsApproval(id, tx)), changed };
    });
    if (changed) announceConversationsChanged(id);
    return summary;
  }
  // A task's conversation belongs to the task: it stays a general-assistant
  // conversation, and its folder, approval rule and memory switch are the
  // task's, changed on the task.
  const ownedByTask = input.assistantTemplateId || input.workspaceGrantId !== undefined || input.approvalRule !== undefined || input.ephemeral !== undefined;
  if (ownedByTask && await db.scheduledJob.count({ where: { chatId: id } })) {
    throw new ApiError({ code: "CONFLICT", message: input.assistantTemplateId
      ? "A task's conversation always uses the general assistant; templates cannot be applied to it."
      : input.workspaceGrantId !== undefined ? "A task's conversation works in the task's folder; change the folder on the task."
      : "A task's conversation follows the task's settings; change them on the task." });
  }
  const selectedAssistant = input.assistantTemplateId ? await resolveAssistant(input.assistantTemplateId) : null;
  if (input.workspaceGrantId !== undefined) await assertSelectableWorkspace(input.workspaceGrantId);
  const updated = await db.$transaction(async tx => {
    const current = await tx.chat.findFirst({ where: { id }, select: { title: true, titleSource: true, assistantConfig: true, ephemeral: true } });
    if (!current) throw new ApiError({ code: "NOT_FOUND", message: t("server.conversation.notFound") });
    const assistant = selectedAssistant;
    // Only a placeholder or the previous template's default name follows the
    // template. A conversation renamed by the user keeps its own title.
    const previousAssistant = readAssistantSnapshot(current.assistantConfig);
    const placeholder = ["new chat", "新会话", "untitled"].includes(current.title.trim().toLowerCase());
    const followsTemplate = current.titleSource === "auto" && (placeholder || (previousAssistant !== null &&
      (["zh-CN", "en-US"] as const).some(locale => current.title === truncateTitle(assistantText(previousAssistant.templateId, previousAssistant, locale).name))));
    const requestedTitle = input.titleSource === "auto" && (current.titleSource !== "auto" || !placeholder) ? undefined : input.title;
    const title = requestedTitle ?? (input.assistantTemplateId !== undefined && followsTemplate
      ? assistant ? assistantText(assistant.templateId, assistant, input.templateLocale).name : "New Chat"
      : undefined);
    // What was said while memory was off stays out of it once memory is on again.
    const ephemeral = input.ephemeral ?? (input.assistantTemplateId !== undefined && assistant ? !assistant.usesMemory : current.ephemeral);
    const chat = await tx.chat.update({ where: { id }, data: {
      ...(current.ephemeral && !ephemeral ? { memoryResumedAt: new Date() } : {}),
      ...(input.assistantTemplateId !== undefined ? {
        assistantConfig: assistant ?? Prisma.DbNull,
        ...(assistant ? { ephemeral: !assistant.usesMemory } : {}),
        historyRevision: { increment: 1 }, summary: null, summaryUpToMessageId: null, summaryModelId: null, summaryRevision: null, summaryState: null,
      } : {}),
      ...(title !== undefined ? { title: truncateTitle(title), titleSource: input.title !== undefined && input.titleSource !== "auto" ? "manual" : "auto" } : {}),
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      ...(input.archived !== undefined ? { archived: input.archived } : {}),
      ...(input.ephemeral !== undefined ? { ephemeral: input.ephemeral } : {}),
      ...(input.workspaceGrantId !== undefined ? { workspaceGrantId: input.workspaceGrantId } : {}),
      ...(input.approvalRule !== undefined ? { approvalRule: input.approvalRule } : {}),
      ...(input.modelPreferences !== undefined ? { modelPreferences: input.modelPreferences } : {}),
      ...(input.unread !== undefined ? { unread: false } : {}),
      ...(input.tags !== undefined ? { tags: { deleteMany: {}, create: input.tags.map(label => ({ label })) } } : {}),
    }, include: conversationInclude });
    return conversationSummary(chat, await awaitsApproval(chat.id, tx));
  });
  const readOnlyUpdate = input.unread === false && Object.keys(input).length === 1;
  announceConversationsChanged(readOnlyUpdate ? id : undefined, input.archived ? [id] : undefined, input.archived ? updated.updatedAt.toISOString() : undefined);
  // Read the folder now, so its first command does not wait on a full read and its changes can be undone.
  if (input.workspaceGrantId && terminalRuntimeAllowed()) {
    const grant = await db.directoryGrant.findUnique({ where: { id: input.workspaceGrantId }, select: { realPath: true, revokedAt: true } });
    if (grant && !grant.revokedAt) warmFileSnapshot(grant.realPath);
  }
  return updated;
}

/**
 * A turn ended in a conversation: what it said is there to read, unless the
 * user stopped it there themselves. Gone by now (deleted mid-turn), nothing changes.
 */
export async function markTurnAnswered(chatId: string, outcome: string) {
  if (outcome === "stopped") return;
  await db.chat.updateMany({ where: { id: chatId }, data: { unread: true } });
  announceConversationsChanged();
}

export async function deleteConversations(ids: string[]) {
  const deleted = await withConversationDeletion(ids, async () => {
    // A background agent can still own work after the originating turn ended.
    if (ids.some(hasRunningBackgroundSubagents)) {
      throw new ApiError({ code: "CONFLICT", message: t("server.conversation.stillAnswering") });
    }
    return deleteIdleConversations(ids);
  });
  announceConversationsChanged(undefined, ids);
  // Runs cascade with their conversations; remove the terminal logs they owned.
  await pruneTerminalLogs(activeTerminalSessionIds()).catch(() => console.error("terminal.log.prune.failed"));
  return deleted;
}

async function deleteIdleConversations(ids: string[]) {
  const { deleted, changes } = await db.$transaction(async tx => {
    const count = await tx.chat.count({ where: { id: { in: ids } } });
    if (count !== ids.length) throw new ApiError({ code: "NOT_FOUND", message: t("server.conversation.someUnavailable") });
    // Preserve shared assets and give newly unreferenced files the normal cleanup grace period.
    await tx.mediaAsset.updateMany({ where: { references: { some: { message: { chatId: { in: ids } } } } }, data: { lastUsedAt: new Date() } });
    const changes = await detachTaskConversations(tx, ids);
    const deleted = await tx.chat.deleteMany({ where: { id: { in: ids } } });
    return { deleted: deleted.count, changes };
  });
  if (changes.tasks) announceSchedulerChange("tasks");
  if (changes.notices) announceSchedulerChange("notices");
  // Nothing keeps running for a conversation that is gone, background commands included.
  for (const id of ids) stopTerminalCommandsForChat(id);
  return deleted;
}
