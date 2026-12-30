import { validateUIMessages, type UIMessage } from "ai";
import { z } from "zod";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { chatRequestSchema, toolPart } from "@/lib/server/request-schemas";
import { historicalToolText, historyTextExcerpt, previousToolPart } from "./tool-history";

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const fields = new Set(["messages", "parts", "id", "role", "metadata", "type", "text", "state", "approval", "approved", "toolCallId",
  "input", "output", "errorText", "providerMetadata", "callProviderMetadata", "resultProviderMetadata", "reason", "title", "sourceId"]);
const states = new Set(["streaming", "done", "input-streaming", "input-available", "approval-requested", "approval-responded", "output-available", "output-denied", "output-error"]);

// Both validators include arbitrary submitted values in errors. Report only
// positional information and known protocol names, including for extensions.
function diagnose(stage: "schema" | "sdk", raw: unknown, error: unknown) {
  const cause = error instanceof Error && error.cause ? error.cause : error;
  const issue = cause instanceof z.ZodError ? cause.issues[0] : undefined;
  const path = issue?.path ?? [];
  const messages = record(raw) && Array.isArray(raw.messages) ? raw.messages : [];
  const [index, key, partIndex] = path.slice(stage === "schema" ? 1 : 0);
  const message = typeof index === "number" ? messages[index] : undefined;
  const part = key === "parts" && typeof partIndex === "number" && Array.isArray(message?.parts) ? message.parts[partIndex] : undefined;
  console.warn("chat.request.validation", {
    stage, category: issue?.code ?? "invalid",
    path: path.map(key => typeof key === "number" || fields.has(String(key)) ? key : "*"),
    fromEnd: typeof index === "number" ? messages.length - index : undefined,
    role: ["user", "assistant", "system"].includes(message?.role) ? message.role : undefined,
    part: typeof part?.type === "string" && part.type.startsWith("tool-") ? "tool"
      : ["text", "reasoning", "dynamic-tool", "file", "step-start", "source-document", "source-url"].includes(part?.type) ? part.type : undefined,
    state: states.has(part?.state) ? part.state : undefined,
  });
}

/** Historical evidence only. A past call that cannot form a valid request/result
 * pair stays readable, without introducing a call or an approval to the SDK. */
export function historyPart(part: unknown, active = false): unknown {
  if (!record(part) || typeof part.type !== "string") return part;
  if (!part.type.startsWith("tool-") && part.type !== "dynamic-tool") return part;
  if (typeof part.state !== "string" || !states.has(part.state) || part.state === "streaming" || part.state === "done") return part;
  if (part.state === "output-available" || part.state === "output-error") {
    // An inconsistent decision must never become an apparently valid result.
    if (part.approval === undefined || (record(part.approval) && part.approval.approved === true)) {
      if ((part.rawInput === undefined || part.state === "output-error") && toolPart.safeParse(part).success) return part;
      const { rawInput, ...rest } = part;
      const candidate = part.state === "output-error"
        ? { ...rest, rawInput, errorText: typeof rest.errorText === "string" ? historyTextExcerpt(rest.errorText, 16_000) : rest.errorText }
        : rest;
      if (toolPart.safeParse(candidate).success) return candidate;
    }
  } else {
    if (active && part.state !== "output-denied") return part;
    const staleReason = part.state === "approval-requested" && record(part.approval) && part.approval.reason !== undefined;
    if (!staleReason && toolPart.safeParse(part).success) return part;
  }
  const historical = part as UIMessage["parts"][number];
  return { type: "text", text: historicalToolText(active ? historical : previousToolPart(historical)) };
}

function recoverHistory(raw: unknown, recovered: Set<string>) {
  if (!record(raw) || !Array.isArray(raw.messages) || raw.messages.length > 1000) return raw;
  const messages = raw.messages;
  return { ...raw, messages: messages.map((message, index) => {
    if (!record(message) || message.role !== "assistant" || !Array.isArray(message.parts)) return message;
    const active = index === messages.length - 1;
    const original = message.parts;
    const hasDecision = active && original.some(part => record(part) && part.state === "approval-responded");
    const parts = original.map(part => {
      // An interrupted parallel call can appear on either side of the
      // decision. Only its historical evidence is recoverable.
      const interrupted = hasDecision && record(part)
        && (part.state === "input-available" || part.state === "input-streaming");
      return historyPart(part, active && !interrupted);
    });
    if ((active || parts.length) && parts.every((part, i) => part === original[i])) return message;
    if (typeof message.id === "string") recovered.add(message.id);
    // A saved step list indexes the original calls. Reconstruct it from the
    // database if available, otherwise keep the projected parts in order.
    const metadata = record(message.metadata) ? { ...message.metadata } : message.metadata;
    if (!active && record(metadata) && parts.some((part, i) => record(part) && part.type === "text" && part !== original[i])) delete metadata.steps;
    return { ...message, metadata, parts: parts.length ? parts : [{ type: "text", text: "(empty response)" }] };
  }) };
}

export async function validateChatHistory(raw: unknown) {
  const recovered = new Set<string>();
  const validate = async (value: unknown) => {
    const result = chatRequestSchema.safeParse(value);
    if (!result.success) {
      diagnose("schema", value, result.error);
      return new ApiError({ code: "VALIDATION_ERROR", message: t("server.request.invalidBody") });
    }
    try {
      const messages = await validateUIMessages<UIMessage>({ messages: result.data.messages });
      return { body: result.data, messages, recovered };
    } catch (error) {
      diagnose("sdk", value, error);
      return new ApiError({ code: "VALIDATION_ERROR", message: t("server.chat.invalidParts") });
    }
  };
  const initial = await validate(raw);
  if (!(initial instanceof ApiError)) return initial;
  const repaired = recoverHistory(raw, recovered);
  if (!recovered.size) throw initial;
  const result = await validate(repaired);
  if (result instanceof ApiError) throw result;
  return result;
}
