import { matchesUnconfirmedOperation } from "@/lib/chat/restart-evidence";
import { operationInput, skippedToolCall, toolStepState } from "@/lib/chat/tool-outcome";
import type { PersistedAssistantToolItem } from "@/lib/ai/ui-message";
import { toolInputFingerprint } from "@/lib/agent/tool-progress";
import { parentCapabilities, type ParentCapabilities } from "@/lib/agent/delegation";
import { prepareDelegation, type Delegation } from "@/lib/agents/task-runtime";
import { createModelSchedule } from "./model-schedule";
import type { CompactionAllowance } from "@/lib/chat/compaction-allowance";
import { approvalFor, type ApprovalDecision } from "@/lib/approvals/rules";
import { FIND_TOOLS_ID, findToolsDescription, planBuiltins, planToolLoading, rememberToolLoading } from "./deferred";
import type { DeferredTool } from "./definitions/find-extension-tools";
import { bindSearchRoute } from "./definitions/search-route";
import { ToolRunError } from "@/lib/chat/tool-failure";
import { ApiError } from "@/lib/server/api-error";
import { beginToolStep, StepRefused, type ToolDispatch, type ToolOutcome } from "@/lib/agent/tool-runtime";
import { notifyObserver } from "@/lib/observer";
import { isBudgetRefusal, UNKNOWN_STEP_OUTCOME } from "@/lib/agent/run-budget";
import { createModelRuntime } from "@/lib/agent/model-runtime";
import { logToolExecution } from "@/lib/server/tool-log";
import { LOCAL_WORKSPACE_ID } from "@/lib/local/workspace";
import { isTerminalOutputTool } from "@/lib/terminal/model-output";
import { terminalLogReferenceSchema } from "@/lib/terminal/schema";
import { TERMINAL_LOG_LIMITS } from "@/lib/terminal/tool-inputs";
import { asSchema, jsonSchema, type JSONValue, type ModelMessage, type ToolSet } from "ai";
import { acceptsToolImages, libraryModel, modelRefKey, type ModelPreferences, type ModelRef } from "@/lib/models/preferences-schema";
import { contextBudget, type ContextBudget } from "@/lib/models/context-budget";
import { getModelPreferences, modelInLibrary } from "@/lib/models/preferences";
import { getModelProvider } from "@/lib/models/providers";
import type { AnyToolDescriptor, ReportCursors, ToolApprovalRefusal, ToolSkipReason, ToolTriggerType } from "./types";
import type { ConversationImageScope } from "@/lib/media/conversation-images";
import { listAvailableRegisteredTools, toolAvailability, unavailabilityError, skipReasonFor } from "./registry";
import { EXTERNAL_FILE_DISCOVERY, EXTERNAL_FILE_TOOLS, TERMINAL_FOLDER_TOOLS } from "./terminal-companions";
import { terminalForTurn } from "./terminal";
import type { LocalFileImages } from "@/lib/project-files/content";
import { workspaceRefusal } from "@/lib/project-files/refusal";
import { localImageReceiptSchema } from "@/lib/project-files/image-receipt";
import { templateAllowsTool } from "./template-access";
import { conversationApprovalRule, conversationWorkspace, requireConversationWorkspace, workspaceApprovalRule, workspaceForModel } from "@/lib/local-files/workspace";
import { appliedInstructions } from "@/lib/chat/steering";
import { reviewAction, userWords, type ReviewHistory } from "@/lib/approvals/auto-review";
import { approvalReasonFor } from "@/tools/definitions/ask-user";
import { autoReviewSchema } from "@/lib/approvals/auto-review-schema";
import { currentTurn } from "@/lib/agent/turn-context";
import { t } from "@/lib/locale";

type TurnConstraints = {
  onToolDispatch?: ToolDispatch;
  restartHistory?: import("@/lib/chat/restart-evidence").RestartHistory;
  interruptedAction?: ReturnType<typeof import("@/lib/chat/restart-evidence").interruptedActionCheck>;
  steering?: import("@/lib/chat/steering").TurnSteering;
  resumedRecords?: readonly import("@/lib/chat/steering").SteeringRecord[];
};
const superseded = { skipped: "user-instruction-changed", message: "Not executed. Reconsider this action under the updated user instructions." };
const unmet = { skipped: "dependency-unmet", message: "Not executed. An earlier conflicting operation failed, is pending or did not finish. Check its result and current state before deciding what to do next." };
const ruleChanged = { skipped: "approval-rule-changed", message: "Not executed. The approval rule changed before execution. Reconsider the action under the current rule." };
type AutomaticApproval = Exclude<ApprovalDecision, "ask">;
type ExecutionOptions = TurnConstraints & {
  search?: ReturnType<typeof bindSearchRoute>;
  reportCursors?: ReportCursors;
  beforeAction?: () => void;
  /** Only automatic decisions depend on the rule still being in effect. */
  automaticApproval?: AutomaticApproval;
  discoveryCatalog?: DeferredTool[];
  delegation?: Delegation;
  parentCapabilities?: ParentCapabilities;
  parentContext?: import("@/lib/agents/parent-context").ParentContext;
  onStepRecordFailure?: () => void; modelRef?: ModelRef; chatId?: string | null; runId?: string | null; toolCallId?: string; parentToolCallId?: string; subagentId?: string; toolIds?: string[]; compactionAllowance?: CompactionAllowance; usesMemory?: boolean; documentCollections?: string[]; signal?: AbortSignal; trigger: ToolTriggerType; resultBudgetUsed?: Map<string, number>; unattended?: boolean; scheduled?: boolean; userText?: readonly string[]; reviewHistory?: ReviewHistory; approvalReason?: string; imageScope?: ConversationImageScope; localFileImages?: LocalFileImages; preflightRefusal?: ToolApprovalRefusal };

function skipReasonForRunRefusal(reason: string): ToolSkipReason {
  if (reason === "search-route-changed") return "temporarilyUnavailable";
  if (reason === "run-budget-unreadable") return "run-budget-unreadable";
  // A deadline closes the run itself. There is no remaining turn in
  // which the model could choose a less expensive action.
  if (reason !== "deadline-exceeded" && isBudgetRefusal(reason)) return "budget";
  return "runStopped";
}

/**
 * The result a refused step returns. It says the step did not run and why,
 * which is different from a tool that ran and found nothing — the model can act
 * on the first and would be misled by the second.
 */
function skippedResult(tool: AnyToolDescriptor, input: unknown, reason: string) {
  const query = input && typeof input === "object" && "query" in input && typeof (input as { query?: unknown }).query === "string"
    ? (input as { query: string }).query
    : "";
  const skipReason = skipReasonForRunRefusal(reason);
  return tool.buildUnavailableOutput?.({ input, reason: skipReason, error: new Error(reason) }) ?? { query, results: [], skipped: skipReason };
}

/** A call's input as a run record keeps it: shortened, with the review's decision kept whole. */
export function summarizeForRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") return { value: String(value).slice(0, 200) };
  const entries = Object.entries(value as Record<string, unknown>).slice(0, 8).map(([key, item]) => [
    key,
    // What the Auto rule's review decided is kept whole: it is why the call ran or waited.
    key === "autoReview" && autoReviewSchema.safeParse(item).success ? item
      : typeof item === "string" ? item.slice(0, 200) : item === null || item === undefined ? null : typeof item,
  ]);
  return Object.fromEntries(entries);
}

function summarizeToolResult(toolId: string, output: unknown) {
  if (toolId === "editProjectFiles" || toolId === "organizeProjectFile" || toolId === "organizeExternalProjectFile") return output;
  if (toolId === "readProjectFile" || toolId === "readExternalProjectFile") {
    const image = localImageReceiptSchema.safeParse(output).data;
    if (image) return image;
  }
  const summary = summarizeForRecord(output);
  // A restart can recover the step before the assistant message exists.
  // Only the save receipt confirms whether a JS/TS check was skipped.
  if (toolId === "editProjectFile" && (output as { diagnostics?: { deferred?: unknown } } | null)?.diagnostics?.deferred === true) {
    summary.diagnosticsDeferred = true;
  }
  // A log search echoes the query even when it found nothing. Keep the
  // returned positions in the run record without copying the log text.
  if (toolId === "readTerminalLog" && output && typeof output === "object"
    && "search" in output && typeof output.search === "string" && "lines" in output
    && Array.isArray(output.lines) && output.lines.length <= TERMINAL_LOG_LIMITS.searchMatches) {
    const matchedLines = output.lines.map(row => row?.line);
    if (matchedLines.every(line => Number.isSafeInteger(line) && line > 0)) return { ...summary, matchedLines };
  }
  // A later edit verifies the recorded read using this receipt, even if the
  // result grows beyond the fields retained by the generic summary.
  if (toolId === "readExternalProjectFile" && output && typeof output === "object" && "fileProof" in output
    && typeof output.fileProof === "string" && /^[0-9a-f]{64}$/.test(output.fileProof)) {
    summary.fileProof = output.fileProof;
    if ("encoding" in output && typeof output.encoding === "string") summary.encoding = output.encoding;
  }
  if (!isTerminalOutputTool(toolId) || !output || typeof output !== "object" || Array.isArray(output)) return summary;
  const { status, exitCode, id, grantId, historical, modelOutputOmitted, truncated, log } = output as Record<string, unknown>;
  const reference = terminalLogReferenceSchema.safeParse(log).data;
  // A check's input has no grantId. Recovery needs both identifiers and
  // the excerpt flags even if the reply was interrupted before storage.
  for (const key of ["status", "exitCode", "id", "grantId", "historical", "modelOutputOmitted", "truncated", "log"]) delete summary[key];
  return {
    ...(typeof status === "string" ? { status } : {}),
    ...(typeof exitCode === "number" || exitCode === null ? { exitCode } : {}),
    ...(historical === true ? { historical } : {}),
    ...(modelOutputOmitted === true ? { modelOutputOmitted } : {}),
    ...(typeof truncated === "boolean" ? { truncated } : {}),
    ...(typeof id === "string" ? { id } : {}),
    ...(typeof grantId === "string" ? { grantId } : {}),
    ...summary,
    ...(reference ? { log: reference } : {}),
  };
}

function capNumericInputValue(input: unknown, key: string, maxValue: number): unknown {
  if (!input || typeof input !== "object" || !Number.isFinite(maxValue)) {
    return input;
  }

  const value = (input as Record<string, unknown>)[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= maxValue) {
    return input;
  }

  return {
    ...(input as Record<string, unknown>),
    [key]: Math.max(0, Math.trunc(maxValue)),
  };
}

function readNumericInputValue(input: unknown, key: string): number | null {
  if (!input || typeof input !== "object" || !(key in input)) {
    return null;
  }

  const value = (input as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}


export async function executeRegisteredTool(tool: AnyToolDescriptor, input: unknown, options: ExecutionOptions) {
  if (options.delegation && !options.delegation.allows(tool)) {
    throw new ApiError({ code: "FORBIDDEN", message: t("server.subagent.toolUnavailable") });
  }
  const workspaceId = LOCAL_WORKSPACE_ID;
  const runId = options.runId ?? null;
  const resultBudgetUsed = options.resultBudgetUsed ?? new Map<string, number>();
  const startedAt = Date.now();
  // The SDK passes call options as the second argument when a tool runs;
  // its abortSignal carries the user's stop request into every stage.
  const signal = options.signal;
  const trigger = options.trigger;
  // Child paths are relative to a narrower root. Keep that base with each
  // receipt even when the launch or another step is on a different page.
  const inputRecord = summarizeForRecord(input);
  const directory = options.delegation?.directoryScope;
  if (directory) inputRecord.delegatedDirectory = directory.relativePath;
  if (EXTERNAL_FILE_TOOLS.has(tool.id)) {
    const binding = (input as { binding?: { absolutePath: string; destination?: string; sourceWorkspace?: boolean; destinationWorkspace?: boolean; workspaceId: string | null; workspaceRevision: string | null; scope?: "single-file" } }).binding;
    if (binding) Object.assign(inputRecord, { path: binding.absolutePath, workspaceId: binding.workspaceId,
      workspaceRevision: binding.workspaceRevision, ...(binding.destination ? { destination: binding.destination } : {}),
      ...(binding.sourceWorkspace || binding.destinationWorkspace ? { requiresWorkspace: true } : {}),
      ...(binding.scope ? { scope: binding.scope } : {}) });
  }
  const owner = runId ? { runId, chatId: options.chatId, parentToolCallId: options.parentToolCallId, subagentId: options.subagentId } : null;
  const folderTool = TERMINAL_FOLDER_TOOLS.has(tool.id);
  let grantId: string | undefined;
  const step = await beginToolStep(owner, { toolName: tool.id, toolCallId: options.toolCallId, input: inputRecord }, {
    signal, onReceiptFailure: options.onStepRecordFailure,
    preparing: !options.parentToolCallId && options.toolCallId ? options.onToolDispatch?.preparing : undefined,
    scope: options.delegation?.scope,
    verifyAccess: folderTool || options.automaticApproval && tool.approval ? async client => {
      if (folderTool && !grantId) throw new ApiError({ code: "FORBIDDEN", message: t("server.workspace.notChosen") });
      const rule = grantId
        ? await workspaceApprovalRule(options.chatId, grantId, client)
        : await conversationApprovalRule(options.chatId, client);
      return options.automaticApproval && tool.approval && approvalFor(rule, tool.approval) !== options.automaticApproval
        ? ruleChanged.skipped : null;
    } : undefined,
  });
  if (!step.allowed) return { output: skippedResult(tool, input, step.reason), input };
  let report: ReturnType<ToolDispatch> | undefined;
  const closeUnknown = () => step.settle({ state: "cancelled", errorCode: UNKNOWN_STEP_OUTCOME });
  // An abort can reject execute before the stream's cancellation handler
  // runs. Both paths settle the same reservation, at most once.
  const settleStep = (data: Parameters<typeof step.settle>[0], result?: ToolOutcome) => {
    if (report && signal?.aborted) return closeUnknown();
    const recorded = step.settle(data);
    if (result) report?.({ ...result, recorded });
    return recorded;
  };
  const { search } = options;
  const beforeSubmit = search ? async () => {
    await step.requirePermission();
    if (!search.canSubmit()) throw new StepRefused("search-route-changed");
  } : step.requirePermission;
  try {
    if (options.preflightRefusal) {
      if ("error" in options.preflightRefusal) throw options.preflightRefusal.error;
      const { output } = options.preflightRefusal;
      await settleStep({ state: "skipped", output });
      return { output, input };
    }
    // A tool the model calls is part of a turn the person started and can stop,
    // and its side effects are held by approvals, not by a request quota: a
    // file-heavy turn makes dozens of calls a minute. Only the manual entry
    // point keeps the quota.
    const budget = tool.resultBudget;
    const usedBudget = resultBudgetUsed.get(tool.id) ?? 0;
    const remainingResultBudget = budget ? budget.maxPerTurn - usedBudget : undefined;
    if (budget && typeof remainingResultBudget === "number" && remainingResultBudget <= 0) {
      if (tool.buildBudgetExceededOutput) {
        const output = tool.buildBudgetExceededOutput({
          input,
          remainingResultBudget: 0,
        });

        logToolExecution({
          toolId: tool.id,
          trigger,
          state: "output-available",
          durationMs: Date.now() - startedAt,
        });

        return { output, input };
      }

      throw new ApiError({
        code: "VALIDATION_ERROR",
        message: `Tool ${tool.id} exceeded the per-turn result budget.`,
        details: {
          inputKey: budget.inputKey,
          maxPerTurn: budget.maxPerTurn,
          used: usedBudget,
          remaining: 0,
        },
      });
    }

    const cappedInput =
      budget && typeof remainingResultBudget === "number"
        ? capNumericInputValue(input, budget.inputKey, remainingResultBudget)
        : input;
    const parsedInput = tool.inputSchema.safeParse(cappedInput);
    if (!parsedInput.success) {
      throw new ApiError({
        code: "VALIDATION_ERROR",
        message: `Invalid ${tool.id} tool input`,
        details: parsedInput.error.flatten(),
      });
    }

    // Checked before the input is prepared, so a tool that is configured
    // away does not spend a planning call first. An optional tool answers
    // instead of failing the turn; anything else still refuses here, where
    // the manual entry point refuses it.
    // Whatever the tool was missing is what the model is told. A folder
    // the user withdrew and a search key that was cleared are both a
    // configuration problem, but only one of them is fixed in settings.
    const unavailability = await toolAvailability(tool.id, options.modelRef);
    if (!unavailability.available) {
      const reason = unavailability.reason ?? "notConfigured";
      const error = unavailabilityError(reason, tool.id);
      const builder = tool.buildUnavailableOutput;
      if (trigger === "manual") throw error;
      if (!builder) throw error;
      logToolExecution({ toolId: tool.id, trigger, state: "output-available", durationMs: Date.now() - startedAt, errorCode: error.code });
      return { output: builder({ input, reason, error }), input };
    }
    // Recheck user-granted scope for every operation, including approval resumes.
    if (folderTool) grantId = (parsedInput.data as { grantId: string }).grantId;
    const verifyWorkspaceTarget = grantId ? requireConversationWorkspace.bind(null, options.chatId, grantId) : undefined;
    if (verifyWorkspaceTarget) await verifyWorkspaceTarget();
    if (tool.id === "runTerminalCommand" && (options.parentToolCallId || options.scheduled || options.unattended) &&
      (parsedInput.data as { interactive?: boolean }).interactive) {
      throw new ApiError({ code: "FORBIDDEN", message: t("server.terminal.interactiveChat") });
    }
    if (tool.prepareInput) await beforeSubmit();
    const preparedInput = tool.prepareInput
      ? await tool.prepareInput({
          workspaceId,
          input: parsedInput.data,
          modelRef: options.modelRef,
          trigger,
          remainingResultBudget,
          signal, scheduled: options.scheduled,
          beforeSubmit: async () => {
            await beforeSubmit();
            step.beginSubmission("prepare");
          },
        })
      : parsedInput.data;
    const preparedParsedInput = tool.inputSchema.safeParse(preparedInput);
    if (!preparedParsedInput.success) {
      throw new ApiError({
        code: "VALIDATION_ERROR",
        message: `Invalid ${tool.id} tool input`,
        details: preparedParsedInput.error.flatten(),
      });
    }
    if (folderTool && (preparedParsedInput.data as { grantId: string }).grantId !== grantId) {
      throw new ApiError({ code: "FORBIDDEN", message: t("server.workspace.notCurrent") });
    }

    // Preparation, approvals and reservations may all have waited. A paid
    // tool also rechecks this same step after acquiring its provider slot.
    await beforeSubmit();

    if (budget) {
      const requestedBudget = readNumericInputValue(preparedParsedInput.data, budget.inputKey);
      if (requestedBudget === null) {
        throw new ApiError({
          code: "VALIDATION_ERROR",
          message: `Tool ${tool.id} did not provide required budget field: ${budget.inputKey}`,
          details: {
            inputKey: budget.inputKey,
            maxPerTurn: budget.maxPerTurn,
            used: usedBudget,
            remaining: remainingResultBudget,
          },
        });
      }

      // The budget was read before the async preparation above; parallel
      // executions would all see the same stale count, so re-check and
      // reserve against the map's current value instead of the snapshot.
      const currentUsedBudget = resultBudgetUsed.get(tool.id) ?? 0;
      const currentRemaining = budget.maxPerTurn - currentUsedBudget;
      if (requestedBudget > currentRemaining) {
        if (tool.buildBudgetExceededOutput) {
          const output = tool.buildBudgetExceededOutput({
            input: preparedParsedInput.data,
            remainingResultBudget: Math.max(0, currentRemaining),
          });

          logToolExecution({
            toolId: tool.id,
            trigger,
            state: "output-available",
            durationMs: Date.now() - startedAt,
          });

          return { output, input };
        }

        throw new ApiError({
          code: "VALIDATION_ERROR",
          message: `Tool ${tool.id} exceeded the per-turn result budget.`,
          details: {
            inputKey: budget.inputKey,
            requested: requestedBudget,
            maxPerTurn: budget.maxPerTurn,
            used: currentUsedBudget,
            remaining: currentRemaining,
          },
        });
      }

      resultBudgetUsed.set(tool.id, currentUsedBudget + requestedBudget);
    }

    let output: Awaited<ReturnType<typeof tool.execute>>;
    try {
      signal?.throwIfAborted();
      if (options.steering?.pending) return { output: superseded, input };
      options.beforeAction?.();
      options.steering?.startedTool(tool.id);
      step.beginSubmission("execute");
      if (step.id && options.toolCallId && !options.parentToolCallId) {
        // Keep the SDK's validated input. Preparation may have added private
        // execution state that must never be copied into a chat message.
        report = options.onToolDispatch?.({ toolName: tool.id, toolCallId: options.toolCallId, input, closeUnknown });
      }
      output = await tool.execute({
        discoveryCatalog: options.discoveryCatalog,
        restartHistory: options.restartHistory,
        reportCursors: options.reportCursors,
        workspaceId,
        input: preparedParsedInput.data,
        modelRef: options.modelRef,
        trigger,
        signal: (tool.id === "runSubagent" || tool.id === "extractMemory") && options.steering
          ? AbortSignal.any([options.steering.childSignal, ...(signal ? [signal] : [])]) : signal,
        chatId: options.chatId,
        verifyWorkspaceTarget: verifyWorkspaceTarget && (tool.approval === "edit" || tool.id === "organizeProjectFile")
          ? beforeSubmit : verifyWorkspaceTarget,
        beforeSubmit, writeRefusal: step.writeRefusal,
        canStartStep: step.canStart,
        ...(step.id && (tool.id === "editProjectFiles" || tool.id === "organizeProjectFile" || tool.id === "organizeExternalProjectFile") ? {
          recordProgress: async (output: unknown) => {
            if (!await step.recordProgress(output)) throw new ApiError({ code: "CONFLICT", message: t("server.projectChange.snapshotRequired") });
          },
        } : {}),
        imageScope: options.imageScope,
        localFileImages: options.localFileImages,
        localImageId: step.id ? `local-${step.id}` : undefined,
        runId: options.runId, subagentId: options.subagentId,
        documentCollections: options.documentCollections,
        recordDocument: options.delegation?.recordDocument,
        usesMemory: options.usesMemory,
        // Regenerated answers replay existing updates without accepting live steering.
        memoryUpdates: tool.id === "extractMemory" ? options.steering?.snapshot().records ?? options.resumedRecords : undefined,
        unattended: options.unattended,
        scheduled: options.scheduled,
        // A tool run by hand was given its input by the user.
        userText: trigger === "manual" ? [JSON.stringify(preparedParsedInput.data)] : options.userText ?? [],
        reviewHistory: tool.id === "runSubagent" ? options.reviewHistory : undefined,
        approvalReason: options.approvalReason,
        toolCallId: options.toolCallId,
        toolIds: options.toolIds,
        directoryScope: options.delegation?.directoryScope,
        parentCapabilities: options.parentCapabilities,
        parentContext: options.parentContext,
        compactionAllowance: options.compactionAllowance,
      });
    } catch (error) {
      if (trigger === "manual" || error instanceof StepRefused) throw error;
      // The configuration can disappear between building the tool set and
      // running it — a key cleared in another window, a settings save in
      // between turns. An optional tool that is merely unavailable
      // answers instead of failing the turn, so the model is told once
      // and spends the rest of the turn on what it can do.
      const reason = await skipReasonFor(tool.id, error);
      const builder = tool.buildUnavailableOutput;
      if (!reason || !builder) throw error;
      logToolExecution({
        toolId: tool.id,
        trigger,
        state: "output-available",
        durationMs: Date.now() - startedAt,
        // The log has to agree with the reason it is logging. A withdrawn
        // folder is the same configuration problem the check above the
        // execution reports, and only a genuinely transient upstream
        // condition is an upstream failure.
        errorCode: reason === "temporarilyUnavailable" ? "UPSTREAM_FAILED" : "CONFIGURATION_ERROR",
      });
      const unavailable = builder({ input: preparedParsedInput.data, reason, error });
      await settleStep({ state: "skipped" }, { output: unavailable });
      return { output: unavailable, input: preparedParsedInput.data };
    }
    const requestId =
      output && typeof output === "object" && "requestId" in output && typeof output.requestId === "string"
        ? output.requestId
        : undefined;

    logToolExecution({
      toolId: tool.id,
      trigger,
      state: "output-available",
      durationMs: Date.now() - startedAt,
      requestId,
    });
    // The step carries the same facts as the log, plus the artifact when
    // the step produced one, so the record and the log cannot disagree.
    await settleStep({ state: toolStepState(tool.id, output), output: summarizeToolResult(tool.id, output) }, { output });

    return { output, input: preparedParsedInput.data };
  } catch (error) {
    if (error instanceof StepRefused) {
      const changed = error.reason === ruleChanged.skipped;
      const output = changed ? ruleChanged : skippedResult(tool, input, error.reason);
      await settleStep({ state: "skipped", ...(changed ? { output } : { errorCode: error.reason }) }, { output });
      return { output, input };
    }
    const failure = folderTool ? workspaceRefusal(error) ?? error : error;
    const errorCode = failure instanceof ApiError ? failure.code : "INTERNAL_ERROR";
    logToolExecution({
      toolId: tool.id,
      trigger,
      state: "output-error",
      durationMs: Date.now() - startedAt,
      errorCode,
    });
    await settleStep({ state: "failed", errorCode }, report
      ? { error: failure instanceof ApiError ? failure : new ToolRunError(failure) } : undefined);
    throw failure;
  } finally {
    // Reached by every early return above that has not already settled the
    // step. Those returns are all refusals to execute the tool, so this
    // only fires for a step that is genuinely "skipped"; a settled step is
    // left alone, which is what keeps the state from being rewritten.
    await settleStep({ state: "skipped" });
  }
}

/** The context window of the model a request is for, when its catalog entry or the user's setting says; null otherwise. */
async function knownContextWindow(modelRef?: ModelRef) {
  if (!modelRef) return null;
  const budget = contextBudget(await modelInLibrary("chat", modelRef), (await getModelPreferences()).contextLimits[modelRefKey(modelRef)]);
  return budget.capacitySource === "unknown" ? null : budget.contextWindow;
}

// A provider switch refits the prompt but retains the SDK's tool offer.
// Only the definition plan needs to accommodate both models.
export function fallbackToolBudget(ref: ModelRef, preferences: ModelPreferences) {
  const fallback = libraryModel(preferences, "chat", preferences.chat.fallback);
  if (!fallback?.supportsTools || modelRefKey(fallback) === modelRefKey(ref) || !getModelProvider(fallback.providerId).isConfigured()) return;
  return contextBudget(fallback, preferences.contextLimits[modelRefKey(fallback)]);
}

/** Standalone toolsets return whole results directly. A model turn instead
 * checks its fitted transcript, whose displayed page may have ended earlier. */
function directReportCursors(): ReportCursors {
  const issued = new Set<string>();
  return {
    accepts: (...key) => issued.has(JSON.stringify(key)),
    issued: (...key) => {
      issued.add(JSON.stringify(key));
      if (issued.size > 256) issued.delete(issued.values().next().value!);
    },
  };
}

export async function createModelTools(options?: TurnConstraints & { budget?: ContextBudget; modelRef?: ModelRef; chatId?: string | null; toolIds?: string[]; runId?: string | null; usesMemory?: boolean; documentCollections?: string[]; unattended?: boolean; scheduled?: boolean; compactionAllowance?: CompactionAllowance;
  fallbackBudget?: ContextBudget;
  conversionSchema?: typeof import("@/lib/document-processor/schema").documentConvertSchema;
  acceptsReportCursor?: ReportCursors["accepts"];
  nextReportCursor?: ReportCursors["next"];
  beforeReview?: () => Promise<void>;
  onStepRecordFailure?: () => void;
  activeModel?: () => ModelRef; reviewMessages?: () => ModelMessage[] | undefined; reviewUserText?: readonly string[]; deferImageOutput?: boolean;
  reviewHistory?: ReviewHistory;
  claimedCalls?: Map<string, string>;
  signal?: AbortSignal;
  imageScope?: ConversationImageScope;
  localFileImages?: LocalFileImages;
  /** Workspace chosen when the parent turn was prepared, including an explicit absence. */
  parentGrantId?: string | null;
  captureParentContext?: () => import("@/lib/agents/parent-context").ParentContext | undefined;
  subagent?: { delegation?: Delegation; id?: string; parentToolCallId: string; userText: readonly string[];
    onStep?: (id: string) => void; hold?: (name: string, input: unknown) => { notRun: true; reason: string } } }) {
  const resultBudgetUsed = new Map<string, number>();
  const reportCursors = options?.acceptsReportCursor
    ? { accepts: options.acceptsReportCursor, next: options.nextReportCursor } : directReportCursors();
  const preflightRefusals = new WeakMap<object, ToolApprovalRefusal>();
  // Only the SDK call that passed the conversation gate may consume its decision.
  // A serialized autoReview is display data, never permission to run.
  const allowedFileCalls = new WeakMap<object, string>();
  // An unconfigured optional tool is filtered out here rather than mounted and
  // failed later. The model never sees it, so it cannot call it, retry it, or
  // report a search that never happened.
  // Assistant tool restrictions still apply to every action a skill suggests.
  const delegation = options?.subagent
    ? options.subagent.delegation ?? await prepareDelegation({ chatId: options.chatId }) : undefined;
  const filter = delegation && { allows: delegation.allows, builtinsOnly: delegation.access === "read-only" };
  const descriptors = (await listAvailableRegisteredTools("chat", options?.modelRef, filter)).filter((tool) =>
    tool.surface.underlying !== "application" && (options?.toolIds === undefined || templateAllowsTool(options.toolIds, tool.id)) && !(tool.id === "extractMemory" && options?.usesMemory === false)
    && !(tool.id === "askUser" && options?.unattended)
    && !((EXTERNAL_FILE_TOOLS.has(tool.id) || tool.id === EXTERNAL_FILE_DISCOVERY) && (!options?.chatId || options.scheduled || options.unattended)));
  const ownWords = (messages: ModelMessage[]) => options?.subagent ? options.subagent.userText : userWords(messages);
  if (options?.conversionSchema) {
    const conversion = descriptors.findIndex(tool => tool.id === "convertDocument");
    if (conversion >= 0) descriptors[conversion] = { ...descriptors[conversion], inputSchema: options.conversionSchema };
  }

  // Folder tools are told about the conversation's one workspace, never every
  // granted folder, so the model cannot pick a folder the user did not choose.
  const canDelegate = descriptors.some(tool => tool.id === "runSubagent");
  const workspace = delegation ? delegation.workspace
    : canDelegate || descriptors.some(tool => tool.reviewAction || TERMINAL_FOLDER_TOOLS.has(tool.id))
      ? await conversationWorkspace(options?.chatId) : null;
  const terminal = descriptors.findIndex(tool => tool.id === "runTerminalCommand");
  if (workspace && terminal >= 0 && process.platform === "win32") descriptors[terminal] = await terminalForTurn(options?.signal);
  const { budget, fallbackBudget } = options ?? {};
  const window = budget ? Math.min(budget.contextWindow, fallbackBudget?.contextWindow ?? Infinity)
    : descriptors.some(tool => tool.extensionId) ? await knownContextWindow(options?.modelRef) : null;
  const definitionBudget = budget && fallbackBudget && fallbackBudget.inputTokens < budget.inputTokens ? fallbackBudget : budget;
  // Without discovery in an exact allowlist, offer the approved tools directly.
  const extensions = descriptors.some(tool => tool.id === FIND_TOOLS_ID) ? planToolLoading(descriptors, window) : null;
  // A review can wait for other reviews and for model capacity. Keep the
  // guard stable for tools in this batch and check it at provider dispatch.
  const checkReview = options?.beforeReview ?? createModelRuntime({
    runId: options?.runId, chatId: options?.chatId, signal: options?.signal,
    subagentId: options?.subagent?.id, parentToolCallId: options?.subagent?.parentToolCallId,
  }, delegation?.scope).requirePermission;
  const verifyReviewScope = async () => {
    if (!delegation && workspace) await requireConversationWorkspace(options?.chatId, workspace.id);
    await checkReview();
  };
  const parent = canDelegate
    ? parentCapabilities(options?.parentGrantId === undefined ? workspace?.id ?? null : options.parentGrantId, descriptors)
    : undefined;
  const dispatch = createModelSchedule(descriptors, workspace?.path, options?.chatId, delegation?.directoryScope);
  const decisions = new WeakMap<object, AutomaticApproval | "claimed">();
  // Track an action as soon as it starts. A thrown error can still leave
  // a remote effect. A user decision authorizes only the claimed call.
  const startedActions = new Map<string, ModelRef | "denied" | null>();
  // A tool may report a skip after submission (e.g. a billed but unusable
  // image). Only the exact call we dispatched can carry that evidence.
  const skippedActions = new Map<string, { key: string; model: ModelRef | null }>();
  // An automatic resend can reproduce an earlier write with a different
  // call ID. Only actions that had started before that resend are affected.
  function requireRepeatApproval() {
    for (const key of startedActions.keys()) startedActions.set(key, null);
  }
  const guardedTools = new Set(descriptors.filter(tool => tool.approval).map(tool => tool.id));
  function actionKey(name: string, input: unknown) {
    if (!guardedTools.has(name) || !input || typeof input !== "object") return;
    const { autoReview: _review, ...args } = input as Record<string, unknown>;
    return toolInputFingerprint(name, operationInput(name, args));
  }
  // A nonzero process exit is an observed result. The normal command review
  // and progress limits decide how to handle it on the same model.
  function confirmedAction(name: string, output: unknown) {
    return toolStepState(name, output) === "done" || (name === "runTerminalCommand"
      && typeof output === "object" && output !== null && "status" in output && output.status === "failed"
      && "exitCode" in output && Number.isInteger(output.exitCode));
  }
  function actionIdentity(tool: AnyToolDescriptor, input: unknown) {
    if (!options?.activeModel) return;
    const key = actionKey(tool.id, input);
    if (!key) return;
    const { providerId, modelId } = options.activeModel();
    const model = { providerId, modelId };
    const previous = startedActions.get(key);
    const repeat = previous === "denied" ? "denied" : previous === null || previous && modelRefKey(previous) !== modelRefKey(model)
      ? "confirm" : undefined;
    return { key, model, repeat };
  }
  // Only the server's claimed reply can restore these checks. Older receipts
  // lack the dispatch model, so an identical action needs a fresh decision.
  function resumeActions(items: readonly PersistedAssistantToolItem[]) {
    for (const item of items) {
      if (item.dynamic || !(item.state === "output-error" || item.state === "output-denied" || item.state === "approval-responded"
        || item.state === "output-available")) continue;
      const key = actionKey(item.toolName, item.input);
      if (!key) continue;
      const previous = startedActions.get(key);
      if ((previous === undefined || previous === "denied") && (item.state === "output-denied" || item.approval?.approved === false)) {
        startedActions.set(key, "denied");
        continue;
      }
      if (item.state === "output-available" && skippedToolCall(item)) {
        // A legacy skip can also be a paid request. Only an explicit
        // preflight receipt rules out dispatch, including on a second resume.
        if (item.actionModel !== undefined) skippedActions.set(item.toolCallId, { key, model: item.actionModel });
        if (item.actionModel !== null) startedActions.set(key, null);
        continue;
      }
      const source = item.state === "output-available" && !item.approval && confirmedAction(item.toolName, item.output)
        && previous !== null && previous !== "denied" ? item.actionModel : undefined;
      startedActions.set(key, source ?? null);
    }
  }
  function recordActionModels(items: PersistedAssistantToolItem[]) {
    for (const item of items) {
      if (item.dynamic || item.state !== "output-available") continue;
      const key = actionKey(item.toolName, item.input);
      if (!key) continue;
      if (skippedToolCall(item)) {
        const skipped = skippedActions.get(item.toolCallId);
        if (skipped?.key === key) item.actionModel = skipped.model;
        continue;
      }
      if (item.approval) continue;
      const model = startedActions.get(key);
      if (model && model !== "denied") item.actionModel = model;
    }
  }
  const terminalFolders = workspace ? [workspaceForModel(workspace)] : [];
  const folderMismatch = () => new ApiError({ code: "FORBIDDEN", message: t(workspace ? "server.workspace.notCurrent" : "server.workspace.notChosen") });
  const authorizeFolder = async (grantId: string) => {
    if (!workspace || workspace.id !== grantId) throw folderMismatch();
    await requireConversationWorkspace(options?.chatId, grantId);
  };
  // Only tools admitted to this turn can resume a saved approval. The caller
  // claims the saved message atomically after every check succeeds.
  async function verifyApproval(id: string, input: unknown) {
    const tool = descriptors.find(candidate => candidate.id === id);
    if (!tool || !options?.chatId) {
      throw new ApiError({ code: "FORBIDDEN", message: t(EXTERNAL_FILE_TOOLS.has(id) ? "server.externalFile.unavailable" : "lib.chat.invocation.toolUnavailable") });
    }
    try { await tool.verifyApproval?.(input, { chatId: options.chatId, signal: options.signal, authorizeFolder }); }
    catch (error) { throw TERMINAL_FOLDER_TOOLS.has(id) ? workspaceRefusal(error) ?? error : error; }
  }

  function consumeClaim(id: string, callId: string | undefined) {
    if (!callId || options?.claimedCalls?.get(callId) !== id) return false;
    options.claimedCalls.delete(callId);
    return true;
  }
  const modelSchema = (tool: AnyToolDescriptor) => {
    const { prepareModelInput } = tool;
    if (prepareModelInput && options?.chatId) {
      const chatId = options.chatId;
      const schema = asSchema(tool.modelInputSchema ?? tool.inputSchema);
      return jsonSchema(() => schema.jsonSchema, { validate: async value => {
        try {
          options.signal?.throwIfAborted();
          const prepared = await prepareModelInput(value, {
            chatId, waitForWrites: access => dispatch.schedule.waitForWrites(access, options.signal),
          });
          options.signal?.throwIfAborted();
          return { success: true, value: prepared };
        } catch (error) {
          return { success: false, error: error instanceof Error ? error : new Error(String(error)) };
        }
      } });
    }
    if (!TERMINAL_FOLDER_TOOLS.has(tool.id) || !tool.modelInputSchema) return tool.modelInputSchema ?? tool.inputSchema;
    const schema = asSchema(tool.modelInputSchema);
    return jsonSchema(() => schema.jsonSchema, { validate: async value => {
      // Editing binds a diff from disk before the SDK emits the input. Check
      // the conversation before binding, as well as when the action runs.
      const grantId = (value as { grantId?: unknown } | null)?.grantId;
      if (typeof grantId === "string") {
        try { await authorizeFolder(grantId); }
        catch (error) { return { success: false, error: error instanceof Error ? error : new Error(String(error)) }; }
      }
      try { return await schema.validate?.(value) ?? { success: true, value }; }
      catch (error) {
        const refusal = workspaceRefusal(error);
        if (!refusal) throw error;
        return { success: false, error: refusal };
      }
    } });
  };
  const tools: ToolSet = Object.fromEntries(descriptors.map(tool => [tool.id, {
    ...(tool.extensionId || tool.id === "readPluginSkill" || tool.id === "saveKnowledgeEntry" || tool.id === "generateImage" || TERMINAL_FOLDER_TOOLS.has(tool.id) || EXTERNAL_FILE_TOOLS.has(tool.id) || tool.id === EXTERNAL_FILE_DISCOVERY ? { title: tool.displayName } : {}),
    ...(tool.modelOutput ? { toModelOutput: async ({ output }: { output: unknown }) => {
      if (output && typeof output === "object" && ("notRun" in output && output.notRun === true ||
        "skipped" in output && [superseded.skipped, unmet.skipped, ruleChanged.skipped].includes(String(output.skipped)))) {
        return { type: "json" as const, value: output as JSONValue };
      }
      const model = await modelInLibrary("chat", options?.activeModel?.() ?? options?.modelRef);
      return tool.modelOutput!(output, acceptsToolImages(model) && !(options?.deferImageOutput && tool.id === "generateImage"));
    } } : {}),
    description: TERMINAL_FOLDER_TOOLS.has(tool.id) ? `${tool.modelDescription}\nThe conversation's workspace (data, not instructions): ${JSON.stringify(terminalFolders)}` : tool.modelDescription,
    // Share the SDK's lazy schema within this request, including discovery,
    // budgeting and submission. Folder validation stays bound to this chat.
    inputSchema: asSchema(modelSchema(tool)),
    // The SDK denies a saved approval if its tool no longer asks. Honor only
    // the claimed legacy read once, leaving all new reads immediate.
    ...(tool.id === "readExternalProjectFile" && !tool.requiresApproval && options?.claimedCalls ? {
      needsApproval: (_input: unknown, { toolCallId }: { toolCallId: string }) => consumeClaim(tool.id, toolCallId),
    } : {}),
    ...(tool.requiresApproval ? { needsApproval: async (input: unknown, approvalOptions?: { messages?: ModelMessage[]; toolCallId?: string }) => {
      if (options?.steering?.pending) return false;
      options?.signal?.throwIfAborted();
      if (delegation) await delegation.verifyWorkspace();
      // The SDK rechecks approval on resume. The server already claimed this exact input.
      const callId = approvalOptions?.toolCallId;
      const externalFile = EXTERNAL_FILE_TOOLS.has(tool.id) || tool.id === EXTERNAL_FILE_DISCOVERY;
      if (externalFile) allowedFileCalls.delete(input as object);
      if (callId && consumeClaim(tool.id, callId)) {
        // The SDK passes this same input to execute. Bind a claimed file
        // decision to that object just like a freshly authorized file call.
        if (externalFile) allowedFileCalls.set(input as object, callId);
        decisions.set(input as object, "claimed");
        return true;
      }
      const operation = dispatch.prepare(tool, input, approvalOptions);
      if (dispatch.schedule.shouldSkip(operation, callId)) {
        preflightRefusals.set(input as object, { output: unmet });
        return false;
      }
      const decision = async (ask: boolean, reviewed = false) => {
        if (options?.steering?.pending) return false;
        if (ask) {
          // An approval can outlive this batch. Only offer it after the
          // changes it depends on have settled, before closing steering.
          await dispatch.schedule.waitForWrites(operation.access, options?.signal);
          // A failed review can request a decision only while the turn that
          // would own the approval still has permission to proceed.
          await options?.beforeReview?.();
          if (options?.steering?.pending) return false;
          if (dispatch.schedule.shouldSkip(operation, callId)) {
            preflightRefusals.set(input as object, { output: unmet });
            return false;
          }
        }
        if (ask && options?.subagent?.hold) {
          // generateText checks approvals before dispatching the batch. Do
          // not let a slow child review reorder a later read ahead of a write.
          dispatch.schedule.refused(operation);
          preflightRefusals.set(input as object, { output: options.subagent.hold(String(tool.displayName ?? tool.id), input) });
          return false;
        }
        if (ask) {
          options?.steering?.close();
          if (callId) dispatch.schedule.refused(operation, callId);
        } else if (tool.approval) decisions.set(input as object, reviewed ? "review" : "allow");
        if (externalFile && callId && !ask) allowedFileCalls.set(input as object, callId);
        return ask;
      };
      // Only this server's review sets it; whatever the model put there goes.
      if (input && typeof input === "object") delete (input as { autoReview?: unknown }).autoReview;
      if (TERMINAL_FOLDER_TOOLS.has(tool.id) && (!workspace || workspace.id !== (input as { grantId?: unknown })?.grantId ||
        workspace.id !== (await conversationWorkspace(options?.chatId))?.id)) {
        preflightRefusals.set(input as object, { error: folderMismatch() });
        return false;
      }
      let refusal: void | ToolApprovalRefusal;
      try {
        refusal = await tool.bindForApproval?.(input, { chatId: options?.chatId, imageScope: options?.imageScope, request: options?.reviewUserText?.at(-1) });
      } catch (error) {
        const failure = TERMINAL_FOLDER_TOOLS.has(tool.id) && workspaceRefusal(error);
        if (!failure) throw error;
        refusal = { error: failure };
      }
      if (refusal) {
        // The SDK executes with this same parsed input when no approval is requested.
        // Carry the refusal through that path without re-admitting the call.
        preflightRefusals.set(input as object, refusal);
        return false;
      }
      const identity = actionIdentity(tool, input);
      const repeat = identity?.repeat;
      if (repeat === "confirm") return decision(true);
      if (identity && await options?.interruptedAction?.(tool.id, input, saved => actionKey(tool.id, saved) === identity.key)) return decision(true);
      if (options?.restartHistory && await matchesUnconfirmedOperation(options.restartHistory, tool.id, input)) return decision(true);
      const asks = typeof tool.requiresApproval === "function" ? await tool.requiresApproval(input, { chatId: options?.chatId }) : true;
      if (!asks || !tool.reviewAction || !tool.approval || approvalFor(await conversationApprovalRule(options?.chatId), tool.approval) !== "review") return decision(asks || repeat === "denied");
      const action = tool.reviewAction(input);
      const chatId = options?.chatId ?? null;
      // A review is itself a model call. Never attach a newly selected folder
      // to an action produced in a previous workspace.
      if (delegation) await delegation.verifyWorkspace();
      options?.signal?.throwIfAborted();
      const reviewWorkspace = action.kind === "command" ? action.workspaceRoot ?? action.cwd
        : action.kind === "organize" && action.cwd ? action.cwd
        : workspace?.path ?? null;
      // The turn says it is checking the call while the review runs.
      const turn = options?.modelRef && currentTurn();
      const showReview = (state: "reviewing" | "running") => {
        if (turn && !turn.ended) void notifyObserver("tool.review.notify_failed", () => turn.notify({ state }));
      };
      showReview("reviewing");
      const review = options?.modelRef
        ? await reviewAction({
          action, workspace: reviewWorkspace, modelRef: options.modelRef,
          messages: options.reviewMessages?.() ?? approvalOptions?.messages ?? [],
          userText: options.subagent?.userText ?? options.reviewUserText,
          chatId, runId: options.runId ?? null, scheduled: options.scheduled,
          history: options.reviewHistory, signal: options.signal, beforeSubmit: verifyReviewScope,
        }).finally(() => showReview("running"))
        : { decision: "ask" as const, reason: "" };
      options?.signal?.throwIfAborted();
      // An unexecuted proposal still gets reviewed against the latest user
      // instructions. Only a fresh explicit decision can override a refusal.
      if (repeat === "denied" && review.decision === "allow") return decision(true);
      Object.assign(input as object, { autoReview: review });
      return decision(review.decision !== "allow", true);
    } } : {}),
    execute: async (input: unknown, callOptions?: { abortSignal?: AbortSignal; toolCallId?: string; messages?: ModelMessage[] }) => {
      if (options?.steering?.pending) return superseded;
      const preflight = preflightRefusals.get(input as object);
      if (!preflight && tool.requiresApproval && (EXTERNAL_FILE_TOOLS.has(tool.id) || tool.id === EXTERNAL_FILE_DISCOVERY)) {
        const id = callOptions?.toolCallId;
        const allowed = allowedFileCalls.get(input as object);
        allowedFileCalls.delete(input as object);
        if (!id || allowed !== id) {
          throw new ApiError({ code: "FORBIDDEN", message: t("server.approval.decisionRequired") });
        }
      }
      const userText = tool.id === EXTERNAL_FILE_DISCOVERY || tool.id === "generateImage" ? options?.reviewUserText?.slice(-1)
        : tool.id === "runSubagent" && options?.reviewUserText ? options.reviewUserText
        : ownWords(options?.reviewMessages?.() ?? callOptions?.messages ?? []);
      // Bind the accepted model input before waiting for resource reservations.
      const mode = tool.id === "runSubagent" && (input as { context?: string }).context;
      const parentContext = mode === "summary" || mode === "fork" ? options?.captureParentContext?.() : undefined;
      // The SDK's step history omits the extra instructions fitted into this
      // call. Only words already given to the model count as user input.
      const pageUpdates = tool.id === "readWebPage" && options?.steering && !options.subagent
        ? appliedInstructions(options.steering.snapshot().records) : [];
      let started: { key: string; model: ModelRef } | undefined;
      const unconfirmed = () => {
        if (started) startedActions.set(started.key, null);
      };
      try {
        const search = tool.id === "webSearch" && options?.activeModel ? bindSearchRoute(options.modelRef, options.activeModel) : undefined;
        const operation = dispatch.operation(tool, input, callOptions);
        const signal = callOptions?.abortSignal && options?.signal && callOptions.abortSignal !== options.signal
          ? AbortSignal.any([options.signal, callOptions.abortSignal]) : callOptions?.abortSignal ?? options?.signal;
        return await dispatch.schedule.run(operation, signal, async blocked => {
          if (options?.steering?.pending) return superseded;
          let refusal = preflight;
          if (!refusal && blocked) refusal = { output: unmet };
          if (!refusal && TERMINAL_FOLDER_TOOLS.has(tool.id) && (!workspace || workspace.id !== (input as { grantId?: unknown })?.grantId)) {
            refusal = { error: folderMismatch() };
          }
          signal?.throwIfAborted();
          const onStep = options?.subagent?.onStep;
          if (onStep) void notifyObserver("subagent.progress_failed", () => onStep(tool.id));
          const decision = decisions.get(input as object);
          const { output } = await executeRegisteredTool(tool, input, { ...options, trigger: "auto", signal, toolCallId: callOptions?.toolCallId, parentToolCallId: options?.subagent?.parentToolCallId, subagentId: options?.subagent?.id, resultBudgetUsed,
            modelRef: search?.target ?? options?.modelRef, search,
            userText: pageUpdates.length ? [...(userText ?? []), ...userWords(pageUpdates.map(content => ({ role: "user", content })))] : userText,
            discoveryCatalog: tool.id === FIND_TOOLS_ID ? loading?.catalog : undefined,
            reportCursors: tool.id === "checkSubagents" ? reportCursors : undefined,
            delegation, parentContext, parentCapabilities: tool.id === "runSubagent" ? parent : undefined,
            preflightRefusal: refusal, automaticApproval: decision === "claimed" ? undefined : decision,
            beforeAction: () => {
              const action = actionIdentity(tool, input);
              if (!action) return;
              if (action.repeat && decision !== "claimed") {
                throw new ApiError({ code: "FORBIDDEN", message: t("server.approval.decisionRequired") });
              }
              started = action;
              startedActions.set(action.key, decision === "claimed" ? null : action.model);
            },
            onStepRecordFailure: () => {
              unconfirmed();
              options?.onStepRecordFailure?.();
            },
            approvalReason: tool.requiresApproval ? approvalReasonFor(callOptions?.messages ?? [], callOptions?.toolCallId) : undefined });
          if (started && !confirmedAction(tool.id, output)) unconfirmed();
          if (callOptions?.toolCallId && skippedToolCall({ state: "output-available", output })) {
            const key = started?.key ?? actionKey(tool.id, input);
            if (key) skippedActions.set(callOptions.toolCallId, { key, model: started?.model ?? null });
          }
          return output;
        }, output => toolStepState(tool.id, output) === "done" && (tool.id !== "runTerminalCommand" || output?.status === "completed"));
      }
      catch (error) {
        unconfirmed();
        if (error instanceof ApiError || (error as Error | null)?.name === "AbortError") throw error;
        throw new ToolRunError(error);
      }
    },
  }]));
  const loading = definitionBudget ? await planBuiltins(tools, definitionBudget, extensions, descriptors) : extensions;
  const finder = tools[FIND_TOOLS_ID];
  if (loading && finder) finder.description = findToolsDescription(finder.description ?? "", loading);
  else delete tools[FIND_TOOLS_ID];
  return { ...dispatch.bind(rememberToolLoading(tools, loading)), verifyApproval, resumeActions, recordActionModels, requireRepeatApproval };
}

export async function createChatToolSet(options?: Parameters<typeof createModelTools>[0]): Promise<ToolSet> {
  return (await createModelTools(options)).sdk.tools;
}
