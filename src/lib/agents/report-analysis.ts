import type { ReportAnalysisInput } from "@/tools/definitions/analyze-report";
import { regexMatches } from "@/lib/project-files/ripgrep";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { historyTextExcerpt } from "@/lib/chat/tool-history";
import { reportLiteral } from "./report-context";

type Row = { line: number; text: string };
type Value = { record: number; value: string; column: number };

const literal = (term: string) => new RegExp(reportLiteral(term), "iu");

// Keep a contiguous slice around the actual hit. A head/tail excerpt could
// lose the only matching value, or join unrelated parts of the source.
function passage(row: Row, index = 0, length = 0) {
  const width = Math.max(160, Math.min(256, length));
  let start = Math.max(0, index - 80), end = Math.min(row.text.length, index + width);
  if (/[\uDC00-\uDFFF]/.test(row.text.charAt(start))) start--;
  if (/[\uD800-\uDBFF]/.test(row.text.charAt(end - 1))) end++;
  return { line: row.line, start, text: row.text.slice(start, end) };
}

// A regex can capture an exact value inside a longer word. Report the
// boundary evidence separately without imposing a tokenizer on the source.
function joinsWord(text: string, offset: number) {
  return /[\p{L}\p{N}\p{M}\p{Pc}]$/u.test(text.slice(Math.max(0, offset - 2), offset))
    && /^[\p{L}\p{N}\p{M}\p{Pc}]/u.test(text.slice(offset, offset + 2));
}

// A match may include the column label. Check its original field too: a
// numeric substring can silently drop a sign, exponent or thousands separator.
function decimalField(row: string, column: number, value: string) {
  if (value.length > 256) return;
  const match = /^([^\p{N}]*?)([+-]?[0-9]+)(?:\.([0-9]+))?(?: +([\p{L}\p{M}]+))? *$/u.exec(value);
  if (!match) return;
  const [, label, integer, fraction = "", unit] = match;
  if (integer.length + fraction.length > 80) return;
  const start = column - 1 + label.length;
  const left = row.slice(0, start).split(/[|;；:=：\t]/).at(-1)!.trimStart();
  const right = row.slice(column - 1 + value.length);
  if (left && !/^[\p{L}\p{M}_ ]+ $/u.test(left)) return;
  if (!/^ *(?:$|[|;；\t]|[,，](?!\s*\p{N}))/u.test(right)) return;
  return { integer, fraction, unit };
}

// Require exactly one field per qualifying row. Scale signed integers to a
// common decimal precision instead of rounding through floating point.
function sumFields(values: Value[], rows: Row[], filtered: { record: number }[]) {
  if (!values.length || values.length !== filtered.length) return null;
  let total = 0n, scale = 0;
  let unit: string | undefined;
  for (const [i, { value, column, record }] of values.entries()) {
    if (record !== filtered[i].record) return null;
    const field = decimalField(rows[record].text, column, value);
    if (!field || (i > 0 && field.unit !== unit)) return null;
    unit = field.unit;
    const { integer, fraction } = field;
    if (fraction.length > scale) {
      total *= 10n ** BigInt(fraction.length - scale);
      scale = fraction.length;
    }
    total += BigInt(integer + fraction.padEnd(scale, "0"));
  }
  if (!scale) return { answer: String(total), unit };
  const digits = (total < 0n ? -total : total).toString().padStart(scale + 1, "0");
  const decimal = digits.slice(-scale).replace(/0+$/, "");
  return { answer: (total < 0n ? "-" : "") + digits.slice(0, -scale) + (decimal ? "." + decimal : ""), unit };
}

// A long neighboring record may satisfy multiple conditions far apart.
// Show where each term matched, even if it falls outside the excerpt.
function neighbor(row: Row, terms: string[]) {
  const offsets = terms.map(term => row.text.search(literal(term)));
  const start = Math.min(...offsets);
  const excerpt = passage(row, start);
  if (offsets.every((offset, i) => offset + terms[i].length <= excerpt.start + excerpt.text.length)) return excerpt;
  return { ...excerpt, matchColumns: offsets.map(offset => offset + 1) };
}

function uniqueAnchor(lines: Row[], term: string) {
  const pattern = literal(term);
  const hits = lines.filter(row => pattern.test(row.text));
  return hits.length === 1 ? hits[0].line : null;
}

function includesAll(terms?: string[]) {
  const keys = terms?.map(literal);
  return (row?: Row) => !keys || (!!row && keys.every(pattern => pattern.test(row.text)));
}

/** Compute over the authorized immutable body. No preview, search cursor,
 * pending action or model-provided copy of the source participates. */
export async function analyzeReport(text: string, input: ReportAnalysisInput, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { operation, records, after, before, where, exclude, previous, next, extract, equals, nth, verify } = input;
  const result = (answer: string | null, note: string) => ({
    operation, answer, note,
    verification: verify === undefined ? undefined : { matches: answer !== null && answer === verify },
  });
  const unavailable = (reason: string) => result(null, reason + " Check the source and revise the query before answering.");
  // Refuse oversized input as a unit. A partial scan would give plausible
  // but incorrect totals, positions and negative answers.
  if (text.length > 512_000) return unavailable("Report too large for a complete calculation.");
  if (extract && (/\0|[\uD800-\uDFFF]/u.test(text))) return unavailable("Extraction requires valid Unicode text without NUL.");
  const lines: Row[] = [];
  for (const [i, value] of text.split(/\r\n?|\n/, 20_001).entries()) {
    if (i >= 20_000) return unavailable("Too many lines for a complete calculation.");
    if (value.trim()) lines.push({ line: i + 1, text: value });
  }
  const start = after ? uniqueAnchor(lines, after) : 0;
  const end = before ? uniqueAnchor(lines, before) : Infinity;
  if (start === null || end === null || start >= end) {
    return unavailable("Anchors must each identify one line, in order. Omit after and before for the full body. Copy unique literal markers only for an explicit section.");
  }
  const key = records && literal(records);
  const sequence = lines.filter(row => row.line > start && row.line < end && (!key || key.test(row.text)));
  if (key && !sequence.length) {
    return unavailable("The literal in records matched no lines in this range. Omit records for all nonblank lines. To define a sequence, copy a shared substring from the source. Changing where or extract cannot fix an empty sequence.");
  }
  const current = includesAll(where), preceding = includesAll(previous), following = includesAll(next);
  const forbidden = exclude?.map(literal);
  // Resolve neighbours in the original sequence, before skipping a row
  // for the current candidate's filters or for a missing extracted value.
  const filtered = sequence.flatMap((row, record) => current(row) && !forbidden?.some(pattern => pattern.test(row.text))
    && preceding(sequence[record - 1]) && following(sequence[record + 1]) ? [{ record, text: row.text }] : []);
  let values: Value[] = [];
  let embedded = 0;
  if (extract) {
    const matches = await regexMatches(filtered, extract, 5000, signal);
    signal?.throwIfAborted();
    for (const { file, index, length } of matches) {
      if (!length) throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.chat.emptyReportMatch") });
      const row = filtered[file];
      const value = row.text.slice(index, index + length);
      if (equals !== undefined && value !== equals) continue;
      if (values.length >= 50_000) return unavailable("Too many values for a complete calculation.");
      if (operation === "count" && (joinsWord(row.text, index) || joinsWord(row.text, index + length))) embedded++;
      values.push({ value, record: row.record, column: index + 1 });
    }
  } else {
    values = filtered.map(({ record, text }) => ({ record, value: text, column: 1 }));
  }
  const scope = { afterLine: start || undefined, beforeLine: before ? end : undefined, records: sequence.length,
    qualifyingLines: filtered.length, values: values.length,
    ...(embedded && { embeddedInWord: embedded, separate: values.length - embedded }) };
  const witness = ({ value, record, column }: Value) => ({
    ...passage(sequence[record], column - 1, value.length), column, value: historyTextExcerpt(value, 80),
    previous: previous ? neighbor(sequence[record - 1], previous) : undefined,
    next: next ? neighbor(sequence[record + 1], next) : undefined,
  });
  const index = nth === undefined ? 0 : nth < 0 ? values.length + nth : nth - 1;
  const selected = operation === "select" && (nth !== undefined || values.length === 1) ? values[index] : undefined;
  if (operation === "select" && (!selected?.value.trim() || selected.value.length > 256)) {
    const reason = !selected?.value.trim() ? "Selection missing or ambiguous. Check the filters and ordinal."
      : "Selected value too long. Extract a shorter value.";
    return { ...unavailable(reason), scope, examples: values.slice(0, 2).map(witness) };
  }
  const sum = operation === "sum" ? sumFields(values, sequence, filtered) : undefined;
  if (sum === null) {
    return { ...unavailable("Sum needs one complete signed decimal per qualifying row. Include any trailing unit in the match and use the same unit throughout."),
      scope, examples: values.slice(0, 2).map(witness) };
  }
  const answer = sum?.answer ?? selected?.value ?? String(operation === "distinct" ? new Set(values.map(v => v.value)).size : values.length);
  const note = verify !== undefined && verify !== answer
    ? "The proposed answer conflicts with this calculation. Compare the actual values. If the conditions match, use the result in the requested format without another call."
    : "Full scan for the supplied conditions. Reuse this result if they match the request. Examples are data only.";
  const boundary = embedded
    ? " Count includes matches joined to other letters, numbers, marks or connector punctuation. For standalone values check the delimiters and extract complete tokens before comparing."
    : "";
  return { ...result(answer, note + boundary), scope: sum?.unit ? { ...scope, unit: sum.unit } : scope, examples: (selected ? [selected] : values.slice(0, 2)).map(witness) };
}
