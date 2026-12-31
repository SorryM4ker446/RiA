import { thinkingMarks, type ThinkingRecord } from "./thinking";
import type { SteeringRecord } from "./steering";
import { placeholderTitle, stepsOfMessage } from "@/lib/ai/ui-message";
import type { Prisma } from "@prisma/client";
import { db } from "@/db";
import { settleAnsweredApprovals } from "@/lib/scheduler/approvals";
import { deliverSubagentReports, settleHeldSubagentReports } from "@/lib/agents/subagents";
import { t } from "@/lib/locale";
import {
  dynamicToolFailure,
  encodePersistedAssistantToolMessage,
  encodePersistedUserMessage,
  getReasoningFromUIMessage,
  getTextFromUIMessage,
  type PersistedAssistantToolMessagePayload,
  type PersistedAssistantToolItem
} from "@/lib/ai/ui-message";
import { approvalIsScheduled, claimToolApproval, createChat, getChat, getRegenerationSnapshot, isMatchingSavedSubmission, saveChatMessage, saveRegeneratedResponse } from "@/lib/chat/store";
import { ApiError, normalizeApiError } from "@/lib/server/api-error";
import { type UIMessage } from "ai";
import type { ChatRequest, ChatSubmission } from "@/lib/chat/request";
import { contextReportSchema } from "./context-report";
import { markSubmissionSaved } from "./live-turns";
import { keepRequestContext } from "./model-context";

export function getToolItemsFromResponseMessage(message: UIMessage, shownReportMatches?: (id: string) => number | undefined): PersistedAssistantToolItem[] {
  const parts = Array.isArray(message.parts) ? message.parts : [];

  return parts.flatMap<PersistedAssistantToolItem>((part) => {
    if (!("toolCallId" in part) || typeof part.toolCallId !== "string" || typeof part.state !== "string") return [];
    if (part.type === "dynamic-tool") return part.state === "output-error" ? [dynamicToolFailure(part)] : [];
    if (!part.type.startsWith("tool-")) return [];
    const shown = part.type === "tool-checkSubagents" && part.state === "output-available" ? shownReportMatches?.(part.toolCallId) : undefined;
    return [{
      ...(shown === undefined ? {} : { shownReportMatches: shown }),
      toolName: part.type.replace(/^tool-/, ""),
      ...("title" in part && typeof part.title === "string" ? { title: part.title } : {}),
      toolCallId: part.toolCallId,
      state: part.state,
      // A call refused for bad input keeps what the model sent under another name.
      ...("input" in part && part.input !== undefined ? { input: part.input } : "rawInput" in part && part.rawInput !== undefined ? { input: part.rawInput } : {}),
      ...("output" in part && part.output !== undefined ? { output: part.output } : {}),
      ...("errorText" in part && typeof part.errorText === "string" ? { errorText: part.errorText } : {}),
      ...("approval" in part && part.approval ? { approval: part.approval } : {}),
    }];
  });
}

type ProgressBoundary = PersistedAssistantToolMessagePayload["progressBoundary"];

/** Only failed dynamic calls are persisted. Both displayed updates and
 * resumed progress must refer to the same positions among saved tools. */
export function storedToolPositions(parts: UIMessage["parts"], tools: PersistedAssistantToolItem[], records?: SteeringRecord[],
  boundary?: ProgressBoundary): Pick<PersistedAssistantToolMessagePayload, "steering" | "progressBoundary"> {
  if (!records?.length && !boundary) return {};
  const calls = parts.flatMap(part => "toolCallId" in part && (part.type.startsWith("tool-") || part.type === "dynamic-tool") ? [part.toolCallId] : []);
  const counts = [0];
  if (calls.length !== tools.length) {
    const saved = new Set(tools.map(tool => tool.toolCallId));
    for (const id of calls) counts.push(counts[counts.length - 1] + Number(saved.has(id)));
  }
  const position = (count: number) => calls.length === tools.length ? count : counts[Math.min(count, calls.length)];
  return {
    ...(records?.length ? { steering: records.map(record => record.toolCount === undefined ? record
      : { ...record, toolCount: position(record.toolCount) }) } : {}),
    ...(boundary ? { progressBoundary: { ...boundary, afterTools: position(boundary.afterTools) } } : {}),
  };
}

/**
 * deliverSubagents: background sub-agent reports the new message carries (a
 * woken turn's notice). They count as given only if the message is saved, in
 * the same transaction, and the save is refused when another reader gave any
 * of them first.
 */
export async function prepareChatPersistence(input: ChatRequest, options: { deferApproval?: boolean; deferSubmission?: boolean; deliverSubagents?: string[] } = {}) {
  const { body, messages, latestUserMessage, isApprovalResume, requestedChatId } = input;
  const titleSeed = latestUserMessage?.text || "New Chat";
  // Recheck after preflight. A missing target must never acquire a fresh
  // conversation's default workspace, memory or approval policy.
  const existingId = input.regenerationSnapshot?.chatId ?? requestedChatId;
  const chat = existingId ? await getChat(existingId)
    : await createChat({ chatId: input.targetChatId, title: placeholderTitle(titleSeed), titleSource: "auto" });
  if (!chat) throw new ApiError({ code: "NOT_FOUND", message: t(input.regenerationSnapshot ? "server.chat.regenerateMissing" : "server.conversation.notFound") });

  let previousRunIds: string[] = [];
  let previousEvidence: Omit<Awaited<ReturnType<typeof claimChatApproval>>, "runIds"> | undefined;
  const scheduledApproval = isApprovalResume && await approvalIsScheduled(chat.id, messages.at(-1)!.id);
  if (isApprovalResume && !options.deferApproval) {
    ({ runIds: previousRunIds, ...previousEvidence } = await claimChatApproval(chat.id, input));
  }

  let commitSubmission: (() => Promise<unknown>) | undefined;
  if (latestUserMessage && !isApprovalResume && !input.regenerationSnapshot) {
    // Restart recovery locates runs started at or after their user message.
    // Preflight can finish long after startRun, so retain the submission time.
    const submittedAt = options.deferSubmission ? new Date() : undefined;
    const save = () => saveChatMessage({
      chatId: chat.id,
      role: "user",
      submittedAt,
      content: submissionContent(latestUserMessage),
      status: "success",
      clientMessageId: latestUserMessage.id,
      requireMatchingSubmission: body.trigger !== "regenerate-message",
      ...(options.deliverSubagents?.length ? { alongside: (client: Prisma.TransactionClient) => deliverSubagentReports(client, options.deliverSubagents!, chat.id) } : {}),
    }).then(() => {
      if (latestUserMessage.id) markSubmissionSaved(chat.id, latestUserMessage.id);
    });
    if (options.deferSubmission) commitSubmission = save;
    else await save();
  }

  // Keep existing replies until a complete replacement has been generated.
  // Approval continuations update their assistant row and never truncate history.
  const regenerationSnapshot = input.regenerationSnapshot ?? (body.trigger === "regenerate-message" && !isApprovalResume && latestUserMessage?.id
    ? await getRegenerationSnapshot(chat.id, latestUserMessage.id)
    : null);

  return { chat, regenerationSnapshot, previousRunIds, regenerationRequestContext: undefined as string[] | undefined,
    ...(previousEvidence ? { previousEvidence } : {}),
    ...(commitSubmission ? { commitSubmission } : {}), ...(scheduledApproval ? { scheduledApproval: true } : {}), ...(isApprovalResume && options.deferApproval ? { approvalDeferred: true } : {}) };
}

function submissionContent(message: NonNullable<ChatRequest["latestUserMessage"]>): string {
  const { text, files, workspaceReferences, invocation, notice, resumeRunId } = message;
  if (!files.length && !workspaceReferences?.length && !invocation && !notice && !resumeRunId) return text;
  return encodePersistedUserMessage({
    type: "user-message", text, files,
    ...(workspaceReferences?.length ? { workspaceReferences } : {}),
    ...(invocation ? { invocation } : {}),
    ...(notice ? { notice } : {}),
    ...(resumeRunId ? { resumeRunId } : {}),
  });
}

/** Check under the conversation's turn reservation before opening new work. */
export async function savedSubmission(input: ChatSubmission) {
  const { requestedChatId, latestUserMessage } = input;
  if (!requestedChatId || !latestUserMessage?.id || input.isApprovalResume
    || input.body.trigger === "regenerate-message" || input.messages.at(-1)?.role !== "user") return null;
  return await isMatchingSavedSubmission(requestedChatId, latestUserMessage.id, submissionContent(latestUserMessage))
    ? { chatId: requestedChatId, messageId: latestUserMessage.id } : null;
}
export type ChatPersistence = Omit<Awaited<ReturnType<typeof prepareChatPersistence>>, "previousRunIds" | "regenerationRequestContext"> & {
  previousRunIds?: string[];
  regenerationRequestContext?: string[];
};
export async function claimChatApproval(chatId: string, input: ChatRequest,
  resumeActions?: (items: readonly PersistedAssistantToolItem[]) => void) {
  const message = input.messages.at(-1)!;
  // The server's revision and tail must still match what it prepared.
  const revision = input.conversationPolicy?.historyRevision;
  if (revision === undefined) {
    throw new ApiError({ code: "CONFLICT", message: t("server.approval.noLongerPending") });
  }
  // Validation never writes. A failed claimant cannot know whether another
  // request owns a decision, so it must never put a claimed call back.
  const { priorTools, ...claimed } = await claimToolApproval(chatId, message, revision, input.approvalTail);
  // Execution history belongs to this reply's tool loop, not its public evidence.
  resumeActions?.(priorTools);
  // Bookkeeping must not refuse an approval that has already been claimed.
  await settleAnsweredApprovals(chatId).catch(() => console.error("task.approval.settle_failed"));
  return claimed;
}

export async function persistChatResponse(params: { steering?: SteeringRecord[]; completion?: import("./finish-reason").Completion; usageId?: string; skippedTool?: string; thinking?: Pick<ThinkingRecord, "kind" | "durationMs" | "tailKind"> | null; input: ChatRequest; conversation: ChatPersistence; responseMessage: UIMessage; toolItems?: PersistedAssistantToolItem[]; isAborted: boolean; generationFailed: boolean; unavailableTools?: string[]; runId?: string | null; contextReport?: unknown; shownReportMatches?: (id: string) => number | undefined; scheduled?: boolean; heldReports?: string[]; answeredBy?: ChatRequest["modelRef"];
  progressBoundary?: ProgressBoundary;
}) {
  const { input, conversation, responseMessage, isAborted, generationFailed } = params;
  const { latestUserMessage, modelRef } = input;
  const { unavailableTools = [] } = params;
  const { chat, regenerationSnapshot } = conversation;
  try {
    const assistantText = getTextFromUIMessage(responseMessage).trim();
    const toolItems = params.toolItems ?? getToolItemsFromResponseMessage(responseMessage, params.shownReportMatches);
    // Approval continuations can emit a result without repeating the SDK tool
    // title. Preserve the label from the call whose decision is being resumed.
    for (const item of toolItems) {
      if (item.dynamic || item.title) continue;
      for (const message of input.body.messages) {
        const original = message.parts.find(part => part.type === `tool-${item.toolName}` && "toolCallId" in part && part.toolCallId === item.toolCallId && "title" in part && typeof part.title === "string");
        if (original && "title" in original && typeof original.title === "string") item.title = original.title;
      }
    }
    // Reasoning is kept with the message whether or not this answer used a
    // tool: the next turn's request may need it, and it cannot be recovered
    // after the fact.
    const reasoning = getReasoningFromUIMessage(responseMessage);
    // The run itself records an interruption. A start/step marker alone would
    // otherwise turn into an invented tool reply when the conversation reloads.
    if ((isAborted || generationFailed) && !assistantText && !reasoning && !toolItems.length && !params.steering?.length) return;
    const steps = stepsOfMessage(responseMessage.parts);
    // Supplied directly because a stream that ends in an error emits no finish
    // metadata, and those are the turns whose context accounting matters most.
    const contextReport = contextReportSchema.safeParse(params.contextReport ?? (responseMessage.metadata as { contextBudget?: unknown } | undefined)?.contextBudget);
    const content =
      params.steering?.length || params.runId || toolItems.length > 0 || reasoning || steps || params.thinking || ((contextReport.success || params.answeredBy) && assistantText)
        ? encodePersistedAssistantToolMessage({
          type: "assistant-tool-message",
          text: assistantText,
          ...(params.completion ? { completion: params.completion } : {}),
          ...(toolItems.some(tool => tool.state === "approval-requested") ? { scheduled: params.scheduled === true } : {}),
          ...(reasoning ? { reasoning } : {}),
          ...(params.thinking ? { thinking: { ...params.thinking, ...(reasoning ? { marks: thinkingMarks(responseMessage.parts) } : {}) } } : {}),
          ...(contextReport.success ? { contextBudget: contextReport.data } : {}),
          ...(steps ? { steps } : {}),
          // Recorded so the note about a tool this turn could not use survives a
          // reload and is stated once, instead of only existing in the model's
          // prose or only in the live stream.
          ...(params.usageId ? { usageId: params.usageId } : {}),
          ...(params.runId ? { runId: params.runId } : {}),
          ...(params.runId ? { runIds: [...new Set([...(conversation.previousRunIds ?? []), params.runId])] } : {}),
          modelLabel: `${input.modelRef.providerId}/${input.modelRef.modelId}`,
          ...(!isAborted && !generationFailed && params.answeredBy ? { answeredBy: params.answeredBy } : {}),
          ...(unavailableTools.length ? { unavailableTools } : {}),
          ...storedToolPositions(responseMessage.parts, toolItems, params.steering,
            params.completion?.delivery === "waiting_approval" ? params.progressBoundary : undefined),
          ...(params.skippedTool ? { skippedTool: params.skippedTool } : {}),
          tools: toolItems,
        })
        : assistantText;

    if (!content.trim()) return;

    const completedRun = params.runId && params.completion && !isAborted && !generationFailed
      ? { id: params.runId, reason: params.completion.reason } : undefined;
    const reports = params.heldReports ?? [];
    const reportReceipt = reports.length
      ? (client: Prisma.TransactionClient) => settleHeldSubagentReports(reports, client, chat.id)
      : undefined;
    const context = conversation.regenerationRequestContext;
    const saveContext = context ? (client: Prisma.TransactionClient) => keepRequestContext(chat.id, latestUserMessage?.id, context, client) : undefined;
    if (regenerationSnapshot && latestUserMessage?.id) {
      if (isAborted || generationFailed) return;
      await saveRegeneratedResponse({
        completedRun,
        snapshot: regenerationSnapshot,
        userMessageId: latestUserMessage.id,
        content,
        clientMessageId: responseMessage.id,
        alongside: async client => {
          await reportReceipt?.(client);
          await saveContext?.(client);
        },
      });
    } else {
      await saveChatMessage({
        completedRun,
        chatId: chat.id,
        role: "assistant",
        content,
        status: isAborted || generationFailed ? "error" : "success",
        clientMessageId: responseMessage.id,
        updateExisting: true,
        reportReceipt,
        alongside: saveContext,
      });
    }
  } catch (persistError) {
    const code = persistError instanceof Error && "code" in persistError && typeof persistError.code === "string" && /^P\d{4}$/.test(persistError.code)
      ? persistError.code : normalizeApiError(persistError).code;
    console.error("chat.persist.failed", { code });
    throw normalizeApiError(persistError, t("lib.chat.saveFailed"));
  }
}
