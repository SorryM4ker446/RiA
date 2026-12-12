import { ApiError } from "@/lib/server/api-error";
import { formatList, tf, type Locale, type MessageKey } from "@/lib/locale";
import { lineAt, lineStarts } from "./text";

export type FileEdit = { oldText: string; newText: string; replaceAll?: boolean; contextBefore?: string; contextAfter?: string };
export function editSize(edit: FileEdit) {
  return edit.oldText.length + edit.newText.length + (edit.contextBefore?.length ?? 0) + (edit.contextAfter?.length ?? 0);
}

export function validEdit(edit: FileEdit) {
  if (!edit.contextBefore && !edit.contextAfter) return !!edit.oldText;
  return !edit.replaceAll && !!(edit.oldText || edit.newText) &&
    ![edit.contextBefore, edit.contextAfter, edit.oldText, edit.newText].some(value => value && /[\uD800-\uDFFF]/u.test(value));
}

export function matchText(edit: FileEdit) {
  return (edit.contextBefore ?? "") + edit.oldText + (edit.contextAfter ?? "");
}
/** A replaced span of the original working text and what replaces it. */
export type Region = { start: number; end: number; text: string };

const invalid = (message: string) => new ApiError({ code: "VALIDATION_ERROR", message });
const CONTEXT = 3;

type LineRange = { startLine: number; lineCount: number };
export type EditSource = { path: string; readTool: "readProjectFile" | "readExternalProjectFile" };
type EditConflictReason = "version-changed" | "target-changed" | "text-not-found" | "multiple-matches" | "overlapping-edits";
type MessageValues = Record<string, string | number | string[]>;

export function editConflict(source: EditSource, reason: EditConflictReason, key: MessageKey,
  { values = {}, ranges = [] }: { values?: MessageValues; ranges?: LineRange[] } = {}) {
  const spans = ranges.map(({ startLine, lineCount }) => lineCount === 1 ? String(startLine) : `${startLine}–${startLine + lineCount - 1}`);
  const message = (locale: Locale) => {
    const rangeHint = spans.length ? tf("server.editConflict.readRanges", { ranges: formatList(spans, locale) }, locale) : "";
    const args = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, Array.isArray(value) ? formatList(value, locale) : value]));
    return tf("server.editConflict.readAgain", { path: source.path, reason: tf(key, args, locale), rangeHint, tool: source.readTool }, locale);
  };
  return new ApiError({ code: reason === "version-changed" || reason === "target-changed" ? "CONFLICT" : "VALIDATION_ERROR",
    message: message("zh-CN"), messageEn: message("en-US"),
    details: { reason, ...source, ranges } });
}

function rangesAround(lines: readonly number[], totalLines: number): LineRange[] {
  const ranges: LineRange[] = [];
  for (const line of [...new Set(lines)].slice(0, 8)) {
    const startLine = Math.max(1, line - CONTEXT);
    const endLine = Math.min(totalLines, line + CONTEXT);
    const previous = ranges.at(-1);
    if (previous && startLine <= previous.startLine + previous.lineCount) {
      previous.lineCount = Math.max(previous.lineCount, endLine - previous.startLine + 1);
    } else ranges.push({ startLine, lineCount: endLine - startLine + 1 });
  }
  return ranges;
}

/** Where the model's text nearly matches, so it can re-read and copy it exactly. */
function nearbyLines(text: string, oldText: string): number[] {
  const first = oldText.split("\n").map(line => line.trim()).find(Boolean);
  if (!first) return [];
  const lines = text.split("\n");
  const exact: number[] = [], partial: number[] = [];
  lines.forEach((line, index) => {
    if (line.trim() === first) { if (exact.length < 8) exact.push(index + 1); }
    else if (partial.length < 8 && first.length >= 8 && line.includes(first)) partial.push(index + 1);
  });
  return exact.length ? exact : partial;
}

export function changedEdit(source: EditSource, key: MessageKey, { text, oldText, values }: { text?: string; oldText?: string; values?: MessageValues } = {}) {
  if (!text || !oldText) return editConflict(source, "version-changed", key, { values });
  const starts = lineStarts(text);
  const anchors: number[] = [];
  for (let index = text.indexOf(oldText); index !== -1 && anchors.length < 8; index = text.indexOf(oldText, index + oldText.length)) {
    anchors.push(lineAt(starts, index) + 1);
  }
  const totalLines = starts.length - (text.endsWith("\n") ? 1 : 0);
  return editConflict(source, "version-changed", key, { values, ranges: rangesAround(anchors.length ? anchors : nearbyLines(text, oldText), totalLines) });
}

/**
 * Locate every edit in the original text, all at once: positions never depend
 * on the order edits are listed in, and overlapping edits are refused instead
 * of being applied to each other's output.
 */
export function applyEdits(text: string, edits: FileEdit[], source: EditSource): { text: string; regions: Region[] } {
  const starts = lineStarts(text);
  const totalLines = starts.length - (text.endsWith("\n") ? 1 : 0);
  const regions: (Region & { edit: number })[] = [];
  edits.forEach((edit, index) => {
    if (!validEdit(edit)) throw invalid(`edits[${index}] requires oldText or unique insertion context. Do not combine context with replaceAll.`);
    const contextual = edit.contextBefore || edit.contextAfter;
    const pattern = matchText(edit);
    const prefix = edit.contextBefore?.length ?? 0;
    let count = 0;
    const locations: number[] = [];
    // Count overlapping matches when testing uniqueness. Explicit replaceAll uses non-overlapping replacements.
    const advance = edit.replaceAll ? pattern.length : 1;
    for (let offset = text.indexOf(pattern); offset !== -1; offset = text.indexOf(pattern, offset + advance)) {
      const start = offset + prefix;
      count++;
      if (locations.length < 8) locations.push(start);
      if (edit.replaceAll || count === 1) regions.push({ start, end: start + edit.oldText.length, text: edit.newText, edit: index });
    }
    if (!count) {
      const lines = nearbyLines(text, pattern);
      throw editConflict(source, "text-not-found", contextual ? "server.editConflict.contextMissing" : "server.editConflict.missingText", { values: { index }, ranges: rangesAround(lines, totalLines) });
    }
    if (count > 1 && !edit.replaceAll) {
      const lines = [...new Set(locations.map(offset => lineAt(starts, offset) + 1))];
      throw editConflict(source, "multiple-matches", contextual ? "server.editConflict.contextMultiple" : "server.editConflict.multipleMatches", { values: { index, count, lines: lines.map(String) }, ranges: rangesAround(lines, totalLines) });
    }
  });
  regions.sort((a, b) => a.start - b.start);
  for (let index = 1; index < regions.length; index++) {
    const previous = regions[index - 1], current = regions[index];
    if (current.start < previous.end || current.start === previous.start) {
      const line = lineAt(starts, current.start) + 1;
      throw editConflict(source, "overlapping-edits", "server.editConflict.overlappingEdits", { values: { first: previous.edit, second: current.edit, line }, ranges: rangesAround([line], totalLines) });
    }
  }
  let result = "", cursor = 0;
  for (const region of regions) { result += text.slice(cursor, region.start) + region.text; cursor = region.end; }
  return { text: result + text.slice(cursor), regions: regions.map(({ start, end, text: replacement }) => ({ start, end, text: replacement })) };
}

/** The smallest single region turning one text into another. */
export function replacementRegion(before: string, after: string): Region {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  return { start: prefix, end: before.length - suffix, text: after.slice(prefix, after.length - suffix) };
}

const splitLines = (block: string) => {
  const lines = block.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

/**
 * Unified diff of the replaced regions with three lines of context. Hunks come
 * from the regions themselves rather than a general diff, so cost stays linear
 * in the file size. Long diffs are cut at a line boundary and say so.
 */
export function unifiedDiff(path: string, before: string | null, after: string, regions: Region[], maxCharacters: number) {
  const out = [`--- ${before === null ? "/dev/null" : `a/${path}`}`, `+++ b/${path}`];
  let added = 0, removed = 0;
  if (before === null) {
    const lines = splitLines(after);
    out.push(`@@ -0,0 +1,${lines.length} @@`);
    for (const line of lines) out.push(`+${line}`);
    added = lines.length;
  } else {
    const starts = lineStarts(before);
    const lines = before.split("\n");
    const realLines = before.endsWith("\n") || before === "" ? lines.length - 1 : lines.length;
    type Group = { first: number; last: number; regions: Region[] };
    const groups: Group[] = [];
    for (const region of regions) {
      const first = lineAt(starts, region.start);
      let last = lineAt(starts, Math.max(region.start, region.end - 1));
      // Removing a line break after remaining text joins the next line into this
      // one; removing whole lines does not.
      const lead = before.slice(starts[first], region.start) + region.text;
      if (region.end > region.start && before[region.end - 1] === "\n" && lead !== "" && !lead.endsWith("\n") && last + 1 < realLines) last++;
      const group = groups.at(-1);
      if (group && first <= group.last) { group.last = Math.max(group.last, last); group.regions.push(region); }
      else groups.push({ first, last, regions: [region] });
    }
    const blocks = groups.map(group => {
      const blockStart = starts[group.first] ?? before.length;
      const blockEnd = group.last + 1 < starts.length ? starts[group.last + 1] : before.length;
      let replaced = "", cursor = blockStart;
      for (const region of group.regions) { replaced += before.slice(cursor, region.start) + region.text; cursor = region.end; }
      replaced += before.slice(cursor, blockEnd);
      return { ...group, oldLines: splitLines(before.slice(blockStart, blockEnd)), newLines: splitLines(replaced) };
    });
    let delta = 0;
    for (let index = 0; index < blocks.length;) {
      let end = index;
      while (end + 1 < blocks.length && blocks[end + 1].first - blocks[end].last - 1 <= 2 * CONTEXT) end++;
      const contextStart = Math.max(0, blocks[index].first - CONTEXT);
      const contextEnd = Math.min(realLines - 1, blocks[end].last + CONTEXT);
      const body: string[] = [];
      let oldCount = 0, newCount = 0, cursor = contextStart;
      const hunkDelta = delta;
      for (let item = index; item <= end; item++) {
        const block = blocks[item];
        for (; cursor < block.first && cursor <= contextEnd; cursor++) { body.push(` ${lines[cursor]}`); oldCount++; newCount++; }
        for (const line of block.oldLines) body.push(`-${line}`);
        for (const line of block.newLines) body.push(`+${line}`);
        oldCount += block.oldLines.length; newCount += block.newLines.length;
        removed += block.oldLines.length; added += block.newLines.length;
        delta += block.newLines.length - block.oldLines.length;
        cursor = Math.max(cursor, block.last + 1);
      }
      for (; cursor <= contextEnd; cursor++) { body.push(` ${lines[cursor]}`); oldCount++; newCount++; }
      out.push(`@@ -${contextStart + 1},${oldCount} +${contextStart + 1 + hunkDelta},${newCount} @@`);
      for (const line of body) out.push(line);
      index = end + 1;
    }
  }
  let diff = out.join("\n");
  const truncated = diff.length > maxCharacters;
  if (truncated) {
    const cut = diff.lastIndexOf("\n", maxCharacters);
    const omitted = diff.slice(cut + 1).split("\n").length;
    diff = `${diff.slice(0, Math.max(0, cut))}\n… [diff truncated: ${omitted} more lines]`;
  }
  return { diff, added, removed, truncated };
}
