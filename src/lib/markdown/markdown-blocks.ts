import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly";
import { gfm } from "micromark-extension-gfm";

// GFM tries to tokenize an email at every word. Look for strikethrough,
// possible autolinks (including decoded entities), table separators,
// footnotes or checkboxes. Plain colons and brackets are common in prose.
export function mayUseGfm(text: string) {
  return /[~@|&]|http|www|:-|-:|\[[\s^x]/i.test(text);
}

// Match the renderer's emphasis rules. A boundary inside e.g. **「书」** can
// look like plain text to CommonMark when the next character is Chinese.
export function parseMarkdown(text: string) {
  const cjk = cjkFriendlyExtension();
  return fromMarkdown(text, mayUseGfm(text)
    ? { extensions: [gfm(), cjk], mdastExtensions: [gfmFromMarkdown()] }
    : { extensions: [cjk] });
}

// A leading pipe on every physical line keeps a root GFM table in the
// same block. Parse the header with GFM itself, then let that same parser
// handle alignment, escapes and missing cells in each group. A definition
// or any other continuation that could affect earlier rows stays whole.
export function splitTableRows(text: string) {
  if (!text.startsWith("|")) return;
  const starts: number[] = [];
  let line = 0, start = 0, headerEnd = 0;
  for (const ending of text.matchAll(/\r\n?|\n|$/g)) {
    if (start === text.length) break;
    if (text[start] !== "|") {
      if (/[^ \t\r\n]/.test(text.slice(start))) return;
      break;
    }
    if (line > 2 && (line - 2) % 32 === 0) starts.push(start);
    start = ending.index + ending[0].length;
    if (++line === 2) headerEnd = start;
  }
  // Do not multiply the cost of a disproportionately large header.
  if (!starts.length || headerEnd > 1024) return;
  const header = text.slice(0, headerEnd);
  const { children } = parseMarkdown(header);
  if (children.length !== 1 || children[0].type !== "table") return;
  return { first: text.slice(0, starts[0]), rest: starts.map((at, i) => header + text.slice(at, starts[i + 1])) };
}

const RAW_HTML = /<(?:pre|script|style|textarea)\b|<!--|<\?|<![A-Za-z]|<!\[CDATA\[/i;
// At the margin a tab already reaches column four. Neither the opening
// fence's indent nor tabs in its info string change the closing limit.
const FENCE = /^( {0,3})(`{3,}|~{3,})([^\r\n]*)$/;
const LIST_MARKER = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;

function rootCodeOffsets(text: string, from: number) {
  const offsets = new Set<number>();
  for (const node of fromMarkdown(text.slice(from)).children) {
    if (node.type === "code" && node.position?.start.offset !== undefined) offsets.add(from + node.position.start.offset);
  }
  return offsets;
}

/** A new heading or a complete display starts fresh after an unfinished one. */
export const DISPLAY_BOUNDARY = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|\$\$(?=[^\s$，。；：！？、])[^$\r\n]+\$\$(?![^$\r\n]+\$\$)|\\\[)/m;

function displayContinuation(line: string, end: string | null) {
  if (!line.includes("$$") && !line.includes("\\[") && !line.includes("\\]")) return end;
  // An unfinished display must not hold later paragraphs while streaming
  // when the marker is in a URL, a table row or quoted indented code.
  if (!end && /^(?:[ \t>]*\|.*\|\s*$|[ \t>]*>(?: {5}|[ \t]*\t))/.test(line)) return null;
  let inline = false;
  for (const match of line.matchAll(/\\.|`+[^`]*`+|\]\([^)]*\)|(?:https?:\/\/|www\.)\S+|\$+/gi)) {
    const token = match[0];
    if (!end && token === "$") inline = !inline;
    // The middle of adjacent inline formulas ($a$$b$) is not a display.
    if (!end && inline && token === "$$" && !/\s/.test(line[match.index - 1]) &&
      /^[^$]+\$(?!\$)/.test(line.slice(match.index + 2))) continue;
    if (token === end) end = null;
    else if (!end && token.startsWith("$$")) end = token;
    else if (!end && token === "\\[") end = "\\]";
  }
  return end;
}

/**
 * Splits markdown into top-level blocks that render on their own exactly as
 * they do within the whole text, so a reply that is still growing only has its
 * last block parsed again.
 *
 * A boundary is a blank line outside code and display math followed by a line
 * starting at the margin which is not a list item. Lists, indented
 * continuations and indented code therefore stay with what precedes them.
 * When in doubt the text is kept together: merging blocks is always safe,
 * splitting inside one is not.
 */
export function splitMarkdownBlocks(text: string): string[] {
  const starts = [0];
  let next = 0, blank = false, list = false;
  let firstLabel: number | undefined;
  let rootCode: Set<number> | undefined;
  let mathEnd: string | null = null;
  let fence: { marker: string; indent: string; at: number } | null = null;
  for (const ending of text.matchAll(/\r\n?|\n|$/g)) {
    const offset = next;
    next = ending.index + ending[0].length;
    const line = text.slice(offset, ending.index);
    const afterBlank = blank;
    blank = /^[ \t]*$/.test(line);
    if (blank) continue;
    const fenceLine = FENCE.exec(line);
    // The same-indent open/close pair needs no list parsing. On an outdent
    // an unclosed list fence might instead end and a root fence begin. Ask
    // Markdown once for the ambiguous suffix, never once per list entry.
    if (fence?.indent && (!line.startsWith(fence.indent) || line.includes("]:") || RAW_HTML.test(line))) {
      rootCode ??= rootCodeOffsets(text, starts[starts.length - 1]);
      if (!rootCode.has(fence.at)) fence = null;
    }
    if (fence) {
      if (fenceLine?.[2].startsWith(fence.marker) && /^[ \t]*$/.test(fenceLine[3])) fence = null;
      continue;
    }
    const opensFence = fenceLine && !(fenceLine[2][0] === "`" && fenceLine[3].includes("`"));
    if (opensFence || (mathEnd && DISPLAY_BOUNDARY.test(line))) mathEnd = null;
    // Keep the original offsets, including a CR before a separating LF.
    // A bare CR ends a Markdown line but is not a splittable LF separator.
    if (!mathEnd && afterBlank && text[offset - 1] === "\n" && !/^[ \t]/.test(line) && !LIST_MARKER.test(line)) {
      starts.push(offset);
      list = false;
    }
    if (opensFence) {
      const indent = fenceLine[1];
      fence = { marker: fenceLine[2], indent: list && indent.length >= 2 ? indent : "", at: offset + indent.length };
      continue;
    }
    // Definitions can be quoted, nested or have a multiline label. Keep the
    // suffix from the first possible use together, including GFM's endnotes.
    // A bare "[^" (also common in regexes) never establishes a definition.
    if (firstLabel === undefined && line.includes("[")) firstLabel = starts.length;
    if (RAW_HTML.test(line) || (firstLabel !== undefined && line.includes("]:"))) {
      starts.length = firstLabel ?? starts.length;
      break;
    }
    list ||= LIST_MARKER.test(line.trimStart());
    if (mathEnd || !/^(?: {4}|\t)/.test(line)) mathEnd = displayContinuation(line, mathEnd);
  }
  return starts.map((start, i) => text.slice(start, i + 1 < starts.length ? starts[i + 1] - 1 : undefined));
}
