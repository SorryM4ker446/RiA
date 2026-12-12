import { decodeProjectText, encodeProjectText, type ProjectText } from "./text";

type Change = { start: number; end: number; from: number; to: number };
const tooLarge = () => new RangeError("Restore diff exceeds preview limits");
export type RestoreHunk = { id: number; diff: string; lines?: { id: number; diff: string }[] };
const defaultLimits = { distance: 1024, hunks: 100, chars: 60_000 };
const terminalLimits = { distance: 2048, hunks: 256, chars: 256 * 1024 };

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

function changes(current: string[], baseline: string[], limits = defaultLimits): Change[] {
  const maxDistance = limits.distance;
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
  // At most ~2 MiB of trace rows (~8 MiB for terminal recovery). Abort rather than coalesce an expensive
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
      if (x === end && y === to) return retrace(trace, i, limits.hunks);
    }
  }
  throw tooLarge();
}

function retrace(trace: Int32Array[], i: number, maxHunks: number) {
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
      if (result.length >= maxHunks) throw tooLarge();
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
  replacement = (span: Change) => after.slice(span.from, span.to).join(""), spans = changes(before, after), terminal = false) {
  let remaining = terminal ? terminalLimits.chars : defaultLimits.chars;
  const parts = new Map<number, { hunk: number; span: Change }>();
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
    const hunk: RestoreHunk = { id, diff: body.join("\n") };
    const count = Math.max(end - start, to - from);
    // Pair the corresponding source and replacement lines in their displayed
    // order. Extra lines are pure insertions or deletions at the same boundary.
    if (terminal && count > 1 && parts.size + count <= 4096) {
      const show = (prefix: string, text: string) => prefix + (text.endsWith("\n") ? text.slice(0, -1) : text + "\n\\ No newline at end of file");
      hunk.lines = Array.from({ length: count }, (_, i) => {
        const lineId = 1000 + parts.size;
        const span = { start: Math.min(start + i, end), end: Math.min(start + i + 1, end),
          from: Math.min(from + i, to), to: Math.min(from + i + 1, to) };
        parts.set(lineId, { hunk: id, span });
        return { id: lineId, diff: [
          ...(start + i < end ? [show("-", before[start + i])] : []),
          ...(from + i < to ? [show("+", after[from + i])] : []),
        ].join("\n") };
      });
    }
    return hunk;
  });

  function apply(ids: number[]) {
    const selected = new Set(ids);
    if (selected.size !== ids.length || ids.some(id => !Number.isInteger(id) || id < 0 ||
      (id >= spans.length && (!parts.has(id) || selected.has(parts.get(id)!.hunk))))) {
      throw new RangeError("Invalid restore selection");
    }
    let cursor = 0, result = "";
    function append(text: string) {
      if (!text) return;
      if (terminal && result && !result.endsWith("\n")) throw new RangeError("Selection joins unterminated lines");
      result += text;
    }
    function splice(span: Change) {
      append(source.slice(cursor, span.start).join(""));
      append(replacement(span));
      cursor = span.end;
    }
    for (const [id, span] of spans.entries()) {
      if (selected.has(id)) splice(span);
      else for (const line of hunks[id].lines ?? []) if (selected.has(line.id)) splice(parts.get(line.id)!.span);
    }
    append(source.slice(cursor).join(""));
    return result;
  }
  return { hunks, apply };
}

// Keep exact terminators when splicing attributed edits. The checkpoint
// stores raw bytes, including mixed line endings and the original BOM.
function exactLines(file: ProjectText) {
  return lines(file.eol === "crlf" ? file.text.replaceAll("\n", "\r\n") : file.text);
}

/** Map an attributed change to today's file only if later edits leave its
 * lines intact and it can still be distinguished from repeated text. */
function locate(expected: string[], actual: string[], drift: Change[], start: number, end: number, haystacks: string[]) {
  if (!drift.length) return start;
  let offset = 0, left = 0, right = expected.length;
  for (const edit of drift) {
    if (edit.end <= start && !(start === end && edit.start === start)) {
      offset = edit.to - edit.end;
      left = edit.end;
    } else if (edit.start >= end && !(start === end && edit.end === end)) {
      right = edit.start;
      break;
    } else return null;
  }
  // A deleted range has no remaining lines to identify its insertion point.
  // Both surviving neighbours (or the corresponding file edges) must agree.
  const from = Math.max(left, start - 3), to = Math.min(right, end + 3);
  if (start === end && ((start && start === from) || (end < expected.length && end === to)
    || (!start && offset) || (end === expected.length && end + offset !== actual.length))) return null;
  if (from === to) return null;
  const needle = "\n" + expected.slice(from, to).join("") + (expected[to - 1].endsWith("\n") ? "" : "\0");
  return haystacks.every(text => {
    const at = text.indexOf(needle);
    return at >= 0 && at === text.lastIndexOf(needle);
  }) ? start + offset : null;
}

/** Hunk IDs always refer to the original post-edit → pre-edit diff.
 * Rebuild that exact subset first and compare it separately with user edits.
 * No user-supplied context or replacement text is ever applied. */
export function planEditHunks(beforeBytes: Buffer, afterBytes: Buffer, currentBytes: Buffer, removed: number[]) {
  const before = decodeProjectText(beforeBytes), after = decodeProjectText(afterBytes), current = decodeProjectText(currentBytes);
  if ([before, after].some(file => file.encoding !== current.encoding || file.bom !== current.bom)) throw tooLarge();
  const original = exactLines(before), edited = exactLines(after), actual = exactLines(current);
  const spans = changes(edited, original);
  if (spans.length > 100) throw tooLarge();
  const undone = new Set(removed);
  if (undone.size !== removed.length || removed.some(id => !spans[id])) throw tooLarge();
  const expected: string[] = [];
  let cursor = 0;
  const targets = spans.map(({ start, end, from, to }, id) => {
    for (; cursor < start; cursor++) expected.push(edited[cursor]);
    const at = expected.length;
    const reversed = undone.has(id);
    const source = reversed ? original : edited;
    for (let i = reversed ? from : start; i < (reversed ? to : end); i++) expected.push(source[i]);
    cursor = end;
    return { start: at, end: expected.length, replacement: reversed ? edited.slice(start, end) : original.slice(from, to) };
  });
  for (; cursor < edited.length; cursor++) expected.push(edited[cursor]);
  const drift = changes(expected, actual);
  const haystacks = drift.length ? [expected, actual].map(text => "\n" + text.join("") + "\0") : [];
  const projected: Change[] = [], ids: number[] = [];
  const output: string[] = [];
  cursor = 0;
  for (const [id, target] of targets.entries()) {
    const start = locate(expected, actual, drift, target.start, target.end, haystacks);
    if (start === null) continue;
    const end = start + target.end - target.start;
    // Restoring a former last line without its own terminator must not join
    // it to a line someone appended after the edit.
    if (end < actual.length && target.replacement.length && !target.replacement.at(-1)!.endsWith("\n")) continue;
    if (start < cursor || end > actual.length || actual.slice(start, end).join("") !== expected.slice(target.start, target.end).join("")) throw tooLarge();
    for (; cursor < start; cursor++) output.push(actual[cursor]);
    const from = output.length;
    for (const line of target.replacement) output.push(line);
    projected.push({ start, end, from, to: output.length });
    ids.push(id);
    cursor = end;
  }
  const plan = planLines(actual, output, actual, undefined, projected);
  return {
    clean: !drift.length, count: spans.length,
    hunks: plan.hunks.map(({ diff }, index) => ({ id: ids[index], diff, undone: undone.has(ids[index]) })),
    apply: (picked: number[]) => encodeProjectText({ ...current, eol: "mixed", text: plan.apply(picked.map(id => ids.indexOf(id))) }),
  };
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
  }, changes(before, after, terminalLimits), true);
  return {
    hunks: plan.hunks,
    apply: (ids: number[]) => encodeProjectText({ ...current, text: plan.apply(ids),
      eol: current.eol === "none" ? baseline.eol : current.eol }),
  };
}
