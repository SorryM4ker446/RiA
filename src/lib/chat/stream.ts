import { withModelCallSource, type CallSource } from "@/lib/models/call-context";
import { getChatModel } from "@/lib/ai/client";
import { getModelProvider } from "@/lib/models/providers";
import { getLatestUserMessage, getTextFromUIMessage } from "@/lib/ai/ui-message";
import { readMessageNotice } from "@/lib/chat/invocation-schema";
import { t } from "@/lib/locale";
import { ApiError, apiErrorPayload, normalizeApiError } from "@/lib/server/api-error";
import { createChatToolSet } from "@/tools/catalog";
import type { ModelMessage } from "ai";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { createUIMessageStream, createUIMessageStreamResponse, generateId, smoothStream, stepCountIs, streamText, wrapLanguageModel, type TextStreamPart, type ToolSet, type UIMessage, type UIMessageChunk, type UIMessageStreamWriter } from "ai";
import { prepareToolDefinitions } from "./tool-definitions";
import { convertToLanguageModelPrompt, standardizePrompt } from "ai/internal";
import { isContextOverflow } from "@/lib/models/context-overflow";
import { claimChatApproval, persistChatResponse, type ChatPersistence } from "@/lib/chat/persistence";
import { backgroundLaunchIds } from "./store";
import type { ChatRequest } from "@/lib/chat/request";
import { retainDataOperation } from "@/lib/server/data-operations";
import { addRunCost, currentProcessStart, finishRun, runStillAllowsStep, runStepCeiling } from "@/lib/agent/runs";
import { readBackgroundTerminalOutcomes } from "@/lib/terminal/background-records";
import { usageCost } from "@/lib/models/usage";
import { getModelPreferences, modelInLibrary } from "@/lib/models/preferences";
import { conversationCollections } from "@/lib/conversations/document-scope";
import { contextBudget } from "@/lib/models/context-budget";
import { modelRefKey } from "@/lib/models/preferences-schema";
import { createStepContext, withoutToolRecords, type PartialHistory } from "./step-context";
import { restartEvidenceWorkspace, type RestartEvidence } from "./restart-evidence";
import { prepareExternalOrganizeApproval } from "@/lib/project-files/external-organize";
import { verifyExternalFileApproval } from "@/lib/project-files/external";
import { verifyProjectEditApproval } from "@/lib/project-files/service";
import { verifyTerminalApproval } from "@/lib/terminal/runtime";
import { terminalInputSchema } from "@/lib/terminal/schema";
import { batchEditInput, verifyBatchEdit } from "@/lib/project-files/batch-edit";
import { organizeInput, verifyOrganize } from "@/lib/project-files/organize";
import { createLocalFileImages } from "@/lib/project-files/content";
import { latestRecordedImages, selectPriorLocalImages } from "@/lib/project-files/image-reference";
import { EXTERNAL_FILE_TOOLS } from "@/tools/terminal-companions";
import { createThinkingClock, thinkingRecordSchema } from "./thinking";
import { summarizeWithInternalAgent, type CompactionAllowance } from "./task-summary";
import { commitTurnFold, keepRestoredContext } from "./summary";
import { storedSummary } from "./model-context";
import { repetitionAdvice } from "./repeated-tools";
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
import { pendingSubagentReports } from "@/lib/agents/subagents";
import { stepToolOffer } from "@/tools/deferred";
import { createTurnFailureReader } from "./tool-failure";
import { projectReasoning } from "@/lib/models/reasoning-replay";
/** OpenRouter passes along reasoning it cannot show as encrypted details. */
function hasEncryptedReasoning(metadata: unknown) {
  const details = (metadata as { openrouter?: { reasoning_details?: unknown } } | undefined)?.openrouter?.reasoning_details;
  return Array.isArray(details) && details.some(detail => (detail as { type?: unknown })?.type === "reasoning.encrypted");
}

/** Whether the answer ends asking the user to decide something first (an approval or a question). */
const awaitsDecision = (message: UIMessage) => message.parts.some(part => "state" in part && part.state === "approval-requested");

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

type TurnOutcome = { finishReason: unknown; generationFailed: boolean; aborted: boolean };

/**
 * How a turn ended, as the run record should read it.
 *
 * A stop the user asked for is a cancellation and says so; a provider failure is
 * a failure; anything else that ran out of steps is a plain success, because the
 * answer was delivered.
 */
function runStatusFor(outcome: TurnOutcome): "succeeded" | "failed" | "cancelled" {
  if (outcome.aborted) return "cancelled";
  if (outcome.generationFailed || outcome.finishReason === "error" || outcome.finishReason === "length") return "failed";
  return "succeeded";
}

function runStopReason(outcome: TurnOutcome): string | undefined {
  if (outcome.aborted) return "stopped-by-user";
  if (outcome.finishReason === "length") return "output-limit";
  if (outcome.generationFailed || outcome.finishReason === "error") return "provider-error";
  return undefined;
}

/**
 * What a turn cost, priced the same way the usage view prices it.
 *
 * Returned rather than thrown: a run record is bookkeeping, and failing to
 * price a finished turn must not fail the turn. Null means unknown, which the
 * run records as unknown rather than as free.
 */
async function costOfTurn(params: { usage: unknown; providerMetadata: unknown; modelRef: { providerId: string; modelId: string } }): Promise<number | null> {
  try {
    const preferences = await getModelPreferences();
    const rate = preferences.rates[`${params.modelRef.providerId}:${params.modelRef.modelId}`];
    return usageCost("chat", params.usage, params.providerMetadata, rate)?.costUsd ?? null;
  } catch {
    return null;
  }
}

type ChatAnswer = { projectGrantId?: string; input: ChatRequest; conversation: ChatPersistence; systemPrompt: string; modelMessages: ModelMessage[]; toolsEnabled: boolean; signal: AbortSignal; unavailableTools?: string[]; runId?: string | null; usesMemory?: boolean; compactionAllowance?: CompactionAllowance; chosenTool?: string | null;
  /** The part of the system prompt listing skills, which the usage view counts separately. */
  skillsPrompt?: string;
  projectInstructions: ProjectInstructions;
  restartEvidence?: RestartEvidence;
  historyAttachments?: { count: number; bytes: number };
  approvalMessage?: UIMessage;
  partialHistory?: PartialHistory;
  /** The messages this request sent, and whether they and the summary leave nothing out. */
  foldHistory?: { messages: { id: string; role: string }[]; complete: () => boolean; revision: number };
  onModelFold?: () => void;
  /** Whose calls these are: a turn the user is waiting on, or a task that started on its own and is held to the background limits. */
  callSource?: CallSource };
const LOOKUP_HINT = "Original messages, pictures and tool results stay saved. For an exact quotation or diagnostic line, verify it against the original saved record using readConversationHistory. Copy the source text and punctuation verbatim, keeping exit codes and other metadata outside the quotation unless they were in the line itself. When asked for the current state of an earlier approval, check the saved tool record for its decision. Also consult the original when an earlier constraint is unclear. Use a recorded messageId or toolCallId when available, or search a short literal phrase, identifier or command. For saved picture pixels, use imageIds.";
const streamError = (error: unknown) => JSON.stringify(apiErrorPayload(normalizeApiError(error, t("lib.chat.generateFailed"))));

/**
 * The response for one turn. Given `settleContext`, the response starts first and
 * tells the reader context is being organized, then the answer opens once it is
 * ready, so anything that refuses the answer from then on reads as a stream error.
 */
export async function streamChatResponse(params: Omit<ChatAnswer, "modelMessages"> & ({ modelMessages: ModelMessage[]; settleContext?: undefined } | { modelMessages?: undefined; settleContext: () => Promise<Pick<ChatAnswer, "modelMessages" | "partialHistory">> })) {
  const respond = (execute: (writer: UIMessageStreamWriter) => Promise<void>) => createUIMessageStreamResponse({
    stream: createUIMessageStream({ execute: ({ writer }) => execute(writer), onError: streamError }),
    headers: {
      "x-chat-id": params.conversation.chat.id,
      "x-model-id": params.input.modelRef.modelId,
      ...(params.runId ? { "x-chat-run-id": params.runId } : {}),
      "Cache-Control": "no-store",
    },
  });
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
      for (;;) { const item = await reader.read(); if (item.done) break; writer.write(item.value); }
    }
    finally { reader.releaseLock(); release(); }
  };
  if (!params.settleContext) {
    // A request that must fold before it can start stops holding the response back,
    // so the reader is told why the answer is taking a while.
    let announce!: () => void;
    const folding = new Promise<"folding">(resolve => { announce = () => resolve("folding"); });
    const opening = openChatAnswer({ ...params, modelMessages: params.modelMessages, onModelFold: () => announce() });
    const first = await Promise.race([opening, folding]);
    if (first !== "folding") return respond(writer => relay(first, writer));
    return respond(async writer => {
      const release = retainDataOperation();
      try {
        writer.write({ type: "data-context-status", data: { organizing: true }, transient: true });
        const stream = await opening;
        writer.write({ type: "data-context-status", data: { organizing: false }, transient: true });
        await relay(stream, writer);
      } finally { release(); }
    });
  }
  const { settleContext } = params;
  return respond(async writer => {
    const release = retainDataOperation();
    try {
      writer.write({ type: "data-context-status", data: { organizing: true }, transient: true });
      const settled = await settleContext().catch(async (error: unknown) => {
        if (params.runId) await finishRun(params.runId, "cancelled", "stopped-by-user").catch(() => null);
        throw error;
      });
      writer.write({ type: "data-context-status", data: { organizing: false }, transient: true });
      await relay(await openChatAnswer({ ...params, ...settled }), writer);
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

async function openChatAnswer(params: ChatAnswer) {
  const { input, conversation, systemPrompt, toolsEnabled, signal } = params;
  const { modelRef, body } = input;
  const messages = params.approvalMessage ? [...input.messages.slice(0, -1), params.approvalMessage] : input.messages;
  const { chat } = conversation;
  if (toolsEnabled && input.model?.supportsTools !== true) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: `${t("lib.models.chatPrefix")} ${modelRef.modelId} ${t("lib.models.chatNoTools")}` });
  }
  let generationFailed = false;
  let contextLimitFailed = false;
  let skippedTool: string | undefined;
  // An approval resume continues the same turn, so its reasoning time adds up.
  const earlierThinking = input.isApprovalResume ? thinkingRecordSchema.safeParse((messages.at(-1)?.metadata as { thinking?: unknown } | undefined)?.thinking) : null;
  const thinkingClock = createThinkingClock(Date.now, earlierThinking?.success ? earlierThinking.data : undefined);
  const runId = params.runId ?? null;
  let runIds = [...new Set([...(conversation.previousRunIds ?? []), ...(runId ? [runId] : [])])];
  const stepCeiling = await runStepCeiling(runId);
  /**
   * Close the run, and account for what it spent. Both are best-effort: a
   * bookkeeping failure must not be the reason an answer fails.
   *
   * Closing follows message persistence, so a terminal run status never races
   * ahead of its saved details. The UI stream finish also fires on cancellation
   * when the generator's finish callback is skipped.
   */
  let runClosed = false;
  let completedTurn: { outcome: TurnOutcome; cost: number | null } | undefined;
  const closeRun = async (outcome: TurnOutcome, costUsd: number | null, reason?: string) => {
    if (!runId || runClosed) return;
    runClosed = true;
    await addRunCost(runId, costUsd).catch(() => null);
    await finishRun(runId, runStatusFor(outcome), reason ?? runStopReason(outcome)).catch(() => null);
  };

  const preferences = await getModelPreferences();
  const { projectInstructions } = params;
  const projectPrompt = projectInstructions?.status === "loaded" ? projectInstructions.prompt : "";
  const projectFile = projectInstructions?.status === "loaded" ? projectInstructions.file : undefined;
  const unattended = params.callSource === "scheduled";
  const scheduled = unattended || conversation.scheduledApproval === true;
  let activeRef = modelRef;
  let activeSystem = systemPrompt;
  let reviewMessages: ModelMessage[] | undefined;
  const reviewUserText = input.latestUserMessage?.notice ? [] : messages.flatMap(message =>
    message.role === "user" && !readMessageNotice(message.metadata) ? [getTextFromUIMessage(message)] : []);
  const imageScope: ConversationImageScope | undefined = conversation.regenerationSnapshot
    ? { through: conversation.regenerationSnapshot.from, generated: new Set(), ...(runId ? { localRunId: runId } : {}) } : undefined;
  const approvedImageCalls = new Set(input.isApprovalResume ? messages.at(-1)?.parts.flatMap(part =>
    part.type === "tool-generateImage" && "toolCallId" in part && "state" in part && part.state === "approval-responded" && part.approval?.approved
      ? [part.toolCallId] : []) : []);
  const approvedExternalFileCalls = new Set<string>();
  let imageInput = input.model?.supportsImageInput === true;
  const localFileImages = createLocalFileImages(() => imageInput);
  const budget = contextBudget(input.model, preferences.contextLimits[modelRefKey(modelRef)]);
  const tools = toolsEnabled ? await createChatToolSet({ budget, modelRef, chatId: chat.id, runId, toolIds: input.assistant?.tools, usesMemory: params.usesMemory !== false, documentCollections: conversationCollections(input.conversationPolicy ?? chat), unattended, scheduled, compactionAllowance: params.compactionAllowance,
    activeModel: () => activeRef, reviewMessages: () => reviewMessages, reviewUserText, deferImageOutput: true, imageScope, approvedImageCalls, approvedExternalFileCalls, localFileImages }) : undefined;
  // An assistant's tools can all be unavailable this turn, leaving none to send.
  const modelMessages = tools && !Object.keys(tools).length && !input.isApprovalResume ? withoutToolRecords(params.modelMessages) : params.modelMessages;
  let imageBudget = budget.inputTokens;
  const request = input.latestUserMessage?.text ?? "";
  const priorLocalImages = request && !input.latestUserMessage?.notice && (tools?.readProjectFile || tools?.readExternalProjectFile)
    ? selectPriorLocalImages(await latestRecordedImages(chat.id, new Date(), imageScope), request, !!tools.readProjectFile, !!tools.readExternalProjectFile) : [];
  const projectStep = (stepMessages: ModelMessage[]) => prepareStepImages(projectReasoning(stepMessages, activeRef), { chatId: chat.id, supportsImages: imageInput, inputTokens: imageBudget, historyAttachments: params.historyAttachments, signal, imageScope, localFileImages, priorLocalImages, workspaceReferences: input.latestUserMessage?.workspaceReferences });
  const toolDefinitions = tools ? await prepareToolDefinitions(tools) : undefined;
  let activeTools: string[] | null = null;
  const selectTools = (history: ModelMessage[], step: number, stop = false) => (covered: ReadonlySet<string>) => {
    if (!tools || !toolDefinitions) return {};
    const override = stop ? [] : step === 0 && params.chosenTool ? [params.chosenTool] : undefined;
    const offer = stepToolOffer(tools, toolDefinitions, history, covered, override);
    activeTools = offer.activeTools;
    return offer;
  };
  const sentTools = () => tools && activeTools
    ? activeTools.length ? Object.fromEntries(Object.entries(tools).filter(([name]) => activeTools!.includes(name))) : undefined
    : tools;
  const calibration = await conversationCalibration(modelRef, messages);
  const contextReport = () => ({ ...stepContext.report,
    ...(projectInstructions?.status === "unreadable" ? { projectInstructionsStatus: projectInstructions.status } : {}),
    ...(params.compactionAllowance?.exhausted ? { compactionAllowanceExhausted: true } : {}) });
  // The conversation's one summary. A fold during this turn updates it, so the next
  // request, or this turn resuming after an approval, does not pay for the work again.
  const stored = await storedSummary(chat.id);
  let keptSummary = stored?.summary ?? null, summaryModel = "", foldState = stored?.state ?? EMPTY_SUMMARY_STATE;
  let foldWrites: Promise<unknown> = Promise.resolve();
  let restoredSeen: SummaryState["files"] = [];
  const stepContext = createStepContext({ budget, system: systemPrompt + projectPrompt, signal, calibration, onModelFold: params.onModelFold, projectInstructionsFile: projectFile,
    sizes: { skills: params.skillsPrompt, projectInstructions: projectPrompt },
    handoff: stored ? { state: stored.summary, calls: stored.state.calls, restored: toolsEnabled ? stored.state.restored : undefined } : null,
    partialHistory: params.partialHistory,
    restartEvidence: params.restartEvidence && { ...params.restartEvidence, currentWorkspace: () => restartEvidenceWorkspace(chat.id, params.restartEvidence!) },
    recorded: async () => {
      const backgroundIds = foldState.log.flatMap(entry => typeof entry !== "string" && entry.background ? [entry.id] : []);
      const outcomes = await readBackgroundTerminalOutcomes(chat.id, backgroundIds).catch(error => {
        console.error("chat.compaction.terminal-outcomes.failed", normalizeApiError(error).code);
        return undefined;
      });
      return [recordedFacts(foldState, outcomes, currentProcessStart()), tools?.readConversationHistory ? LOOKUP_HINT : ""].filter(Boolean).join("\n");
    },
    summarize: async (records, previous, sent) => {
      const { state, modelRef: used } = await summarizeWithInternalAgent({ main: activeRef, records, previous, signal, allowance: params.compactionAllowance, request: getLatestUserMessage(messages)?.text,
        ...(sent && !stepImageStats(sent.messages).count && params.foldHistory?.complete() !== false ? { conversation: { system: activeSystem, tools: sentTools(), beforeSubmit: stepContext.authorizeRestoredContext, ...sent } } : {}) });
      summaryModel = `${used.providerId}:${used.modelId}`;
      return state;
    },
    ...(toolsEnabled ? {
      restoreWorkspace: async () => tools?.readProjectFile ? (await conversationWorkspace(chat.id))?.id ?? null : null,
      restoreAfterFold: async (inUse: Set<string>, workspaceId: string | null) => {
        const { text, seen } = await restoredContext({ state: foldState, inUse, signal, inputTokens: budget.inputTokens, allowSkills: true,
          workspaceId, allowFiles: workspaceId !== null, projectInstructions: projectFile });
        restoredSeen = seen;
        return text;
      },
      onRestored: restored => {
        const seen = restoredSeen;
        foldWrites = foldWrites.then(async () => { if (keptSummary) await keepRestoredContext({ chatId: chat.id, expected: keptSummary, restored, seen }); }).catch(() => console.error("chat.fold.save.failed"));
      },
    } : {}),
    onFold: fold => {
      const toolCalls = toolCallsIn(fold.evidence);
      foldState = foldIntoState(foldState, { toolCalls });
      // A later fold can build on excerpts from an earlier failed fold. Neither
      // may replace the persisted summary, even if the later model call succeeds.
      if (stepContext.report.degraded) return;
      const history = params.foldHistory?.messages ?? [];
      const firstKept = history.flatMap((message, index) => message.role === "user" ? [index] : [])[fold.coveredTurns];
      const coveredMessageIds = fold.coveredTurns > 0 && firstKept > 0 && params.foldHistory?.complete() ? history.slice(0, firstKept).map(message => message.id) : undefined;
      foldWrites = foldWrites.then(async () => {
        if (await commitTurnFold({ chatId: chat.id, historyRevision: params.foldHistory?.revision ?? chat.historyRevision, expected: keptSummary, summary: fold.state, change: { calls: fold.calls, toolCalls }, coveredMessageIds, modelId: summaryModel })) keptSummary = fold.state;
      }).catch(() => console.error("chat.fold.save.failed"));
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
  const observed: ReturnType<typeof getChatModel> = withModelCallSource(params.callSource ?? "chat", () => getChatModel(modelRef, {
    reasoning: input.reasoning,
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
      imageBudget = nextBudget.inputTokens;
      stepContext.retarget(nextBudget, await contextCalibration(ref));
      const projected = await projectStep(reviewMessages ?? modelMessages);
      setStepInstructions(projected);
      return toPrompt((await stepContext.prepare(projected)).messages);
    },
  }));
  const model = wrapLanguageModel({ model: observed, middleware: { specificationVersion: "v3",
    async wrapStream({ doStream, params: call }) {
      try { return await doStream(); }
      catch (error) {
        if (!isContextOverflow(error) || signal.aborted) throw error;
        return observed.doStream({ ...call, prompt: await toPrompt(await stepContext.recoverFromOverflow()) });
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
      const approvedFiles: string[] = [];
      for (const part of messages.at(-1)!.parts) {
        const id = part.type.slice(5);
        const external = EXTERNAL_FILE_TOOLS.has(id);
        if ((!external && !["editProjectFile", "editProjectFiles", "organizeProjectFile", "runTerminalCommand"].includes(id)) || !("state" in part) || part.state !== "approval-responded" || !part.approval?.approved) continue;
        try {
          if (external) {
            if (scheduled || !tools?.[id]) throw new ApiError({ code: "FORBIDDEN", message: t("server.externalFile.unavailable") });
            if (id === "organizeExternalProjectFile") {
              if (!(part.input as { binding?: unknown } | null)?.binding) throw new ApiError({ code: "FORBIDDEN", message: t("server.approval.decisionRequired") });
              await prepareExternalOrganizeApproval(part.input, chat.id);
            } else await verifyExternalFileApproval(id, part.input, chat.id);
            approvedFiles.push(part.toolCallId);
          } else if (id === "runTerminalCommand") {
            const command = terminalInputSchema.parse(part.input);
            await requireConversationWorkspace(chat.id, command.grantId);
            await verifyTerminalApproval(command, signal);
          } else if (id === "editProjectFiles") {
            await verifyBatchEdit(batchEditInput.parse(part.input), grantId => requireConversationWorkspace(chat.id, grantId), signal);
          } else if (id === "organizeProjectFile") {
            await verifyOrganize(organizeInput.parse(part.input), grantId => requireConversationWorkspace(chat.id, grantId), signal);
          } else {
            await verifyProjectEditApproval(part.input, grantId => requireConversationWorkspace(chat.id, grantId));
          }
        } catch (error) {
          if (signal.aborted) throw error;
          const refusal = normalizeApiError(error, t("lib.chat.generateFailed"));
          refusal.details = { ...(typeof refusal.details === "object" ? refusal.details : {}), approvalRetained: true };
          throw refusal;
        }
      }
      signal.throwIfAborted();
      const previous = await claimChatApproval(chat.id, input.messages.at(-1)!);
      for (const id of approvedFiles) approvedExternalFileCalls.add(id);
      conversation.previousRunIds = previous;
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
    await closeRun({ finishReason: "error", generationFailed: true, aborted: signal.aborted }, null,
      error instanceof ApiError && error.code === "CONTEXT_LIMIT" ? "context-limit" : "preflight-error");
    throw error;
  }
  /**
   * Reports of background sub-agents taken during this turn, sent with each step from the one that took
   * them. They count as given once the answer is saved; a turn that fails, is stopped or stops for an
   * approval leaves them for the next turn (the resumed one takes them again).
   */
  const subagentReports: string[] = [];
  const heldReports: string[] = [];
  // Exclude reports from the branch being replaced, but leave them pending
  // until the replacement actually commits.
  const replacedLaunches = conversation.regenerationSnapshot ? backgroundLaunchIds(conversation.regenerationSnapshot.messages) : [];
  let finalAnswerOnly = false;
  const result = withModelCallSource(params.callSource ?? "chat", () => streamText({
    model,
    maxRetries: 0,
    system: systemPrompt,
    messages: modelMessages,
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
      const advice = repetitionAdvice(steps);
      const prepared = await stepContext.prepare(projected, { selectTools: selectTools(stepMessages, stepNumber, advice.stop) });
      thinkingClock.stepStarted();
      // Background sub-agents that ended since the last step: their reports join the turn here and stay
      // with every later step of it. A later turn reads them with checkSubagents.
      if (tools && "runSubagent" in tools) {
        // A check for a specific agent may have already returned its report in a tool result.
        for (const part of stepMessages.at(-1)?.content ?? []) {
          if (typeof part === "string" || part.type !== "tool-result" || part.toolName !== "checkSubagents" || part.output.type !== "json") continue;
          const result = part.output.value as { id?: string; background?: boolean; status?: string } | null;
          if (result?.id && result.background && result.status !== "running") heldReports.push(result.id);
        }
        const reports = await pendingSubagentReports(chat.id, [...heldReports, ...replacedLaunches]).catch(() => ({ ids: [] as string[], text: "", titles: [] }));
        if (reports.text) { subagentReports.push(reports.text); heldReports.push(...reports.ids); }
      }
      // A reminder about the checklist rides on this step only, after everything else, so the prompt before it stays as it was.
      const reminder = tools && "updatePlan" in tools ? planReminder(stepMessages) : null;
      const messages = [...prepared.messages, ...[...subagentReports, ...(reminder ? [reminder] : [])].map(text => ({ role: "user" as const, content: [{ type: "text" as const, text }] }))];
      messages.push(...advice.messages);
      if (advice.stop && tools) {
        // The provider can ignore toolChoice. Remove executable entries from
        // this turn's private registry before requesting the final answer.
        finalAnswerOnly = true;
        for (const id of Object.keys(tools)) delete tools[id];
      }
      return { ...prepared, messages, system: activeSystem + projectPrompt, ...(advice.stop ? { toolChoice: "none" as const } : {}), ...(activeTools ? { activeTools } : {}) };
    },
    onStepFinish: ({ usage, toolCalls, stepNumber, reasoning, providerMetadata }) => {
      stepContext.observeUsage(usage.inputTokens);
      thinkingClock.stepFinished({ reasoning, hiddenReasoning: (usage.outputTokenDetails?.reasoningTokens ?? 0) > 0 || hasEncryptedReasoning(providerMetadata) });
      if (stepNumber === 0 && params.chosenTool && !toolCalls.some(call => call.toolName === params.chosenTool)) skippedTool = params.chosenTool;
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
    ...(toolsEnabled
      ? {
        tools,
      }
      : {}),
    // An explicit stop condition also replaces the SDK's default one-step cap.
    // Historical bounded runs keep their recorded ceiling; new runs have none.
    stopWhen: [...(stepCeiling !== null ? [stepCountIs(stepCeiling)] : []), async () => finalAnswerOnly || !(await runStillAllowsStep(runId))],
    onError: ({ error }) => { generationFailed = true; contextLimitFailed = error instanceof ApiError && error.code === "CONTEXT_LIMIT"; },
    onFinish: async ({ model, finishReason, totalUsage, response }) => {
      if (finishReason === "error" || finishReason === "length") generationFailed = true;
      completedTurn = {
        outcome: { finishReason, generationFailed, aborted: signal.aborted },
        cost: await costOfTurn({
          usage: totalUsage,
          providerMetadata: (response as { providerMetadata?: unknown } | undefined)?.providerMetadata,
          modelRef: activeRef,
        }),
      };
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
  const readFailure = createTurnFailureReader(() => { try { return getModelProvider(activeRef.providerId).displayName; } catch { return undefined; } });
  return result.toUIMessageStream({
    generateMessageId: generateId,
    onError: (error) => streamError(readFailure(error)),
    originalMessages: messages,
    messageMetadata: ({ part }) => part.type === "start" ? { ...answeredAt(), runId: params.runId ?? undefined, runIds, modelLabel: `${input.modelRef.providerId}/${input.modelRef.modelId}` }
      : part.type === "finish" ? { ...answeredAt(), runId: params.runId ?? undefined, runIds, modelLabel: `${input.modelRef.providerId}/${input.modelRef.modelId}`, contextBudget: contextReport(), ...(skippedTool ? { skippedTool } : {}), ...(thinkingClock.report() ? { thinking: thinkingClock.report() } : {}) } : undefined,
    onFinish: async ({ responseMessage, isAborted }) => {
      let persistenceFailed = false;
      try {
        await persistChatResponse({
          // Ended by a stop, whether or not the stream got as far as saying so.
          input, conversation, responseMessage, isAborted: isAborted || signal.aborted, generationFailed, skippedTool, thinking: thinkingClock.report(),
          answeredBy: !awaitsDecision(responseMessage) && completedTurn?.outcome.finishReason === "stop" ? activeRef : undefined,
          unavailableTools: params.unavailableTools, scheduled,
          runId: params.runId,
          contextReport: contextReport(),
          heldReports: !generationFailed && !isAborted && !signal.aborted && !awaitsDecision(responseMessage) ? heldReports : [],
        });
      } catch (error) {
        persistenceFailed = true;
        throw error;
      } finally {
        // A planning cache: failing to update it must not affect the turn.
        await recordContextCalibration(activeRef, stepContext.observedRatio()).catch(() => console.error("chat.calibration.record.failed"));
        await closeRun({
          finishReason: completedTurn?.outcome.finishReason ?? null,
          generationFailed: generationFailed || persistenceFailed,
          aborted: isAborted || signal.aborted,
        }, completedTurn?.cost ?? null, persistenceFailed && !isAborted && !signal.aborted ? "persistence-error" : contextLimitFailed ? "context-limit" : undefined);
      }
      await foldWrites;
      // Runs after the answer is saved, and nothing here waits for it.
      if (!isAborted && !signal.aborted && !persistenceFailed && (body.mode ?? "chat") === "chat") void compactAfterTurn({ chatId: chat.id, modelRef });
    },
  });
}
