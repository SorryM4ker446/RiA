import { isToolUIPart, type UIMessage } from "ai";
import { splitsSurrogatePair } from "@/lib/ai/message-steps";
import { readThinking, thinkingRecordSchema } from "@/lib/chat/thinking";
import type { SteeringRecord } from "@/lib/chat/steering";
import { visibleStageContent, type AnswerPiece } from "./generated-pictures";

export function storedUpdates(metadata: unknown) {
  return (metadata as { steering?: SteeringRecord[] } | undefined)?.steering;
}

// A reconnected stream can replay "received" after the saved answer has
// already settled. Never regress a confirmed record or show it twice.
export function replyUpdates(metadata: unknown, live?: SteeringRecord[]) {
  const saved = storedUpdates(metadata);
  if (!live?.length) return saved;
  if (!saved?.length) return live;
  const records = new Map(saved.map(record => [record.id, record]));
  for (const record of live) {
    const previous = records.get(record.id);
    if (!previous || previous.state === "received") records.set(record.id, record);
  }
  return [...records.values()];
}

/** A correction is a boundary within one answer. Saved messages flatten
 * reasoning and text independently, so slicing by part index would put the
 * second model request's tools or thoughts under the first request. */
export function replyStages(message: UIMessage, text: string, pictures: AnswerPiece[] | null, records?: SteeringRecord[]) {
  const elapsed = (message.metadata as { reasoningElapsedMs?: number } | undefined)?.reasoningElapsedMs;
  const cuts: SteeringRecord[] = [];
  const groups: AnswerPiece[][] = [[]];
  for (const piece of interleaveUpdates(text, pictures, records)) {
    if (piece.kind === "update") {
      cuts.push(piece.record);
      groups.push([]);
    } else groups[cuts.length].push(piece);
  }
  const content = groups.map(visibleStageContent);
  if (!cuts.length) {
    const thinking = message.role === "assistant" ? readThinking(message) : null;
    if (thinking && elapsed !== undefined) thinking.durationMs = Math.max(thinking.durationMs ?? 0, elapsed);
    return [{ parts: message.parts, thinking, content: content[0], update: undefined, current: true }];
  }

  const parsed = thinkingRecordSchema.safeParse((message.metadata as { thinking?: unknown } | undefined)?.thinking);
  const total = parsed.success ? parsed.data : undefined;
  // During an approval continuation metadata can still describe the saved
  // prefix. A newly admitted request must not inherit its hidden reasoning.
  const saved = storedUpdates(message.metadata);
  const stale = !saved?.some(item => item.id === cuts.at(-1)?.id && item.state === "applied")
    && cuts.at(-1)?.reasoningOffset !== undefined;
  const end = {
    reasoningOffset: Infinity, toolCount: Infinity,
    thinkingMs: elapsed === undefined ? total?.durationMs : Math.max(elapsed, total?.durationMs ?? 0),
    thinkingKind: stale ? undefined : total?.tailKind === undefined ? total?.kind : total.tailKind,
  };
  // Legacy replies have one unsplit process. Keep it with the first output,
  // up to the next known boundary if a saved approval was later resumed.
  const known = (cut: SteeringRecord) => cut.reasoningOffset !== undefined && cut.toolCount !== undefined;
  const boundaries = cuts.map((cut, index) => {
    if (known(cut)) return cut;
    if (cut.textOffset || cut.pictureCount) return cuts.slice(index + 1).find(known) ?? end;
    return { reasoningOffset: 0, toolCount: 0, thinkingMs: 0, thinkingKind: undefined };
  });
  const stages = Array.from({ length: cuts.length + 1 }, (): UIMessage["parts"] => []);
  const offsets = { text: 0, reasoning: 0, tool: 0 };
  const stage = { text: 0, reasoning: 0, tool: 0 };
  function limit(kind: keyof typeof offsets) {
    const index = stage[kind];
    if (index >= cuts.length) return Infinity;
    if (kind === "text") return cuts[index].textOffset ?? 0;
    return (kind === "tool" ? boundaries[index].toolCount : boundaries[index].reasoningOffset) ?? 0;
  }
  for (const part of message.parts) {
    if (isToolUIPart(part)) {
      while (offsets.tool >= limit("tool")) stage.tool++;
      stages[stage.tool].push(part);
      offsets.tool++;
    } else if (part.type === "reasoning" || part.type === "text") {
      const kind = part.type;
      let value = offsets[kind] ? part.text : part.text.trimStart();
      while (value) {
        while (offsets[kind] >= limit(kind)) stage[kind]++;
        const chunk = value.slice(0, limit(kind) - offsets[kind]);
        stages[stage[kind]].push({ ...part, text: chunk });
        offsets[kind] += chunk.length;
        value = value.slice(chunk.length);
      }
    }
  }
  return stages.map((parts, index) => {
    const previous = boundaries[index - 1];
    const boundary = boundaries[index] ?? end;
    const durationMs = boundary.thinkingMs === undefined ? undefined :
      Math.max(0, boundary.thinkingMs - (previous?.thinkingMs ?? 0));
    const kind = boundary.thinkingKind;
    // Several instructions can enter the same request, with one clock sample.
    const repeated = previous && (previous === boundary || (previous.thinkingMs === boundary.thinkingMs &&
      previous.reasoningOffset === boundary.reasoningOffset && previous.toolCount === boundary.toolCount));
    // Restored messages flatten reasoning into one part. Preserve paragraph
    // breaks at intervening calls using offsets local to this disclosure.
    const start = previous?.reasoningOffset ?? 0;
    const finish = boundary.reasoningOffset ?? Infinity;
    const marks = total?.marks?.filter(mark => mark.at > start && mark.at <= finish);
    const leading = marks?.length ? parts.flatMap(p => p.type === "reasoning" ? [p.text] : []).join("").match(/^\s*/)?.[0].length ?? 0 : 0;
    const thinking = readThinking({ ...message, parts, metadata: {
      thinking: kind && !repeated ? { kind, durationMs,
        marks: marks?.length ? marks.map(mark => ({ ...mark, at: Math.max(0, mark.at - start - leading) })) : undefined,
      } : undefined,
    } });
    if (thinking && durationMs !== undefined) thinking.durationMs = durationMs;
    return { parts, thinking, content: content[index], update: cuts[index - 1], current: index === cuts.length };
  });
}

export type ReplyStage = ReturnType<typeof replyStages>[number];

export type ReplyPiece = AnswerPiece | { kind: "update"; record: SteeringRecord };

/** Insert the user's words without creating another SDK message, action
 * target or model input. Old replies have no offset, so group the updates
 * at the beginning rather than guessing where the answer changed. */
export function interleaveUpdates(text: string, pictures: AnswerPiece[] | null, records?: SteeringRecord[]): ReplyPiece[] {
  const source: AnswerPiece[] = pictures ?? (text ? [{ kind: "text", text }] : []);
  const applied = records?.filter(record => record.state === "applied");
  if (!applied?.length) return source;
  const output: ReplyPiece[] = [];
  let offset = 0, images = 0, next = 0;
  for (const piece of source) {
    const value = piece.kind === "text" ? piece.text : "";
    let start = 0;
    while (next < applied.length) {
      let record = applied[next];
      let at = Math.max(start, (record.textOffset ?? 0) - offset);
      if (at > value.length || (record.pictureCount ?? 0) > images) break;
      // An invalid position is no better than an old record with none.
      if (splitsSurrogatePair(value, at)) {
        record = { ...record, textOffset: undefined };
        at = start;
      }
      const before = value.slice(start, at).replace(/^[\r\n]+/, "").trimEnd();
      if (before) output.push({ kind: "text", text: before });
      output.push({ kind: "update", record });
      start = at;
      next++;
    }
    if (piece.kind === "picture") {
      output.push(piece);
      images++;
    } else {
      const rest = start ? value.slice(start).replace(/^[\r\n]+/, "") : value;
      if (rest) output.push({ kind: "text", text: rest });
      offset += value.length;
    }
  }
  // A snapshot can arrive before the last buffered tokens or after a stop.
  for (; next < applied.length; next++) output.push({ kind: "update", record: applied[next] });
  return output;
}
