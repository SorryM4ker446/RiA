import type { UIMessage } from "ai";
import { displaySteps, splitsSurrogatePair } from "@/lib/ai/message-steps";
import { ASSET_ID_PATTERN, mediaUrl } from "@/lib/media/message-codec";

type PartLike = { type: string; text?: string; toolCallId?: string; state?: string; output?: unknown; input?: unknown };
export type GeneratedPicture = { callId: string; mediaId: string; url: string; prompt?: string };

function pictureOf(part: PartLike): GeneratedPicture | null {
  if (part.type !== "tool-generateImage" || part.state !== "output-available") return null;
  const id = (part.output as { mediaId?: unknown } | null)?.mediaId;
  if (typeof id !== "string" || !ASSET_ID_PATTERN.test(id)) return null;
  const prompt = (part.input as { prompt?: unknown } | null)?.prompt;
  return { callId: part.toolCallId ?? id, mediaId: id, url: mediaUrl(id), prompt: typeof prompt === "string" ? prompt : undefined };
}

/** The pictures an answer's generateImage calls made, in the order it made them. */
export function generatedPictures(parts: readonly PartLike[]): GeneratedPicture[] {
  return parts.flatMap(part => { const picture = pictureOf(part); return picture ? [picture] : []; });
}

/**
 * One place in an answer that makes pictures: text it wrote, or a picture call
 * (still being made, or made). Other calls show elsewhere and do not split the text.
 */
export type AnswerPiece =
  | { kind: "text"; text: string }
  | { kind: "picture"; callId: string; picture: GeneratedPicture | null; state: string; separatesSections?: true };

/** Keep paragraph cuts in the original text coordinate system. A picture
 * can arrive after one or more sections have already been read. */
export function withTextSections(pieces: AnswerPiece[] | null, sections?: readonly string[]): AnswerPiece[] | null {
  if (!sections?.length) return pieces;
  if (!pieces) return sections.map(text => ({ kind: "text", text }));
  if (sections.length === 1) return pieces;
  const output: AnswerPiece[] = [];
  let index = 0, remaining = sections[0].length;
  for (const piece of pieces) {
    if (piece.kind === "picture") {
      output.push(remaining ? piece : { ...piece, separatesSections: true });
      continue;
    }
    let from = 0;
    while (from < piece.text.length) {
      if (!remaining) remaining = sections[++index]?.length ?? Infinity;
      const size = Math.min(remaining, piece.text.length - from);
      output.push({ kind: "text", text: piece.text.slice(from, from + size) });
      from += size;
      remaining -= size;
    }
  }
  return output;
}

/** An instruction counts every image call, even a failed one. Only after
 * locating instructions can we join text across calls with no visible card.
 * Preserve whitespace inside a section, including indentation in code. */
export function visibleStageContent(pieces: AnswerPiece[]) {
  const visible: AnswerPiece[] = [];
  let join = false;
  for (const piece of pieces) {
    if (piece.kind === "picture" && !piece.picture && piece.state !== "input-streaming" && piece.state !== "input-available") {
      join = !piece.separatesSections;
      continue;
    }
    const previous = visible.at(-1);
    if (join && previous?.kind === "text" && piece.kind === "text") {
      visible[visible.length - 1] = { kind: "text", text: previous.text + piece.text };
    } else visible.push(piece);
    join = false;
  }
  return visible.filter(piece => piece.kind !== "text" || piece.text.trim());
}

// Keep the same text container when a preview arrives or changes state.
export function replyBlocks(content: AnswerPiece[]) {
  const blocks: ({ kind: "text"; sections: string[] } | Extract<AnswerPiece, { kind: "picture" }>)[] = [];
  for (const piece of content) {
    const previous = blocks.at(-1);
    if (piece.kind === "picture") blocks.push(piece);
    else if (previous?.kind === "text") previous.sections.push(piece.text);
    else blocks.push({ kind: "text", sections: [piece.text] });
  }
  return blocks;
}

/**
 * An answer that made pictures, in the order the turn went: the text written
 * before a picture, the picture where it was made, and the text after it.
 * While the answer streams the parts are in that order already; a saved one
 * is read back with all its text first, so the order comes from the steps it
 * recorded. Null when there is no picture call, or the order cannot be known:
 * the answer then shows as one text, as before.
 */
export function answerPieces(message: Pick<UIMessage, "parts" | "metadata">): AnswerPiece[] | null {
  const parts = message.parts as readonly PartLike[];
  const calls = new Map(parts.filter(part => part.type === "tool-generateImage" && part.toolCallId).map(part => [part.toolCallId!, part]));
  if (!calls.size) return null;
  const pieces: AnswerPiece[] = [];
  const addText = (text: string | undefined) => {
    if (!text) return;
    const last = pieces.at(-1);
    if (last?.kind === "text") last.text += text; else pieces.push({ kind: "text", text });
  };
  const addCall = (callId: string) => {
    const part = calls.get(callId);
    if (part) pieces.push({ kind: "picture", callId, picture: pictureOf(part), state: part.state ?? "" });
  };
  const firstLiveStep = parts.findIndex(part => part.type === "step-start");
  // A reloaded approval appends live steps after the flattened saved
  // message. Restore the saved prefix before walking those new steps.
  const saved = firstLiveStep < 0 ? parts : parts.slice(0, firstLiveStep);
  const restorePrefix = saved.some(part => part.type === "tool-generateImage" && part.toolCallId);
  if (restorePrefix) {
    const steps = displaySteps.safeParse((message.metadata as { steps?: unknown } | undefined)?.steps).data;
    if (!steps?.length) return null;
    const text = saved.map(part => part.type === "text" ? part.text : "").join("");
    const raw = steps.map(step => step.text ?? "").join("");
    if (raw.trim() !== text.trim()) return null;
    const ids = saved.flatMap(part => part.toolCallId ? [part.toolCallId] : []);
    if (new Set(ids).size !== ids.length) return null;
    // History normally trims both outer edges. Approval continuations can
    // retain them. Always slice the actual prefix, never substitute step text.
    let offset = (text.length - text.trimStart().length) - (raw.length - raw.trimStart().length);
    let from = 0, next = 0;
    for (const step of steps) {
      if (step.callOffsets === null) return null;
      const length = step.text?.length ?? 0;
      for (const [index, id] of step.calls.entries()) {
        if (id !== ids[next++]) return null;
        if (!calls.has(id)) continue;
        const at = Math.max(0, Math.min(text.length, offset + (step.callOffsets?.[index] ?? length)));
        if (splitsSurrogatePair(text, at)) return null;
        addText(text.slice(from, at));
        addCall(id);
        from = at;
      }
      offset += length;
    }
    if (next !== ids.length) return null;
    addText(text.slice(from));
  } else if (firstLiveStep < 0) return null;
  if (firstLiveStep >= 0) {
    for (const part of restorePrefix ? parts.slice(firstLiveStep) : parts) {
      if (part.type === "text") addText(part.text);
      else if (part.toolCallId && calls.has(part.toolCallId)) addCall(part.toolCallId);
    }
  }
  // Offsets count the concatenated reply after trimming its outer
  // whitespace. A leading picture does not make later indentation count.
  const text = pieces.filter(piece => piece.kind === "text");
  for (const piece of text) {
    piece.text = piece.text.trimStart();
    if (piece.text) break;
  }
  for (const piece of text.reverse()) {
    piece.text = piece.text.trimEnd();
    if (piece.text) break;
  }
  return pieces.filter(piece => piece.kind !== "text" || piece.text.length);
}
