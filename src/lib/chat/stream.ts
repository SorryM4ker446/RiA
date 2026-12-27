import { stopReplySubagents } from "@/lib/agents/live-subagents";
import { captureParentContext, type ParentContext } from "@/lib/agents/parent-context";
import { appliedInstructions, type SteeringRecord } from "./steering";
import { currentTurn } from "@/lib/models/call-slots";
import { withModelCallSource, type CallSource } from "@/lib/models/call-context";
import { getChatModel } from "@/lib/ai/client";
import { getModelProvider } from "@/lib/models/providers";
import { getLatestUserMessage, getTextFromUIMessage } from "@/lib/ai/ui-message";
import { readMessageNotice } from "@/lib/chat/invocation-schema";
import { t } from "@/lib/locale";
import { ApiError, apiErrorPayload, normalizeApiError } from "@/lib/server/api-error";
import { createModelTools } from "@/tools/execution";
import type { ModelMessage } from "ai";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { createUIMessageStream, createUIMessageStreamResponse, generateId, smoothStream, stepCountIs, streamText, wrapLanguageModel, type TextStreamPart, type ToolSet, type UIMessage, type UIMessageChunk, type UIMessageStreamWriter } from "ai";
import { prepareToolDefinitions } from "./tool-definitions";
import { convertToLanguageModelPrompt, standardizePrompt } from "ai/internal";
import { isContextOverflow } from "@/lib/models/context-overflow";
import { getToolItemsFromResponseMessage, claimChatApproval, persistChatResponse, type ChatPersistence } from "@/lib/chat/persistence";
import { backgroundLaunchIds } from "./store";
import type { ChatRequest } from "@/lib/chat/request";
import { retainDataOperation } from "@/lib/server/data-operations";
import { recordRunInstructions, currentProcessStart, finishRun, runStillAllowsStep, runStepCeiling } from "@/lib/agent/runs";
import { readBackgroundTerminalOutcomes } from "@/lib/terminal/background-records";
import { getModelPreferences, modelInLibrary } from "@/lib/models/preferences";
import { conversationCollections } from "@/lib/conversations/document-scope";
import { contextBudget, estimateTextTokens } from "@/lib/models/context-budget";
import { modelRefKey } from "@/lib/models/preferences-schema";
import { createStepContext, withoutToolRecords, type PartialHistory } from "./step-context";
import { restartEvidenceWorkspace, type RestartEvidence } from "./restart-evidence";
import { createLocalFileImages } from "@/lib/project-files/content";
import { latestRecordedImages, selectPriorLocalImages } from "@/lib/project-files/image-reference";
import { createThinkingClock, thinkingRecordSchema } from "./thinking";
import { completedToolName } from "./tool-outcome";
import { summarizeWithInternalAgent, type CompactionAllowance } from "./task-summary";
import { commitTurnFold, keepRestoredContext } from "./summary";
import { storedSummary } from "./model-context";
import { createModelProgress } from "@/tools/model-progress";
import type { ContextReport } from "./context-report";
import { prepareStepImages, stepImageStats } from "./step-images";
import type { ConversationImageScope } from "@/lib/media/conversation-images";
import { EMPTY_SUMMARY_STATE, foldIntoState, recordedFacts, toolCallsIn, type SummaryState } from "./compaction-state";
import { restoredContext } from "./compaction-restore";
import { conversationWorkspace, requireConversationWorkspace } from "@/lib/local-files/workspace";
import { instructionReadLimit, type ProjectInstructions } from "@/lib/local-files/project-instructions";
import { contextCalibration, conversationCalibration, recordContextCalibration } from "@/lib/models/context-calibration";
import { compactAfterTurn } from "./compaction";
import { planReminder } from "@/tools/definitions/update-plan";
import { hasUnseenGeneratedImage } from "@/tools/definitions/generate-image";
import { UNSEEN_IMAGE_REPLY_INSTRUCTION } from "@/lib/prompts";
import { pendingSubagentReports, visibleReportIds } from "@/lib/agents/subagents";
import { prepareReportNotice, reportNoticeBudget, REPORT_CHECK, type ReportPreview } from "@/lib/agents/report-context";
import { stepToolOffer, toolLoadingOf } from "@/tools/deferred";
import { createTurnFailureReader } from "./tool-failure";
import { projectReasoning } from "@/lib/models/reasoning-replay";
import { classifyAnswer, reportAnswerExpectation, type TurnResult, type TurnExecution } from "./finish-reason";
/** OpenRouter passes along reasoning it cannot show as encrypted details. */
function hasEncryptedReasoning(metadata: unknown) {
  const details = (metadata as { openrouter?: { reasoning_details?: unknown } } | undefined)?.openrouter?.reasoning_details;
  return Array.isArray(details) && details.some(detail => (detail as { type?: unknown })?.type === "reasoning.encrypted");
}

/** Whether the answer ends asking the user to decide something first (an approval or a question). */
const awaitsDecision = (message: UIMessage) => message.parts.some(part => part.type.startsWith("tool-") && "state" in part && part.state === "approval-requested");

/** The SDK streams the parsed call before needsApproval binds its references and adds the verdict. */
function showReviewedCalls() {
  type Part = TextStreamPart<ToolSet>;
  const pending = new Map<string, Extract<Part, { type: "tool-call" }>>();
  return new TransformStream<Part, Part>({
    transform(part, controller) {
      if (part.type === "tool-call" && (part.toolName === "generateImage" || part.toolName === "organizeExternalProjectFile")) {
        pending.set(part.toolCallId, part);
        return;
      }
      const id = part.type === "tool-approval-request" ? part.toolCall.toolCallId
        : part.type === "tool-result" || part.type === "tool-error" ? part.toolCallId : undefined;
      const call = id ? pending.get(id) : undefined;
      if (call) {
        pending.delete(call.toolCallId);
        controller.enqueue(part.type === "tool-approval-request" ? part.toolCall : call);
      }
      if (part.type === "finish-step" || part.type === "abort" || part.type === "error") {
        for (const unsettled of pending.values()) controller.enqueue(unsettled);
        pending.clear();
      }
      controller.enqueue(part);
    },
  });
}

type ChatAnswer = { unverifiedReports?: boolean; unattendedReport?: boolean; usageId?: string; projectGrantId?: string; input: ChatRequest; conversation: ChatPersistence; systemPrompt: string; modelMessages: ModelMessage[]; toolsEnabled: boolean; signal: AbortSignal; unavailableTools?: string[]; runId?: string | null; usesMemory?: boolean; compactionAllowance?: CompactionAllowance; chosenTool?: string | null;
  /** The part of the system prompt listing skills, which the usage view counts separately. */
  skillsPrompt?: string;
  projectInstructions: ProjectInstructions;
  restartEvidence?: RestartEvidence;
  historyAttachments?: { count: number; bytes: number };
  historyMessages?: UIMessage[];
  resumedRecords?: SteeringRecord[];
  partialHistory?: PartialHistory;
  historyGap?: { text: string; requests?: readonly string[] };
  /** The messages this request sent, and whether they and the summary leave nothing out. */
  foldHistory?: { messages: UIMessage[]; complete: () => boolean; revision: number; selection: ContextReport["history"] };
  /** Whose calls these are: a turn the user is waiting on, or a task that started on its own and is held to the background limits. */
  callSource?: CallSource };
const LOOKUP_HINT = "Original messages, pictures and tool results stay saved. For an exact quotation or diagnostic line, verify it against the original saved record using readConversationHistory. Copy the source text and punctuation verbatim, keeping exit codes and other metadata outside the quotation unless they were in the line itself. When asked for the current state of an earlier approval, check the saved tool record for its decision. Also consult the original when an earlier constraint is unclear. Use a recorded messageId or toolCallId when available, or search a short literal phrase, identifier or command. For saved picture pixels, use imageIds.";
const streamError = (error: unknown) => JSON.stringify(apiErrorPayload(normalizeApiError(error, t("lib.chat.generateFailed"))));

/**
 * The response for one turn. Given `settleContext`, the response starts first and
 * tells the reader context is being organized, then the answer opens once it is
 * ready, so anything that refuses the answer from then on reads as a stream error.
 */
export async function streamChatResponse(params: Omit<ChatAnswer, "modelMessages"> & ({ modelMessages: ModelMessage[]; settleContext?: undefined } | { modelMessages?: undefined; settleContext: () => Promise<Pick<ChatAnswer, "modelMessages" | "partialHistory" | "historyGap">> })): Promise<TurnExecution> {
  let settled: TurnResult | undefined;
  const onSettled = (result: TurnResult) => { settled = result; };
  // A fold may be what opens the response, or happen between tool steps
  // or on a provider retry. All use the same transient channel for this turn.
  let announce: (() => void) | undefined;
  let connect!: (writer: UIMessageStreamWriter) => void;
  const connected = new Promise<UIMessageStreamWriter>(resolve => { connect = resolve; });
  async function organize<T>(work: () => Promise<T>) {
    announce?.();
    const writer = await connected;
    const { signal } = params;
    signal.throwIfAborted();
    // End the wait on stop even if the provider is still returning a result.
    // An end signal alone says nothing about the success of the summary.
    const end = () => writer.write({ type: "data-context-status", data: { organizing: false }, transient: true });
    writer.write({ type: "data-context-status", data: { organizing: true }, transient: true });
    signal.addEventListener("abort", end, { once: true });
    try { return await work(); }
    finally {
      signal.removeEventListener("abort", end);
      if (!signal.aborted) end();
    }
  }
  const respond = (execute: (writer: UIMessageStreamWriter) => Promise<void>) => {
    let resolve!: (result: TurnResult) => void;
    const result = new Promise<TurnResult>(done => { resolve = done; });
    const stream = createUIMessageStream({
      async execute({ writer }) {
        connect(writer);
        try {
          await execute(writer);
          if (!settled) throw new Error("Missing turn result");
          resolve(settled);
        } catch (error) {
          currentTurn()?.steering?.close();
          const stopped = params.signal.aborted && !settled;
          const failure: TurnResult = stopped ? { outcome: "stopped" } : { outcome: "failed", errorCode: normalizeApiError(error).code };
          if (!settled && params.runId) {
            await finishRun(params.runId, stopped ? "cancelled" : "failed", stopped ? "stopped-by-user" : failure.errorCode === "CONTEXT_LIMIT" ? "context-limit" : "stream-error")
              .catch(() => console.error("chat.run.close_failed"));
          }
          resolve(settled ?? failure);
          throw error;
        }
      },
      onError: streamError,
    });
    return { result, response: createUIMessageStreamResponse({ stream,
      headers: {
        "x-chat-id": params.conversation.chat.id,
        "x-model-id": params.input.modelRef.modelId,
        ...(params.runId ? { "x-chat-run-id": params.runId } : params.usageId ? { "x-chat-usage-id": params.usageId } : {}),
        "Cache-Control": "no-store",
      },
    }) };
  };
  const relay = async (stream: ReadableStream<UIMessageChunk>, writer: UIMessageStreamWriter) => {
    // The SDK continues consuming after the HTTP reader disconnects. Hold
    // the restore gate until that consumer and message persistence finish.
    const release = retainDataOperation(), reader = stream.getReader();
    try {
      // All paths reach relay only after openChatAnswer has committed the draft.
      // Earlier context-status events alone say nothing about persistence.
      const { latestUserMessage, isApprovalResume, body } = params.input;
      if (latestUserMessage?.id && !isApprovalResume && body.trigger !== "regenerate-message") {
        writer.write({ type: "data-submission-saved", data: latestUserMessage.id, transient: true });
      }
      // The SDK emits finish before calling onFinish. Hold just that chunk
      // until the message and run have been saved.
      let finish: Extract<UIMessageChunk, { type: "finish" }> | undefined;
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        if (item.value.type === "finish") finish = item.value;
        else writer.write(item.value);
      }
      if (settled?.completion?.reason === "empty-report") {
        writer.write({ type: "error", errorText: streamError(new ApiError({ code: "UPSTREAM_FAILED", message: t("chat.delivery.empty") })) });
      } else if (finish && settled) {
        const metadata = { ...finish.messageMetadata as object, completion: settled.completion };
        writer.write({ ...finish, messageMetadata: metadata });
      }
    }
    finally { reader.releaseLock(); release(); }
  };
  if (!params.settleContext) {
    // A request that must fold before it can start stops holding the response back,
    // so the reader is told why the answer is taking a while.
    const folding = new Promise<"folding">(resolve => { announce = () => resolve("folding"); });
    const opening = openChatAnswer({ ...params, onSettled, modelMessages: params.modelMessages, organize });
    const first = await Promise.race([opening, folding]);
    announce = undefined;
    if (first !== "folding") return respond(writer => relay(first, writer));
    return respond(async writer => {
      const release = retainDataOperation();
      try { await relay(await opening, writer); }
      finally { release(); }
    });
  }
  const { settleContext } = params;
  return respond(async writer => {
    const release = retainDataOperation();
    try {
      const context = await organize(settleContext);
      await relay(await openChatAnswer({ ...params, ...context, onSettled, organize }), writer);
    } finally { release(); }
  });
}

/**
 * Ends the answer the moment the turn is stopped. The SDK notices a stop only
 * when it reads more from the provider, and the smoothing above writes out what
 * it already holds before it reads again: a provider that sent much of the
 * answer at once would keep the stopped answer going until all of that was
 * written. Here the stop ends it with the SDK's own abort, so the answer is
 * saved as stopped, where it was, as it would be had the provider been slower.
 */
function endsWhenStopped(signal: AbortSignal) {
  return () => {
    let stop = () => {};
    return new TransformStream<TextStreamPart<ToolSet>, TextStreamPart<ToolSet>>({
      start(controller) {
        stop = () => {
          try {
            controller.enqueue({ type: "abort", ...(signal.reason !== undefined ? { reason: String(signal.reason) } : {}) } as TextStreamPart<ToolSet>);
            controller.terminate();
          } catch { /* Already ended on its own. */ }
        };
        if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
      },
      transform(chunk, controller) { controller.enqueue(chunk); },
      flush() { signal.removeEventListener("abort", stop); },
    });
  };
}

async function openChatAnswer(params: ChatAnswer & { onSettled: (result: TurnResult) => void; organize: (work: () => Promise<string>) => Promise<string> }) {
  const { input, conversation, systemPrompt, toolsEnabled, signal } = params;
  const turn = currentTurn();
  let fittedInstructions = 0;
  const { modelRef, body } = input;
  const messages = params.historyMessages ?? input.messages;
  const { chat } = conversation;
  if (toolsEnabled && input.model?.supportsTools !== true) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: `${t("lib.models.chatPrefix")} ${modelRef.modelId} ${t("lib.models.chatNoTools")}` });
  }
  let errorCode: string | undefined;
  let finalText = "";
  let expectedReportAnswer: string | null | undefined;
  let unverified = !!params.unverifiedReports;
  const offeredTools = new Set<string>();
  let skippedTool: string | undefined;
  // An approval resume continues the same turn, so its reasoning time adds up.
  const earlierThinking = input.isApprovalResume ? thinkingRecordSchema.safeParse((messages.at(-1)?.metadata as { thinking?: unknown } | undefined)?.thinking) : null;
  const thinkingClock = createThinkingClock(Date.now, earlierThinking?.success ? earlierThinking.data : undefined);
  const runId = params.runId ?? null;
  let runIds = [...new Set([...(conversation.previousRunIds ?? []), ...(runId ? [runId] : [])])];
  const stepCeiling = await runStepCeiling(runId);
  const closeRun = async (status: "failed" | "cancelled", reason?: string) => {
    if (!runId) return;
    const saved = await finishRun(runId, status, reason);
    if (saved?.status !== status) throw new ApiError({ code: "CONFLICT", message: t("lib.chat.saveFailed") });
  };

  const preferences = await getModelPreferences();
  const { projectInstructions } = params;
  const projectPrompt = projectInstructions?.status === "loaded" ? projectInstructions.prompt : "";
  const projectFile = projectInstructions?.status === "loaded" ? projectInstructions.file : undefined;
  const unattended = params.unattendedReport === true || params.callSource === "scheduled";
  const scheduled = params.callSource === "scheduled" || conversation.scheduledApproval === true;
  const steering = scheduled || unattended ? undefined : turn?.steering;
  const source = scheduled ? "scheduled" : params.callSource ?? "chat";
  let activeRef = modelRef;
  let activeSystem = systemPrompt;
  let reviewMessages: ModelMessage[] | undefined;
  const stored = input.regenerationSnapshot ? null : await storedSummary(chat.id);
  const reviewUserText = input.latestUserMessage?.notice ? [] : messages.flatMap(message =>
    message.role === "user" && !readMessageNotice(message.metadata) ? [getTextFromUIMessage(message)] : []);
  const imageScope: ConversationImageScope | undefined = conversation.regenerationSnapshot
    ? { through: conversation.regenerationSnapshot.from, generated: new Set(), ...(runId ? { localRunId: runId } : {}) } : undefined;
  const claimedCalls = new Map<string, string>();
  const resumedRecords = params.resumedRecords ?? [];
  // A prior section may have used tools without producing any reasoning
  // record. Its updates still divide this turn after approval or regeneration.
  if (!earlierThinking?.success && resumedRecords.some(item => item.state === "applied")) thinkingClock.startSection();
  let imageInput = input.model?.supportsImageInput === true;
  const localFileImages = createLocalFileImages(() => imageInput);
  const budget = contextBudget(input.model, preferences.contextLimits[modelRefKey(modelRef)]);
  const reviewHistory = {
    revision: params.foldHistory?.revision ?? chat.historyRevision, requestId: input.latestUserMessage?.id,
    regenerating: !!conversation.regenerationSnapshot, summary: conversation.regenerationSnapshot ? null : stored?.summary,
    covered: !!stored?.coveredIds.length, updates: appliedInstructions(resumedRecords),
  };
  const request = input.latestUserMessage?.text ?? (input.isApprovalResume ? getLatestUserMessage(messages)?.text : undefined) ?? "";
  // File discovery and image edits constrain their inputs to the last user
  // turn. Keep its original words and applied revisions together on replay too.
  const refreshToolRequest = () => {
    if (reviewUserText.length && reviewHistory.updates.length)
      reviewUserText[reviewUserText.length - 1] = [request, ...reviewHistory.updates].join("\n");
  };
  refreshToolRequest();
  let batchContext: ParentContext | undefined;
  function captureBatch() {
    if (batchContext) return batchContext;
    const fitted = stepContext.delegationInput();
    if (!fitted) return;
    return batchContext = captureParentContext({
      chatId: chat.id, runId, fitted, original: messages, historyGap: params.historyGap,
      // Earlier applied updates are already part of their replayed user message.
      updates: reviewHistory.updates.slice(appliedInstructions(resumedRecords).length),
      textOnlySummary: !!foldState.textOnly && fitted.summary === stored?.summary,
    });
  }
  const modelTools = toolsEnabled ? await createModelTools({ onStepRecordFailure: () => { unverified = true; },
    captureParentContext: captureBatch,
    acceptsReportCursor: (id, search, offset): boolean => stepContext.acceptsReportCursor(id, search, offset),
    signal, steering, claimedCalls, parentGrantId: params.projectGrantId ?? null, restartHistory: params.restartEvidence?.history,
    budget, modelRef, chatId: chat.id, runId, toolIds: input.assistant?.tools, usesMemory: params.usesMemory !== false, documentCollections: conversationCollections(input.conversationPolicy ?? chat), unattended, scheduled, compactionAllowance: params.compactionAllowance,
    reviewHistory,
    activeModel: () => activeRef, reviewMessages: () => reviewMessages, reviewUserText, deferImageOutput: true, imageScope, localFileImages }) : undefined;
  const tools = modelTools?.sdk.tools;
  // An assistant's tools can all be unavailable this turn, leaving none to send.
  const modelMessages = tools && !Object.keys(tools).length && !input.isApprovalResume ? withoutToolRecords(params.modelMessages) : params.modelMessages;
  const priorLocalImages = request && !input.latestUserMessage?.notice && (tools?.readProjectFile || tools?.readExternalProjectFile)
    ? selectPriorLocalImages(await latestRecordedImages(chat.id, new Date(), imageScope), request, !!tools.readProjectFile, !!tools.readExternalProjectFile) : [];
  const projectStep = (stepMessages: ModelMessage[]) => prepareStepImages(projectReasoning(stepMessages, activeRef), { chatId: chat.id, supportsImages: imageInput, inputTokens: stepContext.report.budget.inputTokens, historyAttachments: params.historyAttachments, signal, imageScope, localFileImages, priorLocalImages, workspaceReferences: input.latestUserMessage?.workspaceReferences });
  const toolDefinitions = tools ? await prepareToolDefinitions(tools) : undefined;
  const reader = toolLoadingOf(tools)?.deferred.has("checkSubagents")
    ? toolDefinitions?.find(tool => tool.name === "checkSubagents") : undefined;
  const readerTokens = reader ? estimateTextTokens(JSON.stringify(reader)) + 1 : 0;
  const analysis = toolLoadingOf(tools)?.deferred.has("analyzeReport")
    ? toolDefinitions?.find(tool => tool.name === "analyzeReport") : undefined;
  const analysisTokens = analysis ? estimateTextTokens(JSON.stringify(analysis)) + 1 : 0;
  let offerReportLookup = false;
  let offerAnalysis = false;
  let activeTools: string[] | null = null;
  const selectTools = (history: ModelMessage[], step: number, stop = false) => (covered: ReadonlySet<string>, expandedNotes: boolean, resumingReport: boolean) => {
    if (!tools || !toolDefinitions) return {};
    const override = stop ? [] : !fittedInstructions && step === 0 && params.chosenTool ? [params.chosenTool] : undefined;
    const include: string[] = [];
    if (reader && (resumingReport || (expandedNotes && offerReportLookup))) include.push(reader.name);
    if (analysis && expandedNotes && offerAnalysis) include.push(analysis.name);
    const offer = stepToolOffer(tools, toolDefinitions, history, covered, override, include);
    activeTools = offer.activeTools;
    return offer;
  };
  const sentTools = () => tools && activeTools
    ? activeTools.length ? Object.fromEntries(Object.entries(tools).filter(([name]) => activeTools!.includes(name))) : undefined
    : tools;
  // Explicit-history clients opt into conversation-specific usage samples by
  // including them. Additional rows restored for review must not change that scale.
  const calibration = await conversationCalibration(modelRef, body.storedHistory ? messages : input.messages);
  const contextReport = () => ({ ...stepContext.report, modelLabel: `${activeRef.providerId}/${activeRef.modelId}`, history: params.foldHistory?.selection,
    ...(projectInstructions?.status === "unreadable" ? { projectInstructionsStatus: projectInstructions.status } : {}),
    ...(params.compactionAllowance?.exhausted ? { compactionAllowanceExhausted: true } : {}) });
  // The conversation's one summary. A fold during this turn updates it, so the next
  // request, or this turn resuming after an approval, does not pay for the work again.
  let keptSummary = stored?.summary ?? null, summaryModel = "", foldState = stored?.state ?? EMPTY_SUMMARY_STATE;
  let foldWrites: Promise<unknown> = Promise.resolve();
  let restoredSeen: SummaryState["files"] = [];
  const stepContext = createStepContext({ budget, system: systemPrompt + projectPrompt, signal, calibration, projectInstructionsFile: projectFile,
    sizes: { skills: params.skillsPrompt, projectInstructions: projectPrompt },
    handoff: stored ? { state: stored.summary, calls: stored.state.calls, restored: toolsEnabled ? stored.state.restored : undefined } : null,
    partialHistory: params.partialHistory,
    userHistory: () => foldState.userHistory,
    reportSearches: tools?.checkSubagents ? {
      current: () => foldState.reportSearches, visible: ids => visibleReportIds(chat.id, ids),
    } : undefined,
    restartEvidence: params.restartEvidence && { ...params.restartEvidence, currentWorkspace: () => restartEvidenceWorkspace(chat.id, params.restartEvidence!) },
    recorded: async () => {
      const backgroundIds = foldState.log.flatMap(entry => typeof entry !== "string" && entry.background ? [entry.id] : []);
      const outcomes = await readBackgroundTerminalOutcomes(chat.id, backgroundIds).catch(error => {
        console.error("chat.compaction.terminal-outcomes.failed", normalizeApiError(error).code);
        return undefined;
      });
      return [recordedFacts(foldState, outcomes, currentProcessStart()), tools?.readConversationHistory ? LOOKUP_HINT : ""].filter(Boolean).join("\n");
    },
    summarize: (records, previous, sent) => params.organize(async () => {
      // Replayed updates already travel in history. Only revisions accepted
      // by an earlier model step can explain the evidence being folded now.
      const latest = getLatestUserMessage(messages);
      const revisions = appliedInstructions(steering?.snapshot().records.slice(resumedRecords.length));
      const updates = revisions.map(text => ({ role: "user" as const, content: "[User update during this task]\n" + text }));
      const goal = [latest?.notice ? undefined : latest?.text, ...updates.map(item => item.content)].filter(Boolean).join("\n");
      const { state, modelRef: used } = await summarizeWithInternalAgent({ main: activeRef, records, previous, signal, allowance: params.compactionAllowance, request: goal,
        beforeSubmit: stepContext.authorizeRestoredContext,
        ...(sent && !stepImageStats(sent.messages).count && params.foldHistory?.complete() !== false ? { conversation: {
          system: activeSystem, tools: sentTools(), ...sent, messages: [...sent.messages, ...updates],
        } } : {}) });
      summaryModel = `${used.providerId}:${used.modelId}`;
      return state;
    }),
    ...(toolsEnabled ? {
      restoreWorkspace: async () => tools?.readProjectFile ? (await conversationWorkspace(chat.id))?.id ?? null : null,
      restoreAfterFold: async (inUse: Set<string>, workspaceId: string | null, inputTokens: number) => {
        const { text, seen } = await restoredContext({ state: foldState, inUse, signal, inputTokens, allowSkills: true,
          workspaceId, allowFiles: workspaceId !== null, projectInstructions: projectFile });
        restoredSeen = seen;
        return text;
      },
      onRestored: restored => {
        const seen = restoredSeen;
        if (input.regenerationSnapshot) return;
        foldWrites = foldWrites.then(async () => { if (keptSummary) await keepRestoredContext({ chatId: chat.id, expected: keptSummary, restored, seen }); }).catch(() => console.error("chat.fold.save.failed"));
      },
    } : {}),
    onFold: fold => {
      const toolCalls = toolCallsIn(fold.evidence, stepContext.shownReportMatches);
      foldState = foldIntoState(foldState, { toolCalls });
      // A later fold can build on excerpts from an earlier failed fold. Neither
      // may replace the persisted summary, even if the later model call succeeds.
      if (stepContext.report.degraded || input.regenerationSnapshot) return;
      const history = params.foldHistory?.messages ?? [];
      const firstKept = history.flatMap((message, index) => message.role === "user" ? [index] : [])[fold.coveredTurns];
      const prefix = fold.coveredTurns > 0 && firstKept > 0 && params.foldHistory?.complete() ? history.slice(0, firstKept) : undefined;
      const coveredMessageIds = prefix?.map(message => message.id);
      const retiredCalls = new Set(prefix?.flatMap(message => message.parts.flatMap(part => "toolCallId" in part ? [part.toolCallId] : [])));
      const modelId = summaryModel;
      foldWrites = foldWrites.then(async () => {
        if (await commitTurnFold({ chatId: chat.id, historyRevision: params.foldHistory?.revision ?? chat.historyRevision, expected: keptSummary, summary: fold.state, change: { calls: fold.calls, toolCalls, retiredCalls }, coveredMessageIds, modelId,
          onSaved: coveredMessageIds?.length ? userHistory => { foldState = { ...foldState, userHistory }; } : undefined })) keptSummary = fold.state;
      }).catch(() => console.error("chat.fold.save.failed"));
      if (coveredMessageIds?.length) return foldWrites;
    },
  });
  function setStepInstructions(projected: ModelMessage[]) {
    activeSystem = hasUnseenGeneratedImage(projected) ? `${systemPrompt}\n${UNSEEN_IMAGE_REPLY_INSTRUCTION}` : systemPrompt;
    stepContext.setSystem(activeSystem + projectPrompt);
  }
  // A provider that refuses a step's input as over its window means the local
  // count was low. The step is compacted and sent again once; the SDK's own
  // messages stay whole, and later steps keep the folded state.
  // The model answering this request: the selected one, or the fallback once
  // it has taken over. Cost and calibration are recorded for it.
  const toPrompt = async (stepMessages: ModelMessage[]): Promise<LanguageModelV3Prompt> => {
    return convertToLanguageModelPrompt({ prompt: await standardizePrompt({ system: activeSystem + projectPrompt, messages: stepMessages }), supportedUrls: await observed.supportedUrls, download: undefined });
  };
  let interruptedText = false;
  const observed: ReturnType<typeof getChatModel> = withModelCallSource(source, () => getChatModel(modelRef, {
    reasoning: input.reasoning,
    // Approval resumes append to the original reply. The fitted prompt can
    // omit both folded results and unfinished calls that the UI still owns.
    reservedToolCallIds: [...foldState.calls, ...messages.flatMap(message => message.role === "assistant"
      ? message.parts.flatMap(part => "toolCallId" in part ? [part.toolCallId] : []) : [])],
    yieldTextLimit: () => {
      interruptedText = !!steering?.pending;
      return interruptedText;
    },
    beforeSubmit: async () => {
      await stepContext.authorizeRestoredContext();
      if (projectFile) await requireConversationWorkspace(chat.id, projectFile.grantId);
    },
    // Whichever model answers takes the request as it stands — same tools, same
    // messages — and the rest of it is planned for that model's own window: the
    // step it takes over is fitted again, and later steps compact against it.
    onSwitch: async ref => {
      activeRef = ref;
      const next = await modelInLibrary("chat", ref);
      const nextBudget = contextBudget(next, preferences.contextLimits[modelRefKey(ref)]);
      imageInput = next?.supportsImageInput === true;
      stepContext.retarget(nextBudget, await contextCalibration(ref));
      refreshStepNotes();
      const projected = await projectStep(reviewMessages ?? modelMessages);
      setStepInstructions(projected);
      return toPrompt((await stepContext.prepare(projected)).messages);
    },
  }));
  // A receipt may reach the renderer before a buffered text delta. Record
  // the preceding model output here, in the same coordinates as readText.
  const continued = input.isApprovalResume ? messages.at(-1) : undefined;
  const prefix = continued?.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("").trimStart() ?? "";
  let written = prefix.length;
  let textOffset = prefix.trimEnd().length;
  let pictureCount = continued?.parts.filter(part => part.type === "tool-generateImage").length ?? 0;
  let reasoningOffset = continued?.parts.flatMap(part => part.type === "reasoning" ? [part.text] : []).join("").trimStart().length ?? 0;
  let toolCount = continued?.parts.filter(part => part.type.startsWith("tool-") || part.type === "dynamic-tool").length ?? 0;
  let separateText = false;
  let recordedInstructions = 0;
  const model = wrapLanguageModel({ model: observed, middleware: { specificationVersion: "v3",
    async wrapStream({ doStream, params: call }) {
      let response: Awaited<ReturnType<typeof doStream>>;
      try { response = await doStream(); }
      catch (error) {
        if (!isContextOverflow(error) || signal.aborted) throw error;
        response = await observed.doStream({ ...call, prompt: await toPrompt(await stepContext.recoverFromOverflow(error)) });
      }
      // A rejected request never applies an update. Once admitted, preserve
      // its instructions for recovery before the SDK can dispatch a tool.
      try {
        signal.throwIfAborted();
        batchContext = undefined;
        if (steering?.pending) {
          const thinking = thinkingClock.report();
          const thinkingKind = thinking?.tailKind === undefined ? thinking?.kind : thinking.tailKind;
          const applied = steering.applied(resumedRecords.length + fittedInstructions, {
            textOffset, ...(pictureCount ? { pictureCount } : {}), reasoningOffset, toolCount,
            ...(thinking ? { thinkingMs: thinking.durationMs } : {}), ...(thinkingKind ? { thinkingKind } : {}),
          });
          if (applied) thinkingClock.startSection();
        }
        if (runId && fittedInstructions > recordedInstructions) {
          await recordRunInstructions(runId, chat.id, request, reviewHistory.updates);
          recordedInstructions = fittedInstructions;
          signal.throwIfAborted();
        }
        return response;
      } catch (error) {
        await response.stream.cancel(error).catch(() => console.error("chat.stream.cancel_failed"));
        throw error;
      }
    },
  } });
  try {
    if (projectInstructions?.status === "too-large") throw instructionReadLimit("AGENTS.md", projectInstructions.bytes);
    const initialMessages = projectPrompt || input.latestUserMessage?.workspaceReferences?.length || input.isApprovalResume
      ? await projectStep(modelMessages) : projectReasoning(modelMessages, activeRef);
    await stepContext.prepare(initialMessages, { selectTools: selectTools(modelMessages, 0) });
    signal.throwIfAborted();
    if (conversation.commitSubmission) {
      await conversation.commitSubmission();
      delete conversation.commitSubmission;
    }
    if (input.isApprovalResume && conversation.approvalDeferred) {
      const approvals = messages.at(-1)!.parts.flatMap(part =>
        part.type.startsWith("tool-") && "state" in part && part.state === "approval-responded" && part.approval.approved
          ? [{ id: part.type.slice(5), callId: part.toolCallId, input: part.input }] : []);
      try {
        for (const approval of approvals) {
          signal.throwIfAborted();
          if (!modelTools) throw new ApiError({ code: "FORBIDDEN", message: t("lib.chat.invocation.toolUnavailable") });
          await modelTools.verifyApproval(approval.id, approval.input);
        }
      } catch (error) {
        if (signal.aborted) throw error;
        const refusal = normalizeApiError(error, t("lib.chat.generateFailed"));
        refusal.details = { ...(typeof refusal.details === "object" ? refusal.details : {}), approvalRetained: true };
        throw refusal;
      }
      signal.throwIfAborted();
      const previous = await claimChatApproval(chat.id, input);
      for (const { callId, id } of approvals) claimedCalls.set(callId, id);
      conversation.previousRunIds = previous;
      steering?.resume(resumedRecords, () => stopReplySubagents(chat.id, previous));
      if (steering) for (const part of messages.at(-1)!.parts) {
        const tool = completedToolName(part);
        if (tool) steering.startedTool(tool);
      }
      runIds = [...new Set([...previous, ...(runId ? [runId] : [])])];
    }
  } catch (error) {
    if (error instanceof ApiError) {
      const details = { ...(typeof error.details === "object" ? error.details : {}), projectGrantId: params.projectGrantId };
      if ((details as { projectLimit?: string }).projectLimit) error.details = details;
      if (input.isApprovalResume && (details as { projectLimit?: string })?.projectLimit) error.details = { ...details, approvalRetained: true };
      else if (conversation.commitSubmission && input.latestUserMessage) {
        error.details = { ...details, unsavedMessageId: input.latestUserMessage.id,
          ...(!body.chatOnly && !input.latestUserMessage.invocation &&
            (details as { projectLimit?: string })?.projectLimit ? { canChatOnly: true } : {}) };
      }
    }
    throw error;
  }
  /**
   * Reports of background sub-agents taken during this turn, sent with each step from the one that took
   * them. They count as given once the answer is saved; a turn that fails, is stopped or stops for an
   * approval leaves them for the next turn (the resumed one takes them again).
   */
  const subagentReports: ReportPreview[] = [];
  let announcedAt = 0;
  let stillRunning = 0;
  let otherNotes: ModelMessage[] = [];
  let answerOnly = false;
  function refreshStepNotes() {
    const { budget, usageCalibration } = stepContext.report;
    const inputTokens = budget.inputTokens / Math.max(1, usageCalibration);
    const withReports = (text: string): ModelMessage[] => [{ role: "user", content: [{ type: "text", text }] }, ...otherNotes];
    const history = reviewMessages ?? [];
    if (!subagentReports.length) {
      // A lookup of a previously delivered report has no new background
      // notice. Offer the calculator for the next step on the same budget.
      const last = history.at(-1);
      offerAnalysis = !answerOnly && !!tools?.analyzeReport && last?.role === "tool" && last.content.some(part => part.type === "tool-result"
        && part.toolName === "checkSubagents") && estimateTextTokens(REPORT_CHECK) + analysisTokens + readerTokens <= reportNoticeBudget(inputTokens)
        && stepContext.visibleReportEvidence(history, Math.max(announcedAt, history.length - 2)).started.size > 0;
      return offerAnalysis ? stepContext.setStepNotes(withReports(REPORT_CHECK), otherNotes) : stepContext.setStepNotes(otherNotes);
    }
    const activity = { ...stepContext.visibleReportEvidence(history, announcedAt), answerOnly };
    const { text: notice, offerLookup } = prepareReportNotice(subagentReports, stillRunning, inputTokens, readerTokens, activity.completed, activity);
    offerReportLookup = offerLookup;
    // Spend only room left after the reader and the actual evidence. The
    // analyzer remains discoverable if its schema would crowd either out.
    offerAnalysis = !answerOnly && !!analysis && estimateTextTokens(notice) + readerTokens + analysisTokens <= reportNoticeBudget(inputTokens);
    // Condensing can precede a fold that removes the evidence itself.
    const receipts = prepareReportNotice(subagentReports, stillRunning, 0, 0, undefined, activity).text;
    stepContext.setStepNotes(withReports(notice), estimateTextTokens(receipts) < estimateTextTokens(notice) ? withReports(receipts) : undefined);
  }
  const heldReports: string[] = [];
  // Exclude reports from the branch being replaced, but leave them pending
  // until the replacement actually commits.
  const replacedLaunches = conversation.regenerationSnapshot ? backgroundLaunchIds(conversation.regenerationSnapshot.messages) : [];
  let completedSteps = 0;
  const generate = (history: ModelMessage[], progress: ReturnType<typeof createModelProgress>) => withModelCallSource(source, () => streamText({
    model,
    maxRetries: 0,
    system: systemPrompt,
    messages: history,
    // Each step's output cap is set where every call is admitted, from that
    // step's own input; see requestOutputCap.
    // The tool the user chose is the only one on offer at first, which needs no
    // provider's support for forcing a call and cannot be refused for reasoning.
    // The model may still answer without it; the turn records that when it does.
    prepareStep: async ({ messages: stepMessages, stepNumber, steps }) => {
      // The approval reviewer reads the actual conversation before app reminders are appended.
      reviewMessages = stepMessages;
      const projected = await projectStep(stepMessages);
      setStepInstructions(projected);
      const priorReports = subagentReports.length;
      // Background sub-agents that ended since the last step: their reports join the turn here and stay
      // with every later step of it. A later turn reads them with checkSubagents.
      if (tools && "runSubagent" in tools) {
        // A check for a specific agent may have already returned its report in a tool result.
        for (const part of stepMessages.at(-1)?.content ?? []) {
          if (typeof part === "string" || part.type !== "tool-result" || part.toolName !== "checkSubagents" || part.output.type !== "json") continue;
          const result = part.output.value as { id?: string; background?: boolean; status?: string; matches?: unknown[] } | null;
          // A search only returned snippets, so a newly finished report
          // must still supply its own status and pending-action notice.
          if (result?.id && result.background && result.status !== "running" && !result.matches) heldReports.push(result.id);
        }
        const reports = await pendingSubagentReports(chat.id, [...heldReports, ...replacedLaunches], turn?.taskRunId ?? null, subagentReports).catch(() => null);
        unverified ||= !reports || reports.unverified;
        if (reports) {
          subagentReports.push(...reports.previews);
          stillRunning = reports.running;
          heldReports.push(...reports.ids);
        }
      }
      // Snapshot after loading images and reports so updates received
      // during those reads can participate in the same decision.
      const instructions = steering?.snapshot().records.slice(resumedRecords.length) ?? [];
      const updates: ModelMessage[] = instructions.map(item => ({ role: "user", content: item.text }));
      const revised = instructions.length !== fittedInstructions;
      // A proposal concerns only the next scalar response. Never enforce an
      // earlier guess after new instructions, evidence or a mixed tool batch.
      const last = steps.at(-1);
      const check = !revised && priorReports === subagentReports.length && last?.toolCalls.length === 1
        ? last.toolResults[0] : undefined;
      expectedReportAnswer = check?.toolName === "analyzeReport" ? reportAnswerExpectation(check.output) : undefined;
      if (revised || subagentReports.length !== priorReports) announcedAt = stepMessages.length;
      if (revised) {
        fittedInstructions = instructions.length;
        reviewHistory.updates = [...appliedInstructions(resumedRecords), ...instructions.map(item => item.text)];
        refreshToolRequest();
      }
      const reminder = tools && "updatePlan" in tools ? planReminder(stepMessages) : null;
      const notes: ModelMessage[] = reminder ? [{ role: "user", content: [{ type: "text", text: reminder }] }] : [];
      if (updates.length) notes.push({ role: "user", content: [{ type: "text", text:
        "[RiA: The user updated this task while it ran. The following messages are in order. Reconsider the plan, pending actions, approvals and delegated work. Check effects already started before proceeding. Do not reuse earlier approvals or repeat completed actions.]" }] });
      // Fresh evidence or a revised task deserves a new decision even if
      // the last action under the old instructions completed a cycle.
      const advice = progress.beforeStep(revised || subagentReports.length !== priorReports ? undefined : steps.at(-1));
      otherNotes = [...notes, ...advice, ...updates];
      answerOnly = progress.finalAnswerOnly;
      refreshStepNotes();
      const prepared = await stepContext.prepare(projected, { selectTools: selectTools(updates.length ? [...stepMessages, ...updates] : stepMessages, completedSteps + stepNumber, progress.finalAnswerOnly) });
      for (const name of Object.keys(sentTools() ?? {})) offeredTools.add(name);
      thinkingClock.stepStarted();
      return { ...prepared, system: activeSystem + projectPrompt, ...(progress.finalAnswerOnly ? { toolChoice: "none" as const } : {}), ...(activeTools ? { activeTools } : {}) };
    },
    onStepFinish: ({ text, usage, toolCalls, stepNumber, reasoning, providerMetadata }) => {
      finalText = text;
      if (text) {
        const chunk = written ? text : text.trimStart();
        if (separateText && written) written += 2;
        separateText = false;
        const visible = chunk.trimEnd().length;
        if (visible) textOffset = written + visible;
        written += chunk.length;
      }
      pictureCount += toolCalls.filter(call => call.toolName === "generateImage").length;
      toolCount += toolCalls.length;
      // Displayed reasoning parts are concatenated verbatim, including
      // whitespace between steps. Only the start of the turn is trimmed.
      for (const part of reasoning) reasoningOffset += (reasoningOffset ? part.text : part.text.trimStart()).length;
      stepContext.observeUsage(usage.inputTokens);
      thinkingClock.stepFinished({ reasoning, hiddenReasoning: (usage.outputTokenDetails?.reasoningTokens ?? 0) > 0 || hasEncryptedReasoning(providerMetadata) });
      if (!completedSteps && !fittedInstructions && stepNumber === 0 && params.chosenTool && !toolCalls.some(call => call.toolName === params.chosenTool)) skippedTool = params.chosenTool;
    },
    abortSignal: signal,
    onChunk: ({ chunk }) => {
      if (chunk.type === "reasoning-delta") thinkingClock.reasoning();
      else if (chunk.type === "text-delta" || chunk.type === "tool-call" || chunk.type === "tool-input-start") thinkingClock.output();
    },
    // Providers send text in uneven bursts. Released a word at a time (a
    // character or two in Chinese), a few milliseconds apart, the answer reads
    // as steady typing rather than jumps; faster than a model writes, so it
    // does not hold the answer back.
    experimental_transform: [
      showReviewedCalls,
      smoothStream({ delayInMs: 6, chunking: new Intl.Segmenter(undefined, { granularity: "word" }) }),
      endsWhenStopped(signal),
    ],
    ...modelTools?.sdk,
    tools: progress.tools,
    // An explicit stop condition also replaces the SDK's default one-step cap.
    // Historical bounded runs keep their recorded ceiling; new runs have none.
    stopWhen: [...(stepCeiling !== null ? [stepCountIs(stepCeiling - completedSteps)] : []), async () => progress.finalAnswerOnly || !(await runStillAllowsStep(runId))],
    onError: ({ error }) => { errorCode ??= readFailure(error).code; },
    onFinish: ({ model }) => {
      console.info("chat.finish", {
        chatId: chat.id,
        modelId: activeRef.modelId,
        modelProvider: activeRef.providerId,
        fallback: activeRef !== modelRef,
        model: model.modelId,
        trigger: body.trigger ?? "submit-message",
      });
    },
  }));

  // Sent at the start too, for an answer stopped before it finishes. A resumed turn
  // keeps the time of the message it continues, as its stored row does.
  const answeredAt = () => input.isApprovalResume ? {} : { createdAt: new Date().toISOString() };
  const usageLink = !runId && params.usageId ? { usageId: params.usageId } : {};
  const readFailure = createTurnFailureReader(() => { try { return getModelProvider(activeRef.providerId).displayName; } catch { return undefined; } });
  // One UI message, one persistence boundary. A text-only finish has no
  // automatic SDK tool loop. If an update arrived during that answer,
  // continue with its response in context, without replaying a submission.
  const records = (): SteeringRecord[] => steering?.snapshot().records.length ? steering.snapshot().records : resumedRecords;
  return createUIMessageStream({
    generateId,
    onError: error => {
      const failure = readFailure(error);
      errorCode ??= failure.code;
      return streamError(failure);
    },
    originalMessages: messages,
    async execute({ writer }) {
      let history = modelMessages;
      let separateReply = false;
      for (;;) {
        interruptedText = false;
        // Only this SDK stream can lose its executable tools. An update
        // received during a final answer starts a new stream under normal
        // authorization and the same remaining run allowance.
        const progress = createModelProgress(tools && { ...tools });
        const result = generate(history, progress);
        const stream = result.toUIMessageStream({
          sendStart: completedSteps === 0,
          onError: error => streamError(readFailure(error)),
          messageMetadata: ({ part }) => part.type === "start" ? { ...answeredAt(), ...usageLink, ...(input.regenerationSnapshot && resumedRecords.length ? { steering: resumedRecords } : {}), runId: params.runId ?? undefined, runIds, modelLabel: `${input.modelRef.providerId}/${input.modelRef.modelId}` }
            : part.type === "reasoning-end" ? { reasoningElapsedMs: thinkingClock.elapsedMs() }
            : part.type === "finish" ? { ...answeredAt(), ...usageLink, runId: params.runId ?? undefined, runIds, modelLabel: `${input.modelRef.providerId}/${input.modelRef.modelId}`, contextBudget: contextReport(), ...(skippedTool ? { skippedTool } : {}), ...(thinkingClock.report() ? { thinking: thinkingClock.report() } : {}) } : undefined,
        });
        let finish: Extract<UIMessageChunk, { type: "finish" }> | undefined;
        for await (const chunk of stream) {
          if (chunk.type === "finish") finish = chunk;
          else if (separateReply && chunk.type === "text-delta") {
            writer.write({ ...chunk, delta: "\n\n" + chunk.delta });
            separateReply = false;
          } else writer.write(chunk);
        }
        if (steering?.pending && finish && !errorCode && !signal.aborted) {
          const steps = await result.steps;
          // Some providers request a tool despite the final-only offer.
          // Only a fully rejected batch can yield to a new instruction here.
          const last = steps.at(-1);
          const canRevise = finish.finishReason === "stop" || (finish.finishReason === "length" && interruptedText)
            || (progress.finalAnswerOnly && finish.finishReason === "tool-calls" && last?.toolCalls.length
              && last.toolCalls.every(call => call.invalid && !call.providerExecuted));
          completedSteps += steps.length;
          if (canRevise && last && (stepCeiling === null || completedSteps < stepCeiling) && await runStillAllowsStep(runId) && !signal.aborted) {
            separateReply ||= !!finalText.trim();
            separateText = separateReply;
            history = [...history, ...last.response.messages];
            continue;
          }
        }
        steering?.close();
        if (finish) writer.write({ ...finish, messageMetadata: { ...finish.messageMetadata as object,
          ...(records().length ? { steering: records() } : {}) } });
        break;
      }
    },
    onFinish: async ({ responseMessage, isAborted, finishReason }) => {
      steering?.close();
      turn?.beginSettlement?.();
      const aborted = isAborted || signal.aborted;
      // The transcript also includes text emitted before the final tool call.
      const conflictingAnswer = expectedReportAnswer !== undefined
        && (expectedReportAnswer !== finalText || expectedReportAnswer !== getTextFromUIMessage(responseMessage));
      const result = classifyAnswer({ stopped: aborted, errorCode, waiting: awaitsDecision(responseMessage), finishReason,
        text: finalText, received: heldReports, operations: getToolItemsFromResponseMessage(responseMessage, stepContext.shownReportMatches),
        unverified: unverified || !!skippedTool || conflictingAnswer });
      if (result.completion && offeredTools.size) result.completion.offeredTools = [...offeredTools];
      const success = result.outcome === "succeeded";
      const failed = result.outcome === "failed";
      try {
        await persistChatResponse({
          input, conversation, responseMessage, steering: records(), isAborted: aborted, generationFailed: failed, skippedTool, thinking: thinkingClock.report(),
          answeredBy: success ? activeRef : undefined, completion: result.completion,
          unavailableTools: params.unavailableTools, scheduled, runId: params.runId, ...usageLink,
          shownReportMatches: stepContext.shownReportMatches,
          contextReport: contextReport(), heldReports: success ? heldReports : [],
        });
        if (aborted || failed) await closeRun(aborted ? "cancelled" : "failed", result.completion?.reason);
      } catch (error) {
        params.onSettled({ outcome: "failed", errorCode: normalizeApiError(error).code });
        await closeRun("failed", "persistence-error").catch(() => console.error("chat.run.close_failed"));
        throw error;
      }
      params.onSettled(result);
      await recordContextCalibration(activeRef, stepContext.observedRatio()).catch(() => console.error("chat.calibration.record.failed"));
      await foldWrites;
      if (success && (body.mode ?? "chat") === "chat") {
        void compactAfterTurn({ chatId: chat.id, modelRef, answerId: responseMessage.id });
      }
    },
  });
}
