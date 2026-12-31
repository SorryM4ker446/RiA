import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { LanguageModelV3CallOptions as Request, LanguageModelV3Content, LanguageModelV3GenerateResult,
  LanguageModelV3Prompt as Prompt, LanguageModelV3StreamPart as Part } from "@ai-sdk/provider";
import type { ModelRef } from "../preferences-schema";

type Assistant = Extract<Prompt[number], { role: "assistant" }>;
type Block = Assistant["content"][number];
type Reasoning = Extract<Block, { type: "reasoning" }>;
type Insert = { at: number; part: Reasoning };
type Receipt = {
  prefix: string;
  offset: number;
  visible: unknown[];
  inserts: Map<number, Insert[]>;
};

// Retain no copy of the user's prompt, attachments or tool results. A changed
// prefix (including a new tool set or thinking mode) invalidates the whole run.
function prefix(ref: ModelRef, params: Request, length: number) {
  // Hash file bytes before JSON serialization. Buffer and Uint8Array may
  // represent the same attachment and both expand substantially in JSON.
  const prompt = params.prompt.slice(0, length).map(message => {
    if (message.role !== "user" && message.role !== "assistant") return message;
    return { ...message, content: message.content.map(part => part.type === "file" && part.data instanceof Uint8Array
      ? { ...part, data: { sha256: createHash("sha256").update(part.data).digest("hex") } } : part) };
  });
  return createHash("sha256").update(JSON.stringify([
    ref.providerId, ref.modelId, params.providerOptions?.anthropic, params.tools, prompt,
  ])).digest("hex");
}

function visible(part: Block) {
  if (part.type === "text") return ["text", part.text];
  if (part.type === "tool-call") return ["tool", part.toolCallId, part.toolName, part.input];
}

function kind(part: LanguageModelV3Content) {
  if (part.type === "tool-call") return "tool_use";
  if (part.type === "reasoning") return part.providerMetadata?.anthropic?.redactedData !== undefined
    ? "redacted_thinking" : "thinking";
  return part.type;
}

function matches(receipt: Receipt, ref: ModelRef, params: Request) {
  const assistant = params.prompt[receipt.offset];
  if (assistant?.role !== "assistant" || !isDeepStrictEqual(assistant.content.map(visible), receipt.visible)) return false;
  const pending = new Map(assistant.content.flatMap(part => part.type === "tool-call" ? [[part.toolCallId, part.toolName] as const] : []));
  for (const message of params.prompt.slice(receipt.offset + 1)) {
    if (message.role !== "tool") return false;
    for (const part of message.content) {
      if (part.type !== "tool-result" || pending.get(part.toolCallId) !== part.toolName || !pending.delete(part.toolCallId)) return false;
    }
  }
  return !pending.size && receipt.prefix === prefix(ref, params, receipt.offset);
}

/** Ephemeral, one observed SDK request and its tool steps. Signed blocks
 * never enter UI messages, persisted history, another gateway or a new user turn. */
export function anthropicToolHistory() {
  let last: Receipt | undefined;
  return (ref: ModelRef, params: Request) => {
    if (ref.providerId !== "anthropic") { last = undefined; return; }
    if (last && !matches(last, ref, params)) last = undefined;
    const inserts = new Map(last?.inserts);
    const prompt = params.prompt.slice();
    for (const [index, blocks] of inserts) {
      const assistant = prompt[index] as Assistant;
      const content = assistant.content.slice();
      for (const { at, part } of blocks) content.splice(at, 0, part);
      prompt[index] = { ...assistant, content };
    }
    const offset = prompt.length;
    const publish = (parts: LanguageModelV3Content[]) => {
      const items: unknown[] = [], blocks: Insert[] = [];
      let tools = 0;
      for (const [at, part] of parts.entries()) {
        if (part.type === "reasoning") {
          const { signature, redactedData } = part.providerMetadata?.anthropic ?? {};
          if (typeof signature === "string" && signature && redactedData === undefined) {
            blocks.push({ at, part: { type: "reasoning", text: part.text, providerOptions: { anthropic: { signature } } } });
          } else if (typeof redactedData === "string" && redactedData && !part.text && signature === undefined) {
            blocks.push({ at, part: { type: "reasoning", text: "", providerOptions: { anthropic: { redactedData } } } });
          } else return;
        } else if (part.type === "text") items.push(visible(part));
        else if (part.type === "tool-call" && !part.providerExecuted) {
          try { items.push(visible({ ...part, input: JSON.parse(part.input) })); }
          catch { return; }
          tools++;
        } else return;
      }
      if (!tools || !blocks.length && !inserts.size) return;
      if (blocks.length) inserts.set(offset, blocks);
      last = { prefix: prefix(ref, params, offset), offset, visible: items, inserts };
    };
    // The SDK parses the text, arguments, signatures and opaque redactions.
    // Native block positions let us verify completeness even when tool calls
    // are emitted together at message_stop.
    const order: { type: string; id?: string }[] = [];
    const calls = new Map<string, Extract<LanguageModelV3Content, { type: "tool-call" }>>();
    const content = new Map<string, Extract<LanguageModelV3Content, { type: "text" | "reasoning" }>>();
    let valid = true, model: string | undefined;
    return {
      prompt,
      generated(result: LanguageModelV3GenerateResult) {
        const body = result.response?.body as { content?: { type?: string }[]; stop_reason?: string } | undefined;
        if (result.response?.modelId === ref.modelId && result.finishReason.unified === "tool-calls"
          && body?.stop_reason === "tool_use" && Array.isArray(body.content) && body.content.length === result.content.length
          && body.content.every((item, i) => item?.type === kind(result.content[i]))) publish(result.content);
      },
      raw(value: unknown) {
        const event = value as { type?: string; message?: { model?: string; content?: unknown[] }; index?: number; content_block?: { type: string; id?: string } };
        if (event?.type === "message_start") {
          model = event.message?.model;
          if (event.message?.content?.length) valid = false;
        } else if (event?.type === "content_block_start") {
          if (!event.content_block || event.index !== order.length) valid = false;
          else order.push({ type: event.content_block.type, id: event.content_block.id });
        }
      },
      observe(part: Part) {
        if (part.type === "tool-call") {
          if (calls.has(part.toolCallId)) valid = false;
          calls.set(part.toolCallId, part);
        } else if (part.type === "text-start" || part.type === "reasoning-start") {
          if (content.has(part.id)) valid = false;
          content.set(part.id, { type: part.type === "text-start" ? "text" : "reasoning", text: "", providerMetadata: part.providerMetadata });
        } else if (part.type === "text-delta" || part.type === "reasoning-delta") {
          const block = content.get(part.id);
          if (!block) { valid = false; return; }
          block.text += part.delta;
          if (part.providerMetadata?.anthropic) block.providerMetadata = part.providerMetadata;
        }
      },
      completed() {
        if (!valid || model !== ref.modelId || order.length !== calls.size + content.size) return;
        const parts: LanguageModelV3Content[] = [];
        for (const [index, slot] of order.entries()) {
          const block = slot.type === "tool_use" ? calls.get(slot.id ?? "") : content.get(String(index));
          if (!block || kind(block) !== slot.type) return;
          parts.push(block);
        }
        publish(parts);
      },
    };
  };
}
