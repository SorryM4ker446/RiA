import { steeringRecords } from "@/lib/chat/steering";
import { thinkingRecordSchema, type ThinkingRecord } from "@/lib/chat/thinking";
import { readReasoningReplay, readTextPhase } from "@/lib/models/reasoning-replay";
import { displayStep, hasLocalToolResult, persistedSteps, type PersistedStep } from "./message-steps";
import { readDisplayPhase } from "./text-phase";
import { messageNoticeSchema, readMessageInvocation, readMessageNotice, type MessageInvocation, type MessageNotice } from "@/lib/chat/invocation-schema";
import { documentDiagnosticsSchema, type DocumentDiagnostics } from "@/lib/documents/diagnostics";
import { UIMessage } from "ai";
import { z } from "zod";
import { currentToolId } from "@/tools/legacy-names";
import { documentSourceSchema, type DocumentSource } from "@/lib/documents/types";
import { contextReportSchema, type ContextReport } from "@/lib/chat/context-report";
import { modelRefSchema, type ModelRef } from "@/lib/models/preferences-schema";
import { isTerminalOutputTool, stripLegacyTerminalFields } from "@/lib/terminal/model-output";
import { localizeApiError } from "@/lib/api-error-message";
import { t } from "@/lib/locale";
import { readWorkspaceReferences, type WorkspaceReference } from "@/lib/project-files/reference-schema";

export type PersistedFilePart = {
  url: string;
  mediaType: string;
  filename?: string;
  assetId?: string;
  relativePath?: string;
};

export type PersistedUserMessagePayload = {
  type: "user-message";
  text: string;
  files: PersistedFilePart[];
  workspaceReferences?: WorkspaceReference[];
  /** What the user chose in the composer for this message. */
  invocation?: MessageInvocation;
  resumeRunId?: string;
  /** RiA wrote it, as an automatic notice; see messageNoticeSchema. */
  notice?: MessageNotice;
};

export const resumeRunIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);

export type PersistedAssistantToolItem = {
  dynamic?: true;
  title?: string;
  toolName: string;
  toolCallId: string;
  state: string;
  /** Dispatch evidence while awaiting a decision. Null means a verified preflight skip, absent means unknown. */
  actionModel?: ModelRef | null;
  /** Number of whole passages retained when the result was shown as an excerpt. */
  shownReportMatches?: number;
  input?: unknown;
  output?: unknown;
  errorText?: string;
  approval?: { id: string; approved?: boolean; reason?: string };
};

/** An unrecognized call is failure evidence only. Its arguments, diagnostic
 * and any apparent approval must never be replayed as a registered tool. */
export function dynamicToolFailure({ toolName, toolCallId }: Pick<PersistedAssistantToolItem, "toolName" | "toolCallId">): PersistedAssistantToolItem {
  return { dynamic: true, toolName, toolCallId, state: "output-error" };
}

const completionSchema = z.object({
  delivery: z.enum(["reported", "unverified", "blocked", "incomplete", "waiting_approval", "stopped"]),
  reason: z.string().max(80).optional(),
  offeredTools: z.array(z.string().max(128)).max(1024).optional(),
  missingEvidence: z.literal(true).optional(),
  heldActions: z.literal(true).optional(),
});

// The first comparable tool on approval resume follows any new report or
// legacy update with no known position. Keep no report contents here.
const progressBoundarySchema = z.object({
  afterTools: z.int().nonnegative(), reportIds: z.array(z.string().min(1).max(128)).max(256),
});

export type PersistedAssistantToolMessagePayload = {
  completion?: z.infer<typeof completionSchema>;
  progressBoundary?: z.infer<typeof progressBoundarySchema>;
  type: "assistant-tool-message";
  text: string;
  tools: PersistedAssistantToolItem[];
  /** Pending approvals keep the originating turn's spending policy. Older records may omit it. */
  scheduled?: boolean;
  /**
   * The model's chain of thought for this answer.
   *
   * Some providers require it to travel back with the next request that uses
   * tools, and the only copy that exists is here — the model will not produce
   * it again on demand. It is protocol state rather than content, so it is
   * kept with the message and not shown in the conversation, but it is stored
   * locally and included in workspace backups like everything else in a
   * message. Its size follows the model's tool loop, independently of the
   * user text-input limit.
   */
  reasoning?: string;
  /** What kind of reasoning the turn had, how long it took and where tools broke it up. */
  thinking?: ThinkingRecord;
  /**
   * The turn step by step, as the model produced it. A later request repeats it in
   * this order, so a provider's prompt cache keeps matching it.
   */
  steps?: PersistedStep[];
  /** Optional tools this turn could not use, recorded for the note below. */
  unavailableTools?: string[];
  steering?: import("@/lib/chat/steering").SteeringRecord[];
  /** The tool the user chose for this turn, when the model answered without calling it. */
  skippedTool?: string;
  documentSources?: DocumentSource[];
  documentDiagnostics?: DocumentDiagnostics;
  runId?: string;
  runIds?: string[];
  usageId?: string;
  /** Display label. Older replies and unfinished turns can name only the requested model. */
  modelLabel?: string;
  /** The model that completed this answer, independent of earlier attempts. */
  answeredBy?: ModelRef;
  contextBudget?: ContextReport;
};

export const USER_MESSAGE_PREFIX = "__USER_MESSAGE__:";
export const ASSISTANT_TOOL_MESSAGE_PREFIX = "__ASSISTANT_TOOL_MESSAGE__:";

export function chatModelLabel(ref: ModelRef) {
  return `${ref.providerId}/${ref.modelId}`;
}

export function answerModelMetadata(answeredBy: ModelRef) {
  return { modelLabel: chatModelLabel(answeredBy), answeredBy };
}

/** The model's chain of thought for a message, if it produced one. */
export function getReasoningFromUIMessage(message: UIMessage): string {
  const parts = Array.isArray(message.parts) ? message.parts : [];
  return parts
    .filter((part): part is { type: "reasoning"; text: string } => part.type === "reasoning" && typeof (part as { text?: unknown }).text === "string")
    .map(part => part.text)
    .join("")
    .trim();
}

/** Exact-reply checks and step offsets must retain whitespace between
 * and around all model text parts, including earlier progress. */
export function rawMessageText(message: UIMessage): string {
  const parts = Array.isArray(message.parts) ? message.parts : [];
  return parts.filter(part => part.type === "text").map(part => part.text).join("");
}

export function getTextFromUIMessage(message: UIMessage): string {
  const text = rawMessageText(message).trim();

  if (text.length > 0) {
    return text;
  }

  const legacyContent = (message as { content?: unknown }).content;
  if (typeof legacyContent === "string") {
    return legacyContent.trim();
  }

  return "";
}

export function getLatestUserMessage(messages: UIMessage[]): {
  id?: string;
  text: string;
  files: PersistedFilePart[];
  invocation: MessageInvocation | null;
  resumeRunId?: string;
  notice: MessageNotice | null;
  workspaceReferences?: WorkspaceReference[];
} | null {
  const userMessages = messages.filter((message) => message.role === "user");
  const latest = userMessages[userMessages.length - 1];
  if (!latest) return null;

  const text = getTextFromUIMessage(latest);
  const files = (latest.parts ?? [])
    .filter((part): part is Extract<(typeof latest.parts)[number], { type: "file" }> => part.type === "file")
    .map((part) => ({
      url: part.url,
      mediaType: part.mediaType,
      ...(part.filename ? { filename: part.filename } : {}),
    }));

  if (!text && files.length === 0) return null;
  const resumeRunId = resumeRunIdSchema.safeParse((latest.metadata as { resumeRunId?: unknown } | undefined)?.resumeRunId).data;
  const workspaceReferences = readWorkspaceReferences(latest.metadata, text);
  return { id: latest.id, text, files, invocation: readMessageInvocation(latest.metadata, files.length), notice: readMessageNotice(latest.metadata),
    ...(resumeRunId ? { resumeRunId } : {}), ...(workspaceReferences?.length ? { workspaceReferences } : {}) };
}

export function encodePersistedUserMessage(payload: PersistedUserMessagePayload): string {
  return `${USER_MESSAGE_PREFIX}${JSON.stringify(payload)}`;
}

export function decodePersistedUserMessage(content: string, options?: { authorOnly?: boolean }): PersistedUserMessagePayload | null {
  if (!content.startsWith(USER_MESSAGE_PREFIX)) return null;
  const raw = content.slice(USER_MESSAGE_PREFIX.length);

  try {
    const parsed = JSON.parse(raw) as PersistedUserMessagePayload;
    if (!parsed || parsed.type !== "user-message") return null;
    // Unknown notice formats must never turn an automatic report into a user statement.
    if (options?.authorOnly && parsed.notice !== undefined) return null;
    if (typeof parsed.text !== "string" || !Array.isArray(parsed.files)) return null;

    const validFiles = parsed.files.filter(
      (file) =>
        file &&
        typeof file.url === "string" &&
        file.url.length > 0 &&
        typeof file.mediaType === "string" &&
        file.mediaType.length > 0,
    );

    const invocation = readMessageInvocation(parsed, validFiles.length);
    const notice = messageNoticeSchema.safeParse(parsed.notice);
    const resumeRunId = resumeRunIdSchema.safeParse(parsed.resumeRunId).data;
    const workspaceReferences = readWorkspaceReferences(parsed, parsed.text);
    return {
      type: "user-message",
      text: parsed.text,
      ...(invocation ? { invocation } : {}),
      ...(notice.success ? { notice: notice.data } : {}),
      ...(resumeRunId ? { resumeRunId } : {}),
      ...(workspaceReferences?.length ? { workspaceReferences } : {}),
      files: validFiles.map((file) => ({
        url: file.url,
        mediaType: file.mediaType,
        ...(typeof file.filename === "string" ? { filename: file.filename } : {}),
        ...(typeof file.assetId === "string" ? { assetId: file.assetId } : {}),
        ...(typeof file.relativePath === "string" ? { relativePath: file.relativePath } : {}),
      })),
    };
  } catch {
    return null;
  }
}

/** The SDK allocates a tool part when its preview starts. A split name or
 * interleaved stream can make a later preview appear first. Once validated,
 * place calls in dispatch order without moving text, unfinished previews or
 * any part from another step. */
export function partsInCallOrder(parts: UIMessage["parts"], ids: unknown) {
  if (!Array.isArray(ids) || ids.length < 2 || !ids.every(id => typeof id === "string")) return parts;
  const rank = new Map(ids.map((id, index) => [id, index]));
  const slots: { index: number; rank: number }[] = [];
  let result: UIMessage["parts"] | undefined;
  function finishStep() {
    if (slots.some((slot, i) => i > 0 && slot.rank < slots[i - 1].rank)) {
      result ??= parts.slice();
      const ordered = [...slots].sort((a, b) => a.rank - b.rank);
      for (const [i, slot] of slots.entries()) result[slot.index] = parts[ordered[i].index];
    }
    slots.length = 0;
  }
  for (const [index, part] of parts.entries()) {
    if (part.type === "step-start") finishStep();
    if (!("toolCallId" in part)) continue;
    const order = rank.get(part.toolCallId);
    if (order !== undefined) slots.push({ index, rank: order });
  }
  finishStep();
  return result ?? parts;
}

/** A plain answer needs no replay record. A single step can still contain
 * separate commentary, reasoning and final-answer items. */
export function stepsOfMessage(parts: UIMessage["parts"], incomplete = false): PersistedStep[] | undefined {
  const steps: PersistedStep[] = [{ calls: [] }];
  let result = false;
  for (const part of parts) {
    const step = steps.at(-1)!;
    if (part.type === "step-start") {
      if (step.calls.length && !result) step.continuesText = true;
      if (step.calls.length || step.text || step.reasoningParts?.length) steps.push({ calls: [] });
      result = false;
    }
    else if (part.type === "reasoning") {
      (step.order ??= []).push("reasoning");
      step.reasoning = `${step.reasoning ?? ""}${part.text}`;
      const replay = readReasoningReplay(part.providerMetadata);
      (step.reasoningParts ??= []).push({ text: part.text, ...(replay ? { replay } : {}) });
    }
    else if (part.type === "text") {
      const start = step.text?.length ?? 0;
      step.text = `${step.text ?? ""}${part.text}`;
      if (part.text) {
        (step.order ??= []).push(step.text.length);
        const native = readTextPhase(part.providerMetadata);
        const phase = native?.phase ?? readDisplayPhase(part.providerMetadata);
        if (native) (step.textPhases ??= []).push({ ...native, start, end: step.text.length });
        if (phase) (step.phases ??= []).push({ phase, start, end: step.text.length });
      }
    }
    else if ("toolCallId" in part && typeof part.toolCallId === "string") {
      (step.order ??= []).push("call");
      step.calls.push(part.toolCallId);
      result ||= hasLocalToolResult(part);
      const replay = "callProviderMetadata" in part ? readReasoningReplay(part.callProviderMetadata, "tool-call") : undefined;
      if (replay) (step.toolReasoning ??= []).push({ id: part.toolCallId, replay });
    }
  }
  if (incomplete) {
    // Preserve partial output for display, but never continue a native
    // provider item whose completion was not observed.
    const last = steps.at(-1)!;
    delete last.textPhases;
    delete last.toolReasoning;
    for (const part of last.reasoningParts ?? []) delete part.replay;
  }
  for (const step of steps) {
    // A complete native record supplies its own public ranges. Keep a
    // separate projection only when some labels have no replay authority.
    if (step.textPhases && step.textPhases.length === step.phases?.length) delete step.phases;
    const interleaved = step.order?.some((item, i, order) => {
      const previous = order[i - 1];
      return previous === "call" && item !== "call" || typeof previous === "number" && item === "reasoning";
    });
    if (!interleaved) delete step.order;
    if (!interleaved && !step.reasoningParts?.some(part => part.replay)) delete step.reasoningParts;
  }
  // A user update can start a second text-only step. Preserve it for
  // replay without inserting a separator into either provider message.
  return steps.length > 1 || steps.some(step => step.calls.length || step.phases || step.textPhases || step.reasoningParts?.some(part => part.replay)) ? steps : undefined;
}

/** The SDK appends to the approved reply. Restore display-only boundaries
 * on its stored prefix, leaving native parts and the model prompt intact. */
export function restoreApprovalPhases(message: UIMessage, steps: PersistedStep[]) {
  let index = -1, offset = 0, next = 0;
  let phases: PersistedStep["phases"];
  const parts = message.parts.flatMap((part): UIMessage["parts"] => {
    if (part.type === "step-start") {
      const step = steps[++index];
      phases = step?.phases && displayStep.parse(step).phases;
      offset = next = 0;
    }
    if (part.type !== "text" || !phases?.length) return [part];
    const start = offset;
    offset += part.text.length;
    if (readTextPhase(part.providerMetadata) || steps[index].text?.slice(start, offset) !== part.text) return [part];
    const result: UIMessage["parts"] = [];
    let from = 0;
    while (next < phases.length && phases[next].start < offset) {
      const { start: left, end, phase } = phases[next++];
      if (left < start || end > offset) continue;
      if (left > start + from) result.push({ ...part, text: part.text.slice(from, left - start) });
      result.push({ ...part, text: part.text.slice(left - start, end - start), providerMetadata: { riaDisplay: { phase } } });
      from = end - start;
    }
    if (!from) return [part];
    if (from < part.text.length) result.push({ ...part, text: part.text.slice(from) });
    return result;
  });
  return { ...message, parts };
}

export function interruptedApprovalError() {
  return JSON.stringify({ error: { code: "CONFLICT", message: t("server.approval.interrupted") } });
}

/** A proposal in an interrupted batch never became an actionable decision.
 * Apply this on read too, so old messages cannot revive a cancelled request. */
function closeInterruptedApprovals(payload: PersistedAssistantToolMessagePayload) {
  const delivery = payload.completion?.delivery;
  if (delivery !== "incomplete" && delivery !== "stopped") return payload;
  if (!payload.tools.some(tool => tool.state === "approval-requested")) return payload;
  const tools = payload.tools.map(tool => {
    if (tool.state !== "approval-requested") return tool;
    const { approval: _approval, ...saved } = tool;
    return { ...saved, state: "output-error", errorText: interruptedApprovalError() };
  });
  return { ...payload, scheduled: undefined, tools };
}

export function encodePersistedAssistantToolMessage(
  payload: PersistedAssistantToolMessagePayload,
): string {
  return `${ASSISTANT_TOOL_MESSAGE_PREFIX}${JSON.stringify(closeInterruptedApprovals(payload))}`;
}

export function decodePersistedAssistantToolMessage(
  content: string,
): PersistedAssistantToolMessagePayload | null {
  if (!content.startsWith(ASSISTANT_TOOL_MESSAGE_PREFIX)) return null;
  const raw = content.slice(ASSISTANT_TOOL_MESSAGE_PREFIX.length);

  try {
    const parsed = JSON.parse(raw) as PersistedAssistantToolMessagePayload;
    if (!parsed || parsed.type !== "assistant-tool-message") return null;
    if (typeof parsed.text !== "string" || !Array.isArray(parsed.tools)) return null;
    // A stored reasoning that is not a string is dropped rather than carried on
    // as something the request schema would later reject.
    const reasoning = typeof (parsed as { reasoning?: unknown }).reasoning === "string"
      ? (parsed as { reasoning: string }).reasoning
      : undefined;
    const unavailableTools = Array.isArray((parsed as { unavailableTools?: unknown }).unavailableTools)
      ? ((parsed as { unavailableTools: unknown[] }).unavailableTools).filter((value): value is string => typeof value === "string").slice(0, 8)
      : undefined;

    const tools = parsed.tools
      .filter(
        (tool) =>
          tool &&
          typeof tool.toolName === "string" &&
          tool.toolName.length > 0 &&
          typeof tool.toolCallId === "string" &&
          tool.toolCallId.length > 0 &&
          (tool.dynamic === undefined || (tool.dynamic === true && tool.state === "output-error")) &&
          typeof tool.state === "string" &&
          tool.state.length > 0,
      )
      .map((tool) => {
        if (tool.dynamic) return dynamicToolFailure(tool);
        const toolName = currentToolId(tool.toolName);
        const output = isTerminalOutputTool(toolName) ? stripLegacyTerminalFields(tool.output) : tool.output;
        const actionModel = tool.actionModel == null ? tool.actionModel : modelRefSchema.safeParse(tool.actionModel).data;
        return {
          ...(typeof tool.title === "string" ? { title: tool.title.slice(0, 500) } : {}),
          toolName,
          toolCallId: tool.toolCallId,
          state: tool.state,
          ...(actionModel !== undefined && { actionModel }),
          ...(toolName === "checkSubagents" && Number.isSafeInteger(tool.shownReportMatches) && tool.shownReportMatches! >= 0
            ? { shownReportMatches: tool.shownReportMatches } : {}),
          ...(tool.input !== undefined ? { input: tool.input } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(typeof tool.errorText === "string" ? { errorText: tool.errorText } : {}),
          ...(tool.approval && typeof tool.approval.id === "string" ? {
            approval: {
              id: tool.approval.id,
              ...(typeof tool.approval.approved === "boolean" ? { approved: tool.approval.approved } : {}),
              ...(typeof tool.approval.reason === "string" ? { reason: tool.approval.reason } : {}),
            },
          } : {}),
        };
      });

    const steering = steeringRecords.safeParse(parsed.steering);
    const completion = completionSchema.safeParse(parsed.completion);
    const progressBoundary = parsed.progressBoundary && progressBoundarySchema.safeParse(parsed.progressBoundary);
    const answeredBy = modelRefSchema.safeParse(parsed.answeredBy);
    // A damaged layout cannot replace the authoritative transcript, even
    // when replaying a tool or continuing an approval. Keep the tools intact.
    const layout = persistedSteps.safeParse(parsed.steps).data;
    const ids = layout?.flatMap(step => step.calls) ?? [];
    const steps = layout && new Set(ids).size === ids.length &&
      layout.map(step => step.text ?? "").join("").trim() === parsed.text.trim() ? layout : undefined;
    const report = contextReportSchema.safeParse(parsed.contextBudget);
    if (report.success && answeredBy.success) report.data.modelLabel ??= chatModelLabel(answeredBy.data);
    return closeInterruptedApprovals({
      type: "assistant-tool-message",
      text: parsed.text,
      ...(steering.success ? { steering: steering.data } : {}),
      ...(completion.success ? { completion: completion.data } : {}),
      ...(progressBoundary?.success ? { progressBoundary: progressBoundary.data } : {}),
      ...(typeof parsed.scheduled === "boolean" ? { scheduled: parsed.scheduled } : {}),
      ...(typeof parsed.usageId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(parsed.usageId) ? { usageId: parsed.usageId } : {}),
      ...(typeof parsed.runId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(parsed.runId) ? { runId: parsed.runId } : {}),
      ...(Array.isArray(parsed.runIds) ? { runIds: [...new Set(parsed.runIds.filter((id): id is string => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id)))].slice(-100) } : {}),
      // Earlier fallbacks saved the requested label beside the actual answerer.
      // A legacy gateway label can include a 44-character id, '/' and a 200-character model id.
      ...(answeredBy.success ? answerModelMetadata(answeredBy.data)
        : typeof parsed.modelLabel === "string" ? { modelLabel: parsed.modelLabel.slice(0, 245) } : {}),
      ...(report.success ? { contextBudget: report.data } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(thinkingRecordSchema.safeParse(parsed.thinking).success ? { thinking: thinkingRecordSchema.parse(parsed.thinking) } : {}),
      ...(steps ? { steps } : {}),
      ...(unavailableTools?.length ? { unavailableTools } : {}),
      ...(typeof parsed.skippedTool === "string" ? { skippedTool: parsed.skippedTool.slice(0, 100) } : {}),
      tools,
      ...(documentDiagnosticsSchema.safeParse(parsed.documentDiagnostics).success ? { documentDiagnostics: documentDiagnosticsSchema.parse(parsed.documentDiagnostics) } : {}),
      ...(Array.isArray(parsed.documentSources) ? { documentSources: parsed.documentSources.slice(0, 8).flatMap(source => {
        const result = documentSourceSchema.safeParse(source);
        return result.success ? [result.data] : [];
      }) } : {}),
    });
  } catch {
    return null;
  }
}

/** The most characters of the first message a placeholder title keeps: as long as a model-written title. */
export const PLACEHOLDER_TITLE_CHARACTERS = 36;

/** A conversation's title made from its first message, until a short title is written for it. */
export const placeholderTitle = (input: string) => truncateTitle(input, PLACEHOLDER_TITLE_CHARACTERS);

export function truncateTitle(input: string, maxLength = 60): string {
  const normalized = input.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength)}...`;
}

/** A stored or streamed tool error as a sentence; errors are stored as the API's JSON shape. */
export function readToolError(errorText: string) {
  try {
    const error = (JSON.parse(errorText) as { error?: { message?: unknown; messageEn?: unknown } } | null)?.error;
    return typeof error?.message === "string" && error.message ? localizeApiError({ message: error.message, messageEn: error.messageEn }) : errorText;
  } catch {
    return errorText;
  }
}
