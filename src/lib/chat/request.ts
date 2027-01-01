import { db } from "@/db";
import { t } from "@/lib/locale";
import { decodePersistedUserMessage, getLatestUserMessage } from "@/lib/ai/ui-message";
import { isToolApprovalContinuation } from "@/lib/chat/context";
import { resolveChatAttachments } from "@/lib/media/messages";
import { ApiError } from "@/lib/server/api-error";
import { readJsonBody } from "@/lib/server/request-body";
import { validateChatHistory } from "./history-validation";
import { preferredModelFrom, getModelPreferences } from "@/lib/models/preferences";
import { libraryModel } from "@/lib/models/preferences-schema";
import { externalToolIdPattern } from "@/lib/extensions/tool-input";
import { isCurrentExtensionCall } from "@/tools/directory";
import { templateAllowsTool } from "@/tools/template-access";
import { conversationModel, conversationModelSelect } from "@/lib/chat/conversation-model";
import { requireConversationWorkspace } from "@/lib/local-files/workspace";
import { terminalInputSchema } from "@/lib/terminal/schema";
import { TERMINAL_FOLDER_TOOLS } from "@/tools/terminal-companions";
import { assertRegenerableBranch, getRegenerationSnapshot } from "@/lib/chat/store";
import { mapStoredMessagesToUI } from "@/features/chat/page-utils";

export async function readChatRequest(req: Request) {
  return resolveChatRequest(await readChatSubmission(req));
}

export async function readChatSubmission(req: Request) {
  // Terminal scripts are echoed in approvals and later history. Read them in
  // full rather than imposing a per-request limit on their input length.
  return parseChatSubmission(await readJsonBody(req, null));
}

export async function parseChatRequest(raw: unknown) {
  return resolveChatRequest(await parseChatSubmission(raw));
}

/** Validate the submitted content before looking up the resources needed to answer it. */
async function parseChatSubmission(raw: unknown) {
  const { body, messages, recovered } = await validateChatHistory(raw);
  const requestedChatId = body.chatId ?? body.conversationId ?? body.id;
  const latestUserMessage = getLatestUserMessage(messages);
  const isApprovalResume = isToolApprovalContinuation(messages);
  if (body.chatOnly) {
    if (!latestUserMessage || latestUserMessage.notice || latestUserMessage.resumeRunId || latestUserMessage.invocation || isApprovalResume) {
      throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.chat.invalidParts") });
    }
    delete latestUserMessage.workspaceReferences;
  }
  // A first turn without an id must reserve the same conversation it will save.
  const targetChatId = requestedChatId ?? crypto.randomUUID();
  return { body, messages, recovered, requestedChatId, targetChatId, latestUserMessage, isApprovalResume };
}
export type ChatSubmission = Awaited<ReturnType<typeof parseChatSubmission>>;

/** Resolve the model and authorize the resources needed to open a new turn. */
export async function resolveChatRequest(submission: ChatSubmission) {
  const { body, requestedChatId, isApprovalResume } = submission;
  let { messages, latestUserMessage } = submission;
  const existing = requestedChatId ? await db.chat.findUnique({ where: { id: requestedChatId }, select: {
    id: true, historyRevision: true, ...conversationModelSelect,
  } }) : null;
  if (requestedChatId && !existing) {
    throw new ApiError({ code: "NOT_FOUND", message: t("server.conversation.notFound") });
  }
  // Full-history clients can continue an explicitly named earlier proposal.
  // Remember which messages already existed before preparing that decision.
  const approvalTail = isApprovalResume && existing ? await db.message.findFirst({
    where: { chatId: existing.id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, clientMessageId: true, role: true, createdAt: true },
  }) : null;
  // A regeneration made by the app references an existing branch. Capture it
  // before preparing the model request so a stale window cannot recreate a
  // deleted question or replace a newer branch with an obsolete answer.
  let regenerationSnapshot: Awaited<ReturnType<typeof getRegenerationSnapshot>> | undefined;
  if (body.storedHistory && body.trigger === "regenerate-message" && !isApprovalResume) {
    if (!existing || !latestUserMessage?.id) throw new ApiError({ code: "NOT_FOUND", message: t("server.chat.regenerateMissing") });
    regenerationSnapshot = await getRegenerationSnapshot(existing.id, latestUserMessage.id);
    const [user, ...suffix] = regenerationSnapshot.messages;
    if (!user || user.id !== regenerationSnapshot.from.id || user.role !== "user") {
      throw new ApiError({ code: "NOT_FOUND", message: t("server.chat.regenerateMissing") });
    }
    if (body.expectedEdit) {
      // Appends leave historyRevision unchanged. Check the displayed tail
      // as well, and read the revision after capturing the replacement branch.
      const tail = suffix.at(-1) ?? user;
      const current = await db.chat.findUnique({ where: { id: existing.id }, select: { historyRevision: true } });
      if (current?.historyRevision !== body.expectedEdit.historyRevision || suffix.some(message => message.role === "user")
        || (tail.clientMessageId?.trim() || tail.id) !== body.expectedEdit.tailId) {
        throw new ApiError({ code: "CONFLICT", message: t("server.chat.changedWhileRegenerating") });
      }
    }
    if (body.messageId && user.id !== body.messageId && user.clientMessageId !== body.messageId) {
      const nextUser = suffix.findIndex(message => message.role === "user");
      const reply = (nextUser < 0 ? suffix : suffix.slice(0, nextUser)).find(message =>
        message.role === "assistant" && (message.id === body.messageId || message.clientMessageId === body.messageId));
      if (!reply) throw new ApiError({ code: "CONFLICT", message: t("server.chat.changedWhileRegenerating") });
    }
    messages = mapStoredMessagesToUI([user]).uiMessages;
    latestUserMessage = getLatestUserMessage(messages);
    if (!latestUserMessage) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.chat.invalidParts") });
    if (body.chatOnly) delete latestUserMessage.workspaceReferences;
  }
  if (body.storedHistory && isApprovalResume && existing) {
    // Only the current reply may continue. An older one could otherwise skip
    // instructions received after it, even if its tool decision was still pending.
    const decisionId = messages.at(-1)!.id;
    if (approvalTail?.role !== "assistant" || (approvalTail.id !== decisionId && approvalTail.clientMessageId !== decisionId)) {
      throw new ApiError({ code: "CONFLICT", message: t("server.approval.noLongerPending") });
    }
    // The saved user message is restored alongside the rest of this branch in answerChatRequest.
    latestUserMessage = null;
  } else if (latestUserMessage?.id && existing && !regenerationSnapshot && (isApprovalResume || body.trigger === "regenerate-message")) {
    const chatId = existing.id;
    const messageId = isApprovalResume ? messages.at(-1)!.id : latestUserMessage.id;
    const identity = { OR: [{ id: messageId }, { clientMessageId: messageId }] };
    const reply = isApprovalResume ? await db.message.findFirst({
      where: { chatId, role: "assistant", ...identity }, select: { id: true, createdAt: true },
    }) : null;
    const stored = reply ? await db.message.findFirst({
      where: { chatId, role: "user", OR: [{ createdAt: { lt: reply.createdAt } }, { createdAt: reply.createdAt, id: { lt: reply.id } }] },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true, createdAt: true, content: true },
    }) : !isApprovalResume ? await db.message.findFirst({
      where: { chatId, role: "user", ...identity }, select: { id: true, createdAt: true, content: true },
    }) : null;
    if (!isApprovalResume) await assertRegenerableBranch(db, chatId, stored, body.messageId);
    const savedUser = stored ? decodePersistedUserMessage(stored.content) : null;
    const resumeRunId = savedUser?.resumeRunId;
    if (resumeRunId) latestUserMessage.resumeRunId = resumeRunId;
    else delete latestUserMessage.resumeRunId;
    latestUserMessage.workspaceReferences = savedUser?.workspaceReferences;
  }
  // Validate the branch before resolving a model. An older workspace may
  // have only historical media and no chat model configured.
  const settings = await getModelPreferences();
  // A task's conversation takes its model, memory switch and reasoning from the
  // task; another, its model from a template that names one.
  const { task, assistant, bound, memoryOff, thinking } = await conversationModel(existing, settings.thinking);
  if (bound && body.model && (body.model.providerId !== bound.providerId || body.model.modelId !== bound.modelId)) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: task ? "This conversation belongs to a task and uses the task's model; change the model on the task." : t("errors.thisConversationUsesATemplateAssignedModelRemove") });
  }
  const modelRef = preferredModelFrom(settings, "chat", bound ?? body.model);
  const model = libraryModel(settings, "chat", modelRef) ?? null;
  const reasoning = thinking ?? settings.thinking;
  if (latestUserMessage?.resumeRunId && !existing) {
    throw new ApiError({ code: "NOT_FOUND", message: t("server.conversation.notFound") });
  }
  if (isApprovalResume) {
    for (const part of messages.at(-1)!.parts) {
      if (!part.type.startsWith("tool-") || !("state" in part) || part.state !== "approval-responded" || !("approval" in part) || !part.approval?.approved) continue;
      const id = part.type.slice(5);
      if (existing && TERMINAL_FOLDER_TOOLS.has(id)) {
        const input = "input" in part ? part.input : undefined;
        if (id === "runTerminalCommand" && !terminalInputSchema.safeParse(input).success) {
          throw new ApiError({ code: "CONFLICT", message: t("server.terminal.approvalInputExpired") });
        }
        const grantId = (input as { grantId?: unknown } | null | undefined)?.grantId;
        if (typeof grantId === "string") await requireConversationWorkspace(existing.id, grantId);
      }
      if (!externalToolIdPattern.test(id)) continue;
      if (!("input" in part) || !await isCurrentExtensionCall(id, part.input)) {
        throw new ApiError({ code: "CONFLICT", message: t("errors.extensionDisabledDeletedOrReconfiguredStartAndConfirm") });
      }
    }
  }
  if (isApprovalResume && assistant && messages.at(-1)!.parts.some(part => part.type.startsWith("tool-") && "state" in part && part.state === "approval-responded" && !templateAllowsTool(assistant.tools, part.type.slice(5)))) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.theCurrentAssistantTemplateDoesNotAllowThis") });
  }
  if (!isApprovalResume && latestUserMessage?.files.length) await resolveChatAttachments(latestUserMessage.files);
  if (!isApprovalResume && body.trigger !== "regenerate-message" && latestUserMessage?.workspaceReferences?.length) {
    if (!existing) throw new ApiError({ code: "FORBIDDEN", message: t("server.workspace.notChosen") });
    const { bindWorkspaceReference } = await import("@/lib/project-files/references");
    // Keep the path the user typed so the saved reference still matches the
    // citation in the message. Reads resolve it again against the pinned version.
    latestUserMessage.workspaceReferences = await Promise.all(latestUserMessage.workspaceReferences.map(async reference => {
      const { version } = await bindWorkspaceReference(existing.id, reference);
      return { ...reference, version };
    }));
  }

  if (!isApprovalResume && latestUserMessage?.files.some(file => file.mediaType.startsWith("image/")) && !model?.supportsImageInput) {
    throw new ApiError({
      code: "VALIDATION_ERROR",
      message: `${t("lib.models.chatPrefix")} ${modelRef.modelId} ${t("lib.models.chatNoImageSwitch")}`,
    });
  }
  if (isApprovalResume && !model?.supportsTools) {
    throw new ApiError({
      code: "VALIDATION_ERROR",
      message: `${t("lib.models.chatPrefix")} ${modelRef.modelId} ${t("lib.models.chatNoToolsApproval")}`,
    });
  }

  // The memory switch the turn honours is the task's for a task's conversation.
  const conversationPolicy = existing ? { ...existing, ephemeral: memoryOff ?? existing.ephemeral } : null;
  return { ...submission, messages, latestUserMessage, regenerationSnapshot, modelRef, model, reasoning, assistant, conversationPolicy,
    ...(approvalTail && !body.storedHistory ? { approvalTail: { id: approvalTail.id, createdAt: approvalTail.createdAt } } : {}) };
}
export type ChatRequest = Awaited<ReturnType<typeof parseChatRequest>>;
