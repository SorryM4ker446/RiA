import type { LanguageModelV3FinishReason, LanguageModelV3GenerateResult, LanguageModelV3StreamPart as Part, SharedV3ProviderMetadata } from "@ai-sdk/provider";
import { refusalFinish } from "../response-finish";

type Position = { id?: string; index?: number };
type Detail = Position & { type?: string; text?: unknown; summary?: unknown };
type Fields = { reasoning_content?: unknown; reasoning?: unknown; reasoning_details?: Detail[]; refusal?: unknown; content?: unknown };
type Output = { enqueue(part: Part): void };

// Normalize explicitly visible gateway blocks into the array dialect the
// compatible SDK understands. Leave opaque blocks and ordinary text alone.
export function normalizeChatBlocks(value: unknown) {
  if (!Array.isArray(value)) return;
  for (const [index, block] of value.entries()) {
    if (block?.type === "output_text" && typeof block.text === "string") {
      value[index] = { ...block, type: "text" };
      continue;
    }
    const text = block?.type === "thinking" ? block.thinking : block?.type === "reasoning" ? block.text : undefined;
    if (typeof text === "string") value[index] = { ...block, type: "thinking", thinking: [{ type: "text", text }] };
  }
}

// These are alternate encodings of the same output. Prefer typed, visible
// blocks. Opaque data and signatures are never a source of display text.
function visible(value: Fields | undefined) {
  const blocks: (Position & { text: string; summary: boolean })[] = [];
  if (!value) return blocks;
  const details = Array.isArray(value.reasoning_details) ? value.reasoning_details : [];
  for (const item of details) {
    if (item?.type === "reasoning.summary" && typeof item.summary === "string" && item.summary) {
      blocks.push({ text: item.summary, summary: true, id: item.id, index: item.index });
    }
    if (item?.type === "reasoning.text" && typeof item.text === "string" && item.text) blocks.push({ text: item.text, summary: false });
  }
  if (!blocks.length) {
    const alias = [value.reasoning_content, value.reasoning].find(text => typeof text === "string" && text);
    if (typeof alias === "string") blocks.push({ text: alias, summary: false });
  }
  return blocks;
}

function label(summary: boolean) {
  return summary ? { riaDisplay: { reasoning: "summary" } } : undefined;
}

export function generatedChatContent(result: LanguageModelV3GenerateResult, router: boolean) {
  const body = result.response?.body as { choices?: { message?: Fields }[] } | undefined;
  const message = body?.choices?.[0]?.message;
  const blocks = visible(message);
  const refusal = typeof message?.refusal === "string" && message.refusal;
  if (!blocks.length && !refusal) return result;
  // A separate thinking block in message.content is independent of the
  // top-level field. Only replace the SDK's copy of that field.
  const content = result.content.slice();
  const first = content[0];
  if (router && first?.type === "reasoning" && first.providerMetadata?.openrouter) {
    // Preserve each native block's label even when the final part later
    // receives the cumulative snapshot needed for tool replay.
    for (const [i, block] of blocks.entries()) {
      const part = content[i];
      if (block.summary && part?.type === "reasoning") content[i] = { ...part, providerMetadata: { ...part.providerMetadata, ...label(true) } };
    }
  } else if (blocks.length) {
    const alias = router ? message?.reasoning : message?.reasoning_content ?? message?.reasoning;
    const existing = first?.type === "reasoning" && first.text === alias;
    content.splice(0, existing ? 1 : 0, ...blocks.map(block => ({
      type: "reasoning" as const, text: block.text, providerMetadata: label(block.summary),
    })));
  }
  if (router && refusal) {
    const action = content.findIndex(part => part.type !== "text" && part.type !== "reasoning");
    content.splice(action < 0 ? content.length : action, 0, { type: "text", text: refusal });
  }
  return { ...result, content, finishReason: refusal ? refusalFinish(result.finishReason) : result.finishReason };
}

/** A second stretch of text after thinking must start a new UI part.
 * Reusing the open part would append it before the intervening reasoning. */
export function chatContentStream(router = false) {
  let active: "reasoning" | "text" | undefined;
  let section: Position | undefined;
  let count = 0, id = "", summary = true, copies = 0;
  let refused = false, refusalSuffix = "";
  function end(output: Output, metadata?: SharedV3ProviderMetadata) {
    if (!active) return;
    // OpenRouter attaches the whole response's replay details here. The
    // current block can be plain thinking after a summary, or vice versa.
    const display = active === "reasoning" && (summary || metadata?.openrouter)
      ? { ...metadata, riaDisplay: { reasoning: summary ? "summary" : "full" } } : metadata;
    output.enqueue({ type: active === "reasoning" ? "reasoning-end" : "text-end", id,
      providerMetadata: display });
    active = undefined;
    section = undefined;
  }
  function append(type: "text" | "reasoning", delta: string, output: Output, isSummary = false, metadata?: SharedV3ProviderMetadata) {
    if (active !== type || summary !== isSummary) {
      end(output);
      active = type;
      id = type + "-" + count++;
      summary = isSummary;
      output.enqueue({ type: type === "text" ? "text-start" : "reasoning-start", id, providerMetadata: label(summary) });
    }
    output.enqueue({ type: type === "text" ? "text-delta" : "reasoning-delta", id, delta, providerMetadata: metadata ?? label(summary) });
  }
  return {
    end, append,
    finish: (reason: LanguageModelV3FinishReason) => refused ? refusalFinish(reason) : reason,
    // Some SDKs stop emitting reasoning once text has started, or only
    // report one of the formats. Use a single source for each native delta.
    add(delta: Fields | undefined, output: Output) {
      const blocks = visible(delta);
      // The router SDK can expand structured details into several deltas.
      // The compatible SDK emits at most one alias, then the content array.
      copies = !blocks.length ? 0 : router ? Infinity : Number(Boolean(delta?.reasoning_content ?? delta?.reasoning));
      for (const block of blocks) {
        // A chunk can omit one of the identifiers or carry the tail of
        // one summary and the beginning of the next in the same array.
        if (section && (block.id && section.id && block.id !== section.id
          || block.index != null && section.index != null && block.index !== section.index)) end(output);
        append("reasoning", block.text, output, block.summary);
        if (block.summary) section = { id: block.id ?? section?.id, index: block.index ?? section?.index };
      }
      // The compatible SDK emits refusal as text. The router SDK skips it.
      if (typeof delta?.refusal === "string" && delta.refusal) {
        refused = true;
        if (!router) return;
        if (delta.content) refusalSuffix = delta.refusal;
        else append("text", delta.refusal, output);
      }
    },
    consume(part: Part, output: Output) {
      switch (part.type) {
        case "reasoning-start": case "text-start": return true;
        case "reasoning-delta":
          if (copies > 0) copies--;
          else append("reasoning", part.delta, output, false, part.providerMetadata);
          return true;
        case "text-delta":
          append("text", part.delta + refusalSuffix, output, false, part.providerMetadata);
          refusalSuffix = "";
          return true;
        case "reasoning-end": case "text-end":
          if (active === (part.type === "reasoning-end" ? "reasoning" : "text")) end(output, part.providerMetadata);
          return true;
        case "finish": end(output);
      }
      return false;
    },
  };
}
