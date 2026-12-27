import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { estimateContentTokens } from "./input-size";

export { estimateAdmissionInput, estimateContentTokens, estimateImageTokens, estimateTextTokens, imageDimensions, imagePartData } from "./input-size";

export type ContextCapacity = { contextLength?: number | null; maxOutputTokens?: number | null };
export const CONTEXT_COUNTING = "character-class-estimate" as const;
export type ContextBudget = {
  contextWindow: number;
  capacitySource: "catalog" | "configured" | "unknown";
  /** Output reserved when planning the input budget; not itself sent as a cap. */
  outputTokens: number;
  /** The configured or catalog output limit, or null when neither is known. */
  outputLimit: number | null;
  safetyTokens: number;
  inputTokens: number;
  triggerTokens: number;
  targetTokens: number;
  counting: typeof CONTEXT_COUNTING;
};

/**
 * Compaction starts when the calibrated input estimate reaches this share of the
 * input budget and folds completed work until it is back under the target.
 * Counting is calibrated from provider usage, so the trigger can sit close to
 * the budget; each step is still checked before it is sent.
 */
export const COMPACTION_TRIGGER = 0.9;
export const COMPACTION_TARGET = 0.6;
/** Share of the window older turns leave behind when they are folded into the summary. */
export const COMPACTED_TAIL = 0.3;

/**
 * Lowest calibration scale. The local count overestimates, by about 2.4x on Chinese
 * as DeepSeek counts it, so provider usage may lower the estimate to a third and no
 * further, however small one turn's ratio.
 */
export const MIN_CALIBRATION = 1 / 3;

/** Unknown capacity is an application planning ceiling, never a model capability claim. */
export function contextBudget(model?: ContextCapacity | null, configured?: ContextCapacity): ContextBudget {
  const knownWindow = Math.min(configured?.contextLength ?? Infinity, model?.contextLength ?? Infinity);
  const contextWindow = Number.isFinite(knownWindow) ? knownWindow : 131_072;
  // The margin absorbs a step's estimation error, which does not grow with the
  // window: 5%, but never more than 32K tokens on very large windows.
  const safetyTokens = Math.max(32, Math.min(Math.ceil(contextWindow * 0.05), 32_768));
  const ceiling = contextWindow - safetyTokens - 512;
  const knownOutput = Math.min(configured?.maxOutputTokens ?? Infinity, model?.maxOutputTokens ?? Infinity);
  const outputLimit = Number.isFinite(knownOutput) ? Math.max(1, Math.min(knownOutput, ceiling)) : null;
  const outputTokens = Math.max(1, Math.min(configured?.maxOutputTokens ?? Math.min(8192, Math.floor(contextWindow / 4)), outputLimit ?? Infinity, ceiling));
  const inputTokens = Math.max(0, contextWindow - outputTokens - safetyTokens);
  return { contextWindow, capacitySource: configured?.contextLength ? "configured" : model?.contextLength ? "catalog" : "unknown",
    outputTokens, outputLimit, safetyTokens, inputTokens, triggerTokens: Math.floor(inputTokens * COMPACTION_TRIGGER), targetTokens: Math.floor(inputTokens * COMPACTION_TARGET), counting: CONTEXT_COUNTING };
}

/**
 * The output cap sent with one call, or undefined to send none.
 *
 * The planning reservation only sizes the input budget. With a known output
 * limit a call may use all of it that its actual input leaves room for, and
 * never less than the reservation. With no known limit no cap is sent, so the
 * provider's own default applies: any number chosen here would be a guess, and
 * one above a model's real limit makes the provider refuse the call. A caller's
 * explicit cap is kept, within the room the window leaves when the window is known.
 */
export function requestOutputCap(budget: ContextBudget, requested: number | undefined, estimatedInputTokens: number): number | undefined {
  const windowRoom = budget.contextWindow - budget.safetyTokens - estimatedInputTokens;
  if (budget.outputLimit === null) {
    if (requested === undefined) return undefined;
    return budget.capacitySource === "unknown" ? requested : Math.min(requested, Math.max(budget.outputTokens, windowRoom));
  }
  const room = Math.max(budget.outputTokens, Math.min(budget.outputLimit, windowRoom));
  return requested === undefined ? room : Math.min(requested, room);
}

/**
 * Serialized request text plus framing, times a calibration scale learned from
 * provider usage and bounded below by MIN_CALIBRATION. Images are priced from
 * their dimensions; other binary attachments count one token per byte, since
 * no local tokenizer can price provider-specific document encoding.
 */
export function estimateContextTokens(value: unknown, scale = 1): number {
  return Math.ceil((estimateContentTokens(value) + 256) * Math.max(MIN_CALIBRATION, scale));
}

export function assertContextFits(budget: ContextBudget, input: unknown, scale = 1) {
  return assertInputFits(budget, estimateContextTokens(input, scale));
}

/** Refuse an input measured some other way, such as from provider usage. */
export function assertInputFits(budget: ContextBudget, estimatedInputTokens: number) {
  if (estimatedInputTokens > budget.inputTokens) throw new ApiError({
    code: "CONTEXT_LIMIT",
    message: t("errors.contextLimit"),
    details: { ...budget, estimatedInputTokens },
  });
  return estimatedInputTokens;
}
