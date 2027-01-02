import type { Element, Root } from "hast";

const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;
const WORD_LIMIT = 20;
const TEXT_LIMIT = 256;
const KEPT_WHOLE = new Set(["pre", "code", "table", "section", "sup", "svg"]);

type Word = { start: number; end: number };
export type StreamTail = { words: Word[]; offset: number; block: number };

declare module "hast" {
  interface ElementData {
    streamTail?: StreamTail;
  }
}

/** UTF-16 offsets in the original text node. Never give the segmenter an
 * entire long paragraph. At a cut, discard the possibly incomplete word. */
export function splitWords(value: string, limit = WORD_LIMIT, from = 0): Word[] {
  if (!segmenter || !limit) return [];
  const floor = Math.max(0, value.length - TEXT_LIMIT, from);
  // Include a little context before the retained range. Cutting exactly at
  // the floor can turn the end of a conjunct or emoji into a separate word.
  const start = Math.max(0, floor - 16);
  const words: Word[] = [];
  let current: Word | undefined;
  for (const { segment, index, isWordLike } of segmenter.segment(value.slice(start))) {
    if (/^\s+$/.test(segment)) {
      current = undefined;
    } else if (isWordLike || !current) {
      current = { start: start + index, end: start + index + segment.length };
      if (current.start >= floor && (!start || index)) words.push(current);
    } else {
      current.end += segment.length;
    }
  }
  return words.slice(-limit);
}

/** Only mark the visible tail. The renderer keys the words inside each text
 * run by source position, independent of how many earlier words have retired.
 * Source positions also keep a late Markdown reparse from replaying old text. */
export function rehypeStreamWords({ source, block, offset, replayed }: {
  source: string; block: number; offset: number; replayed: number;
}) {
  return (tree: Root) => {
    const floor = Math.max(0, source.length - TEXT_LIMIT, replayed - offset);
    let remaining = WORD_LIMIT;
    let visits = TEXT_LIMIT;
    function mark(node: Root | Element) {
      for (let i = node.children.length - 1; i >= 0 && remaining && visits > 0; i--) {
        visits--;
        const child = node.children[i];
        const end = child.position?.end.offset;
        if (end !== undefined && end <= floor) break;
        if (child.type === "element") {
          if (!KEPT_WHOLE.has(child.tagName)) mark(child);
          continue;
        }
        if (child.type !== "text" || end === undefined) continue;
        // Escapes and entities can shorten visible text. Only the matching
        // suffix has an unambiguous offset in the original Markdown.
        const value = child.value;
        let count = 0;
        while (count < value.length && end - count > floor && value[value.length - 1 - count] === source[end - 1 - count]) count++;
        if (!count) continue;
        const words = splitWords(value, remaining, value.length - count);
        if (!words.length) continue;
        remaining -= words.length;
        const tail: StreamTail = { words, block, offset: offset + end - value.length };
        node.children[i] = { type: "element", tagName: "span", properties: {}, data: { streamTail: tail }, children: [child] };
      }
    }
    mark(tree);
  };
}
