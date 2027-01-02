import type { Root, RootContent } from "mdast";
import { DISPLAY_BOUNDARY, parseMarkdown } from "./markdown-blocks";

/** A possible formula in the original Markdown, with an exclusive end. */
export type Formula = { end: number; display: boolean };

// Let the same Markdown dialect as the renderer distinguish soft breaks
// from separate blocks, and link labels from destinations and autolinks.
function markdownBounds(text: string) {
  const literals: { start: number; end: number; barrier: number; autolink?: boolean }[] = [];
  const blocks: { start: number; end: number; heading: boolean }[] = [];
  function visit(node: Root | RootContent) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
      blocks.push({ start, end, heading: node.type === "heading" });
    }
    if (node.type === "link" && text[start] !== "[") {
      // GFM may include the closing "}$" of a TeX argument in its URL.
      // A link cannot start math, but a formula surrounding it takes priority.
      literals.push({ start, end, barrier: start, autolink: true });
      return;
    }
    // The first cell can contain a complete display of its own. An
    // unfinished formula in earlier prose cannot close in the header.
    if (node.type === "table") literals.push({ start, end: start, barrier: 0 });
    if ("children" in node) node.children.forEach(visit);
    if (node.type === "tableCell") {
      // No delimiter can pair across a cell, even a display delimiter.
      literals.push({ start: end, end, barrier: 0 });
    } else if (node.type === "link" || node.type === "linkReference") {
      // A formula can enclose TeX such as F[f](x), but one opened inside a
      // link label cannot continue on the other side of its destination.
      literals.push({ start: node.children.at(-1)?.position?.end.offset ?? start, end, barrier: start });
    } else if (node.type === "code" || node.type === "inlineCode" || node.type === "image" || node.type === "imageReference" || node.type === "definition") {
      // A display containing indented lines can look like code to plain Markdown.
      const indented = node.type === "code" && !/^[~\x60]/.test(text[start]);
      literals.push({ start, end, barrier: indented ? start : 0 });
    }
  }
  // A plain paragraph of inline math already gets its boundaries from
  // micromark. Only displays that can split a block or literal Markdown
  // constructs need structural information before that parse.
  const multilineDisplay = /[\r\n]/.test(text) && /\$\$|\\\[/.test(text);
  if (multilineDisplay || /[\x60<\t@|]|~~~|\][(:]| {4}|:\/\/|www\./i.test(text)) {
    visit(parseMarkdown(text));
  }
  return { literals, blocks };
}

function inlineDollar(text: string, start: number, end: number) {
  const raw = text.slice(start + 1, end);
  const body = raw.trim();
  if (!body || /^[，。；：！？、]|[，。；：！？、]$/u.test(body)) return false;

  // Do not consume the start of another amount, variable or formula. Spaces
  // *inside* a pair are allowed, as in "$ x $" or "$x + y $，$z$".
  const next = text[end + 1] ?? "";
  const numeric = /^[+-]?(?:\d|\.\d)/.test(body);
  if (/\s$/.test(raw)) {
    const following = text.slice(end + 1);
    if ((!/^\s/.test(raw) || /\w/.test(text[start - 1] ?? "")) && /^(?:[\w$\\({[+-]|\.\d)/.test(following)) return false;
    if (numeric && /^[ \t]+[+-]?(?:\d|\.\d)/.test(following)) return false;
    if (numeric && /\s\p{L}{2,}$/u.test(body) && /\p{L}/u.test(next)) return false;
  }
  // Leave TeX commands and their arguments (including CJK text) to KaTeX.
  if (/\\[a-z]/i.test(body)) return true;
  if (/\p{Ps}$/u.test(body)) return false;
  if (!numeric && !/^\s/.test(raw)) return true;
  if (/[，。；：！？、]|\p{Script=Han}/u.test(body)) return false;
  if (/\p{L}{2}\s+\p{L}{2}/u.test(body)) return false;
  if (!numeric || /^\d+(\.\d+)?$/.test(body)) return true;

  // Preserve superscripts such as left/right limits, but keep a price
  // followed by a separator ("$5-$10", "$5/月", "$5, now $x$") as text.
  if (/\d/.test(next) || /(?<![\^_])[+,;:./=*-]$/.test(body) || /[,;:]\s*\p{L}{2}/u.test(body)) return false;
  return true;
}

// Prefer a self-contained display to an earlier unmatched opener. A lone
// delimiter after a blank line can still close a display, unless it begins
// a complete multiline block of its own.
function startsNewDisplay(text: string, at: number, body: string) {
  if (!/[\r\n][ \t>]*$/.test(body)) return false;
  const end = text.indexOf("\n", at);
  if (DISPLAY_BOUNDARY.test(text.slice(at, end < 0 ? undefined : end))) return true;
  if (!/\n[ \t]*\r?\n[ \t]*$/.test(body)) return false;
  const close = text.indexOf("$", at + 2);
  return close > at && /^[ \t]*\r?\n[ \t]*[^\s$][\s\S]*\n[ \t]*$/.test(text.slice(at + 2, close)) &&
    /^\$\$[ \t]*(?:$|\r?\n(?:[ \t]*\r?\n|$))/.test(text.slice(close));
}

/** Index delimiters once, including incomplete input with many unmatched opens.
 * Escaped pairs are consumed together, so even and odd backslashes differ. */
export function indexMath(text: string) {
  const ranges = new Map<number, Formula>();
  const { literals, blocks } = markdownBounds(text);
  let literal = 0, block = 0;
  let dollar = -1, display = -1, width = 0, paren = -1, bracket = -1;
  for (const match of text.matchAll(/\\[^\r\n]|\$+/g)) {
    const token = match[0], at = match.index;
    while (block < blocks.length && at >= blocks[block].end) {
      dollar = paren = -1;
      block++;
    }
    while (literal < literals.length && at >= literals[literal].end) {
      const { barrier } = literals[literal++];
      if (dollar >= barrier) dollar = -1;
      if (display >= barrier) display = -1;
      if (paren >= barrier) paren = -1;
      if (bracket >= barrier) bracket = -1;
    }
    const inside = literal < literals.length && at >= literals[literal].start;
    if (inside && !literals[literal].autolink) continue;
    if (!inside && token === "\\(") paren = at;
    if (!inside && token === "\\[") bracket = at;
    if (token === "\\)" && paren >= 0) {
      if (at > paren + 2) ranges.set(paren, { end: at + 2, display: false });
      paren = -1;
    }
    if (token === "\\]" && bracket >= 0) {
      if (at > bracket + 2 && !DISPLAY_BOUNDARY.test(text.slice(bracket + 2, at))) ranges.set(bracket, { end: at + 2, display: true });
      bracket = -1;
    }
    if (token.startsWith("\\") && !/^\\[()[\]]$/.test(token)) continue;
    if (token.startsWith("$$")) {
      if (display >= 0 && token.length === width) {
        const body = text.slice(display + width, at);
        if (!startsNewDisplay(text, at, body) && !DISPLAY_BOUNDARY.test(body)) {
          ranges.set(display, { end: at + width, display: width === 2 || /^[ \t]*[\r\n]/.test(body) });
        }
      }
      display = inside ? -1 : at;
      width = token.length;
    }
    // Only the parser knows whether it consumed the previous pair (for
    // instance, table cells parse independently). Keep the next opener too.
    const closes = (token === "$" || token === "$$") && dollar >= 0 && inlineDollar(text, dollar, at);
    if (closes) ranges.set(dollar, { end: at + 1, display: false });
    // The middle of "$a$$b$" closes one formula and opens another.
    dollar = inside ? -1 : token === "$" ? at : token === "$$" && closes ? at + 1 : -1;
  }
  return { ranges, blocks };
}

/** Continue at the same level of a list or quote. Only the parser's input
 * receives the extra line break. The original Markdown stays untouched. */
function continuation(source: string, at: number) {
  const line = source.slice(source.lastIndexOf("\n", at - 1) + 1, at);
  const prefix = line.slice(line.lastIndexOf("\r") + 1);
  const container = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?/.exec(prefix)![0];
  return prefix === container ? "" : "\n" + container.replace(/[^>\s]/g, " ");
}

/** Markdown decides which lines are lists and quotes before parsing inline
 * text. Put a multiline display after its introduction on a continuation
 * line, so "+ y", "- y" or "> 0" in the equation stay part of the formula. */
export function prepareMarkdownMath(source: string) {
  if (!/\$[^$]*\$|\\[([]/.test(source)) return { text: source, ranges: new Map<number, Formula>() };
  const { ranges, blocks } = indexMath(source);
  if (!ranges.size || !blocks.length || !/[\r\n]/.test(source) || !/\$\$|\\\[/.test(source)) return { text: source, ranges };
  let text = "", copied = 0, consumed = 0, block = 0;
  const shifted = new Map<number, Formula>();
  const overlaps = new Set<Formula>();
  // Ranges are discovered at the closing delimiter, so nested TeX can
  // finish before its enclosing display. Visit the outermost pair first.
  for (const [at, formula] of [...ranges].sort(([a], [b]) => a - b)) {
    // An inline close can also look like the start of a display in $a$$b$.
    // Respect the earlier pair before moving any later delimiter.
    if (at >= consumed && formula.display && /[\r\n]/.test(source.slice(at, formula.end))) {
      // Keep emphasis and links around a display that already fits its
      // paragraph. A Setext underline belongs to the suffix alone.
      while (block < blocks.length && at >= blocks[block].end) block++;
      const enclosing = blocks[block];
      if (!enclosing || enclosing.heading || enclosing.start > at || formula.end > enclosing.end) {
        const extra = continuation(source, at);
        if (extra) {
          // A closing $$ can also start a candidate ending at the next
          // opener. Only its end moves when the new line falls inside it.
          const boundary = at + text.length - copied;
          for (const earlier of overlaps) {
            if (earlier.end <= boundary) overlaps.delete(earlier);
            else earlier.end += extra.length;
          }
          text += source.slice(copied, at) + extra;
          copied = at;
        }
      }
    }
    const delta = text.length - copied;
    const moved = { ...formula, end: formula.end + delta };
    if (at >= consumed) consumed = formula.end;
    else if (formula.end > consumed) overlaps.add(moved);
    shifted.set(at + delta, moved);
  }
  return { text: text + source.slice(copied), ranges: shifted };
}
