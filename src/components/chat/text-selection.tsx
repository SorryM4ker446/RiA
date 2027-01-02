import { Component, type ReactNode, type RefObject } from "react";

type Point = {
  root: HTMLElement; parent: HTMLElement | null; previous: Element | null;
  relocate?: () => Element | undefined; shift?: number; fromEnd?: { distance: number; appended: string };
  node: Text; offset: number; from: number; at: number; sample: string; context: string;
};
type Snapshot = { anchor: Point | null; focus: Point | null; selection: Selection; refocus?: () => void };
const SAMPLE = 24;
const SEARCH = 64;

// Late link definitions can change the length of every earlier table row.
// Use the stable coordinates of a cell instead of a document-wide offset.
function rememberCell(cell: HTMLTableCellElement) {
  const row = cell.closest("tr")!;
  const body = row.closest("tbody")!;
  const index = row.sectionRowIndex, column = cell.cellIndex;
  return () => body.rows[index]?.cells[column];
}

function rememberLink(container: HTMLElement) {
  const link = document.activeElement;
  if (container.tagName !== "TBODY" || link?.tagName !== "A" || !container.contains(link)) return;
  const cell = link.closest("td");
  if (!cell) return;
  const target = rememberCell(cell);
  // A newly resolved reference can insert a link before the focused one
  // in this very cell, or reuse its node for a different destination.
  const href = link.getAttribute("href"), label = link.textContent;
  const matches = (cell: HTMLTableCellElement) => Array.from(cell.querySelectorAll("a"))
    .filter(item => item.getAttribute("href") === href && item.textContent === label);
  const before = matches(cell);
  const index = before.findIndex(item => item === link);
  return () => {
    const active = document.activeElement;
    if (active !== document.body && active !== link) return;
    const cell = target();
    if (!cell) return;
    const after = matches(cell);
    if (after.length === before.length && after[index] && after[index] !== active) after[index].focus({ preventScroll: true });
  };
}

export type SectionSource = { sections?: readonly string[]; parts?: readonly string[] };

// The SDK leaves each text part in its original slot. Find the old end
// from the right, so an earlier part can grow and new parts can start in
// the same update without relying on a unique phrase in the Markdown.
export function previousEnd(previous: SectionSource, current: SectionSource) {
  const before = previous.sections?.at(-1), after = current.sections;
  const index = (previous.parts?.length ?? 0) - 1;
  const part = previous.parts?.[index];
  if (!before || !after?.length || !part || !current.parts) return;
  if (!current.parts[index]?.startsWith(part)) return;
  let added = -part.length;
  for (let i = index; i < current.parts.length; i++) added += current.parts[i].length;
  let section = after.length - 1;
  while (section && added >= after[section].length) added -= after[section--].length;
  const end = after[section].length - added;
  if (end < 0) return;
  return { section, end, start: Math.max(0, before.length - part.length), shift: end - before.length };
}

type Sections = { before: readonly string[]; after: readonly string[]; tail?: ReturnType<typeof previousEnd> };

function changedSections(previous: SectionSource, current: SectionSource): Sections | undefined {
  const before = previous.sections, after = current.sections;
  if (!before?.length || !after?.length) return;
  const tail = previousEnd(previous, current);
  if (before.length !== after.length || tail && (tail.shift || tail.section !== after.length - 1)) return { before, after, tail };
}

// Moving a whole section can shift its text by much more than the local
// search radius. Only follow a unique, unchanged section to its new slot.
export function movedSection(before: readonly string[], after: readonly string[], index: number) {
  const text = before[index];
  if (!text || text === after[index] || before.indexOf(text) !== before.lastIndexOf(text)) return;
  const next = after.indexOf(text);
  if (next >= 0 && next === after.lastIndexOf(text)) return next;
}

/** A streaming update can coalesce text nodes or replace code with highlighted
 * tokens. Capture a small sample at each selected edge before React mutates
 * the DOM. Counting text lengths avoids copying an entire paragraph or range. */
function capture(container: HTMLElement, target: Node | null, offset: number, range: Range, regrouping?: Sections): Point | null {
  if (!target || !container.contains(target)) return null;
  const first = target === range.startContainer && offset === range.startOffset;
  // An element offset counts children. Its selected edge may be inside
  // nested word, link or emphasis wrappers that disappear on completion.
  if (target.nodeType !== Node.TEXT_NODE) {
    target = target.childNodes[first ? offset : offset - 1];
    while (target?.nodeType === Node.ELEMENT_NODE && (target as Element).matches("span, a, em, strong, del, code, b, i, sub, sup")) {
      target = first ? target.firstChild : target.lastChild;
    }
    if (target?.nodeType !== Node.TEXT_NODE) return null;
    offset = first ? 0 : (target as Text).length;
  }
  const node = target as Text;
  // At the very end of the preceding word (or start of the next) the
  // boundary is still valid but only its outside neighbour has text.
  const forward = first ? offset < node.length : offset === 0;
  const from = forward ? offset : Math.max(offset - SAMPLE, !first && node === range.startContainer ? range.startOffset : 0);
  const end = forward ? Math.min(offset + SAMPLE, first && node === range.endContainer ? range.endOffset : node.length) : offset;
  if (from === end) return null;
  const block = node.parentElement?.closest<HTMLElement>("p, pre, li, td, th, h1, h2, h3, h4, h5, h6, blockquote");
  const cell = container.tagName === "TBODY" ? node.parentElement?.closest("td") : undefined;
  let root = cell ?? (!regrouping && block && container.contains(block) ? block : container);
  let relocate: Point["relocate"] = cell ? rememberCell(cell) : undefined;
  let tail: Sections["tail"];
  if (regrouping) {
    const index = Array.from(container.children).findIndex(child => child.contains(node));
    if (index === regrouping.before.length - 1) tail = regrouping.tail;
    const next = movedSection(regrouping.before, regrouping.after, index);
    if (tail) root = container.children[index] as HTMLElement;
    else if (next !== undefined) {
      root = container.children[index] as HTMLElement;
      relocate = () => container.children[next];
    }
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let at = from, context = "";
  for (let previous = walker.nextNode() as Text | null; previous && previous !== node; previous = walker.nextNode() as Text | null) {
    at += previous.length;
    if (regrouping) context = (context + previous.substringData(Math.max(0, previous.length - SAMPLE), SAMPLE)).slice(-SAMPLE);
  }
  if (regrouping) context = (context + node.substringData(Math.max(0, from - SAMPLE), Math.min(from, SAMPLE))).slice(-SAMPLE).trimEnd();
  const sample = node.substringData(from, end - from);
  let shift = 0, fromEnd: Point["fromEnd"];
  if (tail && regrouping) {
    // A formatted prefix can be much shorter on screen than in Markdown.
    // Count back from the old visible end when the trailing text agrees.
    let distance = node.length - from;
    for (let next = walker.nextNode() as Text | null; next; next = walker.nextNode() as Text | null) distance += next.length;
    const before = regrouping.before.at(-1)!;
    const sourceAt = before.length - distance;
    const aligned = sourceAt >= tail.start && before.startsWith(sample, sourceAt);
    if (aligned || at >= tail.start) {
      const { section } = tail;
      relocate = () => container.children[section];
      shift = tail.shift;
      if (shift && aligned) fromEnd = { distance, appended: regrouping.after[section].slice(tail.end) };
    }
  }
  return { root, context, relocate, shift, fromEnd, parent: root === container ? null : root.parentElement, previous: root.previousElementSibling,
    node, offset, from, at, sample };
}

function locate(point: Point | null, fallback: Node | null, offset: number) {
  if (!point) return fallback?.isConnected ? { node: fallback, offset } : null;
  const { node, sample, from, shift = 0 } = point;
  const destination = point.relocate?.();
  if (!shift && (!destination || destination === point.root) && node.isConnected && from + sample.length <= node.length && node.substringData(from, sample.length) === sample) {
    return { node, offset: point.offset };
  }
  // A setext heading can replace a paragraph in its original slot.
  const root = point.relocate ? destination : point.root.isConnected ? point.root
    : point.previous ? point.previous.nextElementSibling : point.parent?.firstElementChild;
  if (!root?.isConnected || (!point.relocate && root !== point.root && root.parentElement !== point.parent)) return null;
  let at = Math.max(0, point.at + shift);
  if (point.fromEnd) {
    const { distance, appended } = point.fromEnd;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let length = 0, last: Text | undefined;
    for (let child = walker.nextNode() as Text | null; child; child = walker.nextNode() as Text | null) {
      last = child;
      length += child.length;
    }
    if (!appended || last && last.length >= appended.length && last.substringData(last.length - appended.length, appended.length) === appended) {
      at = Math.max(0, length - distance - appended.length);
    }
  }
  // Closing emphasis or a link removes the opening markers. Prefer the
  // original position, then accept only a unique match in the same block.
  const start = Math.max(0, at - SEARCH), end = at + sample.length + SEARCH;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: { node: Text; start: number }[] = [];
  let pos = 0, text = "";
  for (let child = walker.nextNode() as Text | null; child && pos < end; child = walker.nextNode() as Text | null) {
    const next = pos + child.length;
    if (next > start) {
      const skip = Math.max(0, start - pos);
      text += child.substringData(skip, end - pos - skip);
      parts.push({ node: child, start: pos });
    }
    pos = next;
  }
  let index = at - start;
  if (!text.startsWith(sample, index)) {
    index = text.indexOf(sample);
    if (index < 0) return null;
    if (text.lastIndexOf(sample) !== index) {
      // Separating a paragraph can trim the space just before the
      // selected word. Only use its neighbours if they disambiguate it.
      const before = point.context + sample;
      const match = text.indexOf(before);
      if (match < 0 || text.lastIndexOf(before) !== match) return null;
      index = match + point.context.length;
    }
  }
  const position = start + index + point.offset - from;
  const edge = parts.find(part => position < part.start + part.node.length
    || (point.offset !== from && position === part.start + part.node.length));
  return edge ? { node: edge.node, offset: position - edge.start } : null;
}

type SelectionProps = SectionSource & { container: RefObject<HTMLElement | null>; children: ReactNode };

export class TextSelection extends Component<SelectionProps> {
  getSnapshotBeforeUpdate(previous: SectionSource): Snapshot | null {
    const container = this.props.container.current;
    const selection = window.getSelection();
    if (!container || !selection) return null;
    const refocus = rememberLink(container);
    if (!selection.rangeCount || selection.isCollapsed) return refocus ? { anchor: null, focus: null, selection, refocus } : null;
    // Ordinary appends stay local to the Markdown block. Use the outer
    // reply only when an earlier part or a section boundary has moved.
    const regrouping = changedSections(previous, this.props);
    if (this.props.sections && !regrouping) return null;
    const range = selection.getRangeAt(0);
    const anchor = capture(container, selection.anchorNode, selection.anchorOffset, range, regrouping);
    const focus = capture(container, selection.focusNode, selection.focusOffset, range, regrouping);
    return anchor || focus || refocus ? { anchor, focus, selection, refocus } : null;
  }

  componentDidUpdate(_previous: unknown, _state: unknown, snapshot: Snapshot | null) {
    if (!snapshot) return;
    snapshot.refocus?.();
    if (!snapshot.anchor && !snapshot.focus) return;
    const { selection } = snapshot;
    const a = locate(snapshot.anchor, selection.anchorNode, selection.anchorOffset);
    const f = locate(snapshot.focus, selection.focusNode, selection.focusOffset);
    if (a && f && (a.node !== selection.anchorNode || a.offset !== selection.anchorOffset
      || f.node !== selection.focusNode || f.offset !== selection.focusOffset)) {
      selection.setBaseAndExtent(a.node, a.offset, f.node, f.offset);
    }
  }

  render() {
    return this.props.children;
  }
}
