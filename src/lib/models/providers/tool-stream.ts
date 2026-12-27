import type { LanguageModelV3StreamPart as Part } from "@ai-sdk/provider";
import { completedGeneration } from "../response-finish";

type Delta = { index?: number; id?: string; function?: { name?: string; arguments?: string } };
type Chunk = { choices?: { delta?: {
  tool_calls?: Delta[]; content?: string; reasoning?: string; reasoning_content?: string; images?: unknown[];
  reasoning_details?: { type?: string; text?: string; summary?: string; data?: string }[];
}; finish_reason?: string }[] };

/** Both providers can send an action before a preview can be displayed.
 * That first fragment ends retry eligibility, even on a broken connection. */
export function toolStreamGuard(provider: string, includeRawChunks = false) {
  if (provider !== "openrouter" && provider !== "deepseek") return;
  const gateway = provider === "openrouter" ? openRouterStreamGuard() : undefined;
  let receivedInput = false;
  let encryptedReasoning = false;
  return {
    get receivedOutput() { return receivedInput || !!gateway?.invalid; },
    // Encrypted reasoning is model output even when the SDK emits no
    // visible delta. Only a tool fragment prevents a text continuation.
    get preventsRetry() { return this.receivedOutput || encryptedReasoning; },
    get callOrder() { return gateway?.order; },
    accept(part: Part) {
      if (part.type === "raw") {
        const chunk = part.rawValue as Chunk;
        const delta = chunk?.choices?.[0]?.delta;
        receivedInput ||= !!delta?.tool_calls?.length;
        const details = delta?.reasoning_details;
        encryptedReasoning ||= Array.isArray(details) && details.some(item => item?.type === "reasoning.encrypted" && !!item.data);
        gateway?.observe(chunk);
        return includeRawChunks ? part : null;
      }
      return gateway ? gateway.accept(part) : part;
    },
  };
}

/**
 * The gateway numbers calls by index. Its adapter assigns one input ID
 * per index, but can publish a call as soon as its JSON parses, again on
 * trailing whitespace, or substitute {} for an incomplete argument at EOF.
 * Preserve previews. Require the complete wire arguments before dispatch.
 */
function openRouterStreamGuard() {
  const inputs = new Map<number, { name: string; id?: string; input: string }>();
  const closed = new Set<string>();
  const calls = new Map<string, Map<string, number>>();
  let position = 0;
  let order: number[] | undefined;
  const key = (name: string, input: string) => name + "\0" + (input.trim() || "{}");
  let lastIndex = -1;
  let invalid = false;
  let end: string | undefined;
  function observe(chunk: Chunk) {
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    const { delta, finish_reason: reason } = choice;
    if (end && ((reason && end !== reason) || delta?.content || delta?.reasoning || delta?.reasoning_content
      || delta?.images?.length || delta?.tool_calls?.length
      || (Array.isArray(delta?.reasoning_details) && delta.reasoning_details.some(item => item?.text || item?.summary)))) invalid = true;
    if (reason) end = reason;
    if (delta?.tool_calls == null) return;
    if (!Array.isArray(delta.tool_calls)) { invalid = true; return; }
    for (const call of delta.tool_calls) {
      if (!call || typeof call !== "object"
        || (call.function?.name != null && typeof call.function.name !== "string")
        || (call.function?.arguments != null && typeof call.function.arguments !== "string")) {
        invalid = true;
        continue;
      }
      const index = call.index ?? lastIndex;
      const name = call.function?.name;
      // The adapter also accepts one unnumbered function. It uses the
      // most recent index for fragments, or -1 until given an index.
      if (!Number.isSafeInteger(index) || (call.index != null && (index < 0 || inputs.has(-1)))) {
        invalid = true;
        continue;
      }
      lastIndex = Math.max(index, lastIndex);
      const current = inputs.get(index) ?? { name: name ?? "", id: call.id, input: "" };
      if ((name && name !== current.name) || (call.id && current.id && call.id !== current.id)) invalid = true;
      if (call.id && !current.id) current.id = call.id;
      current.input += call.function?.arguments ?? "";
      inputs.set(index, current);
    }
  }
  function matchInOrder() {
    // A later action can finish parsing before a write it depends on.
    // Match each argument once, retaining distinct adapter IDs when the
    // provider reuses an ID or two calls have identical arguments.
    const matched: number[] = [];
    for (const [, { name, input, id }] of [...inputs].sort(([a], [b]) => a - b)) {
      const signature = key(name, input);
      const group = calls.get(signature);
      if (!group) return false;
      const keyId = id && group.has(id) ? id : group.keys().next().value;
      if (keyId === undefined) return false;
      matched.push(group.get(keyId)!);
      group.delete(keyId);
      if (!group.size) calls.delete(signature);
    }
    if (matched.length !== position) return false;
    order = matched;
    return true;
  }
  function accept(part: Part): Part | null {
    switch (part.type) {
      case "tool-input-start":
        closed.delete(part.id);
        break;
      case "tool-input-delta":
      case "tool-input-end":
        if (closed.has(part.id)) return null;
        break;
      case "tool-call":
        if (!part.providerExecuted) {
          if (closed.has(part.toolCallId)) return null;
          closed.add(part.toolCallId);
          const signature = key(part.toolName, part.input);
          const group = calls.get(signature) ?? new Map<string, number>();
          group.set(part.toolCallId, position++);
          calls.set(signature, group);
        }
        break;
      case "finish":
        if (invalid || (inputs.size > 0 && completedGeneration(part.finishReason.unified) && !matchInOrder())) {
          return { ...part, finishReason: { unified: "error", raw: "invalid-tool-stream" } };
        }
    }
    return part;
  }
  return { accept, observe, get invalid() { return invalid; }, get order() { return order; } };
}
