import { encodeProjectText, type ProjectText } from "./text";

type Change = { start: number; end: number; from: number; to: number };
const tooLarge = () => new RangeError("Restore diff exceeds preview limits");
const maxDistance = 1024;

// Keep terminators in the compared lines. "a" and "a\n" are different versions.
function lines(text: string) {
  if (text.length > 2 * 1024 * 1024) throw tooLarge();
  const result: string[] = [];
  for (let start = 0; start < text.length;) {
    if (result.length >= 50_000) throw tooLarge();
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline + 1;
    result.push(text.slice(start, end));
    start = end;
  }
  return result;
}

// Bounded Myers line diff. At distance d, row[i] is the furthest current
// line reached using i deletions and d-i insertions. Reuse the same tie
// break when retracing so repeated lines always yield the same selection.
function insertion(previous: Int32Array, i: number) {
  return i === 0 || (i < previous.length && previous[i] > previous[i - 1]);
}

function changes(current: string[], baseline: string[]): Change[] {
  let start = 0, end = current.length, to = baseline.length;
  while (start < end && start < to && current[start] === baseline[start]) start++;
  while (end > start && to > start && current[end - 1] === baseline[to - 1]) { end--; to--; }
  if (start === end && start === to) return [];
  if (start === end || start === to) return [{ start, end, from: start, to }];
  if (Math.abs(end - to) > maxDistance) throw tooLarge();

  // Pay for comparing long lines once, not at each visit to the same pair.
  const ids = new Map<string, number>();
  function intern(line: string) {
    const known = ids.get(line);
    if (known !== undefined) return known;
    const id = ids.size;
    ids.set(line, id);
    return id;
  }
  const left = current.slice(start, end).map(intern), right = baseline.slice(start, to).map(intern);
  const trace = [Int32Array.of(start)];
  let work = 0;
  // At most ~2 MiB of trace rows. Abort rather than coalesce an expensive
  // comparison into a file-wide replacement which may include unrelated edits.
  for (let d = 1; d <= maxDistance; d++) {
    const previous = trace[d - 1], row = new Int32Array(d + 1);
    trace.push(row);
    for (let i = 0; i <= d; i++) {
      let x = insertion(previous, i) ? previous[i] : previous[i - 1] + 1;
      let y = x + d - 2 * i;
      while (x < end && y < to && left[x - start] === right[y - start]) {
        if (++work > 2_000_000) throw tooLarge();
        x++;
        y++;
      }
      row[i] = x;
      if (x === end && y === to) return retrace(trace, i);
    }
  }
  throw tooLarge();
}

function retrace(trace: Int32Array[], i: number) {
  const result: Change[] = [];
  for (let d = trace.length - 1; d > 0; d--) {
    const previous = trace[d - 1];
    const insert = insertion(previous, i);
    if (!insert) i--;
    const start = previous[i], from = start + d - 1 - 2 * i;
    const end = insert ? start : start + 1, to = insert ? from + 1 : from;
    const next = result.at(-1);
    if (next && end === next.start && to === next.from) {
      next.start = start;
      next.from = from;
    } else {
      if (result.length >= 100) throw tooLarge();
      result.push({ start, end, from, to });
    }
  }
  return result.reverse();
}

const range = (start: number, count: number) => `${count ? start + 1 : start},${count}`;

/** Preview current → baseline. Apply only the original spans for selected
 * hunks, never re-match context or interpret patch text supplied by a client. */
export function planRestoreHunks(current: string, baseline: string) {
  return planLines(lines(current), lines(baseline));
}

function planLines(before: string[], after: string[], source = before,
  replacement = (span: Change) => after.slice(span.from, span.to).join("")) {
  const spans = changes(before, after);
  let remaining = 60_000;
  const hunks = spans.map(({ start, end, from, to }, id) => {
    const leading = Math.min(3, start - (spans[id - 1]?.end ?? 0));
    const trailing = Math.min(3, (spans[id + 1]?.start ?? before.length) - end);
    const context = leading + trailing;
    const body = [`@@ -${range(start - leading, end - start + context)} +${range(from - leading, to - from + context)} @@`];
    remaining -= body[0].length;
    function emit(prefix: string, line: string) {
      const content = line.endsWith("\n") ? line.slice(0, -1) : line + "\n\\ No newline at end of file";
      remaining -= content.length + 2; // Prefix plus the separator before this line.
      if (remaining < 0) throw tooLarge();
      body.push(prefix + content);
    }
    for (let i = start - leading; i < start; i++) emit(" ", before[i]);
    for (let i = start; i < end; i++) emit("-", before[i]);
    for (let i = from; i < to; i++) emit("+", after[i]);
    for (let i = end; i < end + trailing; i++) emit(" ", before[i]);
    return { id, diff: body.join("\n") };
  });

  function apply(ids: number[]) {
    const selected = new Set(ids);
    if (selected.size !== ids.length || ids.some(id => !Number.isInteger(id) || id < 0 || id >= spans.length)) {
      throw new RangeError("Invalid restore selection");
    }
    let cursor = 0, result = "";
    for (const [id, span] of spans.entries()) {
      if (!selected.has(id)) continue;
      result += source.slice(cursor, span.start).join("") + replacement(span);
      cursor = span.end;
    }
    return result + source.slice(cursor).join("");
  }
  return { hunks, apply };
}

function normalized(line: string) {
  return line.endsWith("\r\n") ? line.slice(0, -2) + "\n" : line;
}

function ending(line?: string) {
  if (line?.endsWith("\n")) return line.endsWith("\r\n") ? "\r\n" : "\n";
}

/** Compare logical lines, then splice replacements into the original working
 * copy. The decoder already canonicalizes uniformly CRLF files. */
export function planTextRestore(current: ProjectText, baseline: ProjectText) {
  const source = lines(current.text), target = lines(baseline.text);
  const before = current.eol === "mixed" ? source.map(normalized) : source;
  const after = baseline.eol === "mixed" ? target.map(normalized) : target;
  const plan = planLines(before, after, source, ({ start, end, from, to }) => {
    if (current.eol === "none") return target.slice(from, to).join("");
    if (current.eol !== "mixed") return after.slice(from, to).join("");
    return after.slice(from, to).map((line, i) => {
      if (!line.endsWith("\n")) return line;
      // Replacements keep each corresponding terminator. Insertions inherit
      // the preceding line's convention, or the first line's at file start.
      const at = Math.min(start + i, end - 1);
      const eol = ending(source[at]) ?? ending(source[at - 1]) ?? ending(source[end]) ?? "\n";
      return line.slice(0, -1) + eol;
    }).join("");
  });
  return {
    hunks: plan.hunks,
    apply: (ids: number[]) => encodeProjectText({ ...current, text: plan.apply(ids),
      eol: current.eol === "none" ? baseline.eol : current.eol }),
  };
}
