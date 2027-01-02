import { motionDurationMs } from "@/lib/ui/motion";
import type { StreamTail } from "./stream-words";

// Custom highlights paint ranges of one unbroken text node. Even adjacent
// text nodes can round glyph advances differently and change line breaks.
const shades = Array.from({ length: 16 }, (_, i) => "ria-word-" + i);
type Timing = { start: number; duration: number };
type Fade = Timing & { range: StaticRange; level: number };
const active = new Set<Fade>();
let frame: number | undefined;

function paint(fade: Fade) {
  const key = shades[fade.level];
  let highlight = CSS.highlights.get(key);
  if (!highlight) {
    highlight = new Highlight();
    CSS.highlights.set(key, highlight);
  }
  highlight.add(fade.range);
}

function unpaint(fade: Fade) {
  CSS.highlights.get(shades[fade.level])?.delete(fade.range);
}

function tick(now: number) {
  frame = undefined;
  for (const word of active) {
    const t = Math.max(0, Math.min(1, (now - word.start) / word.duration));
    // Ease out quickly. Stop scheduling a word as soon as it is fully lit.
    const level = Math.round(shades.length * (1 - (1 - t) ** 6));
    if (level === word.level) continue;
    unpaint(word);
    if (level === shades.length) active.delete(word);
    else {
      word.level = level;
      paint(word);
    }
  }
  schedule();
}

function schedule() {
  if (active.size) {
    frame ??= requestAnimationFrame(tick);
  } else {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    for (const name of shades) if (CSS.highlights.get(name)?.size === 0) CSS.highlights.delete(name);
  }
}

export type WordArrival = { first: number; moved?: boolean };

/** All new words in a commit share a clock, including those in other
 * Markdown styles. A burst never delays the next text update. */
export function wordBatch({ first, moved }: WordArrival) {
  const style = getComputedStyle(document.documentElement);
  const duration = motionDurationMs("--dur-base", style, 240);
  const stagger = motionDurationMs("--stagger-step", style, 30);
  const now = performance.now();
  let order = 0;
  return {
    first, moved,
    start(offset: number): Timing | undefined {
      if (!duration || offset < first) return;
      return { start: now + stagger * Math.min(1.5, order++ / 3), duration };
    },
  };
}

/** Own only the currently animated ranges in a single Markdown text run.
 * Extending a word can change its range, never its original start time. */
export function wordFades() {
  let current = new Map<number, Fade>();
  function retire() {
    for (const word of current.values()) if (active.delete(word)) unpaint(word);
    current.clear();
  }
  function clear() {
    if (!current.size) return;
    retire();
    schedule();
  }
  function update(node: Text, tail: StreamTail, batch: ReturnType<typeof wordBatch>) {
    if (batch.first === Infinity) return clear();
    const next = new Map<number, Fade>();
    const added: Fade[] = [];
    for (const { start, end } of tail.words) {
      const offset = tail.offset + start;
      const old = batch.moved ? undefined : current.get(offset);
      if (old && !active.has(old)) continue;
      const timing = old ?? batch.start(offset);
      if (!timing) continue;
      let word = old;
      if (!word || word.range.startContainer !== node || word.range.startOffset !== start || word.range.endOffset !== end) {
        const range = new StaticRange({ startContainer: node, startOffset: start, endContainer: node, endOffset: end });
        word = { start: timing.start, duration: timing.duration, range, level: old?.level ?? 0 };
        added.push(word);
      } else current.delete(offset);
      next.set(offset, word);
    }
    const changed = current.size || added.length;
    retire();
    current = next;
    if (!changed) return;
    for (const word of added) {
      active.add(word);
      paint(word);
    }
    schedule();
  }
  return { update, clear };
}
