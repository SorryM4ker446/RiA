import type { LanguageModelV3StreamPart as Part } from "@ai-sdk/provider";

type Output = { enqueue(part: Part): void };
type TextEnd = Extract<Part, { type: "text-end" }>;
type Block = { type?: string; text?: string; refusal?: string };
type Item = { type: string; id: string; role?: string; status?: string; phase?: unknown; content?: Block[]; summary?: Block[] };
type Event = {
  type: string; item?: Item; output_index?: number; item_id?: string;
  content_index?: number; summary_index?: number; delta?: string; part?: Block; text?: string; refusal?: string;
  response?: { output?: Item[] };
};
type Segment = { kind: string; text: string; sealed: boolean };
type VisibleItem = {
  id: string; index: number; reasoning: boolean; segments: Segment[];
  lastSummary: number; closed: boolean; status?: string;
  phase?: "commentary" | "final_answer";
  displayPhase?: "commentary" | "final_answer";
};

function messagePhase(item: Item) {
  if (item.type === "message" && (item.phase === "commentary" || item.phase === "final_answer")) return item.phase;
}

export function hasRefusal(items?: Pick<Item, "type" | "content">[]) {
  return Array.isArray(items) && items.some(item => item?.type === "message" && Array.isArray(item.content)
    && item.content.some((block: Block) => block?.type === "refusal"));
}

/** Delta events are live. Each done event is a snapshot of the same part,
 * never another delta. Some compatible endpoints send only the snapshot. */
export function responsesContent() {
  const byId = new Map<string, VisibleItem>();
  const byIndex = new Map<number, VisibleItem>();
  // One reference per deferred close in SDK order. The snapshot verifier
  // already owns these items, including their original IDs and phases.
  const pending: VisibleItem[] = [];
  let refused = false, started = false;

  function acceptBlock(item: VisibleItem, index: number, block: Block, output?: Output, delta = false) {
    if (!Number.isSafeInteger(index) || index < 0 || index > item.segments.length) return false;
    const kind = block.type;
    if (!kind || (item.reasoning ? kind !== "summary_text" : kind !== "output_text" && kind !== "refusal")) return false;
    const text = kind === "refusal" ? block.refusal : block.text;
    if (typeof text !== "string") return false;
    if (text) started = true;
    if (kind === "refusal") refused = true;
    const segment = item.segments[index] ??= { kind, text: "", sealed: false };
    if (segment.kind !== kind) return false;
    if (segment.sealed || item.closed) return !delta && segment.text === text;
    // A missing middle fragment cannot be inserted into an earlier SDK part.
    if (index !== item.segments.length - 1) return !delta && segment.text === text;
    if (delta) {
      if (item.reasoning && index > item.lastSummary) return false;
      segment.text += text;
      return true;
    }
    if (!text.startsWith(segment.text)) return false;
    const suffix = text.slice(segment.text.length);
    segment.text = text;
    segment.sealed = true;
    if (suffix && !item.reasoning) output?.enqueue({ type: "text-delta", id: item.id, delta: suffix });
    if (suffix && item.reasoning && index === item.lastSummary) {
      output?.enqueue({ type: "reasoning-delta", id: item.id + ":" + index, delta: suffix });
    }
    return true;
  }

  function snapshot(item: VisibleItem, full: Item, output?: Output) {
    if (item.id !== full.id || full.type !== (item.reasoning ? "reasoning" : "message")) return false;
    const phase = messagePhase(full);
    if (phase && item.phase && phase !== item.phase) return false;
    if (!item.closed) item.phase ??= phase;
    const parts = item.reasoning ? full.summary : full.content;
    return parts == null || Array.isArray(parts) && parts.length >= item.segments.length
      && parts.every((part, index) => !!part && acceptBlock(item, index, part, output));
  }

  function observe(event: Event, output?: Output) {
    const { type, item, output_index: index, item_id: id } = event;
    // An incomplete receipt can be the first refusal signal. It can stop
    // continuation without appending an unverified snapshot to the stream.
    if (type === "response.incomplete" || type === "response.completed") {
      refused ||= hasRefusal(event.response?.output);
      return true;
    }
    if (type === "response.content_part.added" && event.part?.type === "refusal") refused = true;
    if ((type === "response.output_item.added" || type === "response.output_item.done")
      && (item?.type === "message" || item?.type === "reasoning")) {
      if (index == null || !Number.isSafeInteger(index) || index < 0 || typeof item.id !== "string" || !item.id) return false;
      // Raw frames precede the SDK's validation error. Do not fill a missing
      // suffix from a message that its Responses schema will reject.
      if (item.type === "message") {
        // Some gateways omit the role. An explicit different speaker
        // cannot start or complete an assistant text item.
        if (item.role !== undefined && item.role !== "assistant") return false;
        if (item.phase != null && !messagePhase(item)) return false;
      }
      if (type === "response.output_item.added") {
        if (byIndex.has(index) || byId.has(item.id)) return false;
        refused ||= hasRefusal([item]);
        const entry: VisibleItem = { id: item.id, index, reasoning: item.type === "reasoning", segments: [],
          lastSummary: 0, closed: false, phase: messagePhase(item) };
        byIndex.set(index, entry);
        byId.set(item.id, entry);
        return true;
      }
      const entry = byIndex.get(index);
      if (!entry || entry.closed || !snapshot(entry, item, output)) return false;
      entry.closed = true;
      entry.status = item.status;
      return true;
    }

    const summary = type === "response.reasoning_summary_text.delta" || type === "response.reasoning_summary_text.done"
      || type === "response.reasoning_summary_part.added" || type === "response.reasoning_summary_part.done";
    const refusal = type === "response.refusal.delta" || type === "response.refusal.done";
    if (!summary && !refusal && type !== "response.output_text.delta" && type !== "response.output_text.done"
      && type !== "response.content_part.done") return true;
    const entry = id && byId.get(id);
    if (!entry || entry.closed || entry.reasoning !== summary || index != null && entry.index !== index) return false;
    const position = (summary ? event.summary_index : event.content_index) ?? 0;
    if (type === "response.reasoning_summary_part.added") {
      if (position !== 0 && position !== entry.lastSummary + 1) return false;
      entry.lastSummary = position;
      return true;
    }
    if (type === "response.content_part.done" || type === "response.reasoning_summary_part.done") {
      return !event.part || acceptBlock(entry, position, event.part, output);
    }
    const delta = type.endsWith(".delta");
    const block = refusal ? { type: "refusal", refusal: delta ? event.delta : event.refusal }
      : { type: summary ? "summary_text" : "output_text", text: delta ? event.delta : event.text };
    return acceptBlock(entry, position, block, output, delta);
  }

  function complete(items?: Item[], identified = false) {
    for (const entry of byIndex.values()) {
      if (!entry.closed || entry.status != null && entry.status !== "completed") return false;
      if (!items) continue;
      const full = items[entry.index];
      if (!full || !snapshot(entry, full)) return false;
      // The SDK validates item.done phases, but skips the output array on
      // response.completed. Only an exact, identified copy can label the UI.
      if (identified && !entry.reasoning && !entry.phase && full.role === "assistant" && full.status === "completed"
        && Array.isArray(full.content) && full.content.length === entry.segments.length && full.content.every(block => block.type === "output_text")) {
        entry.displayPhase = messagePhase(full);
      }
    }
    return !items || items.every((item, i) => {
      if (item?.type !== "message" && item?.type !== "reasoning") return true;
      if (item.status != null && item.status !== "completed") return false;
      // A completed receipt can add a hidden reasoning item without any
      // visible events. It still has to be finished before calls may run.
      return byIndex.has(i) || item.type === "reasoning" && !item.summary?.length;
    });
  }

  function release(output?: Output, verified = false) {
    if (output) for (const { id, phase, displayPhase } of pending) {
      output.enqueue({ type: "text-end", id, providerMetadata: {
        openai: { itemId: id, ...(phase && { phase }) },
        ...(verified && displayPhase && { riaDisplay: { phase: displayPhase } }),
      } });
    }
    pending.length = 0;
  }

  return {
    observe, complete, release,
    get started() { return started || refused; },
    get refused() { return refused; },
    // The SDK falls back to the most recently opened message's phase.
    // Overlapping items need the fallback belonging to this exact ID.
    textEnd(part: TextEnd, output?: Output) {
      const item = byId.get(part.id), openai = part.providerMetadata?.openai;
      if (!item?.closed || item.reasoning || !openai) return part;
      // An unlabelled item can still be commentary, even in a long reply.
      // Starts, deltas and the SDK's separate citation events stay live.
      // Never retain the SDK frame or its shared annotations array.
      if (output && (!item.phase || pending.length) && openai.itemId === part.id && Object.keys(part.providerMetadata!).length === 1
        && Object.keys(openai).every(key => key === "itemId" || key === "phase" || key === "annotations")) {
        pending.push(item);
        return null;
      }
      if (openai.phase !== item.phase) {
        const { phase: _phase, ...rest } = openai;
        part = { ...part, providerMetadata: { ...part.providerMetadata,
          openai: item.phase ? { ...rest, phase: item.phase } : rest } };
      }
      return part;
    },
    // The SDK frames the first summary even without summary_part.added.
    // Frame any remaining parts that arrived only in the final array.
    remaining(part: Extract<Part, { type: "reasoning-end" }>, output: Output) {
      const itemId = part.providerMetadata?.openai?.itemId;
      const entry = typeof itemId === "string" && byId.get(itemId);
      if (!entry || !entry.closed || part.id !== entry.id + ":" + entry.lastSummary) return;
      for (let i = entry.lastSummary + 1; i < entry.segments.length; i++) {
        const id = entry.id + ":" + i;
        output.enqueue({ type: "reasoning-start", id, providerMetadata: part.providerMetadata });
        output.enqueue({ type: "reasoning-delta", id, delta: entry.segments[i].text });
        output.enqueue({ ...part, id });
      }
    },
  };
}
