import type { LanguageModelV3FinishReason, LanguageModelV3Usage } from "@ai-sdk/provider";
import type { GatewayProtocol } from "../../../electron/model-providers";
import type { LocalToolBatch } from "./response-tools";

/** Follow-up requests one cut-off answer may chain; each gets a full output cap. */
export const MAX_CONTINUATIONS = 3;
export const CONTINUE_INSTRUCTION = "Your previous reply was cut off by the output limit. Continue exactly where it stopped. Do not repeat, restate or summarize anything you already wrote.";

/** Generation can end normally with either text or a complete tool batch.
 * Whether that actually delivered the requested result is a separate decision. */
export function completedGeneration(reason: unknown): boolean {
  return reason === "stop" || reason === "tool-calls";
}

/** A structured refusal ends the response, even when the provider also
 * sends an action or a length stop. Keep protocol errors intact. */
export function refusalFinish(finish: LanguageModelV3FinishReason): LanguageModelV3FinishReason {
  return completedGeneration(finish.unified) || finish.unified === "length" ? { ...finish, unified: "content-filter" } : finish;
}

/** Compatible endpoints can add a USD cost that the SDK's typed usage drops. */
export function reportedCost(body: unknown) {
  const cost = (body as { usage?: { cost?: unknown } } | null)?.usage?.cost;
  if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) return cost;
}

export function withReportedCost<T extends { usage: LanguageModelV3Usage; response?: { body?: unknown } }>(
  result: T, cost = reportedCost(result.response?.body),
): T {
  if (cost === undefined) {
    const raw = result.usage.raw;
    if (raw?.cost === undefined || reportedCost({ usage: raw }) !== undefined) return result;
    const { cost: _invalid, ...rest } = raw;
    return { ...result, usage: { ...result.usage, raw: rest } };
  }
  return { ...result, usage: { ...result.usage, raw: { ...result.usage.raw, cost } } };
}

export function responseFinish(protocol: GatewayProtocol, finish: LanguageModelV3FinishReason, batch: LocalToolBatch): LanguageModelV3FinishReason {
  if (batch === "incomplete" && completedGeneration(finish.unified)) return { unified: "error", raw: "incomplete-tool-input" };
  if (protocol === "messages" && batch === "complete" && completedGeneration(finish.unified) && finish.raw !== "tool_use") {
    return { unified: "error", raw: "unexpected-tool-stop" };
  }
  // Some adapters promote an unknown or absent receipt to a tool finish
  // once the arguments parse. Require the original Chat Completions signal.
  if (protocol === "chat-completions" && (finish.unified === "tool-calls" || (batch === "complete" && finish.unified === "stop"))
    && !["tool_calls", "function_call", "stop"].includes(finish.raw ?? "")) {
    return { unified: "error", raw: finish.raw };
  }
  // Some routes use stop for both text and tool requests. Text-only
  // consumers still need to know that an action was requested.
  if (batch === "complete" && finish.unified === "stop") return { unified: "tool-calls", raw: finish.raw };
  // Adapters can report aborts, errors and missing receipts as "other".
  // Usage and the conversation must agree even when some text arrived.
  if (finish.unified === "other") return { unified: "error", raw: finish.raw };
  return finish;
}

export function generationFailure(finish: LanguageModelV3FinishReason) {
  if (finish.unified !== "error") return undefined;
  return finish.raw === "aborted" ? new DOMException("Provider aborted generation", "AbortError") : new Error("Provider failed during generation");
}
