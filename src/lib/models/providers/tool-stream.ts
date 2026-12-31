import type { LanguageModelV3CallOptions, LanguageModelV3FinishReason, LanguageModelV3StreamPart as Part } from "@ai-sdk/provider";
import type { GatewayProtocol } from "../../../../electron/model-providers";
import { completedGeneration, reportedCost, sdkProtocol, withReportedCost } from "../response-finish";
import { messagesStreamError } from "./messages-failure";
import { failedResponseEvent, responsesStreamError } from "./responses-failure";

type Delta = {
  index?: number; id?: string | null; type?: string | null;
  function?: { name?: string | null; arguments?: string | null } | null;
};
type Chunk = { id?: string; choices?: { index?: number; delta?: {
  tool_calls?: Delta[]; content?: string; refusal?: string; reasoning?: string; reasoning_content?: string; images?: unknown[];
  reasoning_details?: { type?: string; text?: string; summary?: string; data?: string }[];
}; finish_reason?: string }[] };

/** A provider can send an action before a preview can be displayed.
 * That first fragment ends retry eligibility, even on a broken connection. */
export function toolStreamGuard(provider: string, includeRawChunks = false, protocol = sdkProtocol(provider)) {
  if (!protocol) return;
  const guard = protocol === "chat-completions" ? chatStreamGuard(includeRawChunks)
    : eventStreamGuard(protocol, includeRawChunks, !!sdkProtocol(provider));
  let transport: ReadableStreamDefaultReader<Part> | undefined;
  return Object.assign(guard, {
    // The observer starts this read immediately before cancellation. Reading
    // from the transformed stream would discard an already queued receipt.
    readReceipt() { return transport?.read().catch(() => undefined); },
    transform(stream: ReadableStream<Part>, tools?: LanguageModelV3CallOptions["tools"], onRaw?: (event: unknown) => void) {
      // Both chat SDKs can publish a call as soon as the arguments parse
      // and lose later name fragments. Assemble local actions from the
      // indexed wire deltas, keeping SDK reasoning, usage and errors.
      const router = provider === "openrouter";
      const indexed = protocol === "chat-completions" && (router || provider.endsWith(".chat"))
        ? indexedToolCalls(tools, router) : undefined;
      let metadata: Extract<Part, { type: "tool-call" }>["providerMetadata"];
      const reader = transport = stream.getReader();
      let cancelled = false;
      let finished = false;
      // Do not prefetch an extra event after an error. The observer owns
      // cancellation and can decide whether to read a trailing receipt.
      return new ReadableStream<Part>({
        async pull(controller) {
          let emitted = false;
          const output = { enqueue(part: Part) { emitted = true; controller.enqueue(part); } };
          while (!emitted) {
            let item: ReadableStreamReadResult<Part>;
            try { item = await reader.read(); }
            catch (error) { reader.releaseLock(); throw error; }
            if (cancelled) return;
            if (item.done) { reader.releaseLock(); controller.close(); return; }
            const part = item.value;
            if (part.type === "raw") onRaw?.(part.rawValue);
            const accepted = guard.accept(part);
            // Messages emits finish at message_stop, before transport EOF.
            // A late raw event may have no corresponding normalized event.
            if (finished && guard.invalid) {
              if (accepted?.type === "raw") output.enqueue(accepted);
              output.enqueue({ type: "error", error: new Error("Invalid provider stream trailer") });
              return;
            }
            if (part.type === "finish") finished = true;
            if (indexed) {
              if (part.type === "raw") {
                const calls = (part.rawValue as Chunk)?.choices?.[0]?.delta?.tool_calls;
                if (accepted) output.enqueue(accepted);
                if (Array.isArray(calls) && !guard.invalid) indexed.add(calls, output);
                continue;
              }
              if ((!router || indexed.received) && (part.type === "tool-input-start" || part.type === "tool-input-delta"
                || part.type === "tool-input-end" || (part.type === "tool-call" && !part.providerExecuted))) {
                if (part.type === "tool-call") metadata ??= part.providerMetadata;
                continue;
              }
              if (accepted?.type === "finish") {
                output.enqueue({ ...accepted, finishReason: indexed.finish(output, accepted.finishReason, metadata) });
                return;
              }
            }
            if (accepted) output.enqueue(accepted);
          }
        },
        async cancel(reason) {
          cancelled = true;
          try { await reader.cancel(reason); } finally { reader.releaseLock(); }
        },
      }, { highWaterMark: 0 });
    },
  });
}

function chatStreamGuard(includeRawChunks: boolean) {
  let receivedInput = false;
  let encryptedReasoning = false;
  let invalid = false;
  let responseId: string | undefined, choiceIndex: number | undefined;
  let mixed = false;
  let cost: number | undefined;
  let end: string | undefined;
  return {
    get invalid() { return invalid; },
    get receivedOutput() { return receivedInput || invalid; },
    // Encrypted reasoning is model output even when the SDK emits no
    // visible delta. Only a tool fragment prevents a text continuation.
    get preventsRetry() { return this.receivedOutput || encryptedReasoning; },
    callOrder: undefined,
    failedResponse: undefined,
    accept(part: Part): Part | null {
      if (part.type === "raw") {
        const chunk = part.rawValue as Chunk;
        const choice = chunk?.choices?.[0];
        const delta = choice?.delta;
        const reason = choice?.finish_reason;
        const details = delta?.reasoning_details;
        // Tool indices are local to a choice in a single completion. A
        // different completion cannot supply the rest of its arguments.
        if (choice && !end) {
          if (chunk.id && responseId && chunk.id !== responseId) mixed = true;
          if (choice.index != null && choiceIndex != null && choice.index !== choiceIndex) mixed = true;
          responseId ||= chunk.id;
          choiceIndex ??= choice.index;
        }
        // A final usage-only chunk can follow the last choice. A receipt
        // naming a different completion cannot price this one.
        if (!mixed && (!chunk?.id || chunk.id === responseId)) cost = reportedCost(chunk) ?? cost;
        // Empty usage chunks and signature-only trailers carry no new output.
        if (end && (reason || delta?.content || delta?.refusal || delta?.reasoning || delta?.reasoning_content
          || delta?.images?.length || delta?.tool_calls?.length
          || (Array.isArray(details) && details.some(item => item?.text || item?.summary)))) invalid = true;
        if (reason) end = reason;
        if (delta?.tool_calls != null && !Array.isArray(delta.tool_calls)) invalid = true;
        receivedInput ||= !!delta?.tool_calls?.length;
        if (receivedInput && mixed) invalid = true;
        encryptedReasoning ||= Array.isArray(details) && details.some(item => item?.type === "reasoning.encrypted" && !!item.data);
        return includeRawChunks ? part : null;
      }
      if (part.type === "finish" && !mixed) part = withReportedCost(part, cost);
      if (part.type === "finish" && (invalid || (receivedInput && completedGeneration(part.finishReason.unified)
        && (!end || end !== part.finishReason.raw)))) {
        return { ...part, finishReason: { unified: "error", raw: "invalid-tool-stream" } };
      }
      return part;
    },
  };
}

type Output = { enqueue(part: Part): void };
type PendingCall = { id: string; wireId?: string; name: string; input: string[]; started: boolean };

/** Chat Completions fragments belong to an index, even when names split,
 * IDs repeat or a later call finishes before an earlier one. */
export function indexedToolCalls(tools: LanguageModelV3CallOptions["tools"], router = false) {
  const calls = new Map<number, PendingCall>();
  const ids = new Set<string>();
  let failure: string | undefined;
  // The UI fixes the tool type at input-start. An exact name can still
  // be a prefix of another offered tool, and arguments can arrive first.
  const names = (tools ?? []).filter(tool => tool.type === "function").map(tool => tool.name).sort();
  const completeNames = new Set(names.filter((name, i) => !names[i + 1]?.startsWith(name)));
  function start(call: PendingCall, controller: Output) {
    controller.enqueue({ type: "tool-input-start", id: call.id, toolName: call.name });
    call.started = true;
    for (const delta of call.input) controller.enqueue({ type: "tool-input-delta", id: call.id, delta });
  }
  function append(call: Delta, controller: Output) {
    // OpenRouter also permits one unnumbered call. Without an index a
    // fragment cannot be associated safely with one of several calls.
    const index = call?.index ?? (router && calls.size <= 1 ? calls.keys().next().value ?? -1 : undefined);
    if (!call || index == null || !Number.isSafeInteger(index)
      || (call.index != null && (index < 0 || calls.has(-1))) || (call.type && call.type !== "function")
      || (call.id != null && typeof call.id !== "string")
      || (call.function?.name != null && typeof call.function.name !== "string")
      || (call.function?.arguments != null && typeof call.function.arguments !== "string")) return "invalid-tool-fragment";
    let pending = calls.get(index);
    if (!pending) {
      let id = call.id && /^[a-zA-Z0-9_-]{1,128}$/.test(call.id) ? call.id : `call-${index}`;
      while (ids.has(id)) id = `call_${crypto.randomUUID()}`;
      ids.add(id);
      pending = { id, name: "", input: [], started: false };
      calls.set(index, pending);
    }
    if (call.id && pending.wireId && pending.wireId !== call.id) return "invalid-tool-id";
    if (call.id) pending.wireId = call.id;
    const name = call.function?.name;
    if (name && !(router && name === pending.name && pending.started)) {
      if (pending.started) return "invalid-tool-name";
      pending.name += name;
    }
    if (call.function?.arguments) {
      pending.input.push(call.function.arguments);
      if (pending.started) controller.enqueue({ type: "tool-input-delta", id: pending.id, delta: call.function.arguments });
    }
    if (!pending.started && completeNames.has(pending.name)) start(pending, controller);
  }
  return {
    get size() { return calls.size; },
    get received() { return calls.size > 0 || !!failure; },
    add(fragments: Delta[], controller: Output) {
      for (const fragment of fragments) {
        failure ??= append(fragment, controller);
        if (failure) break;
      }
    },
    finish(controller: Output, reason: LanguageModelV3FinishReason,
      metadata?: Extract<Part, { type: "tool-call" }>["providerMetadata"]): LanguageModelV3FinishReason {
      for (const call of calls.values()) {
        if (!call.started && call.name.trim()) start(call, controller);
        if (call.started) controller.enqueue({ type: "tool-input-end", id: call.id });
        else if (completedGeneration(reason.unified)) failure ??= "invalid-tool-name";
      }
      if (failure) return { unified: "error", raw: failure };
      if (completedGeneration(reason.unified)) {
        for (const [, call] of [...calls].sort(([a], [b]) => a - b)) {
          controller.enqueue({ type: "tool-call", toolCallId: call.id, toolName: call.name, input: call.input.join("") || "{}",
            ...(metadata && { providerMetadata: metadata }) });
          metadata = undefined;
        }
      }
      return reason;
    },
  };
}

// Both SDKs expose native events. A normalized finish can hide an incomplete
// response or a second terminal event. Only a sealed batch may execute.
function eventStreamGuard(protocol: Exclude<GatewayProtocol, "chat-completions">, includeRawChunks: boolean, native: boolean) {
  type Call = { id: string; previewId?: string; name?: string; itemId?: string; args?: string; fragments?: string };
  type Item = { type: string; id: string; call_id: string; status?: string; name?: string; arguments?: string };
  const pending = new Map<number, Call>();
  const ended = new Map<number, Call | undefined>();
  const otherBlocks = new Map<number, string>();
  const itemIds = new Set<string>();
  const openIds = new Set<string>();
  const closed: { index: number; call: Call }[] = [];
  const published: number[] = [];
  let preview: Call | undefined;
  let responseId: string | undefined;
  let failedResponse: ReturnType<typeof failedResponseEvent>;
  let cost: number | undefined;
  let stopReason: string | undefined;
  let opened = false, receivedInput = false, reasoning = false, invalid = false, terminal = false, complete = false;
  // Native indexes are positions in content/output, including non-tool items.
  // A gateway that omits the opening event may send a relative range. Check
  // only after reordering is possible and never iterate over a supplied gap.
  function hasAllBlocks() {
    let first = opened ? 0 : Infinity, last = -1;
    for (const blocks of [ended, otherBlocks]) {
      for (const index of blocks.keys()) {
        if (!Number.isSafeInteger(index) || index < 0) return false;
        first = Math.min(first, index);
        last = Math.max(last, index);
      }
    }
    return last - first + 1 === ended.size + otherBlocks.size;
  }
  function start(index: number, call: Call) {
    receivedInput = true;
    if (!Number.isSafeInteger(index) || index < 0 || typeof call.id !== "string" || !call.id.trim()
      || pending.has(index) || ended.has(index) || otherBlocks.has(index)) invalid = true;
    preview = call;
    pending.set(index, call);
  }
  function close(index: number) {
    const call = pending.get(index);
    if (!call) { invalid = true; return; }
    preview = call;
    pending.delete(index);
    ended.set(index, call);
    // The SDK emits local calls in block completion order, sometimes all
    // at message_stop. Keep previews live and sort only the dispatch batch.
    closed.push({ index, call });
  }
  function completedItem(call: Call | undefined, item: Item | undefined) {
    const input = call?.args ?? call?.fragments;
    return call && item?.type === "function_call" && item.status === "completed" && item.id && call.itemId === item.id
      && call.id === item.call_id && call.name === item.name && (input === undefined || input === item.arguments);
  }
  function observe(value: unknown) {
    preview = undefined;
    if (!value || typeof value !== "object") return;
    if (protocol === "messages" && "type" in value && value.type === "ping") return;
    if (terminal) { invalid = true; return; }
    if (protocol === "responses") {
      const { type, output_index: index, item, response, item_id, arguments: args, delta } = value as {
        type: string; output_index: number; item_id?: string; arguments?: string; delta?: string;
        item?: Item; response?: { id?: string; status?: string; incomplete_details?: unknown; output?: Item[] };
      };
      if (response?.id) {
        if (responseId && responseId !== response.id) invalid = true;
        responseId = response.id;
      }
      if (type === "response.created") {
        if (receivedInput) invalid = true;
        opened = true;
      }
      if (item?.type === "reasoning") reasoning = true;
      if (type === "response.function_call_arguments.delta" || type === "response.function_call_arguments.done") {
        receivedInput = true;
        const call = pending.get(index);
        preview = call;
        if (!call || call.itemId !== item_id || call.args !== undefined) invalid = true;
        else if (type === "response.function_call_arguments.done") {
          if (typeof args !== "string" || (call.fragments !== undefined && call.fragments !== args)) invalid = true;
          call.args = args;
        } else if (typeof delta === "string") call.fragments = (call.fragments ?? "") + delta;
        else invalid = true;
      }
      if (item?.type === "function_call") {
        if (type === "response.output_item.added") {
          if (typeof item.id !== "string" || !item.id.trim() || itemIds.has(item.id)) invalid = true;
          itemIds.add(item.id);
          start(index, { id: item.call_id, name: item.name, itemId: item.id, fragments: item.arguments || undefined });
        }
        if (type === "response.output_item.done") {
          const call = pending.get(index);
          if (!completedItem(call, item)) invalid = true;
          if (call) call.args = item.arguments;
          close(index);
        }
      } else if (item && (type === "response.output_item.added" || type === "response.output_item.done")) {
        // A text or reasoning item cannot also own a local call's index.
        if (pending.has(index) || ended.has(index)) invalid = true;
        otherBlocks.set(index, item.type);
      }
      terminal = type === "response.completed" || type === "response.incomplete" || type === "response.failed";
      if (terminal && !invalid) cost = reportedCost(response);
      // The SDK can omit usage from its error and flush it only on EOF.
      // A mixed response cannot supply this attempt's receipt, even on EOF.
      if (type === "response.failed") failedResponse = invalid ? {} : failedResponseEvent(value);
      complete = type === "response.completed" && response?.incomplete_details == null
        && (response?.status == null || response.status === "completed");
      // Some gateways omit the final output snapshot. When present it
      // must describe the same calls that were sealed item by item.
      if (complete && response?.output != null) {
        const output = response.output;
        if (!Array.isArray(output) || output.filter(item => item?.type === "function_call").length !== ended.size) invalid = true;
        for (const [index, call] of ended) if (!completedItem(call, output[index])) invalid = true;
      } else if (complete && receivedInput && !hasAllBlocks()) invalid = true;
    } else {
      type Block = { type: string; id: string; name?: string };
      const { type, index, content_block: block, delta, message } = value as {
        type: string; index: number; content_block?: Block; delta?: { type?: string; stop_reason?: string };
        message?: { content?: Block[] };
      };
      if (type === "message_start") {
        if (receivedInput || complete) invalid = true;
        opened = true;
        // A deferred tool may arrive fully populated in the opening message.
        if (Array.isArray(message?.content)) for (const [index, part] of message.content.entries()) {
          if (part?.type !== "tool_use") continue;
          start(index, { id: part.id, name: part.name });
          close(index);
        }
        preview = undefined;
      }
      if (complete && type?.startsWith("content_block_")) invalid = true;
      if (block?.type === "thinking" || block?.type === "redacted_thinking") reasoning = true;
      if (type === "content_block_start") {
        if (block?.type === "tool_use") start(index, { id: block.id, name: block.name });
        else if (!block || pending.has(index) || ended.has(index) || otherBlocks.has(index)) invalid = true;
        else otherBlocks.set(index, block.type);
      }
      if (type === "content_block_delta") {
        preview = pending.get(index);
        const other = otherBlocks.get(index);
        const json = !!preview || other === "server_tool_use" || other === "mcp_tool_use";
        if ((delta?.type === "input_json_delta") !== json || ended.has(index)) invalid = true;
      }
      if (type === "content_block_stop") {
        if (pending.has(index)) close(index);
        else if (!otherBlocks.delete(index)) invalid = true;
        else ended.set(index, undefined);
      }
      if (type === "message_delta" && delta?.stop_reason) {
        if (complete) invalid = true;
        if (!invalid) cost = reportedCost(value);
        stopReason = delta.stop_reason;
        complete = true;
      }
      terminal = type === "message_stop";
      if (terminal && receivedInput && (otherBlocks.size || !hasAllBlocks())) invalid = true;
    }
  }
  return {
    get invalid() { return invalid; },
    get receivedOutput() { return receivedInput || invalid; },
    get preventsRetry() { return this.receivedOutput || reasoning; },
    get failedResponse() { return failedResponse; },
    get callOrder() {
      return published.length ? published.map((index, position) => ({ index, position }))
        .sort((a, b) => a.index - b.index).map(entry => entry.position) : undefined;
    },
    accept(part: Part): Part | null {
      if (protocol === "messages" && part.type === "error") return { type: "error", error: messagesStreamError(part.error) };
      if (failedResponse && part.type === "error") return { type: "error", error: responsesStreamError(part.error, failedResponse) };
      if (part.type === "raw") {
        native = true;
        observe(part.rawValue);
        return includeRawChunks ? part : null;
      }
      if (preview && (part.type === "tool-input-start" || part.type === "tool-input-delta" || part.type === "tool-input-end")) {
        // Only overlapping previews need a substitute here. The ordinary
        // allocator deals with sequential ID reuse and earlier steps.
        if (part.type === "tool-input-start") {
          preview.previewId = openIds.has(part.id) ? `call_${crypto.randomUUID()}` : undefined;
          openIds.add(preview.previewId ?? part.id);
        }
        if (part.type === "tool-input-end") openIds.delete(preview.previewId ?? part.id);
        if (preview.previewId) return { ...part, id: preview.previewId };
      }
      if (native && part.type === "tool-call" && !part.providerExecuted) {
        // Responses emits every child of an expanded parallel call on the
        // same item.done event. Messages may buffer calls until message_stop.
        const entry = protocol === "responses" ? closed.at(-1) : closed[published.length];
        if (!entry || (protocol === "responses" && entry.call !== preview)) invalid = true;
        else {
          published.push(entry.index);
          if (entry.call.previewId) return { ...part, toolCallId: entry.call.previewId };
        }
      }
      if (part.type === "finish") part = withReportedCost(part, cost);
      // Injected, already normalized language models can omit wire events.
      if (native && part.type === "finish" && completedGeneration(part.finishReason.unified)
        && (invalid || !complete || !terminal || pending.size || (published.length && new Set(published).size !== closed.length)
          || (receivedInput && stopReason && stopReason !== part.finishReason.raw))) {
        return { ...part, finishReason: { unified: "error", raw: "invalid-tool-stream" } };
      }
      return part;
    },
  };
}
