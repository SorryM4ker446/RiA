import { z } from "zod";
import type { ProviderMetadata, UIMessage } from "ai";
import { reasoningDisplay } from "@/lib/models/reasoning-display";
import { completedToolName } from "./tool-outcome";

/**
 * What a turn's reasoning is. `full` is the provider's reasoning text, `summary`
 * is only a summary of it, and `hidden` means the model reasoned but returned no
 * readable text. The interface says which, and never presents one as another.
 */
export const thinkingKinds = ["full", "summary", "hidden"] as const;
export type ThinkingKind = (typeof thinkingKinds)[number];

/** The end of a reasoning segment and any tools called there. */
const markSchema = z.object({
  at: z.number().int().nonnegative(), tools: z.array(z.string().max(100)).max(64), summary: z.literal(true).optional(),
});
export const thinkingRecordSchema = z.object({
  kind: z.enum(thinkingKinds),
  // Absent on an undivided turn. Null means only earlier sections reasoned.
  tailKind: z.enum(thinkingKinds).nullable().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  marks: z.array(markSchema).optional().catch(undefined),
});
export type ThinkingRecord = z.infer<typeof thinkingRecordSchema>;

type ReasoningLike = { type: string; text?: unknown; providerMetadata?: unknown };

function hiddenBlock(part: ReasoningLike) {
  return part.type === "reasoning" && reasoningDisplay(part.providerMetadata).hidden;
}

/** Keep only the information needed to label a live reasoning block. */
export function displayReasoningMetadata(metadata?: ProviderMetadata): ProviderMetadata | undefined {
  const { reasoning, hidden } = reasoningDisplay(metadata);
  if (reasoning || hidden) return { riaDisplay: { ...(reasoning && { reasoning }), ...(hidden && { hidden }) } };
}

/** A provider that sent only summary details has not shown its reasoning itself. */
export function reasoningKindOf(parts: readonly ReasoningLike[]): "full" | "summary" | null {
  let summary = false;
  for (const part of parts) {
    if (part.type !== "reasoning" || typeof part.text !== "string" || !part.text.trim()) continue;
    if (reasoningDisplay(part.providerMetadata).reasoning !== "summary") return "full";
    summary = true;
  }
  return summary ? "summary" : null;
}

type ThinkingMarks = NonNullable<ThinkingRecord["marks"]>;

/** Summary boundaries and tool calls as offsets into the trimmed reasoning. */
export function thinkingMarks(parts: UIMessage["parts"], prefix?: { at: number; kind: ThinkingKind; marks: ThinkingMarks }): ThinkingMarks {
  const marks = prefix?.marks ?? [];
  let at = prefix?.at ?? 0, afterText = false, full = prefix?.kind === "full", approval = false;
  let kind = prefix?.kind === "summary" || prefix?.kind === "full" ? prefix.kind : null;
  function mark(tool?: string) {
    const last = marks.at(-1);
    if (last?.at === at) { if (tool && !last.tools.includes(tool)) last.tools.push(tool); }
    else marks.push({ at, tools: tool ? [tool] : [], ...(kind === "summary" && { summary: true }) });
  }
  for (const part of parts) {
    if (part.type === "reasoning" && typeof part.text === "string") {
      const next = reasoningKindOf([part]);
      if (next) {
        // The SDK already joined deltas within each part. Adjacent summaries
        // are independent paragraphs even when neither includes whitespace.
        if (kind && (afterText || kind !== next || next === "summary")) mark();
        kind = next;
        full ||= next === "full";
        afterText = false;
      }
      at += (at ? part.text : part.text.trimStart()).length;
    } else if (part.type === "text" && part.text.trim()) afterText = true;
    else {
      if ("state" in part && part.state === "approval-requested") approval = true;
      const tool = completedToolName(part);
      if (tool) mark(tool);
    }
  }
  // A later approval step can change the whole turn's kind to full.
  if ((full || approval) && kind === "summary") mark();
  return marks;
}

/** An approval can append more reasoning to a flattened step. Rebuild its
 * public paragraphs before computing marks for the whole resumed turn. */
export function restoreSummaryParts(parts: UIMessage["parts"], metadata: unknown): UIMessage["parts"] {
  const stored = thinkingRecordSchema.safeParse((metadata as { thinking?: unknown } | undefined)?.thinking).data;
  const marks = stored?.marks ?? [];
  if (stored?.kind !== "summary" && !marks.some(mark => mark.summary)) return parts;
  let at = 0, index = 0;
  return parts.flatMap((part): UIMessage["parts"] => {
    if (part.type !== "reasoning") return [part];
    let start = at;
    at += (at ? part.text : part.text.trimStart()).length;
    if (!part.text.trim()) return [part];
    // A cumulative snapshot is replay data for the whole response. Restore
    // the recorded label without splitting or changing any signed item.
    if (part.providerMetadata) {
      const display = reasoningDisplay(part.providerMetadata);
      if (!display.fromSnapshot) return [part];
      while (marks[index] && marks[index].at <= start) index++;
      const mark = marks[index];
      if (mark && mark.at < at) return [part];
      const reasoning = stored?.kind === "summary" || mark?.summary ? "summary" : "full";
      if ((display.reasoning ?? "full") === reasoning) return [part];
      return [{ ...part, providerMetadata: { ...part.providerMetadata, riaDisplay: { reasoning } } }];
    }
    const result: UIMessage["parts"] = [];
    const offset = at - part.text.length;
    while (start < at) {
      while (marks[index] && marks[index].at <= start) index++;
      const mark = marks[index];
      const end = Math.min(at, mark?.at ?? at);
      const text = part.text.slice(result.length ? start - offset : 0, end - offset);
      const summary = stored?.kind === "summary" || mark?.summary;
      result.push({ type: "reasoning", text, ...(summary && { providerMetadata: { riaDisplay: { reasoning: "summary" } } }) });
      start = end;
    }
    return result;
  });
}

/** What to show for a message's reasoning, from what it stored or from its live parts. */
export function readThinking(message: UIMessage) {
  const parts = Array.isArray(message.parts) ? message.parts : [];
  const stored = thinkingRecordSchema.safeParse((message.metadata as { thinking?: unknown } | undefined)?.thinking);
  const text = parts.flatMap(part => part.type === "reasoning" && typeof part.text === "string" ? [part.text] : []).join("").trim();
  if (!text) return stored.data?.kind === "hidden" || parts.some(hiddenBlock)
    ? { kind: "hidden" as const, text: "", segments: [], durationMs: stored.data?.durationMs } : null;
  let kind: ThinkingKind = stored.success && stored.data.kind !== "hidden" ? stored.data.kind : reasoningKindOf(parts) ?? "full";
  let marks = stored.data?.marks;
  // A reloaded reply has a flattened prefix. The SDK appends new steps
  // while preserving the prefix's old marks in its merged metadata.
  const boundary = marks && parts.findIndex(part => part.type === "step-start");
  if (boundary !== undefined && boundary >= 0 && marks && stored.success) {
    const prefix = parts.slice(0, boundary);
    const tail = parts.slice(boundary);
    if (reasoningKindOf(tail) === "full") kind = "full";
    const steps = (message.metadata as { steps?: unknown }).steps;
    const calls = Array.isArray(steps) ? steps.at(-1)?.calls : undefined;
    const approvals = prefix.filter(part => "approval" in part && part.approval?.approved
      && (!Array.isArray(calls) || calls.includes(part.toolCallId)));
    const at = prefix.flatMap(part => part.type === "reasoning" ? [part.text] : []).join("").trimStart().length;
    marks = thinkingMarks([...approvals, ...tail], boundary ? { at, kind: stored.data.kind, marks } : undefined);
  }
  const segments: { text: string; tools: string[]; summary?: true }[] = [];
  let from = 0;
  for (const mark of marks ?? thinkingMarks(parts)) {
    const at = Math.max(from, Math.min(mark.at, text.length));
    const value = text.slice(from, at).trim();
    if (value || mark.tools.length) segments.push({ text: value, tools: mark.tools, ...(kind === "full" && mark.summary && { summary: true }) });
    from = at;
  }
  const rest = text.slice(from).trim();
  if (rest) segments.push({ text: rest, tools: [] });
  return { kind, text, segments, durationMs: stored.success ? stored.data.durationMs : undefined };
}

/**
 * Times a turn's reasoning across its steps. A step's reasoning starts when the
 * request goes out and ends with its last reasoning text; with no readable text
 * it ends where the output begins. A step that did not reason adds nothing.
 */
export function createThinkingClock(now: () => number = Date.now, earlier?: Pick<ThinkingRecord, "kind" | "durationMs" | "tailKind">) {
  let total = earlier?.durationMs ?? 0, kind: ThinkingKind | null = earlier?.kind ?? null;
  let tailKind = earlier?.tailKind;
  let started: number | null = null, lastReasoning: number | null = null, firstOutput: number | null = null;
  return {
    stepStarted() { started = now(); lastReasoning = null; firstOutput = null; },
    reasoning() { lastReasoning = now(); },
    output() { firstOutput ??= now(); },
    /** The UI may already be waiting on a long tool. Sample at the
     * last visible delta, the same endpoint used by stepFinished. */
    elapsedMs() {
      return Math.round(total + (started !== null && lastReasoning !== null ? Math.max(0, lastReasoning - started) : 0));
    },
    stepFinished(step: { reasoning: readonly ReasoningLike[]; hiddenReasoning: boolean; interrupted?: boolean }) {
      if (started === null || (step.interrupted && lastReasoning === null && firstOutput === null)) return;
      const shown = reasoningKindOf(step.reasoning.map(part => ({ ...part, type: "reasoning" })));
      if (shown) {
        total += Math.max(0, (lastReasoning ?? now()) - started);
        kind = kind === "full" || shown === "full" ? "full" : "summary";
        if (tailKind !== undefined) tailKind = tailKind === "full" || shown === "full" ? "full" : "summary";
      } else if (step.hiddenReasoning || step.reasoning.some(hiddenBlock)) {
        total += Math.max(0, (firstOutput ?? now()) - started);
        kind ??= "hidden";
        if (tailKind === null) tailKind = "hidden";
      }
      started = null;
    },
    /** An admitted update separates disclosures without resetting the turn's clock. */
    startSection() { tailKind = null; },
    /** Null when nothing was reasoned, so a plain answer records nothing about it. */
    report() {
      return kind ? { kind, durationMs: Math.round(total), ...(tailKind !== undefined ? { tailKind } : {}) } : null;
    },
  };
}

type CallLike = { type: string; state?: string; toolCallId?: string; input?: unknown };

/**
 * The tool call a running turn is waiting on: the latest one whose input has
 * arrived and that has no result yet. None while the turn is not running, or
 * while it waits for the user, which says so itself. A sub-agent's call carries
 * the title of the work it was handed.
 */
export function runningToolCall(parts: readonly CallLike[], live: boolean): { tool: string; callId: string; subagentTitle?: string } | null {
  if (!live || parts.some(part => part.state === "approval-requested")) return null;
  const part = [...parts].reverse().find(item => item.type.startsWith("tool-") && (item.state === "input-streaming" || item.state === "input-available"));
  if (!part) return null;
  const tool = part.type.slice("tool-".length);
  const title = tool === "runSubagent" ? (part.input as { title?: unknown } | undefined)?.title : undefined;
  return { tool, callId: part.toolCallId ?? tool, ...(typeof title === "string" && title.trim() ? { subagentTitle: title.trim() } : {}) };
}
