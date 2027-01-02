import type { JSONArray, LanguageModelV3Content, LanguageModelV3GenerateResult, LanguageModelV3Prompt, LanguageModelV3StreamPart, SharedV3ProviderOptions } from "@ai-sdk/provider";
import type { ModelMessage } from "ai";
import { z } from "zod";
import type { GatewayProtocol } from "../../../electron/model-providers";
import { modelRefSchema, type ModelRef, type ProviderId } from "./preferences-schema";
import { reasoningDisplay } from "./reasoning-display";

// Opt in only when we can reconstruct this protocol's native items.
const protocols = {
  deepseek: "deepseek-chat-completions-v1",
  openrouter: "openrouter-chat-completions-v1",
  openai: "openai-responses-v1",
} as const satisfies Partial<Record<ProviderId, string>>;
const replayProtocol: Partial<Record<ProviderId, string>> = protocols;

const originSchema = modelRefSchema.extend({ protocol: z.enum(protocols), responseId: z.uuid().optional(),
  connectionTag: z.string().length(43).optional(),
  requestedModelId: modelRefSchema.shape.modelId.optional() })
  .refine(origin => replayProtocol[origin.providerId] === origin.protocol);
type ReasoningOrigin = z.infer<typeof originSchema>;
// Responses can finish several summaries before sending their shared
// encrypted content. Retain the item ID for grouping those earlier parts.
const reasoningItem = z.object({ itemId: z.string().min(1), reasoningEncryptedContent: z.string().min(1).optional() });
export const reasoningReplaySchema = z.object({
  origin: originSchema,
  details: z.array(z.json()).min(1).transform((details): JSONArray => details).optional(),
  openai: reasoningItem.optional(),
});
export type ReasoningReplay = z.infer<typeof reasoningReplaySchema>;

// A Responses text item carries its phase independently of encrypted
// reasoning. Only the phase can accompany its text on a stateless replay.
export const textPhaseSchema = z.object({
  origin: originSchema.refine(origin => origin.providerId === "openai" && !!origin.responseId),
  phase: z.enum(["commentary", "final_answer"]),
});

export function readTextPhase(metadata?: SharedV3ProviderOptions) {
  if (!metadata?.openai?.phase) return;
  return textPhaseSchema.safeParse({ origin: metadata.riaReasoning, phase: metadata.openai.phase }).data;
}

export function textPhaseMetadata({ origin, phase }: z.infer<typeof textPhaseSchema>, toProvider = false): SharedV3ProviderOptions {
  return toProvider ? { openai: { phase } } : { riaReasoning: origin, openai: { phase } };
}

export function readReasoningReplay(metadata?: SharedV3ProviderOptions, part: "reasoning" | "tool-call" = "reasoning"): ReasoningReplay | undefined {
  if (!metadata?.riaReasoning) return;
  const parsed = originSchema.safeParse(metadata.riaReasoning);
  if (!parsed.success) return;
  const origin = parsed.data;
  if (part === "tool-call" && origin.providerId !== "openrouter") return;
  if (origin.providerId === "deepseek") return { origin };
  if (origin.providerId === "openai") {
    const item = reasoningItem.safeParse(metadata.openai);
    return item.success ? { origin, openai: item.data } : undefined;
  }
  if (origin.providerId !== "openrouter") return;
  const details = metadata?.openrouter?.reasoning_details;
  if (Array.isArray(details) && details.length) return { origin, details };
}

export function reasoningReplayMetadata(replay: ReasoningReplay): SharedV3ProviderOptions {
  const { origin, openai, details } = replay;
  return { riaReasoning: origin,
    ...(origin.providerId === "openai" && openai ? { openai } : {}),
    ...(origin.providerId === "openrouter" && details ? { openrouter: { reasoning_details: details } } : {}) };
}

export function canReplayReasoning(replay: ReasoningReplay | undefined, target?: ModelRef) {
  if (!replay || !target) return false;
  // Router, preset and rolling alias targets can change before the next call.
  if (target.providerId === "openrouter" && (target.modelId.startsWith("openrouter/")
    || target.modelId.startsWith("~") || target.modelId.includes("@preset/"))) return false;
  const { origin } = replay;
  if (!origin.responseId || origin.providerId !== target.providerId || origin.protocol !== replayProtocol[target.providerId]) return false;
  if (origin.modelId === target.modelId) return true;
  // Responses can report a dated snapshot of the requested model. Only
  // the original selection can resume that snapshot via its undated ID.
  return target.providerId === "openai" && target.modelId === origin.requestedModelId
    && origin.modelId.replace(/-\d{4}-\d{2}-\d{2}$/, "") === target.modelId;
}

export function reasoningOrigin(ref: ModelRef, responseModelId: string, responseId: string, connectionTag?: string): ReasoningOrigin | undefined {
  const protocol = replayProtocol[ref.providerId];
  if (!protocol) return;
  const parsed = originSchema.safeParse({ providerId: ref.providerId, modelId: responseModelId, protocol, responseId,
    ...(connectionTag && { connectionTag }),
    ...(ref.providerId === "openai" && ref.modelId !== responseModelId ? { requestedModelId: ref.modelId } : {}) });
  return parsed.success ? parsed.data : undefined;
}

/** Record the model reported by the provider for this response. */
export function tagReasoningPart<T extends LanguageModelV3StreamPart | LanguageModelV3Content>(
  part: T, origin?: ReasoningOrigin, protocol?: GatewayProtocol,
): T {
  if ((part.type === "text" || part.type === "text-start" || part.type === "text-delta" || part.type === "text-end") && part.providerMetadata) {
    const phase = origin && readTextPhase({ ...part.providerMetadata, riaReasoning: origin });
    if (phase) return { ...part, providerMetadata: textPhaseMetadata(phase) };
    // A compatible Responses gateway can supply a display label without
    // identifying a provider whose native history RiA can safely resume.
    // The adapter can recover a display label from the final snapshot.
    // The SDK did not decode that label, so it cannot carry an origin.
    const reported = part.providerMetadata.openai?.phase
      ?? (part.type === "text-end" && part.providerMetadata.openai?.itemId === part.id ? part.providerMetadata.riaDisplay?.phase : undefined);
    const label = protocol === "responses" && reported != null && textPhaseSchema.shape.phase.safeParse(reported).data;
    return { ...part, providerMetadata: label ? { riaDisplay: { phase: label } } : withoutReasoningReplay(part.providerMetadata) };
  }
  if (part.type !== "reasoning" && part.type !== "reasoning-start" && part.type !== "reasoning-delta" && part.type !== "reasoning-end"
    && !(part.type === "tool-call" && part.providerMetadata?.openrouter?.reasoning_details)) return part;
  const providerMetadata = origin ? { ...part.providerMetadata, riaReasoning: origin } : withoutReasoningReplay(part.providerMetadata);
  // Compatible gateways cannot replay signed reasoning. Retain the display
  // classification independently, including when only opaque data arrived.
  if (part.type !== "tool-call" && (protocol === "responses" || protocol === "messages")) {
    if (part.type === "reasoning-end" && !part.providerMetadata) return part;
    const { reasoning, hidden } = reasoningDisplay(part.providerMetadata);
    return { ...part, providerMetadata: { ...providerMetadata, riaDisplay: { reasoning: reasoning ?? "summary", ...(hidden ? { hidden: true } : {}) } } };
  }
  return { ...part, providerMetadata };
}

/** Encrypted details can arrive solely in the final receipt or after the
 * last tool. Emit the missing snapshot once, scoped to this response. */
export function streamedReasoning(protocol: GatewayProtocol) {
  let captured: string | undefined;
  return (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>, part: LanguageModelV3StreamPart, origin?: ReasoningOrigin) => {
    if (origin?.providerId === "openrouter" && (part.type === "finish" || part.type === "reasoning-end" || part.type === "tool-call")) {
      const details = part.providerMetadata?.openrouter?.reasoning_details;
      if (Array.isArray(details) && details.length) {
        const snapshot = JSON.stringify(details);
        if (part.type === "finish" && snapshot !== captured) {
          const id = "openrouter-native-reasoning";
          controller.enqueue(tagReasoningPart({ type: "reasoning-start", id }, origin));
          controller.enqueue(tagReasoningPart({ type: "reasoning-end", id, providerMetadata: part.providerMetadata }, origin));
        }
        captured = snapshot;
      }
    }
    controller.enqueue(tagReasoningPart(part, origin, protocol));
  };
}

/** Generated OpenRouter reasoning parts each carry one visible block. Give the
 * final part the full response snapshot, including encrypted blocks, just as
 * the stream does. A response with only encrypted blocks can use its tool call. */
export function tagGeneratedReasoning(result: LanguageModelV3GenerateResult, origin?: ReasoningOrigin, protocol?: GatewayProtocol) {
  const details = origin?.providerId === "openrouter" ? result.providerMetadata?.openrouter?.reasoning_details : undefined;
  const snapshot = Array.isArray(details) && details.length
    ? result.content.filter(part => part.type === "reasoning").at(-1) ?? result.content.find(part => part.type === "tool-call")
    : undefined;
  return result.content.map(part => {
    if (part === snapshot) {
      const metadata = part.providerMetadata;
      part = { ...part, providerMetadata: { ...metadata, openrouter: { ...metadata?.openrouter, reasoning_details: details } } };
    }
    return tagReasoningPart(part, origin, protocol);
  });
}

export function withoutReasoningReplay(options?: SharedV3ProviderOptions, keepDetails = false): SharedV3ProviderOptions | undefined {
  if (!options) return options;
  // Responses item IDs and ciphertext must come from a validated reasoning
  // part. Discard references attached to text, tools or untrusted UI history.
  const { riaReasoning: _origin, openai: _openai, ...rest } = options;
  if (rest.riaDisplay?.phase !== undefined) {
    const { phase: _phase, ...display } = rest.riaDisplay;
    if (Object.keys(display).length) rest.riaDisplay = display;
    else delete rest.riaDisplay;
  }
  // The Messages adapter alone keeps verified blocks for its next tool
  // step. Keep them out of SDK step history as well as persisted messages.
  if (rest.anthropic?.signature !== undefined || rest.anthropic?.redactedData !== undefined) {
    const { signature: _signature, redactedData: _data, ...anthropic } = rest.anthropic;
    if (Object.keys(anthropic).length) rest.anthropic = anthropic;
    else delete rest.anthropic;
  }
  if (!keepDetails && rest.openrouter?.reasoning_details !== undefined) {
    const { reasoning_details: _details, ...openrouter } = rest.openrouter;
    if (Object.keys(openrouter).length) rest.openrouter = openrouter;
    else delete rest.openrouter;
  }
  return Object.keys(rest).length ? rest : undefined;
}

type ConnectionTag = (responseId: string, providerId: ProviderId) => string | undefined;

/** Legacy text phases are public labels. Private reasoning and signatures
 * need a response bound to the credential that will receive them. */
export function matchesReplayCredential(item: ReasoningReplay | z.infer<typeof textPhaseSchema>, connectionTag?: ConnectionTag) {
  if (!connectionTag) return true;
  const { origin } = item;
  if (!origin.connectionTag) return "phase" in item;
  return !!origin.responseId && origin.connectionTag === connectionTag(origin.responseId, origin.providerId);
}

/** Keep the assistant's text and tool sequence while projecting its provider-specific reasoning. */
export function projectReasoning<Message extends ModelMessage | LanguageModelV3Prompt[number]>(messages: Message[], ref?: ModelRef,
  toProvider = false, connectionTag?: ConnectionTag): Message[] {
  return messages.flatMap(message => {
    if (message.role === "tool") {
      const content = message.content.map(part => "providerOptions" in part && part.providerOptions
        ? { ...part, providerOptions: withoutReasoningReplay(part.providerOptions) } : part);
      return [{ ...message, content, providerOptions: withoutReasoningReplay(message.providerOptions) } as Message];
    }
    if (message.role !== "assistant") return [message];
    const providerOptions = withoutReasoningReplay(message.providerOptions);
    if (typeof message.content === "string") return [{ ...message, providerOptions }];
    const responses = new Map<string, { reasoning?: JSONArray; tool?: JSONArray }>();
    const encryptedItems = new Set<string>();
    if (ref?.providerId === "openai") {
      for (const part of message.content) {
        if (part.type !== "reasoning" || !part.providerOptions?.openai?.reasoningEncryptedContent) continue;
        const replay = readReasoningReplay(part.providerOptions);
        if (replay?.openai?.reasoningEncryptedContent && canReplayReasoning(replay, ref) && matchesReplayCredential(replay, connectionTag)) {
          encryptedItems.add(replay.origin.responseId + ":" + replay.openai.itemId);
        }
      }
    }
    const content = message.content.flatMap(part => {
      const options = "providerOptions" in part ? part.providerOptions : undefined;
      const phase = part.type === "text" && readTextPhase(options);
      if (phase && canReplayReasoning(phase, ref) && matchesReplayCredential(phase, connectionTag)) {
        return [{ ...part, providerOptions: textPhaseMetadata(phase, toProvider) }];
      }
      const replay = part.type === "reasoning" || part.type === "tool-call" ? readReasoningReplay(options, part.type) : undefined;
      const compatible = replay && canReplayReasoning(replay, ref) && matchesReplayCredential(replay, connectionTag);
      if (part.type === "reasoning" && !compatible) return [];
      if (part.type === "reasoning" && compatible && replay?.openai) {
        // The SDK merges summaries by item ID. Never join an orphaned
        // summary to an unrelated response that happened to reuse the ID.
        if (!encryptedItems.has(replay.origin.responseId + ":" + replay.openai.itemId)) return [];
        return [{ ...part, providerOptions: toProvider ? { openai: replay.openai } : reasoningReplayMetadata(replay) }];
      }
      if (!options || (compatible && !toProvider)) return [part];
      if (compatible && replay?.details && replay.origin.responseId) {
        const id = replay.origin.responseId;
        const response = responses.get(id) ?? {};
        // These arrays are cumulative within one response. The final reasoning
        // snapshot can contain signatures that were absent on the tool call.
        if (part.type === "reasoning") response.reasoning = replay.details;
        if (part.type === "tool-call") response.tool = replay.details;
        responses.set(id, response);
      }
      return [{ ...part, providerOptions: withoutReasoningReplay(options, compatible) }];
    });
    // Step compaction tracks message positions across model switches. Keep
    // empty slots until the step renderer filters them from the actual prompt.
    if (!content.length && toProvider) return [];
    const details = Array.from(responses.values()).flatMap(response => response.reasoning ?? response.tool ?? []);
    return [{ ...message, content, providerOptions: details.length ? { ...providerOptions, openrouter: { ...providerOptions?.openrouter, reasoning_details: details } } : providerOptions } as Message];
  });
}
