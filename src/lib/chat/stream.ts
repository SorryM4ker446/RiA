import { stopReplySubagents } from "@/lib/agents/live-subagents";
import { captureParentContext, type ParentContext } from "@/lib/agents/parent-context";
import { appliedInstructions, type SteeringRecord } from "./steering";
import { currentTurn } from "@/lib/agent/turn-context";
import { withModelCallSource, type CallSource } from "@/lib/models/call-context";
import { getChatModel } from "@/lib/ai/client";
import { providerNameOf } from "@/lib/models/provider-errors";
import { answerModelMetadata, chatModelLabel, getLatestUserMessage, getTextFromUIMessage, interruptedApprovalError, partsInCallOrder, rawMessageText } from "@/lib/ai/ui-message";
import { readMessageNotice } from "@/lib/chat/invocation-schema";
import { selectedConversionSchema } from "./invocation";
import { t } from "@/lib/locale";
import { ApiError, apiErrorPayload, normalizeApiError } from "@/lib/server/api-error";
import { createModelTools, fallbackToolBudget } from "@/tools/execution";
import type { ModelMessage } from "ai";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { createUIMessageStream, createUIMessageStreamResponse, generateId, streamText, wrapLanguageModel, type TextStreamPart, type ToolSet, type UIMessage, type UIMessageChunk, type UIMessageStreamWriter } from "ai";
import { coalesceModelDeltas } from "./stream-deltas";
import { streamReceipts } from "./stream-receipts";
import { createStepTarget } from "@/lib/agent/model-step";
import { stepPrompt, stepResources } from "@/lib/chat/step-resources";
import { createStepHarness } from "@/lib/agent/step-harness";
import { createModelRuntime } from "@/lib/agent/model-runtime";
import { getToolItemsFromResponseMessage, claimChatApproval, persistChatResponse, type ChatPersistence } from "@/lib/chat/persistence";
import { reportDeliveryOperations } from "@/lib/chat/report-scan-recovery";
import { backgroundLaunchIds } from "./store";
import type { ChatRequest } from "@/lib/chat/request";
import { retainDataOperation } from "@/lib/server/data-operations";
import { recordRunInstructions, finishRun } from "@/lib/agent/runs";
import { currentProcessStart } from "@/lib/agent/run-history";
import { readBackgroundTerminalOutcomes } from "@/lib/terminal/background-records";
import { getModelPreferences } from "@/lib/models/preferences";
import { conversationCollections } from "@/lib/conversations/document-scope";
import { createStepContext, withoutToolRecords, type PartialHistory } from "./step-context";
import { interruptedActionCheck, restartStepInput, type RestartEvidence } from "./restart-evidence";
import { localImageReferences } from "@/lib/project-files/image-reference";
import { createThinkingClock, displayReasoningMetadata, thinkingRecordSchema } from "./thinking";
import { displayTextMetadata } from "@/lib/ai/text-phase";
import { finalStepText } from "@/lib/ai/answer-text";
import { completedToolName } from "./tool-outcome";
import { summarizeWithInternalAgent, type CompactionAllowance } from "./task-summary";
import { commitTurnFold, keepRestoredContext } from "./summary";
import { storedSummary } from "./model-context";
import type { ContextReport } from "./context-report";
import { stepImageStats } from "./step-parts";
import type { ConversationImageScope } from "@/lib/media/conversation-images";
import { EMPTY_SUMMARY_STATE, foldIntoState, recordedFacts, toolCallsIn } from "./compaction-state";
import { restoredContext } from "./compaction-restore";
import { conversationWorkspace, requireConversationWorkspace } from "@/lib/local-files/workspace";
import { instructionReadLimit, type ProjectInstructions } from "@/lib/local-files/project-instructions";
import { recordContextCalibration } from "@/lib/models/context-calibration";
import { conversationCalibration } from "./context-calibration";
import { compactAfterTurn } from "./compaction";
import { hasUnseenGeneratedImage } from "@/tools/definitions/generate-image";
import { UNSEEN_IMAGE_REPLY_INSTRUCTION } from "@/lib/prompts";
import { pendingSubagentReports, taskReportHasHeldActions, visibleReportIds } from "@/lib/agents/subagents";
import type { ReportEvidence } from "@/lib/agents/report-status";
import { approvalProgress, approvalReportIds, createAnswerHarness, checkedReports } from "./answer-harness";
import { createTurnFailureReader } from "./tool-failure";
import { projectReasoning } from "@/lib/models/reasoning-replay";
import { reasoningDisplay } from "@/lib/models/reasoning-display";
import { classifyAnswer } from "./finish-reason";
import type { TurnResult, TurnExecution } from "./turn-result";
/** Whether the answer ends asking the user to decide something first (an approval or a question). */
const awaitsDecision = (message: UIMessage) => message.parts.some(part => part.type.startsWith("tool-") && "state" in part && part.state === "approval-requested");

/** The SDK streams the parsed call before needsApproval binds its references and adds the verdict. */
function showReviewedCalls(callOrder: string[], clock: ReturnType<typeof createThinkingClock>) {
  type Part = TextStreamPart<ToolSet>;
  const pending = new Map<string, Extract<Part, { type: "tool-call" }>>();
  return new TransformStream<Part, Part>({
    transform(part, controller) {
      // A provider can omit input previews. Measure hidden reasoning at the
      // call itself, before a review or tool can hold its publication back.
      if (part.type === "reasoning-delta") clock.reasoning();
      else if (part.type === "text-delta" || part.type === "tool-call" || part.type === "tool-input-start") clock.output();
      // Capture the validated sequence before a review or execution can
      // delay one of the calls. Previews remain independent and live.
      if (part.type === "tool-call") callOrder.push(part.toolCallId);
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

type ChatAnswer = { reportEvidence?: ReportEvidence; unattended: boolean; usageId?: string; projectGrantId?: string; input: ChatRequest; conversation: ChatPersistence; systemPrompt: string; modelMessages: ModelMessage[]; toolsEnabled: boolean; signal: AbortSignal; unavailableTools?: string[]; runId?: string | null; usesMemory?: boolean; compactionAllowance?: CompactionAllowance; chosenTool?: string | null;
  skillIndex?: (inputTokens: number) => string;
  inlineSkills?: string;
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
type SavedReply = { order?: string[]; answeredBy?: ChatRequest["modelRef"] };
const LOOKUP_HINT = "Original messages, pictures and tool results stay saved. For an exact quotation or diagnostic line, verify it against the original saved record using readConversationHistory. Copy the source text and punctuation verbatim, keeping exit codes and other metadata outside the quotation unless they were in the line itself. When asked for the current state of an earlier approval, check the saved tool record for its decision. Also consult the original when an earlier constraint is unclear. Use a recorded messageId or toolCallId when available, or search a short literal phrase, identifier or command. For saved media, use imageIds. Inspect local files with the applicable file tool.";
const streamError = (error: unknown) => JSON.stringify(apiErrorPayload(normalizeApiError(error, t("lib.chat.generateFailed"))));

/**
 * The response for one turn. Given `settleContext`, the response starts first and
 * tells the reader context is being organized, then the answer opens once it is
 * ready, so anything that refuses the answer from then on reads as a stream error.
 */
export async function streamChatResponse(params: Omit<ChatAnswer, "modelMessages"> & ({ modelMessages: ModelMessage[]; settleContext?: undefined } | { modelMessages?: undefined; settleContext: () => Promise<Pick<ChatAnswer, "modelMessages" | "partialHistory" | "historyGap">> })): Promise<TurnExecution> {
  let settled: TurnResult | undefined;
  let saved: SavedReply | undefined;
  const onSettled = (result: TurnResult, reply?: SavedReply) => { settled = result; saved = reply; };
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
        let release: (() => void) | undefined;
        try {
          // Retain the restore gate through preparation, delivery and the
          // final write, including when the original HTTP reader leaves.
          release = retainDataOperation();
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
        } finally {
          release?.();
        }
      },
      onError: streamError,
    });
    // The server keeps native items for later tool steps. UI history needs
    // the display parts only, including while a reply is still streaming.
    const textIds = new Map<string, string>(), reasoningIds = new Map<string, string>();
    let sequence = 0;
    const display = stream.pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(part, controller) {
        if (part.type === "text-start" || part.type === "text-delta" || part.type === "text-end"
          || part.type === "reasoning-start" || part.type === "reasoning-delta" || part.type === "reasoning-end") {
          // Responses uses private item IDs as block IDs. Preserve duplicate
          // starts and orphan events as such for the downstream SDK.
          const reasoning = part.type.startsWith("reasoning-");
          const ids = reasoning ? reasoningIds : textIds;
          const id = ids.get(part.id) ?? String(++sequence);
          if (part.type.endsWith("-start")) ids.set(part.id, id);
          if (part.type.endsWith("-end")) ids.delete(part.id);
          const providerMetadata = reasoning ? displayReasoningMetadata(part.providerMetadata) : displayTextMetadata(part.providerMetadata);
          return controller.enqueue({ ...part, id, providerMetadata });
        }
        controller.enqueue("providerMetadata" in part ? { ...part, providerMetadata: undefined } : part);
      },
    }));
    return { result, response: createUIMessageStreamResponse({ stream: display,
      headers: {
        "x-chat-id": params.conversation.chat.id,
        "x-model-id": params.input.modelRef.modelId,
        ...(params.runId ? { "x-chat-run-id": params.runId } : params.usageId ? { "x-chat-usage-id": params.usageId } : {}),
        "Cache-Control": "no-store",
      },
    }) };
  };
  const relay = async (stream: ReadableStream<UIMessageChunk>, writer: UIMessageStreamWriter) => {
    const reader = stream.getReader();
    try {
      // All paths reach relay only after openChatAnswer has committed the draft.
      // Earlier context-status events alone say nothing about persistence.
      const { latestUserMessage, isApprovalResume, body } = params.input;
      if (latestUserMessage?.id && !isApprovalResume && body.trigger !== "regenerate-message") {
        writer.write({ type: "data-submission-saved", data: latestUserMessage.id, transient: true });
      }
      // The SDK emits approvals and finish before calling onFinish. A later
      // tool in this batch can still fail. Publish decisions only once the
      // waiting message and run are durable.
      const approvals: Extract<UIMessageChunk, { type: "tool-approval-request" }>[] = [];
      const publishApprovals = (waiting: boolean) => {
        for (const part of approvals) writer.write(waiting ? part
          : { type: "tool-output-error", toolCallId: part.toolCallId, errorText: interruptedApprovalError() });
        approvals.length = 0;
      };
      let finish: Extract<UIMessageChunk, { type: "finish" }> | undefined;
      let failure: Extract<UIMessageChunk, { type: "error" }> | undefined;
      let abort: Extract<UIMessageChunk, { type: "abort" }> | undefined;
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        if (item.value.type === "finish") finish = item.value;
        else if (item.value.type === "error") failure ??= item.value;
        else if (item.value.type === "tool-approval-request") approvals.push(item.value);
        else if (item.value.type === "abort") abort = item.value;
        else writer.write(item.value);
      }
      if (saved?.order) writer.write({ type: "message-metadata", messageMetadata: { toolCallOrder: saved.order } });
      publishApprovals(!failure && settled?.outcome === "waiting_approval");
      // A terminal event ends the client reader. Publish just one, once
      // persistence has settled the partial answer and its tool receipts.
      if (settled?.outcome === "stopped") writer.write(abort ?? { type: "abort" });
      else if (failure) writer.write(failure);
      else if (settled?.completion?.reason === "empty-report") {
        writer.write({ type: "error", errorText: streamError(new ApiError({ code: "UPSTREAM_FAILED", message: t("chat.delivery.empty") })) });
      } else if (finish && settled) {
        const metadata = { ...finish.messageMetadata as object, completion: settled.completion,
          ...(saved?.answeredBy ? answerModelMetadata(saved.answeredBy) : {}) };
        // Some adapters signal failure only in finishReason. The SDK treats
        // a finish chunk as a normal close, even when no answer survived.
        if (settled.completion?.reason === "provider-error") {
          writer.write({ type: "message-metadata", messageMetadata: metadata });
          writer.write({ type: "error", errorText: streamError(new ApiError({ code: "UPSTREAM_FAILED", message: t("server.model.failed") })) });
        } else writer.write({ ...finish, messageMetadata: metadata });
      }
    }
    finally { reader.releaseLock(); }
  };
  if (!params.settleContext) {
    // A request that must fold before it can start stops holding the response back,
    // so the reader is told why the answer is taking a while.
    const folding = new Promise<"folding">(resolve => { announce = () => resolve("folding"); });
    const opening = openChatAnswer({ ...params, onSettled, modelMessages: params.modelMessages, organize });
    const first = await Promise.race([opening, folding]);
    announce = undefined;
    if (first !== "folding") return respond(writer => relay(first, writer));
    return respond(async writer => relay(await opening, writer));
  }
  const { settleContext } = params;
  return respond(async writer => {
    const context = await organize(settleContext);
    await relay(await openChatAnswer({ ...params, ...context, onSettled, organize }), writer);
  });
}

/**
 * The SDK checks for cancellation on its next read. A provider or tool
 * may still be waiting, so close the stream directly on the turn's signal.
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

async function openChatAnswer(params: ChatAnswer & { onSettled: (result: TurnResult, reply?: SavedReply) => void; organize: (work: () => Promise<string>) => Promise<string> }) {
  const callOrder: string[] = [];
  const { input, conversation, toolsEnabled, signal } = params;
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
  let unverified = !!params.reportEvidence?.unverified || !!conversation.previousEvidence?.missingEvidence;
  let blocked = !!params.reportEvidence?.blocked || !!conversation.previousEvidence?.heldActions;
  const offeredTools = new Set(conversation.previousEvidence?.offeredTools);
  let progressBoundary = conversation.previousEvidence?.progressBoundary;
  let skippedTool = conversation.previousEvidence?.skippedTool;
  // An approval resume continues the same turn, so its reasoning time adds up.
  const earlierThinking = input.isApprovalResume ? thinkingRecordSchema.safeParse((messages.at(-1)?.metadata as { thinking?: unknown } | undefined)?.thinking) : null;
  const thinkingClock = createThinkingClock(Date.now, earlierThinking?.success ? earlierThinking.data : undefined);
  const runId = params.runId ?? null;
  let runIds = [...new Set([...(conversation.previousRunIds ?? []), ...(runId ? [runId] : [])])];
  const closeRun = async (status: "failed" | "cancelled", reason?: string) => {
    if (!runId) return;
    const saved = await finishRun(runId, status, reason);
    if (saved?.status !== status) throw new ApiError({ code: "CONFLICT", message: t("lib.chat.saveFailed") });
  };

  const preferences = await getModelPreferences();
  const { projectInstructions } = params;
  const projectPrompt = projectInstructions?.status === "loaded" ? projectInstructions.prompt : "";
  const projectFile = projectInstructions?.status === "loaded" ? projectInstructions.file : undefined;
  const unattended = params.unattended;
  const scheduled = params.callSource === "scheduled";
  const steering = scheduled || unattended ? undefined : turn?.steering;
  const source = params.callSource ?? "chat";
  const target = createStepTarget(modelRef, input.model, preferences.contextLimits, stepResources);
  const { localFileImages, initialBudget: budget } = target;
  // The tool catalog and workspace prompt identify the selected folder
  // even when the folder has no project instructions.
  const grantId = projectFile?.grantId ?? (toolsEnabled ? params.projectGrantId : undefined);
  const runtime = createModelRuntime({ runId, chatId: chat.id, signal }, {
    verifyTarget: () => stepContext.authorizeRestoredContext(),
    verifyStoredAccess: grantId ? client => requireConversationWorkspace(chat.id, grantId, client) : undefined,
  });
  const sizes = { skills: "", inlineSkills: params.inlineSkills, projectInstructions: projectPrompt };
  let systemPrompt = params.systemPrompt;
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
  const reviewHistory = {
    revision: params.foldHistory?.revision ?? chat.historyRevision, requestId: input.latestUserMessage?.id,
    regenerating: !!conversation.regenerationSnapshot, summary: conversation.regenerationSnapshot ? null : stored?.summary,
    covered: !!stored?.coveredIds.length, updates: appliedInstructions(resumedRecords),
  };
  const turnMessage = input.latestUserMessage ?? (input.isApprovalResume ? getLatestUserMessage(messages) : null);
  const request = turnMessage?.text ?? "";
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
  const continued = input.isApprovalResume ? messages.at(-1) : undefined;
  const receipts = toolsEnabled && runId ? streamReceipts(signal, continued) : undefined;
  const modelTools = toolsEnabled ? await createModelTools({ onStepRecordFailure: () => { unverified = true; },
    onToolDispatch: receipts?.dispatched,
    interruptedAction: interruptedActionCheck(chat.id, { approvalReplyId: continued?.id,
      replaced: conversation.regenerationSnapshot?.messages[1], workspaceId: params.projectGrantId, signal }),
    fallbackBudget: fallbackToolBudget(modelRef, preferences),
    conversionSchema: selectedConversionSchema(turnMessage),
    captureParentContext: captureBatch, beforeReview: runtime.requirePermission,
    acceptsReportCursor: (id, search, offset): boolean => stepContext.acceptsReportCursor(id, search, offset),
    nextReportCursor: (id, search): number | undefined => stepContext.nextReportCursor(id, search),
    signal, steering, resumedRecords, claimedCalls, parentGrantId: params.projectGrantId ?? null, restartHistory: params.restartEvidence?.history,
    budget, modelRef, chatId: chat.id, runId, toolIds: input.assistant?.tools, usesMemory: params.usesMemory !== false, documentCollections: conversationCollections(input.conversationPolicy ?? chat), unattended, scheduled, compactionAllowance: params.compactionAllowance,
    reviewHistory,
    activeModel: () => target.ref, reviewMessages: () => reviewMessages, reviewUserText, deferImageOutput: true, imageScope, localFileImages }) : undefined;
  const tools = modelTools?.sdk.tools;
  function fitSkillIndex(inputTokens: number) {
    sizes.skills = tools?.readPluginSkill ? params.skillIndex?.(inputTokens) ?? "" : "";
    systemPrompt = params.systemPrompt + sizes.skills;
    activeSystem = systemPrompt;
  }
  fitSkillIndex(budget.inputTokens);
  // An assistant's tools can all be unavailable this turn, leaving none to send.
  const modelMessages = tools && !Object.keys(tools).length && !input.isApprovalResume ? withoutToolRecords(params.modelMessages) : params.modelMessages;
  const priorLocalImages = request && !input.latestUserMessage?.notice && (tools?.readProjectFile || tools?.readExternalProjectFile)
    ? await localImageReferences(chat.id, { workspaceId: grantId ?? null, workspace: !!tools.readProjectFile, external: !!tools.readExternalProjectFile }, imageScope) : [];
  const projectStep = (stepMessages: ModelMessage[]) => target.project(stepMessages, stepContext, {
    chatId: chat.id, historyAttachments: params.historyAttachments, signal, imageScope, priorLocalImages,
    workspaceReferences: input.latestUserMessage?.workspaceReferences,
  });
  const harness = await createStepHarness(tools);
  // Explicit-history clients opt into conversation-specific usage samples by
  // including them. Additional rows restored for review must not change that scale.
  const calibration = await conversationCalibration(modelRef, body.storedHistory ? messages : input.messages);
  const contextReport = () => ({ ...stepContext.report, modelLabel: chatModelLabel(target.ref), history: params.foldHistory?.selection,
    ...(projectInstructions?.status === "unreadable" ? { projectInstructionsStatus: projectInstructions.status } : {}),
    ...(params.compactionAllowance?.exhausted ? { compactionAllowanceExhausted: true } : {}) });
  // The conversation's one summary. A fold during this turn updates it, so the next
  // request, or this turn resuming after an approval, does not pay for the work again.
  let keptSummary = stored?.summary ?? null, summaryModel = "", foldState = stored?.state ?? EMPTY_SUMMARY_STATE;
  let foldWrites: Promise<unknown> = Promise.resolve();
  const stepContext = createStepContext({ budget, system: systemPrompt + projectPrompt, signal, calibration, projectInstructionsFile: projectFile,
    sizes,
    handoff: stored ? { state: stored.summary, calls: stored.state.calls, restored: toolsEnabled ? stored.state.restored : undefined } : null,
    partialHistory: params.partialHistory,
    userHistory: () => foldState.userHistory,
    reportSearches: tools?.checkSubagents ? {
      current: () => foldState.reportSearches, visible: ids => visibleReportIds(chat.id, ids),
    } : undefined,
    restartEvidence: params.restartEvidence && restartStepInput(chat.id, params.restartEvidence),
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
      const { state, modelRef: used } = await summarizeWithInternalAgent({ main: target.ref, records, previous, signal, allowance: params.compactionAllowance, request: goal,
        beforeSubmit: runtime.requirePermission,
        ...(sent && !stepImageStats(sent.messages).count && params.foldHistory?.complete() !== false ? { conversation: {
          system: activeSystem, tools: harness.sent(), ...sent, messages: [...sent.messages, ...updates],
        } } : {}) });
      summaryModel = `${used.providerId}:${used.modelId}`;
      return state;
    }),
    ...(toolsEnabled ? {
      restoreWorkspace: async () => tools?.readProjectFile ? (await conversationWorkspace(chat.id))?.id ?? null : null,
      restoreAfterFold: (inUse: Set<string>, workspaceId: string | null, inputTokens: number) =>
        restoredContext({ state: foldState, inUse, signal, inputTokens,
          workspaceId, allowFiles: workspaceId !== null, projectInstructions: projectFile }),
      onRestored: restored => {
        if (input.regenerationSnapshot) return;
        foldWrites = foldWrites.then(async () => { if (keptSummary) await keepRestoredContext({ chatId: chat.id, expected: keptSummary, restored }); }).catch(() => console.error("chat.fold.save.failed"));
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
  const answer = createAnswerHarness(harness, stepContext, tools, params.chosenTool);
  function setStepInstructions(projected: ModelMessage[]) {
    activeSystem = hasUnseenGeneratedImage(projected) ? `${systemPrompt}\n${UNSEEN_IMAGE_REPLY_INSTRUCTION}` : systemPrompt;
    stepContext.setSystem(activeSystem + projectPrompt);
  }
  // A provider that refuses a step's input as over its window means the local
  // count was low. The step is compacted and sent again once; the SDK's own
  // messages stay whole, and later steps keep the folded state.
  // The model answering this request: the selected one, or the fallback once
  // it has taken over. Cost and calibration are recorded for it.
  const toPrompt = (messages: ModelMessage[]): Promise<LanguageModelV3Prompt> =>
    stepPrompt(observed, activeSystem + projectPrompt, messages);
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
    beforeSubmit: runtime.requirePermission,
    onRetry: modelTools?.requireRepeatApproval,
    // Whichever model answers takes the request as it stands — same tools, same
    // messages — and the rest of it is planned for that model's own window: the
    // step it takes over is fitted again, and later steps compact against it.
    onSwitch: async ref => {
      await runtime.requirePermission();
      await target.retarget(ref, stepContext);
      fitSkillIndex(stepContext.report.budget.inputTokens);
      answer.refreshStepNotes(reviewMessages ?? modelMessages);
      const projected = await projectStep(reviewMessages ?? modelMessages);
      setStepInstructions(projected);
      return toPrompt((await stepContext.prepare(projected)).messages);
    },
  }));
  // Record the preceding model output in the same coordinates as readText.
  const prefix = continued ? rawMessageText(continued).trimStart() : "";
  let written = prefix.length;
  let textOffset = prefix.trimEnd().length;
  let pictureCount = continued?.parts.filter(part => part.type === "tool-generateImage").length ?? 0;
  let reasoningOffset = continued?.parts.flatMap(part => part.type === "reasoning" ? [part.text] : []).join("").trimStart().length ?? 0;
  let toolCount = continued?.parts.filter(part => part.type.startsWith("tool-") || part.type === "dynamic-tool").length ?? 0;
  let recordedInstructions = 0;
  const model = wrapLanguageModel({ model: observed, middleware: { specificationVersion: "v3",
    async wrapStream({ doStream, params: call }) {
      const response = await runtime.recover(doStream,
        async error => toPrompt(await stepContext.recoverFromOverflow(error)),
        prompt => {
          modelTools?.requireRepeatApproval();
          return observed.doStream({ ...call, prompt });
        });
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
        return { ...response, stream: coalesceModelDeltas(response.stream) };
      } catch (error) {
        await response.stream.cancel(error).catch(() => console.error("chat.stream.cancel_failed"));
        throw error;
      }
    },
  } });
  try {
    if (projectInstructions?.status === "too-large") throw instructionReadLimit("AGENTS.md", projectInstructions.bytes);
    const initialMessages = projectPrompt || priorLocalImages.length || input.latestUserMessage?.workspaceReferences?.length || input.isApprovalResume
      ? await projectStep(modelMessages) : projectReasoning(modelMessages, target.ref);
    await stepContext.prepare(initialMessages, { selectTools: answer.initialOffer(modelMessages) });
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
        await runtime.requirePermission();
        for (const approval of approvals) {
          signal.throwIfAborted();
          if (!modelTools) throw new ApiError({ code: "FORBIDDEN", message: t("lib.chat.invocation.toolUnavailable") });
          await modelTools.verifyApproval(approval.id, approval.input);
        }
        await runtime.requirePermission();
      } catch (error) {
        if (signal.aborted) throw error;
        const refusal = normalizeApiError(error, t("lib.chat.generateFailed"));
        refusal.details = { ...(typeof refusal.details === "object" ? refusal.details : {}), approvalRetained: true };
        throw refusal;
      }
      signal.throwIfAborted();
      const { runIds: previous, ...evidence } = await claimChatApproval(chat.id, input, modelTools?.resumeActions);
      progressBoundary = evidence.progressBoundary;
      unverified ||= !!evidence.missingEvidence;
      blocked ||= !!evidence.heldActions;
      skippedTool ??= evidence.skippedTool;
      for (const name of evidence.offeredTools ?? []) offeredTools.add(name);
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
  const heldReports: string[] = [];
  const checkedBeforeApproval = continued && params.historyMessages ? approvalReportIds(continued) : undefined;
  const lastRevision = resumedRecords.filter(item => item.state === "applied").at(-1);
  // An older update may have no tool position. Skip the existing calls
  // once, without inventing a position in the saved conversation display.
  if (lastRevision && lastRevision.toolCount === undefined) progressBoundary ??= { afterTools: toolCount, reportIds: [] };
  // Capture unabridged approval results until the first prepareStep.
  let approvedOutputs = continued && params.historyMessages ? new Map<string, unknown>() : undefined;
  // Exclude reports from the branch being replaced, but leave them pending
  // until the replacement actually commits.
  const replacedLaunches = conversation.regenerationSnapshot ? backgroundLaunchIds(conversation.regenerationSnapshot.messages) : [];
  const generate = (history: ModelMessage[], progress: ReturnType<typeof harness.startLoop>) => withModelCallSource(source, () => streamText({
    model,
    maxRetries: 0,
    system: systemPrompt,
    messages: history,
    experimental_onToolCallFinish: approvedOutputs ? event => {
      if (event.success) approvedOutputs?.set(event.toolCall.toolCallId, event.output);
    } : undefined,
    // Each step's output cap is set where every call is admitted, from that
    // step's own input; see requestOutputCap.
    // The tool the user chose is the only one on offer at first, which needs no
    // provider's support for forcing a call and cannot be refused for reasoning.
    // The model may still answer without it; the turn records that when it does.
    prepareStep: async ({ messages: stepMessages, steps }) => {
      // The approval reviewer reads the actual conversation before app reminders are appended.
      reviewMessages = stepMessages;
      const projected = await projectStep(stepMessages);
      setStepInstructions(projected);
      let reports;
      if (tools?.runSubagent) {
        heldReports.push(...checkedReports(stepMessages));
        const noticeReports = turn?.noticeReports;
        const batch = await pendingSubagentReports(chat.id, [...heldReports, ...replacedLaunches],
          turn?.taskRunId ?? null, answer.subagentReports,
          noticeReports ? { runId, noticeReports, scheduled, task: unattended }
            : scheduled || unattended || input.latestUserMessage?.notice ? "pending" : { manualRunIds: runIds }).catch(() => null);
        if (!batch) unverified = true;
        else {
          for (const id of batch.ids) noticeReports?.add(id);
          // The same pending previews can return after every approval.
          // Keep showing them, but reset progress only for new evidence.
          const replayed = batch.ids.every(id => progressBoundary?.reportIds.includes(id) || checkedBeforeApproval?.has(id));
          if (!replayed) progressBoundary = { afterTools: toolCount, reportIds: [...answer.subagentReports.map(item => item.id), ...batch.ids] };
          reports = { previews: batch.previews, running: batch.running, replayed };
          unverified ||= batch.unverified;
          blocked ||= batch.blocked;
          heldReports.push(...batch.ids);
        }
      }
      // Snapshot after loading images and reports so updates received
      // during those reads can participate in the same decision.
      const instructions = steering?.snapshot().records.slice(resumedRecords.length) ?? [];
      const revised = instructions.length !== fittedInstructions;
      if (revised) {
        fittedInstructions = instructions.length;
        reviewHistory.updates = [...appliedInstructions(resumedRecords), ...instructions.map(item => item.text)];
        refreshToolRequest();
      }
      const resumed = approvedOutputs && continued
        ? approvalProgress(continued, approvedOutputs, Math.max(progressBoundary?.afterTools ?? 0, lastRevision?.toolCount ?? 0)) : undefined;
      approvedOutputs = undefined;
      const selectTools = answer.beforeStep(progress, stepMessages, {
        first: runtime.completedSteps === 0, previous: steps.at(-1), resumed, revised, reports,
        instructions: instructions.map(item => item.text),
      });
      const prepared = await stepContext.prepare(projected, { selectTools });
      for (const tool of harness.offered ?? []) offeredTools.add(tool.name);
      thinkingClock.stepStarted();
      return { ...prepared, system: activeSystem + projectPrompt, ...progress.selection() };
    },
    onStepFinish: ({ text, content, usage, toolCalls, stepNumber, reasoning, providerMetadata }) => {
      // SDK observer failures cannot be allowed to grant another step.
      const first = runtime.completedSteps === 0;
      runtime.stepFinished();
      finalText = finalStepText(content);
      if (text) {
        const chunk = written ? text : text.trimStart();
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
      thinkingClock.stepFinished({ reasoning, hiddenReasoning: (usage.outputTokenDetails?.reasoningTokens ?? 0) > 0 || reasoningDisplay(providerMetadata).hidden });
      if (first && !fittedInstructions && stepNumber === 0 && params.chosenTool && !toolCalls.some(call => call.toolName === params.chosenTool)) skippedTool = params.chosenTool;
    },
    abortSignal: signal,
    // The SDK accounts for each step after these transforms. Presentation
    // pacing here would also delay tool receipts, reasoning time and the
    // next model request, even when no window is watching.
    experimental_transform: [
      () => showReviewedCalls(callOrder, thinkingClock),
      endsWhenStopped(signal),
    ],
    ...modelTools?.sdk,
    tools: progress.tools,
    // An explicit stop condition also replaces the SDK's default one-step cap.
    // Historical bounded runs keep their recorded ceiling; new runs have none.
    stopWhen: progress.stopWhen(runtime.canContinue),
    onError: ({ error }) => { errorCode ??= readFailure(error).code; },
    onFinish: ({ model }) => {
      console.info("chat.finish", {
        chatId: chat.id,
        modelId: target.ref.modelId,
        modelProvider: target.ref.providerId,
        fallback: target.ref !== modelRef,
        model: model.modelId,
        trigger: body.trigger ?? "submit-message",
      });
    },
  }));

  // Sent at the start too, for an answer stopped before it finishes. A resumed turn
  // keeps the time of the message it continues, as its stored row does.
  const answeredAt = () => input.isApprovalResume ? {} : { createdAt: new Date().toISOString() };
  const usageLink = !runId && params.usageId ? { usageId: params.usageId } : {};
  const readFailure = createTurnFailureReader(() => providerNameOf(target.ref.providerId));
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
      for (;;) {
        interruptedText = false;
        // Only this SDK stream can lose its executable tools. An update
        // received during a final answer starts a new stream under normal
        // authorization and the same remaining run allowance.
        const progress = harness.startLoop();
        const result = generate(history, progress);
        const stream = result.toUIMessageStream({
          sendStart: runtime.completedSteps === 0,
          onError: error => streamError(readFailure(error)),
          messageMetadata: ({ part }) => part.type === "start" ? { ...answeredAt(), ...usageLink, ...(input.regenerationSnapshot && resumedRecords.length ? { steering: resumedRecords } : {}), runId: params.runId ?? undefined, runIds, modelLabel: chatModelLabel(input.modelRef) }
            : part.type === "reasoning-end" ? { reasoningElapsedMs: thinkingClock.elapsedMs() }
            : part.type === "finish" ? { ...answeredAt(), ...usageLink, runId: params.runId ?? undefined, runIds, modelLabel: chatModelLabel(input.modelRef), contextBudget: contextReport(), ...(skippedTool ? { skippedTool } : {}), ...(thinkingClock.report() ? { thinking: thinkingClock.report() } : {}) } : undefined,
        });
        let finish: Extract<UIMessageChunk, { type: "finish" }> | undefined;
        let abort: Extract<UIMessageChunk, { type: "abort" }> | undefined;
        try {
          for await (const chunk of stream) {
            if ("toolCallId" in chunk) receipts?.observe(chunk);
            if (chunk.type === "finish") finish = chunk;
            else if (chunk.type === "abort") abort = chunk;
            // Text blocks are ordered by their starts. A later block can
            // produce the first delta. Keep both verbatim and let the
            // applied instruction's recorded offset separate the answers.
            else writer.write(chunk);
          }
        } finally {
          if (!finish || finish.finishReason === "error" || abort || signal.aborted || errorCode) {
            await receipts?.interrupt(writer, tools, error => streamError(readFailure(error)));
          }
          if (abort) writer.write(abort);
        }
        if (steering?.pending && finish && !errorCode && !signal.aborted) {
          const last = (await result.steps).at(-1);
          if (last && answer.canRevise(finish.finishReason, interruptedText, last.toolCalls)
            && await runtime.canContinue() && !signal.aborted) {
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
      const parts = partsInCallOrder(responseMessage.parts, callOrder);
      const reordered = parts !== responseMessage.parts;
      if (reordered) responseMessage = { ...responseMessage, parts };
      const aborted = isAborted || signal.aborted;
      // The transcript also includes text emitted before the final tool call.
      const waiting = awaitsDecision(responseMessage);
      const conflictingAnswer = !waiting && answer.conflictsWithAnswer(finalText, rawMessageText(responseMessage));
      const toolItems = getToolItemsFromResponseMessage(responseMessage, stepContext.shownReportMatches);
      const taskRunId = turn?.taskRunId;
      if (taskRunId) blocked ||= toolItems.some(item => item.state === "output-available"
        && (item.toolName === "checkSubagents" || item.toolName === "analyzeReport") && taskReportHasHeldActions(taskRunId, item.output));
      const result = classifyAnswer({ stopped: aborted, refusal: runtime.refusal, errorCode, waiting, finishReason,
        text: finalText, received: heldReports, operations: reportDeliveryOperations(toolItems, responseMessage.parts, records()),
        blocked, unverified: unverified || !!skippedTool || conflictingAnswer });
      if (result.completion && offeredTools.size) result.completion.offeredTools = [...offeredTools];
      if (result.outcome === "waiting_approval") modelTools?.recordActionModels(toolItems);
      const success = result.outcome === "succeeded";
      const answeredBy = success ? target.ref : undefined;
      const failed = result.outcome === "failed";
      // Cancellation can end a visible reasoning stream without an SDK
      // step-finish event. Only the in-flight step still needs accounting.
      if (aborted || failed) {
        let start = responseMessage.parts.length;
        while (start && responseMessage.parts[start - 1].type !== "step-start") start--;
        thinkingClock.stepFinished({ interrupted: true, hiddenReasoning: false,
          reasoning: responseMessage.parts.slice(start).filter(part => part.type === "reasoning") });
      }
      try {
        await persistChatResponse({
          input, conversation, responseMessage, steering: records(), isAborted: aborted, generationFailed: failed, skippedTool, thinking: thinkingClock.report(),
          answeredBy, completion: result.completion,
          unavailableTools: params.unavailableTools, scheduled, runId: params.runId, ...usageLink,
          toolItems,
          contextReport: contextReport(), heldReports: success ? heldReports : [],
          progressBoundary,
        });
        if (aborted || failed) await closeRun(aborted ? "cancelled" : "failed", result.completion?.reason);
      } catch (error) {
        params.onSettled({ outcome: "failed", errorCode: normalizeApiError(error).code });
        await closeRun("failed", "persistence-error").catch(() => console.error("chat.run.close_failed"));
        throw error;
      }
      params.onSettled(result, { order: reordered ? callOrder : undefined, answeredBy });
      await recordContextCalibration(target.ref, stepContext.observedRatio()).catch(() => console.error("chat.calibration.record.failed"));
      await foldWrites;
      if (success && (body.mode ?? "chat") === "chat") {
        void compactAfterTurn({ chatId: chat.id, modelRef, answerId: responseMessage.id });
      }
    },
  });
}
