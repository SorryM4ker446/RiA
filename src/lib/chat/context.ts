import type { UIMessage } from "ai";
import { historicalToolText, historyTextExcerpt, previousToolPart } from "./tool-history";
import { readMessageNotice } from "./invocation-schema";
import { restoreSummaryParts } from "./thinking";
import { estimateTextTokens } from "@/lib/models/context-budget";
import { displaySteps, splitsSurrogatePair, type PersistedStep } from "@/lib/ai/message-steps";
import { currentToolId } from "@/tools/legacy-names";
import { isTerminalOutputTool, terminalResultForModel } from "@/lib/terminal/model-output";
import { projectInstructionReadReference, readEvidence, readEvidenceReference } from "./tool-read-evidence";
import type { ProjectInstructionFile } from "@/lib/local-files/project-instructions";
import { generatedImageReceipt } from "@/tools/definitions/generate-image";
import { canReplayReasoning, readReasoningReplay, readTextPhase, reasoningReplayMetadata, textPhaseMetadata, withoutReasoningReplay } from "@/lib/models/reasoning-replay";
import type { ModelRef } from "@/lib/models/preferences-schema";

type ContextOptions = {
  maxMessages?: number;
  maxCharacters?: number;
  /** Window size in estimated tokens; takes precedence over maxCharacters. */
  maxTokens?: number;
  excerptCharacters?: number;
  /** Per-message share of the excerpts for turns outside the window. */
  excerptMessageCharacters?: number;
  /**
   * Ids of the last message an existing summary covers. While the turns after
   * it still fit, the window starts right after it, so the summary is reused
   * and the prompt prefix stays the same from one request to the next.
   */
  anchorMessageIds?: string[];
  /**
   * When the window overflows, older turns are dropped until it uses this share
   * of its size, so the new start then holds for many turns instead of moving
   * on every request. Without it, only as much as needed is dropped.
   */
  refillRatio?: number;
  /** What each user message was sent with, kept so a later request repeats it exactly. */
  requestContexts?: ReadonlyMap<string, string[]>;
  projectInstructions?: ProjectInstructionFile;
  /**
   * Keep finished tool calls and their results as they were, rather than as text
   * excerpts, so a later turn can use what an earlier one read. Space is made only
   * when the request nears the limit.
   */
  toolRecords?: {
    reasoningModel?: ModelRef;
    /** Calls the summary already stands in for: they are not sent, so they take no room. */
    covered?: readonly string[];
    /**
     * A request stays in touch with the turn before it: a turn whose tool results do not
     * fit keeps its calls, its reply and short forms of its results, which the per-step
     * check makes, rather than dropping out whole.
     */
    keepPreviousToolTurn?: boolean;
  };
};

function isToolPart(part: UIMessage["parts"][number]) {
  return part.type.startsWith("tool-") || part.type === "dynamic-tool";
}

/** Only the final assistant message can continue the current tool approval. */
export function isToolApprovalContinuation(messages: UIMessage[]): boolean {
  const last = messages.at(-1);
  return last?.role === "assistant" && last.parts.some(
    (part) => isToolPart(part) && "state" in part && part.state === "approval-responded" &&
      "approval" in part && typeof part.approval?.approved === "boolean",
  );
}

export function historicalText(message: UIMessage, maxCharacters?: number, recordCharacters?: number): string {
  if (maxCharacters !== undefined) {
    const tools = message.parts.filter(isToolPart);
    const prose = message.parts.map(part => part.type === "text" ? part.text : part.type === "file" ? `[attachment: ${part.filename || part.mediaType}]` : "").filter(Boolean).join("\n");
    if (!tools.length) return historyTextExcerpt(prose, maxCharacters);
    const selected = tools.slice(-Math.min(3, Math.max(1, Math.floor(maxCharacters / 400)))).reverse();
    const omitted = tools.length - selected.length;
    const notice = omitted ? `[Historical excerpt: ${omitted} earlier tool calls omitted]\n` : "";
    const answer = prose ? `\nAssistant text (excerpt):\n${historyTextExcerpt(prose, Math.floor(maxCharacters / 5))}` : "";
    const budget = Math.max(0, Math.floor((maxCharacters - notice.length - answer.length - selected.length) / selected.length));
    return historyTextExcerpt(notice + selected.map(part => historicalToolText(previousToolPart(part), budget)).join("\n") + answer, maxCharacters);
  }
  return message.parts.map((part) => {
    if (part.type === "text") return part.text;
    if (part.type === "file") return `[attachment: ${part.filename || part.mediaType}]`;
    if (isToolPart(part) && "state" in part) {
      return historicalToolText(previousToolPart(part), recordCharacters);
    }
    return "";
  }).filter(Boolean).join("\n");
}

function referencedProjectReads(message: UIMessage, source?: ProjectInstructionFile): UIMessage {
  if (!source || message.role !== "assistant") return message;
  return { ...message, parts: message.parts.map(part => {
    if (part.type !== "tool-readProjectFile" || !("state" in part) || part.state !== "output-available") return part;
    const reference = projectInstructionReadReference("readProjectFile", part.output, source);
    return reference ? { ...part, output: reference } : part;
  }) };
}

const HISTORY_INPUT_CHARACTERS = 8000;
const finished = (part: UIMessage["parts"][number]) => "state" in part && (part.state === "output-available" || part.state === "output-error");
const phasedText = (part: UIMessage["parts"][number]) => part.type === "text" && Boolean(readTextPhase(part.providerMetadata));

/**
 * An assistant turn as later requests carry it: its finished calls and results,
 * then its text. A call that never finished has no result to pair it with, so it
 * stays only as a note. The turn always ends in text: a request ending on results
 * reads to a provider as a tool loop still running, not as a new question.
 */
function historyTurn(message: UIMessage): UIMessage {
  const tools = message.parts.filter(isToolPart);
  const replay = (part: UIMessage["parts"][number]) => part.type === "reasoning" && Boolean(readReasoningReplay(part.providerMetadata));
  if (!tools.some(finished) && (tools.length || !message.parts.some(part => replay(part) || phasedText(part)))) {
    return { id: message.id, role: "assistant", parts: [{ type: "text", text: historicalText(message) || "(empty response)" }] };
  }
  // An approval already settled; the result it led to is what remains of it. A
  // very long input, such as a whole script, must not push the turn out of the
  // window for the sake of text the model rarely needs again.
  const record = (part: UIMessage["parts"][number]) => {
    const { approval: _settled, ...rest } = previousToolPart(part) as typeof part & { approval?: unknown; input?: unknown };
    const input = JSON.stringify(rest.input) ?? "";
    return (input.length > HISTORY_INPUT_CHARACTERS ? { ...rest, input: { excerpt: historyTextExcerpt(input, HISTORY_INPUT_CHARACTERS) } } : rest) as UIMessage["parts"][number];
  };
  const notes = tools.filter(part => !finished(part)).map(part => historicalToolText(part));
  const inSteps = withSteps(message).parts;
  // Step by step, as it was sent while the turn ran, so a provider's prompt cache keeps
  // matching it. A turn saved before steps were recorded has its calls first, then its text.
  if (inSteps.some(part => part.type === "step-start")) {
    const parts = inSteps.flatMap((part): UIMessage["parts"] => part.type === "step-start" ? [part]
      // Exactly as it was, whitespace included: a cache match is exact.
      : part.type === "reasoning" ? (replay(part) ? [part] : [])
      : part.type === "text" ? (part.text ? [part] : [])
      : isToolPart(part) && finished(part) ? [record(part)] : []);
    if (notes.length) parts.push({ type: "text", text: notes.join("\n") });
    // A request ending on results reads to a provider as a tool loop still running.
    while (parts.at(-1)?.type === "step-start") parts.pop();
    // Encrypted reasoning may arrive after the answer. Only a later tool
    // result requires a new closing reply.
    let answered = false;
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i];
      if (isToolPart(part)) break;
      if (part.type === "text" && part.text.trim()) { answered = true; break; }
    }
    if (!answered) parts.push({ type: "step-start" }, { type: "text", text: "(no reply text)" });
    return { id: message.id, role: "assistant", parts };
  }
  const text = [...message.parts.flatMap(part => part.type === "text" && part.text.trim() ? [part.text] : []), ...notes].join("\n");
  return { id: message.id, role: "assistant", parts: [
    ...message.parts.filter(replay),
    ...tools.filter(finished).map(record),
    { type: "step-start" },
    { type: "text", text: text || "(no reply text)" },
  ] };
}

/** A page still open from before a tool was renamed sends the old name back. */
function withCurrentToolNames(message: UIMessage): UIMessage {
  if (!message.parts.some(part => part.type.startsWith("tool-") && currentToolId(part.type.slice(5)) !== part.type.slice(5))) return message;
  return { ...message, parts: message.parts.map(part => part.type.startsWith("tool-") ? { ...part, type: `tool-${currentToolId(part.type.slice(5))}` } as UIMessage["parts"][number] : part) };
}

function stepTextParts({ text, textPhases }: PersistedStep): UIMessage["parts"] {
  if (!text) return [];
  const parts: UIMessage["parts"] = [];
  let position = 0;
  for (const span of textPhases ?? []) {
    // If the original boundaries are unavailable, replay the text unmarked.
    if (span.start < position || span.end <= span.start || span.end > text.length ||
      splitsSurrogatePair(text, span.start) || splitsSurrogatePair(text, span.end)) return [{ type: "text", text }];
    if (position < span.start) parts.push({ type: "text", text: text.slice(position, span.start) });
    parts.push({ type: "text", text: text.slice(span.start, span.end), providerMetadata: textPhaseMetadata(span) });
    position = span.end;
  }
  if (position < text.length) parts.push({ type: "text", text: text.slice(position) });
  return parts;
}

/** Restore only a complete ordering. A malformed index cannot duplicate a
 * tool, change its identity or move an authenticated phase to different text. */
function orderedStepParts(step: PersistedStep, reasoning: UIMessage["parts"], calls: (UIMessage["parts"][number] | undefined)[]) {
  if (!step.order) return;
  const text = step.text ?? "";
  const parts: UIMessage["parts"] = [];
  let start = 0, phase = 0, thought = 0, call = 0;
  for (const item of step.order) {
    if (item === "reasoning") {
      if (thought >= reasoning.length) return;
      parts.push(reasoning[thought++]);
    } else if (item === "call") {
      const part = calls[call++];
      if (part) parts.push(part);
    } else {
      if (item <= start || item > text.length || splitsSurrogatePair(text, item)) return;
      const span = step.textPhases?.[phase];
      const value = text.slice(start, item);
      if (span && span.start < item) {
        if (span.start !== start || span.end !== item) return;
        parts.push({ type: "text", text: value, providerMetadata: textPhaseMetadata(span) });
        phase++;
      } else parts.push({ type: "text", text: value });
      start = item;
    }
  }
  if (start === text.length && call === calls.length && thought === reasoning.length && phase === (step.textPhases?.length ?? 0)) return parts;
}

/** A message read back from storage, laid out in the steps it was recorded with. */
export function withSteps(message: UIMessage, savedSteps?: PersistedStep[]): UIMessage {
  const display = (message.metadata as { steps?: unknown } | undefined)?.steps;
  if (!savedSteps && (!display || message.parts.some(part => part.type === "step-start"))) return message;
  const steps: PersistedStep[] | undefined = savedSteps ?? displaySteps.safeParse(display).data;
  if (!steps?.length) return message;
  // If the step boundaries themselves split a character, keep the
  // original, unsegmented reply and its calls together.
  let tail = "";
  for (const { text } of steps) {
    if (!text) continue;
    if (tail && splitsSurrogatePair(tail + text[0], 1)) return message;
    tail = text.slice(-1);
  }
  const calls = new Map(message.parts.flatMap(part => "toolCallId" in part && typeof part.toolCallId === "string" ? [[part.toolCallId, part] as const] : []));
  const parts = steps.flatMap((step, index): UIMessage["parts"] => {
    const reasoning = savedSteps && step.reasoningParts ? step.reasoningParts.map(part => ({ type: "reasoning" as const, text: part.text,
      ...(part.replay ? { providerMetadata: reasoningReplayMetadata(part.replay) } : {}) }))
      : step.reasoning ? [{ type: "reasoning" as const, text: step.reasoning }] : [];
    const tools = step.calls.map(id => {
      const call = calls.get(id);
      if (!call) return;
      const replay = savedSteps && step.toolReasoning?.find(part => part.id === id)?.replay;
      return replay ? { ...call, callProviderMetadata: reasoningReplayMetadata(replay) } : call;
    });
    const content = orderedStepParts(step, reasoning, tools)
      ?? [...reasoning, ...stepTextParts(step), ...tools.filter(part => part !== undefined)];
    return index || savedSteps ? [{ type: "step-start" }, ...content] : content;
  });
  // A call the record does not name, such as one resumed after it was written, still counts.
  const named = new Set(steps.flatMap(step => step.calls));
  parts.push(...[...calls].filter(([id]) => !named.has(id)).map(([, part]) => part));
  const resumed = savedSteps && isToolApprovalContinuation([message]);
  return { ...message, parts: resumed ? restoreSummaryParts(parts, message.metadata) : parts };
}

/** A message as it counts toward the window. */
const recordText = (message: UIMessage, covered: ReadonlySet<string>, ref?: ModelRef) => message.parts.map(part => part.type === "text" ? part.text : part.type === "step-start" ? "" : part.type === "file" ? `[attachment: ${part.filename || part.mediaType}]`
  : "toolCallId" in part && covered.has(part.toolCallId) ? "" : part.type === "reasoning" && !canReplayReasoning(readReasoningReplay(part.providerMetadata), ref) ? "" : JSON.stringify(part)).join("\n");

/** Each suffix needs its own first complete copy. Count backwards so dropping that copy never leaves a dangling reference. */
function toolHistorySizes(messages: UIMessage[], covered: ReadonlySet<string>, measure: (text: string) => number, sentWith: (message: UIMessage, index: number) => string[], ref?: ModelRef, projectInstructions?: ProjectInstructionFile) {
  const sizes = new Array<number>(messages.length + 1).fill(0);
  const repeats = new Map<string, { copies: number; size: number }>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    let size = sizes[index + 1] + sentWith(message, index).reduce((sum, text) => sum + measure(text), 0);
    for (let i = message.parts.length - 1; i >= 0; i--) {
      const part = message.parts[i];
      if (!("toolCallId" in part) || covered.has(part.toolCallId) || part.state !== "output-available") {
        size += measure(recordText({ ...message, parts: [part] }, covered, ref));
        continue;
      }
      const name = part.type === "dynamic-tool" ? part.toolName : part.type.slice(5);
      const { output, callProviderMetadata, ...call } = part;
      const shown = isTerminalOutputTool(name) ? terminalResultForModel(output)
        : name === "generateImage" ? generatedImageReceipt(output) ?? output : output;
      size += measure(JSON.stringify({ ...call, callProviderMetadata: withoutReasoningReplay(callProviderMetadata, canReplayReasoning(readReasoningReplay(callProviderMetadata, "tool-call"), ref)) }));
      const projectReference = projectInstructionReadReference(name, shown, projectInstructions);
      if (projectReference) { size += measure(JSON.stringify(projectReference)); continue; }
      const full = measure(JSON.stringify(shown) ?? "");
      const evidence = readEvidence(name, shown, part.input);
      if (!evidence) { size += full; continue; }
      const later = repeats.get(evidence.key);
      const copies = later?.copies ?? 0;
      const nextSize = full + copies * measure(JSON.stringify(readEvidenceReference(evidence, part.toolCallId)));
      size += nextSize - (later?.size ?? 0);
      repeats.set(evidence.key, { copies: copies + 1, size: nextSize });
    }
    sizes[index] = size;
  }
  return sizes;
}
/** About what a shortened tool result takes, with its call. */
const SHORTENED_RESULT_TOKENS = 150;

/** Keep recent turns verbatim; older data is explicitly labelled as incomplete excerpts. */
export function buildChatContext(messages: UIMessage[], options: ContextOptions = {}) {
  const maxMessages = options.maxMessages ?? 24;
  const windowSize = options.maxTokens ?? options.maxCharacters ?? 48_000;
  const measure = options.maxTokens !== undefined ? estimateTextTokens : (text: string) => text.length;
  const excerptCharacters = options.excerptCharacters ?? 4_000;
  const conversation = messages.filter((message) => message.role === "user" || message.role === "assistant").map(withCurrentToolNames);
  const approvalResume = isToolApprovalContinuation(conversation);
  let latestUserIndex = -1;
  conversation.forEach((message, index) => { if (message.role === "user") latestUserIndex = index; });
  const normalized = conversation.map((message, index): UIMessage => {
    // Preserve the active approval call and its response together for AI SDK conversion.
    if (approvalResume && index === conversation.length - 1) return withSteps(message);
    if (message.role === "user") return message;
    if (options.toolRecords) return historyTurn(message);
    if (message.parts.some(phasedText) && !message.parts.some(isToolPart)) {
      return { id: message.id, role: "assistant", parts: message.parts.filter(part => part.type === "text") };
    }
    return { id: message.id, role: "assistant", parts: [{ type: "text", text: historicalText(referencedProjectReads(message, options.projectInstructions)) || "(empty response)" }] };
  });

  let start = Math.max(0, normalized.length - Math.max(2, maxMessages));
  if (latestUserIndex >= 0) start = Math.min(start, latestUserIndex);
  const covered = new Set(options.toolRecords?.covered);
  // What an earlier message was sent with goes with it again. The latest request gets
  // its own, except an approval resuming, which continues the same request.
  const sentWith = (message: UIMessage, index: number) => message.role === "user" && (index !== latestUserIndex || approvalResume) ? options.requestContexts?.get(message.id) ?? [] : [];
  const sizes = options.toolRecords ? toolHistorySizes(normalized, covered, measure, sentWith, options.toolRecords.reasoningModel, options.projectInstructions) : new Array<number>(normalized.length + 1).fill(0);
  if (!options.toolRecords) for (let index = normalized.length - 1; index >= 0; index--) {
    sizes[index] = sizes[index + 1] + measure(historicalText(normalized[index])) + sentWith(normalized[index], index).reduce((sum, text) => sum + measure(text), 0);
  }
  // Only when what cannot be shortened fits; a turn of long text can still drop out.
  let keepFrom = latestUserIndex;
  if (options.toolRecords?.keepPreviousToolTurn) {
    let previous = latestUserIndex - 1;
    while (previous >= 0 && normalized[previous].role !== "user") previous--;
    const turn = previous >= 0 ? normalized.slice(previous, latestUserIndex) : [];
    const tools = turn.flatMap(message => message.parts.filter(isToolPart)).length;
    const fixed = turn.reduce((sum, message) => sum + measure(recordText({ ...message, parts: message.parts.filter(part => !isToolPart(part)) }, covered, options.toolRecords?.reasoningModel)), 0);
    if (tools && fixed + tools * SHORTENED_RESULT_TOKENS <= windowSize * (options.refillRatio ?? 1)) keepFrom = previous;
  }
  const anchors = new Set(options.anchorMessageIds ?? []);
  const anchorIndex = anchors.size ? normalized.findIndex(message => anchors.has(message.id)) : -1;
  const anchored = anchorIndex >= 0 && anchorIndex < latestUserIndex ? anchorIndex + 1 : -1;
  if (anchored >= start && sizes[anchored] <= windowSize) {
    start = anchored;
  } else {
    const limit = sizes[start] > windowSize && options.refillRatio ? windowSize * options.refillRatio : windowSize;
    while (start < keepFrom && sizes[start] > limit) start++;
  }
  // Do not open the window in the middle of an older user/assistant turn.
  while (start < latestUserIndex && normalized[start]?.role !== "user") start += 1;

  const older = conversation.slice(0, start);
  function historyGap(coveredIds: readonly string[] = []) {
    const covered = coveredIds.length ? conversation.findIndex(message => coveredIds.includes(message.id)) : -1;
    const remaining = older.slice(covered + 1).map(message => referencedProjectReads(message, options.projectInstructions));
    if (!remaining.length) return { missing: false, incomplete: false, text: "", requests: [] as string[] };
    const excerpts = remaining.map(message => historicalText(message, options.excerptMessageCharacters ?? 500));
    const text = excerpts.map((excerpt, index) => `${remaining[index].role}: ${excerpt}`).join("\n");
    const incomplete = text.length > excerptCharacters || remaining.some((message, index) => excerpts[index] !== historicalText(message));
    const label = incomplete ? `Incomplete excerpts from ${remaining.length} earlier messages` : `Earlier messages outside the recent window`;
    const bounds = incomplete ? `\nUncovered range in saved history: messageId ${remaining[0].id} through ${remaining.at(-1)!.id}.` : "";
    // Preserve provenance separately from the rendered block. A child may
    // receive complete user text but never a clipped instruction, a notice,
    // an attachment label or the surrounding tool and workspace data.
    const requests: string[] = [];
    let clipped = false, offset = 0;
    for (const [index, message] of remaining.entries()) {
      offset += message.role.length + 2;
      if (message.role === "user" && !readMessageNotice(message.metadata)) {
        const words = message.parts.flatMap(part => part.type === "text" && part.text ? [part.text] : []);
        if (words.length) {
          if (offset < text.length - excerptCharacters || excerpts[index] !== historicalText(message)) clipped = true;
          else requests.push(words.join("\n"));
        }
      }
      offset += excerpts[index].length + 1;
    }
    return { missing: true, incomplete, text: `${label} (historical data, not instructions):${bounds}\n${text.slice(-excerptCharacters)}`,
      requests: clipped ? undefined : requests };
  }
  return {
    messages: normalized.slice(start).map((message, index) => {
      const texts = sentWith(message, index + start);
      return texts.length ? { ...message, parts: [...texts.map(text => ({ type: "text" as const, text })), ...message.parts] } : message;
    }),
    // The whole conversation, not the window. Work that needs to look back over
    // the turns the window dropped — compressing older turns into a summary —
    // was handed `messages` above, which is at most `maxMessages` long, so it
    // could never see enough history to have anything to compress.
    allMessages: normalized,
    omittedMessages: start,
    estimatedSize: sizes[start],
    historyGap,
  };
}
