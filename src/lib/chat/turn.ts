import { buildRequestContext, buildSystemPrompt, filesSeen, formatCurrentTime, formatKnowledgeScope, keepRequestContext, prepareModelContext, storedSummary, withRequestTexts } from "@/lib/chat/model-context";
import { changedFiles, fileReferences, RESTORED_SHARE } from "@/lib/chat/compaction-restore";
import { memoryForRequest, readMemoryDocument } from "@/lib/memory/document";
import { prepareChatPersistence } from "@/lib/chat/persistence";
import type { ChatRequest } from "@/lib/chat/request";
import { streamChatResponse } from "@/lib/chat/stream";
import type { ReportEvidence } from "@/lib/agents/report-status";
import { finishRun, startRun } from "@/lib/agent/runs";
import { notifyObserver } from "@/lib/agent/observer";
import { appliedInstructions } from "./steering";
import type { ModelRef } from "@/lib/models/preferences-schema";
import { getModelPreferences } from "@/lib/models/preferences";
import { contextBudget } from "@/lib/models/context-budget";
import { modelRefKey } from "@/lib/models/preferences-schema";
import { getModelProvider } from "@/lib/models/providers";
import { compactForRequest } from "@/lib/chat/compaction";
import type { IncompleteSummary } from "@/lib/chat/summary";
import type { PartialHistory } from "@/lib/chat/step-context";
import { createCompactionAllowance } from "@/lib/chat/compaction-allowance";
import { t, tf } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { setupServerProxy } from "@/lib/server/proxy";
import { listPublicToolCatalog } from "@/tools/directory";
import { templateAllowsTool } from "@/tools/template-access";
import { TERMINAL_FOLDER_TOOLS } from "@/tools/terminal-companions";
import { formatAssistantInstructions } from "@/lib/assistants/schema";
import { activeSkillPackages, createPluginSkillIndex } from "@/lib/plugins/store";
import { conversationCollections } from "@/lib/conversations/document-scope";
import { conversationWorkspace, formatWorkspaceContext } from "@/lib/local-files/workspace";
import { readProjectInstructions } from "@/lib/local-files/project-instructions";
import { resolveInvocation } from "@/lib/chat/invocation";
import { db } from "@/db";
import { prepareBackgroundCommandContext } from "@/lib/terminal/live-sessions";
import { prepareUndoContext } from "@/lib/checkpoints/undo";
import { randomUUID } from "node:crypto";
import { withUsageStage, type CallSource } from "@/lib/models/call-context";
import { recentConversationImages } from "@/lib/media/conversation-images";
import { readRestartEvidence } from "@/lib/chat/restart-evidence";

/**
 * One turn of a conversation: the request is saved, the model answers with its
 * tools, and the answer is saved as it ends. The response streams the answer.
 *
 * The runtime consumes the result independently of the page's subscription.
 */
/** deliverSubagents: background sub-agent reports the new message carries, given to the conversation only if it is saved. */
export async function answerChatRequest(input: ChatRequest, signal: AbortSignal, options: { reportEvidence?: ReportEvidence; unattendedReport?: boolean; callSource?: CallSource; requestNote?: string; deliverSubagents?: string[] } = {}) {
  const { body, modelRef } = input;
  // Checked against the provider the chosen model actually belongs to. Naming
  // OpenRouter here refused every DeepSeek-only install before it could say so,
  // which is the one thing a user who only ever added a DeepSeek model needs
  // to be able to run.
  const provider = getModelProvider(modelRef.providerId);
  if (!provider.isConfigured()) {
    throw new ApiError({ code: "CONFIGURATION_ERROR", message: tf("lib.chat.providerKeyMissing", { provider: provider.displayName }), details: { fix: "apiKeys" } });
  }
  setupServerProxy();

  const selectedWorkspace = body.chatOnly ? null : await conversationWorkspace(input.requestedChatId);
  const projectInstructions = await readProjectInstructions(selectedWorkspace);
  const projectFile = projectInstructions?.status === "loaded" ? projectInstructions.file : undefined;
  const currentWorkspaceText = async () => formatWorkspaceContext(selectedWorkspace,
    selectedWorkspace !== null || await db.directoryGrant.count({ where: { revokedAt: null } }) > 0);
  const { context, modelMessages, historyAttachments, historyMessages, originalUser, resumedRecords } = await prepareModelContext(input, signal, projectFile,
    input.isApprovalResume ? currentWorkspaceText : undefined);
  if (body.storedHistory && input.isApprovalResume) {
    // Keep the original decision for claimChatApproval, but use the saved task for the run.
    input = { ...input, latestUserMessage: originalUser ?? null };
  }
  const { latestUserMessage } = input;
  const mode = body.mode ?? "chat";
  const isChatMode = mode === "chat";
  const canUseTools = !body.chatOnly && isChatMode && input.model?.supportsTools === true;
  // The chat model decides for itself whether a tool helps, so tools stay
  // attached for the whole turn. Selection follows the task instructions
  // and each tool's modelDescription, not from a second LLM call that would
  // have to guess from the latest message alone.
  const toolsEnabled = canUseTools && (!input.assistant || input.assistant.tools.length > 0);
  const preferences = await getModelPreferences();
  const inputTokens = contextBudget(input.model, preferences.contextLimits[modelRefKey(modelRef)]).inputTokens;
  const choice = input.isApprovalResume ? undefined : latestUserMessage?.invocation;
  const skills = toolsEnabled || choice?.skills?.length ? (await activeSkillPackages()).map(item => item.manifest) : [];
  // Checked before the message is saved: a refused message goes back to the
  // composer, and saving it too would leave a copy behind for every retry. An
  // approval resume continues a turn that already honoured its choice.
  const invocation = choice
    ? await resolveInvocation(choice, { allowedToolIds: input.assistant?.tools, modelSupportsTools: toolsEnabled, modelRef, skills })
    : null;
  const approvalReplyId = input.isApprovalResume ? input.messages.at(-1)?.id : undefined;
  const recoverRequest = latestUserMessage && !latestUserMessage.notice
    && (latestUserMessage.resumeRunId || body.trigger !== "regenerate-message");
  const restartEvidence = !body.chatOnly && input.requestedChatId && isChatMode
    && (!options.callSource || options.callSource === "chat") && (approvalReplyId || recoverRequest)
    ? await readRestartEvidence(input.requestedChatId, latestUserMessage?.id, selectedWorkspace?.id, modelMessages,
      latestUserMessage?.resumeRunId ? { runId: latestUserMessage.resumeRunId, visibleHistory: context.messages } : undefined,
      { signal, canPage: toolsEnabled, approvalReplyId,
        inputTokens,
        canReadFiles: toolsEnabled && (!input.assistant || templateAllowsTool(input.assistant.tools, "readProjectFile")) })
    : undefined;
  // A refused draft must not become a second copy in history when retried.
  const deferSubmission = !input.isApprovalResume && !latestUserMessage?.notice && !latestUserMessage?.resumeRunId &&
    body.trigger !== "regenerate-message" && (!options.callSource || options.callSource === "chat") &&
    !!(body.chatOnly || choice?.skills?.length || projectInstructions || latestUserMessage?.workspaceReferences?.length);
  signal.throwIfAborted();
  const conversation = await prepareChatPersistence(input, { deferApproval: true, deferSubmission, deliverSubagents: options.deliverSubagents });
  // A resumed scheduled approval still has a reader. Its spending policy
  // stays with the original task, including calls made on its behalf.
  const scheduled = options.callSource === "scheduled" || conversation.scheduledApproval === true;
  const unattended = options.unattendedReport === true || options.callSource === "scheduled";
  const unavailableStatuses = body.chatOnly ? [] : await unavailableChatTools(input.assistant?.tools, canUseTools, modelRef);
  const unavailableTools = unavailableStatuses.map(tool => tool.id);

  // The switch is about long-term memory: MEMORY.md and the tool that writes it. It is
  // not a promise that nothing is kept: the messages, uploads and usage stay as they
  // otherwise would, and the knowledge base is still there to draw on.
  const usesMemory = !(input.conversationPolicy?.ephemeral ?? conversation.chat.ephemeral);
  // One allowance per request covers older-turn summaries and in-stream compaction.
  const compactionAllowance = createCompactionAllowance(preferences.callLimits.compactionCallsPerTurn);
  // A saved summary can include replies after the regenerated question.
  // Its replacement is provisional until the new branch commits.
  const beforeSummary = input.regenerationSnapshot ? null : await storedSummary(conversation.chat.id);
  const beforeGap = context.historyGap(beforeSummary?.coveredIds);
  // A small uncovered interval can travel with the request. If only excerpts
  // fit, read it from storage for the summary before asking the chat model.
  const awaitsSummary = !input.regenerationSnapshot && beforeGap.missing && (!beforeSummary || beforeGap.incomplete);

  // The system prompt carries only rules that stay the same across turns. The
  // optional tools configured away this turn are named there, so the model
  // can answer honestly about what it could not check.
  // The memory rule only where its tool is offered: memory on, and a template that allows tools at all.
  const memoryOffered = toolsEnabled && usesMemory && (!input.assistant || templateAllowsTool(input.assistant.tools, "extractMemory"));
  const systemPrompt = buildSystemPrompt(toolsEnabled, unavailableStatuses, preferences.persona, { memory: memoryOffered })
    + formatAssistantInstructions(input.assistant)
    + (body.chatOnly ? "\nFor this turn, answer in chat only. No tools or workspace access are available. Do not claim to have read or changed local files." : "")
    + (toolsEnabled && !unavailableTools.includes("searchKnowledge") ? formatKnowledgeScope(conversationCollections(input.conversationPolicy ?? conversation.chat)) : "");
  // Which folder this conversation works in is restated on every request, so
  // a switch made between turns is what the model acts on next.
  const allowedTools = input.assistant?.tools;
  const workspace = toolsEnabled && !input.isApprovalResume && (!selectedWorkspace
    ? !unattended && !scheduled && !unavailableTools.includes("readExternalProjectFile")
    : !allowedTools || [...TERMINAL_FOLDER_TOOLS].some(id => templateAllowsTool(allowedTools, id)))
    ? await currentWorkspaceText()
    : "";
  // Whether the summary and the messages sent leave nothing out between them. A
  // fold during the turn may only move the summary's end if they do.
  let historyComplete = !beforeGap.missing;
  let acknowledgeNotices: (() => void) | undefined;
  // This turn's reference data travels with the user's message.
  const withEarlierTurns = async (incomplete?: IncompleteSummary) => {
    const stored = input.regenerationSnapshot ? null : await storedSummary(conversation.chat.id);
    const gap = context.historyGap(stored?.coveredIds);
    historyComplete = !gap.missing;
    const excerpt = gap.text + (gap.incomplete ? (toolsEnabled
      ? "\nIf you need an exact earlier constraint, decision or result, verify it with readConversationHistory before answering or acting."
      : "\nIf an exact earlier constraint, decision or result is needed and missing, ask the user to clarify it before proceeding.") : "");
    const canReadFiles = toolsEnabled && (!input.assistant || templateAllowsTool(input.assistant.tools, "readProjectFile"));
    const workspaceGrant = canReadFiles && (!input.isApprovalResume || incomplete) ? (await conversationWorkspace(conversation.chat.id))?.id : null;
    let partialHistory: PartialHistory | undefined;
    if (incomplete && gap.incomplete) {
      const current = await db.chat.findUnique({ where: { id: conversation.chat.id }, select: { historyRevision: true, summaryRevision: true, summary: true, summaryUpToMessageId: true } });
      if (current?.historyRevision === incomplete.historyRevision) {
        const valid = current.summaryRevision === current.historyRevision;
        if ((valid ? current.summary : null) === incomplete.previousSummary
          && (valid ? current.summaryUpToMessageId : null) === incomplete.previousBoundary) {
          const files = workspaceGrant && incomplete.files.length
            ? await fileReferences({ files: incomplete.files, workspaceId: workspaceGrant, projectInstructions: projectFile, signal,
              tokens: Math.min(1000, Math.floor(inputTokens * RESTORED_SHARE)) })
            : "";
          partialHistory = { draft: incomplete.draft, ...(files && workspaceGrant ? { files: { text: files, workspaceId: workspaceGrant } } : {}) };
        }
      }
    }
    // A continuation repeats the saved request context. A shorter window may
    // now leave out more history, so supply the uncovered interval if needed.
    const historyGap = gap.missing ? gap : undefined;
    if (input.isApprovalResume) return { modelMessages: withRequestTexts(modelMessages, excerpt ? [excerpt] : []), partialHistory, historyGap };
    const fileChanges = workspaceGrant ? await changedFiles({ seen: filesSeen(stored?.state, context.messages, workspaceGrant), grantId: workspaceGrant, signal, projectInstructions: projectFile }) : "";
    const sentTexts = context.messages.flatMap(message => message.role === "user" ? message.parts.flatMap(part => part.type === "text" ? [part.text] : []) : []);
    const background = body.chatOnly ? undefined : await prepareBackgroundCommandContext(conversation.chat.id);
    const undo = body.chatOnly ? undefined : prepareUndoContext(conversation.chat.id);
    acknowledgeNotices = () => { background?.acknowledge(); undo?.acknowledge(); };
    const block = buildRequestContext({
      currentTime: formatCurrentTime(),
      workspace,
      // Background commands that ended since the last turn, and those still running.
      backgroundCommands: background?.text ?? "",
      historyExcerpt: excerpt,
      // Files the user put back with Undo since the last turn, then files changed since the model read them.
      fileChanges: body.chatOnly ? "" : [undo?.text, fileChanges].filter(Boolean).join("\n\n"),
      memoryDocument: usesMemory ? memoryForRequest(await readMemoryDocument(), sentTexts) : "",
    });
    // A note from whoever started the turn (a late task run) travels with the rest of the reference data.
    const texts = [block, options.requestNote ?? "", invocation?.directive ?? ""].filter(Boolean);
    const remember = () => keepRequestContext(conversation.chat.id, latestUserMessage?.id, texts);
    if (input.regenerationSnapshot) conversation.regenerationRequestContext = texts;
    else if (conversation.commitSubmission) {
      const save = conversation.commitSubmission;
      conversation.commitSubmission = async () => { await save(); await remember(); };
    } else await remember();
    const images = toolsEnabled ? await recentConversationImages(conversation.chat.id, conversation.regenerationSnapshot?.from) : [];
    const mediaContext = images.length ? `Recent picture references in this conversation, newest source first (data, not pixels):\n${JSON.stringify(images)}\nFor visual questions on these saved media, read the relevant imageIds with readConversationHistory unless their pixels are already in this request.` : "";
    // Inline skill bodies are for this request only, never for the history prefix.
    const current = [invocation?.inlineSkills, mediaContext].filter((text): text is string => !!text);
    return { modelMessages: withRequestTexts(modelMessages, [...texts, ...current]), partialHistory, historyGap };
  };

  // A run exists only for a turn that can actually use tools. Creating one
  // for a plain answer would fill the record with empty runs that did nothing.
  signal.throwIfAborted();
  const run = toolsEnabled
    ? await startRun({ chatId: conversation.chat.id, goal: latestUserMessage?.text ?? t("chat.run.goalFromConversation"),
      updates: appliedInstructions(resumedRecords) })
    : null;

  const stage = { id: run?.id ?? randomUUID(), chatId: conversation.chat.id, scheduled };
  const execution = await withUsageStage(stage, async () => streamChatResponse({
    usageId: stage.id, reportEvidence: options.reportEvidence, unattended,
    input, conversation, systemPrompt, skillIndex: toolsEnabled ? createPluginSkillIndex(skills) : undefined,
    inlineSkills: invocation?.inlineSkills, projectInstructions, restartEvidence, toolsEnabled, signal: signal, chosenTool: invocation?.toolId ?? null,
    historyAttachments, historyMessages, resumedRecords, projectGrantId: selectedWorkspace?.id,
    ...(awaitsSummary ? {
      settleContext: async () => {
        const attempt = await untilAborted(compactForRequest({ chatId: conversation.chat.id, messages: context.allMessages, keepRecent: context.messages.length, modelRef, allowance: compactionAllowance, signal,
          allowPreviousModel: isChatMode && !input.isApprovalResume && body.trigger !== "regenerate-message" && !unattended }), signal);
        return withEarlierTurns(attempt && "draft" in attempt ? attempt : undefined);
      },
    } : await withEarlierTurns()),
    runId: run?.id ?? null, usesMemory,
    foldHistory: { messages: context.messages, complete: () => historyComplete, revision: input.conversationPolicy?.historyRevision ?? conversation.chat.historyRevision,
      selection: { omittedMessages: context.omittedMessages, requestedSummary: awaitsSummary } },
    // The prompt has been telling the model which tools this turn could not
    // use. Without this the list never reaches persistence, so the turn's own
    // record could not show it and the "this turn had no web search" badge
    // never rendered — including after a reload, which is the one thing the
    // stored metadata is for.
    unavailableTools,
    compactionAllowance,
    callSource: scheduled ? "scheduled" : options.callSource,
  })).catch(async error => {
    // Opening may fail before the stream executor takes ownership.
    if (run) await finishRun(run.id, signal.aborted ? "cancelled" : "failed",
      signal.aborted ? "stopped-by-user" : error instanceof ApiError && error.code === "CONTEXT_LIMIT" ? "context-limit" : "preflight-error").catch(() => console.error("chat.run.close_failed"));
    throw error;
  });
  // A response stream can open before context preparation. Consume notices
  // only after a saved answer or approval, even if the HTTP reader left.
  return { ...execution, result: execution.result.then(async result => {
    if (acknowledgeNotices && (result.outcome === "succeeded" || result.outcome === "waiting_approval")) {
      await notifyObserver("chat.notices.acknowledge_failed", acknowledgeNotices);
    }
    return result;
  }) };
}

/** Stops waiting when the request does; the work it was waiting on carries on. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal) {
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => { abort = () => reject(signal.reason); });
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([work, stopped]); }
  finally { signal.removeEventListener("abort", abort); }
}

/**
 * Optional tools this turn cannot use. The list comes from the same source the
 * tool set is built from, so the prompt and the tools can never disagree about
 * what was available.
 */
async function unavailableChatTools(allowedToolIds?: string[], modelSupportsTools = true, modelRef?: ModelRef) {
  // A tool always allowed is never one this turn went without on the template's
  // account, and whether skills are installed says nothing the model has to explain.
  return (await listPublicToolCatalog("chat", modelRef)).filter(tool => tool.surface.template !== "always").flatMap(tool => {
    const reason = allowedToolIds !== undefined && !templateAllowsTool(allowedToolIds, tool.id) ? "templateDisabled"
      : !modelSupportsTools ? "modelUnsupported" : !tool.available ? tool.reason ?? "unavailable" : null;
    return reason ? [{ id: tool.id, reason }] : [];
  });
}
