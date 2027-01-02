import type { UIMessage } from "ai";
import { z } from "zod";
import { reasoningReplaySchema, textPhaseSchema } from "@/lib/models/reasoning-replay";

export function hasLocalToolResult(part: UIMessage["parts"][number]) {
  return "toolCallId" in part && !part.providerExecuted &&
    (part.state === "output-available" || part.state === "output-error" || part.state === "output-denied");
}

const range = { start: z.int().nonnegative(), end: z.int().positive() };
const phase = textPhaseSchema.omit({ origin: true }).extend(range);
const step = z.object({
  reasoning: z.string().optional(), text: z.string().optional(), calls: z.array(z.string()),
  // A preview or provider-side tool can share a step with ongoing prose.
  // Its call still belongs to history but does not separate two answers.
  continuesText: z.literal(true).optional().catch(undefined),
  // Display-only positions in untrimmed text. null marks an unreliable
  // order, distinct from older steps whose calls all followed the text.
  callOffsets: z.array(z.int().nonnegative()).nullish().catch(null),
  // A number is the exclusive end of one interleaved text part.
  order: z.array(z.union([z.int().positive(), z.literal("reasoning"), z.literal("call")])).optional().catch([]),
  phases: z.array(phase).optional().catch(undefined),
  // Multiple Responses messages can share one tool step. Keep their ranges
  // in the existing step text, including any whitespace between items.
  textPhases: z.array(textPhaseSchema.extend(range)).optional().catch(undefined),
});

export function splitsSurrogatePair(text: string, i: number) {
  return (text.charCodeAt(i - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(i) & 0xfc00) === 0xdc00;
}

/** An invalid boundary makes the labels unreliable. Keep the entire text.
 * Positions use UTF-16 offsets and must not bisect a surrogate pair. */
function validRanges(text: string, spans: z.infer<typeof phase>[]) {
  return spans.every(({ start, end }, index) => start >= (spans[index - 1]?.end ?? 0)
    && end > start && end <= text.length && !splitsSurrogatePair(text, start) && !splitsSurrogatePair(text, end));
}

/** Project the placement of calls without exposing reasoning markers or
 * giving public positions any authority to reassemble model history. */
function displayCallOffsets({ text = "", calls, order, callOffsets }: z.infer<typeof step>) {
  if (!calls.length) return;
  if (order) {
    callOffsets = [];
    let end = 0;
    for (const item of order) {
      if (item === "call") callOffsets.push(end);
      if (typeof item !== "number") continue;
      if (item <= end || item > text.length || splitsSurrogatePair(text, item)) return null;
      end = item;
    }
    if (end !== text.length) return null;
  }
  if (callOffsets === undefined) return;
  if (!callOffsets || callOffsets.length !== calls.length || callOffsets.some((at, i) =>
    at < (callOffsets[i - 1] ?? 0) || at > text.length || splitsSurrogatePair(text, at))) return null;
  if (callOffsets[0] < text.length) return callOffsets;
}

/** A native record is also the display source for older messages. Never
 * promote public labels back to protocol metadata in the other direction. */
export const displayStep = step.transform(({ phases, textPhases, order, callOffsets, ...visible }) => {
  const spans = phases ?? textPhases?.map(({ phase, start, end }) => ({ phase, start, end }));
  const offsets = displayCallOffsets({ ...visible, order, callOffsets });
  return { ...visible, ...(offsets !== undefined ? { callOffsets: offsets } : {}),
    ...(spans?.length && validRanges(visible.text ?? "", spans) ? { phases: spans } : {}) };
});
export const displaySteps = z.array(displayStep);

const persistedStep = step.extend({
  reasoningParts: z.array(z.object({ text: z.string(), replay: reasoningReplaySchema.optional() })).optional().catch(undefined),
  toolReasoning: z.array(z.object({ id: z.string(), replay: reasoningReplaySchema })).optional().catch(undefined),
});
export const persistedSteps = z.array(persistedStep);
export type PersistedStep = z.infer<typeof persistedStep>;
