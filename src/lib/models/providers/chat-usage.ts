import type { LanguageModelV3Usage as Usage } from "@ai-sdk/provider";
import { reportedCost } from "../response-finish";

export function emptyUsage(): Usage {
  return {
    inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: undefined, text: undefined, reasoning: undefined },
  };
}

function object(value: unknown) {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** A provider can split cumulative amounts across frames. Fill missing
 * fields only from the same completion. An explicit zero replaces a count. */
export function chatReceipt(body: unknown, options: { previous?: Usage; messageInput?: Usage["inputTokens"] } = {}): Usage | undefined {
  const { previous, messageInput } = options;
  const usage = object(object(body)?.usage);
  if (!usage) return previous;
  const input = count(usage.prompt_tokens ?? usage.input_tokens);
  const output = count(usage.completion_tokens ?? usage.output_tokens) ?? previous?.outputTokens.total;
  const details = object(usage.prompt_tokens_details ?? usage.input_tokens_details);
  const cacheRead = count(usage.prompt_cache_hit_tokens ?? details?.cached_tokens ?? usage.cache_read_input_tokens)
    ?? previous?.inputTokens.cacheRead;
  const cacheWrite = count(details?.cache_write_tokens ?? usage.cache_creation_input_tokens) ?? previous?.inputTokens.cacheWrite;
  // Messages reports reads and writes outside its input total. Compatible
  // Chat Completions and Responses include both in the prompt total.
  const total = input === undefined ? previous?.inputTokens.total
    : count(input + (count(usage.cache_read_input_tokens) ?? 0) + (count(usage.cache_creation_input_tokens) ?? 0));
  const noCache = count(usage.prompt_cache_miss_tokens)
    ?? (total === undefined ? undefined : count(total - (cacheRead ?? 0) - (cacheWrite ?? 0)));
  const generated = object(usage.completion_tokens_details ?? usage.output_tokens_details);
  const reported = count(generated?.reasoning_tokens ?? generated?.thinking_tokens) ?? previous?.outputTokens.reasoning;
  const reasoning = output !== undefined && reported !== undefined && reported > output ? undefined : reported;
  const cost = reportedCost(body) ?? reportedCost({ usage: previous?.raw });
  if (total === undefined && output === undefined && cost === undefined && cacheRead === undefined && cacheWrite === undefined
    && reasoning === undefined && noCache === undefined) return;
  return {
    inputTokens: total === undefined && messageInput ? messageInput : { total, cacheRead, cacheWrite, noCache },
    outputTokens: { total: output, reasoning, text: output === undefined ? undefined : output - (reasoning ?? 0) },
    ...(cost !== undefined && { raw: { cost } }),
  };
}
