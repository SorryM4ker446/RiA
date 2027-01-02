import type { Nodes } from "mdast";
import { asciiPunctuation } from "micromark-util-character";
import { parseMarkdown, splitMarkdownBlocks } from "./markdown-blocks";
import { indexMath } from "./math-delimiters";

const syntax = /[\x60~*_\[<$\\|\t@]|^(?: {4}| {0,3}(?:>|#|[-+] |\d+[.)] ))|:\/\/|www\./im;
const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : null;

// GFM links and setext/table underlines can turn an otherwise ordinary
// preceding word or line into part of a larger node.
const underline = /^ {0,3}(?:=+[ \t]*|[|:-][|: \t-]*)$/m;
function extendsSyntax(text: string, at: number) {
  // Only the joint parse can confirm an image, a hard break or a list
  // marker (at most three spaces, nine digits and one delimiter).
  if (text[at - 1] === "!" && text[at] === "[") return true;
  if (text[at - 1] === " " && (text[at - 2] === " " || text[at] === " ") && /^ *[\r\n]/.test(text.slice(at))) return true;
  if (/[\d.) \t\r\n]/.test(text[at]) && /(?:^|[\r\n]) {0,3}(?:[-+]|\d{1,9}[.)]?)$/.test(text.slice(Math.max(0, at - 14), at))) return true;
  if (/[\w.+-]/.test(text[at - 1]) && /^[\w.+-]*@/.test(text.slice(at))) return true;
  return /(?:https?:\/\/|www\.)/i.test(text.slice(Math.max(0, at - 8), at + 8));
}

function maySpan(text: string, cuts: number[]) {
  return syntax.test(text.slice(0, cuts.at(-1)!)) || underline.test(text) || cuts.some(at => extendsSyntax(text, at));
}

function escaped(text: string, at: number) {
  let start = at;
  while (text[start - 1] === "\\") start--;
  return (at - start) % 2 === 1;
}

// Escapes and character references become plain text in the tree. Check
// only the part at the cut, letting Markdown validate the entity name.
function splitsCharacter(text: string, at: number) {
  if (escaped(text, at) && (asciiPunctuation(text.charCodeAt(at)) || /[\r\n]/.test(text[at]))) return true;
  const left = text.slice(Math.max(0, at - 32), at);
  const amp = left.lastIndexOf("&");
  if (amp < 0) return false;
  const start = at - left.length + amp;
  const token = /^&[#a-z0-9]{1,31};/i.exec(text.slice(start, start + 33))?.[0];
  if (!token || start + token.length <= at || escaped(text, start)) return false;
  const [paragraph] = parseMarkdown(token).children;
  return paragraph.type === "paragraph" && paragraph.children[0]?.type === "text" && paragraph.children[0].value !== token;
}

// A tool can interrupt a link, a formula or even one grapheme. Only parse
// blocks straddling a proposed boundary. Earlier complete paragraphs are
// irrelevant even when the response has hundreds of them.
export function crossesMarkup(text: string, cuts: number[]) {
  if (!cuts.length) return false;
  const segments = graphemes?.segment(text);
  if (cuts.some(at => (segments && segments.containing(at)?.index !== at) || splitsCharacter(text, at))) return true;
  if (!maySpan(text, cuts)) return false;
  let offset = 0, next = 0;
  for (const block of splitMarkdownBlocks(text)) {
    const end = offset + block.length;
    const local: number[] = [];
    while (next < cuts.length && cuts[next] <= end) {
      const at = cuts[next++] - offset;
      if (at > 0 && at < block.length) local.push(at);
    }
    if (local.length && maySpan(block, local) && crossesBlock(block, local)) return true;
    if (next === cuts.length) break;
    offset = end + 1;
  }
  return false;
}

// A complete inline span in a short progress paragraph is common. When
// there are no leftover delimiters, a following table or list can keep
// growing without a second parse of all its rows on every delta.
function closedParagraph(text: string) {
  if (!syntax.test(text)) return true;
  // Markdown consumes backslashes before RiA pairs TeX delimiters.
  // Only skip the full math pass for complete, self-contained spans.
  if (/[\\$]/.test(text)) {
    let from = 0;
    for (const [start, { end }] of indexMath(text).ranges) {
      if (/[\\$]/.test(text.slice(from, start))) return false;
      from = end;
    }
    if (/[\\$]/.test(text.slice(from))) return false;
  }
  const { children } = parseMarkdown(text);
  const paragraph = children[0];
  return children.length === 1 && paragraph.type === "paragraph" && paragraph.children.every(node =>
    node.type === "text" ? !syntax.test(node.value.replaceAll("$", ""))
      : node.type === "strong" || node.type === "emphasis" || node.type === "delete" || node.type === "inlineCode"
        || node.type === "link" && node.position && text[node.position.start.offset!] === "[" && text[node.position.end.offset! - 1] === ")");
}

function crossesBlock(text: string, cuts: number[]) {
  const last = cuts.at(-1)!;
  // Labels, references and footnotes all start with '['. A definition
  // confined to the last section cannot bind text with no earlier opener.
  const mayShareReferences = text.includes("]:") && text.slice(0, last).includes("[");
  if (!mayShareReferences && cuts.every((at, i) => !extendsSyntax(text, at) && closedParagraph(text.slice(cuts[i - 1] ?? 0, at)))) {
    const line = underline.exec(text);
    if (!line) return false;
    // For a new table only its header and separator can contain the cut.
    // A long body adds no evidence and is already parsed by the renderer.
    if (line.index >= last && line[0].includes("|") && line[0].includes("-")) text = text.slice(0, line.index + line[0].length);
  }
  // Most blocks contain one boundary. In a very fragmented stream avoid
  // testing every syntax node against every step.
  function spans(start: number, end: number) {
    let low = 0, high = cuts.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (cuts[mid] <= start) low = mid + 1;
      else high = mid;
    }
    return low < cuts.length && cuts[low] < end;
  }
  if (/\$|\\[([]/.test(text)) {
    for (const [start, { end }] of indexMath(text).ranges) if (spans(start, end)) return true;
  }
  const pending: Nodes[] = [parseMarkdown(text)];
  while (pending.length) {
    const node = pending.pop()!;
    // Reference definitions can affect text on either side of the cut.
    if (mayShareReferences && (node.type === "definition" || node.type === "footnoteDefinition")) return true;
    if (node.type !== "root" && node.type !== "paragraph" && node.type !== "text" && node.position &&
      spans(node.position.start.offset!, node.position.end.offset!)) return true;
    if ("children" in node) for (const child of node.children) pending.push(child);
  }
  return false;
}
