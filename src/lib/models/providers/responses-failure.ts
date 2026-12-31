import { safeParseJSON } from "@ai-sdk/provider-utils";
import { APICallError } from "ai";
import { z } from "zod";

const failure = z.object({
  status: z.literal("failed").optional(),
  error: z.object({ code: z.string().nullish(), type: z.string().nullish() }).nullish(),
  usage: z.object({
    input_tokens: z.int().nonnegative().optional().catch(undefined),
    output_tokens: z.int().nonnegative().optional().catch(undefined),
    cost: z.number().nonnegative().optional().catch(undefined),
  }).transform(value => ({
    inputTokens: value.input_tokens, outputTokens: value.output_tokens,
    ...(value.cost !== undefined && { raw: { cost: value.cost } }),
  })).nullish().catch(undefined),
});
const failedBody = failure.extend({ status: z.literal("failed"), id: z.string().min(1) });
type Receipt = z.infer<typeof failure>;

function refusalStatus(receipt: Receipt) {
  const reasons = [receipt.error?.code, receipt.error?.type];
  if (reasons.some(code => code === "invalid_api_key" || code === "authentication_error" || code === "unauthorized")) return 401;
  if (reasons.some(code => code === "permission_denied" || code === "permission_error" || code === "forbidden")) return 403;
  if (reasons.includes("insufficient_quota")) return 429;
}

// The SDK throws the parsed event before output. After output the same
// event precedes an error part that omits usage, sometimes without EOF.
export function failedResponseEvent(value: unknown) {
  const event = value as { type?: unknown; response?: unknown } | null;
  if (event?.type === "response.failed") return failure.safeParse(event.response).data;
}

export function responsesStreamError(error: unknown, receipt: Receipt) {
  const statusCode = refusalStatus(receipt);
  if (!statusCode || !error || typeof error !== "object" || !("type" in error) || error.type !== "response.failed") return error;
  return { ...error, statusCode, isRetryable: false };
}

export class ResponsesFailure extends APICallError {
  constructor(error: APICallError, readonly measurement: Receipt, statusCode?: number) {
    super({ ...error, message: error.message, data: error.data ?? { error: measurement.error },
      ...(statusCode && { statusCode, isRetryable: false }) });
  }
}

export async function responsesError(error: unknown) {
  if (!APICallError.isInstance(error)) return error;
  const event = failedResponseEvent(error.data);
  // For a failed non-streaming response with HTTP 200 the SDK assigns
  // status 400 and passes the decoded object as responseBody. A genuine
  // HTTP rejection has a string body and keeps its transport status.
  const { responseBody } = error;
  const text = typeof responseBody === "string";
  const parsed = !event && text && await safeParseJSON({ text: responseBody });
  const receipt = event ?? failedBody.safeParse(parsed && parsed.success ? parsed.value : responseBody).data;
  if (!receipt) return error;
  if (!event && text && error.statusCode && error.statusCode >= 400) return new ResponsesFailure(error, receipt);
  return new ResponsesFailure(error, receipt, refusalStatus(receipt));
}
