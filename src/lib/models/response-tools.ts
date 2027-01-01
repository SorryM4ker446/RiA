import { randomUUID } from "node:crypto";
import type { LanguageModelV3Content, LanguageModelV3GenerateResult, LanguageModelV3Prompt, LanguageModelV3StreamPart as Part } from "@ai-sdk/provider";
import type { GatewayProtocol } from "../../../electron/model-providers";
import { responseFinish, withReportedCost } from "./response-finish";
import { isParsableJson } from "@ai-sdk/provider-utils";
import { identifierSchema } from "@/lib/server/identifier";

export type LocalToolBatch = "none" | "complete" | "incomplete";

/** A missing name or broken JSON invalidates the whole local batch. The
 * SDK treats empty input as {} and validates complete inputs per tool. */
export function inspectToolBatch(batch: LocalToolBatch, part: Part | LanguageModelV3Content): LocalToolBatch {
  if (batch === "incomplete" || part.type !== "tool-call" || part.providerExecuted) return batch;
  if (!part.toolCallId?.trim() || !part.toolName?.trim() || typeof part.input !== "string"
    || (part.input.trim() && !isParsableJson(part.input))) return "incomplete";
  return "complete";
}

/** Text samples and real chat must agree about a stop containing actions. */
export function checkedGeneration(protocol: GatewayProtocol, result: LanguageModelV3GenerateResult) {
  const batch = result.content.reduce<LocalToolBatch>(inspectToolBatch, "none");
  return { ...withReportedCost(result), finishReason: responseFinish(protocol, result.finishReason, batch) };
}

export function reserveToolIds(prompt: LanguageModelV3Prompt, used: Set<string>) {
  for (const message of prompt) if (message.role === "assistant" || message.role === "tool") {
    for (const part of message.content) if ("toolCallId" in part) used.add(part.toolCallId);
  }
}

export function distinguishToolCalls(used: Set<string>) {
  type Call = { stable: string; toolName?: string; ended?: boolean; called: boolean; resolved: boolean };
  const responseIds = new Map<string, Call[]>();
  const start = (id: string, toolName?: string): Call => {
    let stable = identifierSchema.safeParse(id).success ? id : `call_${randomUUID()}`;
    while (used.has(stable)) stable = `call_${randomUUID()}`;
    used.add(stable);
    const calls = responseIds.get(id) ?? [];
    const call = { stable, toolName, called: false, resolved: false };
    calls.push(call);
    responseIds.set(id, calls);
    return call;
  };
  return <T extends Part | LanguageModelV3Content>(part: T): T => {
    switch (part.type) {
      case "tool-input-start":
        return { ...part, id: start(part.id, part.toolName).stable };
      case "tool-input-delta":
        return { ...part, id: (responseIds.get(part.id)?.at(-1) ?? start(part.id)).stable };
      case "tool-input-end": {
        const call = responseIds.get(part.id)?.find(item => !item.ended) ?? start(part.id);
        call.ended = true;
        return { ...part, id: call.stable };
      }
      case "tool-call": {
        // An adapter may emit every input before its batch of calls. If it
        // reuses an id, match by name and then in emission order.
        const calls = responseIds.get(part.toolCallId);
        const call = calls?.find(item => !item.called && item.toolName === part.toolName)
          // A streamed preview may have only the first fragment of the name.
          ?? calls?.find(item => !item.called)
          ?? start(part.toolCallId, part.toolName);
        call.called = true;
        call.toolName = part.toolName;
        return { ...part, toolCallId: call.stable };
      }
      case "tool-result":
      case "tool-approval-request": {
        const calls = responseIds.get(part.toolCallId);
        const call = calls?.find(item => item.called && !item.resolved && (part.type === "tool-approval-request" || item.toolName === part.toolName))
          ?? calls?.at(-1) ?? start(part.toolCallId);
        if (part.type !== "tool-result" || !part.preliminary) call.resolved = true;
        return { ...part, toolCallId: call.stable };
      }
      default:
        return part;
    }
  };
}
