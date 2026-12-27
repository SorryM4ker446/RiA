import type { LanguageModelV3FinishReason } from "@ai-sdk/provider";
import type { LocalToolBatch } from "./response-tools";

/** Follow-up requests one cut-off answer may chain; each gets a full output cap. */
export const MAX_CONTINUATIONS = 3;
export const CONTINUE_INSTRUCTION = "Your previous reply was cut off by the output limit. Continue exactly where it stopped. Do not repeat, restate or summarize anything you already wrote.";

/** Generation can end normally with either text or a complete tool batch.
 * Whether that actually delivered the requested result is a separate decision. */
export function completedGeneration(reason: unknown): boolean {
  return reason === "stop" || reason === "tool-calls";
}

export function responseFinish(provider: string, finish: LanguageModelV3FinishReason, batch: LocalToolBatch): LanguageModelV3FinishReason {
  if (batch === "incomplete" && completedGeneration(finish.unified)) return { unified: "error", raw: "incomplete-tool-input" };
  // Some routes use stop for both text and tool requests. Text-only
  // consumers still need to know that an action was requested.
  if (batch === "complete" && finish.unified === "stop") return { unified: "tool-calls", raw: finish.raw };
  // Adapters can report aborts, errors and missing receipts as "other".
  // Usage and the conversation must agree even when some text arrived.
  if (finish.unified === "other") return { unified: "error", raw: finish.raw };
  // The OpenRouter adapter promotes an unknown or missing finish to
  // tool-calls when it has parsed an argument. Require the gateway's receipt.
  if (provider === "openrouter" && finish.unified === "tool-calls"
    && !["tool_calls", "function_call", "stop"].includes(finish.raw ?? "")) {
    return { unified: "error", raw: finish.raw };
  }
  return finish;
}

export function generationFailure(finish: LanguageModelV3FinishReason) {
  if (finish.unified !== "error") return undefined;
  return finish.raw === "aborted" ? new DOMException("Provider aborted generation", "AbortError") : new Error("Provider failed during generation");
}
