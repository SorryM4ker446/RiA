import { reportAnswerLimit, type ReportAnalysisInput } from "@/tools/definitions/analyze-report";
import { InvalidRegexError, regexMatches } from "@/lib/project-files/ripgrep";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { historyTextExcerpt } from "@/lib/chat/tool-history";
import { countUnitNote, reportLiteral } from "./report-context";

type Row = { line: number; text: string };
type Value = { record: number; value: string; column: number };

const literal = (term: string) => new RegExp(reportLiteral(term), "iu");

// Separators are literal code points. Keep UTF-16 offsets into the original
// row, including when whitespace was trimmed or a separator spans two units.
function* listItems(rows: { text: string }[], splitOn: string, target: string, edges?: Set<number>) {
  const separators = new Set(splitOn);
  for (const [file, { text }] of rows.entries()) {
    let start = 0;
    for (let end = 0; end <= text.length;) {
      const char = end < text.length ? String.fromCodePoint(text.codePointAt(end)!) : "";
      if (!char || separators.has(char)) {
        const span = text.slice(start, end).trimStart();
        const item = span.trimEnd();
        if (item === target) yield { file, index: end - span.length, length: target.length };
        // A row label or trailer may still be attached. A longer item can
        // also be intentional. Surface the position without splitting it.
        else if (edges && edges.size < 3 && ((start === 0 && item.endsWith(target)) || (end === text.length && item.startsWith(target)))) {
          edges.add(file);
        }
        start = end + char.length;
      }
      end += char.length || 1;
    }
  }
}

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

// A regex word boundary can also occur inside a compound code. Only
// the source's delimiter convention determines whether the match is whole.
function touchesPunctuation(text: string, start: number, value: string) {
  const end = start + value.length;
  return (/^[\p{L}\p{N}\p{M}\p{Pc}]/u.test(value)
    && /[\p{L}\p{N}\p{M}\p{Pc}][\p{P}\p{S}]$/u.test(text.slice(Math.max(0, start - 4), start)))
    || (/[\p{L}\p{N}\p{M}\p{Pc}]$/u.test(value)
      && /^[\p{P}\p{S}][\p{L}\p{N}\p{M}\p{Pc}]/u.test(text.slice(end, end + 4)));
}

// A consumed delimiter may prevent another match. Check only the gaps
// between retained matches on the same row, using their UTF-16 offsets.
function sharesSeparator(rows: Row[], values: Value[]) {
  return values.some(({ record, column, value }, i) => {
    const body = value.trim();
    const left = /^[\p{P}\p{S}]/u.exec(body)?.[0];
    const right = /[\p{P}\p{S}]$/u.exec(body)?.[0];
    if (!left && !right && body === value) return false;
    const item = body.slice(left?.length ?? 0, body.length - (right?.length ?? 0)).trim();
    if (!item) return false;
    const text = rows[record].text, start = column - 1, end = start + value.length;
    const previous = values[i - 1], next = values[i + 1];
    const from = previous?.record === record ? previous.column - 1 + previous.value.length : 0;
    const to = next?.record === record ? next.column - 1 : text.length;
    // Padding can be inside the regex match or in the gap. When whitespace
    // itself is the delimiter, keep it for the outer boundary check.
    if (left || /^\s/.test(value)) {
      const gap = text.slice(from, start).trimEnd();
      if (gap.endsWith(item)) {
        let before = from + gap.length - item.length;
        if (left) while (before > 0 && /\s/.test(text[before - 1])) before--;
        if (before === 0 || text.endsWith(left ?? value[0], before)) return true;
      }
    }
    if (right || /\s$/.test(value)) {
      const gap = text.slice(end, to).trimStart();
      if (gap.startsWith(item)) {
        let after = to - gap.length + item.length;
        if (right) while (after < text.length && /\s/.test(text[after])) after++;
        // The following match may consume a different delimiter. Only
        // consider a complete repeated item between the two matches.
        if (right && after === to && next?.record === record) {
          const adjacent = next.value.trim().replace(/^[\p{P}\p{S}]|[\p{P}\p{S}]$/gu, "").trim();
          if (/^[\p{P}\p{S}]/u.test(next.value.trimStart()) && adjacent === item) return true;
        }
        if (after === text.length || text.startsWith(right ?? value.at(-1)!, after)) return true;
      }
    }
    return false;
  });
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

function repeatedTerm(rows: { text: string }[], term: string) {
  const pattern = literal(term);
  return rows.some(({ text }) => {
    const hit = pattern.exec(text);
    return hit && pattern.test(text.slice(hit.index + hit[0].length));
  });
}

// Recheck a retained (or excluded) row with word edges on just the ends
// that are word characters. A separate whole occurrence already supports
// the filter, even if an embedded substring also appears on this line.
function wholeTerms(terms?: string[], any = false) {
  const word = /[\p{L}\p{N}\p{M}\p{Pc}]/u;
  const patterns = terms?.map(term => {
    const points = [...term];
    const left = word.test(points[0]) ? `(?<!${word.source})` : "";
    const right = word.test(points.at(-1)!) ? `(?!${word.source})` : "";
    return new RegExp(left + reportLiteral(term) + right, "iu");
  });
  return (row: Row) => !patterns || (any ? patterns.some(pattern => pattern.test(row.text)) : patterns.every(pattern => pattern.test(row.text)));
}

/** Local replay can compare source positions without exposing the body or
 * expanding tool receipts. Occurrences precede selection and deduplication. */
export type ReportSelection = {
  interval: [first: number, last: number];
  rows: [line: number, previous: number, next: number][];
  occurrences: [line: number, column: number, length: number][];
  selected?: number;
};

/** Compute over the authorized immutable body. No preview, search cursor,
 * pending action or model-provided copy of the source participates. */
export async function analyzeReport(text: string, input: ReportAnalysisInput, signal?: AbortSignal,
  observe?: (selection: ReportSelection) => void) {
  signal?.throwIfAborted();
  const { operation, records, after, before, includeBounds, where, exclude, previous, next, extract, splitOn, equals, nth, verify } = input;
  const result = (answer: string | null, note: string) => ({
    operation, answer, note,
    verification: verify === undefined ? undefined : { matches: answer !== null && answer === verify },
  });
  const unavailable = (reason: string) => result(null, reason + " Check the source and revise the query before answering."
    + (input.retryExtract ? " Keep retryExtract true only for another correction to the same field." : ""));
  // Refuse oversized input as a unit. A partial scan would give plausible
  // but incorrect totals, positions and negative answers.
  if (text.length > 512_000) return unavailable("Report too large for a complete calculation.");
  if ((extract || splitOn) && /\0|[\uD800-\uDFFF]/u.test(text)) return unavailable("Extraction requires valid Unicode text without NUL.");
  const lines: Row[] = [];
  for (const [i, value] of text.split(/\r\n?|\n/, 20_001).entries()) {
    if (i >= 20_000) return unavailable("Too many lines for a complete calculation.");
    if (value.trim()) lines.push({ line: i + 1, text: value });
  }
  const start = after ? uniqueAnchor(lines, after) : 0;
  const end = before ? uniqueAnchor(lines, before) : Infinity;
  const includeStart = includeBounds === "after" || includeBounds === "both";
  const includeEnd = includeBounds === "before" || includeBounds === "both";
  if (start === null || end === null || start > end || (start === end && includeBounds !== "both")) {
    return unavailable("Anchors must each identify one line, in order. Omit after and before for the full body. Copy unique literal markers only for an explicit section.");
  }
  const key = records && literal(records);
  const current = includesAll(where), preceding = includesAll(previous), following = includesAll(next);
  const forbidden = exclude?.map(literal);
  const rejected = (row: Row) => forbidden?.some(pattern => pattern.test(row.text));
  let outsideSequence = 0;
  let omittedPrevious: number | undefined, omittedNext: number | undefined;
  const omittedLines: number[] = [];
  const matchingBoundaries: number[] = [];
  let firstInRange = 0, lastInRange = 0;
  const endpointChecks: string[] = [];
  const omittedEndpoint = (row: Row, field: string) => {
    if (operation === "sum" && (row.line === start || row.line === end)) {
      endpointChecks.push(`Endpoint line ${row.line} was filtered out by ${field}.`);
    }
  };
  const sequence = lines.filter(row => {
    const atExcludedMarker = (row.line === start && !includeStart) || (row.line === end && !includeEnd);
    if (operation === "sum" && atExcludedMarker && (key || where)
      && (!key || key.test(row.text)) && current(row) && !rejected(row)) matchingBoundaries.push(row.line);
    if (row.line < start || row.line > end || atExcludedMarker) return false;
    // Replay compares the actual nonblank interval before any record or
    // row filters. Adjacent outside markers can delimit the same span.
    if (observe) {
      firstInRange ||= row.line;
      lastInRange = row.line;
    }
    if (!key || key.test(row.text)) return true;
    omittedEndpoint(row, "records");
    if (previous && !omittedPrevious && preceding(row)) omittedPrevious = row.line;
    if (next && !omittedNext && following(row)) omittedNext = row.line;
    // A narrow record marker can omit whole groups or endpoints. Leave
    // the sequence unchanged and report only the independent row filters.
    if (where && current(row) && !rejected(row)) {
      outsideSequence++;
      if (omittedLines.length < 3) omittedLines.push(row.line);
    }
    return false;
  });
  if (key && !sequence.length) {
    const reason = "The literal in records matched no lines in this range. Omit records for all nonblank lines. To define a sequence, copy a shared substring from the source. Changing where or extract cannot fix an empty sequence.";
    return unavailable([reason, ...endpointChecks].join(" "));
  }
  // Resolve neighbours in the original sequence, before skipping a row
  // for the current candidate's filters or for a missing extracted value.
  let excluded = 0, candidates = 0, previousMatches = 0, nextMatches = 0;
  const whole = { where: wholeTerms(where), previous: wholeTerms(previous), next: wholeTerms(next), exclude: wholeTerms(exclude, true) };
  const embeddedFilters = new Set<string>();
  const checkEdges = (field: keyof typeof whole, row: Row) => {
    if (!embeddedFilters.has(field) && !whole[field](row)) embeddedFilters.add(field);
  };
  const rejectedLists: Row[] = [];
  const filtered = sequence.flatMap((row, record) => {
    if (!current(row)) {
      omittedEndpoint(row, "where");
      return [];
    }
    if (rejected(row)) {
      omittedEndpoint(row, "exclude");
      excluded++;
      checkEdges("exclude", row);
      if (splitOn) rejectedLists.push(row);
      return [];
    }
    candidates++;
    const left = preceding(sequence[record - 1]), right = following(sequence[record + 1]);
    if (left) previousMatches++;
    if (right) nextMatches++;
    if (!left || !right) {
      omittedEndpoint(row, !left && !right ? "previous and next" : !left ? "previous" : "next");
      return [];
    }
    if (where) checkEdges("where", row);
    if (previous) checkEdges("previous", sequence[record - 1]);
    if (next) checkEdges("next", sequence[record + 1]);
    return [{ record, text: row.text }];
  });
  let values: Value[] = [];
  let embedded = 0, rowsWithValues = 0;
  let punctuation = false, rejectedValue = false;
  let multipleMatchLine: number | undefined;
  const edges = new Set<number>();
  if (extract || splitOn) {
    try {
      // Invalid byte boundaries can surface while consuming the lazy iterator.
      const matches = splitOn ? listItems(filtered, splitOn, equals!, edges) : await regexMatches(filtered, extract!, 5000, signal);
      signal?.throwIfAborted();
      for (const { file, index, length } of matches) {
        if (!length) throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.chat.emptyReportMatch"),
          details: { reason: "invalid-report-extract" } });
        const row = filtered[file];
        const value = row.text.slice(index, index + length);
        if (equals !== undefined && value !== equals) {
          rejectedValue = true;
          continue;
        }
        if (values.length >= 50_000) return unavailable("Too many values for a complete calculation.");
        if (extract && operation === "count") {
          if (joinsWord(row.text, index) || joinsWord(row.text, index + length)) embedded++;
          else punctuation ||= touchesPunctuation(row.text, index, value);
        }
        if (values.at(-1)?.record !== row.record) rowsWithValues++;
        else multipleMatchLine ??= sequence[row.record].line;
        values.push({ value, record: row.record, column: index + 1 });
      }
    } catch (error) {
      if (!(error instanceof InvalidRegexError)) throw error;
      throw new ApiError({ code: error.code, message: t("lib.chat.invalidReportPattern"),
        details: { reason: "invalid-report-extract" } });
    }
  } else {
    values = filtered.map(({ record, text }) => ({ record, value: text, column: 1 }));
  }
  const scope = { afterLine: start || undefined, beforeLine: before ? end : undefined, ...(includeBounds && { includeBounds }), records: sequence.length,
    qualifyingLines: filtered.length, values: values.length,
    ...(embedded && { embeddedInWord: embedded, separate: values.length - embedded }) };
  // Explain the operations actually applied, even when a proposed number
  // matches. Counts and source positions never copy untrusted text into advice.
  const checks: string[] = [];
  if (where && !candidates && !excluded) {
    checks.push("No record contains every where term. The id already selects the report. Check whether each term occurs on the same row.");
  }
  if (outsideSequence) {
    checks.push(`The records marker omitted ${outsideSequence} other in-range ${outsideSequence === 1 ? "line" : "lines"} passing where/exclude (first omitted: ${omittedLines.join(", ")}). Check that the marker covers the intended sequence.`);
  }
  if (matchingBoundaries.length) {
    checks.push(`Excluded boundary ${matchingBoundaries.length === 1 ? "line" : "lines"} ${matchingBoundaries.join(", ")} also matched the row filters. Check whether the requested range includes its endpoints.`);
  }
  if (includeBounds) {
    const markers = [...new Set([...(includeStart ? [start] : []), ...(includeEnd ? [end] : [])])];
    checks.push(`Range includes marker ${markers.length === 1 ? "line" : "lines"} ${markers.join(", ")} before filtering.`);
    checks.push(...endpointChecks);
  }
  if (records) {
    const wholeMarker = wholeTerms([records]);
    if (sequence.some(wholeMarker) && sequence.some(row => !wholeMarker(row))) embeddedFilters.add("records");
  }
  if (embeddedFilters.size) {
    checks.push(`Some ${[...embeddedFilters].join(", ")} conditions matched only inside longer words. For exact fields include the field delimiters.`);
  }
  if (extract?.includes("(")) checks.push("Each non-overlapping full match supplies a value, including text outside capture groups.");
  if (excluded) {
    checks.push(`After where, exclude dropped ${excluded} of ${candidates + excluded} whole rows.`);
    if (splitOn) {
      const examples = new Set<number>();
      for (const { file } of listItems(rejectedLists, splitOn, equals!)) {
        examples.add(rejectedLists[file].line);
        if (examples.size === 3) break;
      }
      if (examples.size) checks.push(`Some dropped rows contain exact items matching equals (source lines: ${[...examples].join(", ")}). Only exclude for row-level conditions.`);
    } else if (operation === "count") checks.push("For mixed rows, compare individual tokens with splitOn and equals.");
  }
  if (previous || next) {
    checks.push(`Immediate neighbor checks kept ${filtered.length} of ${candidates} candidate rows.`);
    if (candidates && !previousMatches && omittedPrevious) checks.push(`The records marker omitted a row matching previous (line ${omittedPrevious}).`);
    if (candidates && !nextMatches && omittedNext) checks.push(`The records marker omitted a row matching next (line ${omittedNext}).`);
    if (previous && next && candidates && !filtered.length) {
      checks.push(`Tested separately, previous matched ${previousMatches}, next matched ${nextMatches}.`
        + (previousMatches && nextMatches ? " They matched different rows." : ""));
    }
    if (!where) checks.push("No where conditions on the current row.");
    if (extract && filtered.length && !values.length) checks.push("Extraction uses the current row only. Put the desired row in where and move its neighbor's conditions to previous or next.");
  }
  if ((extract || splitOn) && filtered.length && !values.length) {
    if (splitOn) checks.push("No trimmed item matched equals on the qualifying rows.");
    else checks.push(rejectedValue ? "Regex matched, but no full match satisfied equals." : "Regex found no match on the qualifying rows.");
  } else if ((extract || splitOn) && rowsWithValues < filtered.length) {
    checks.push(`Retained values from ${rowsWithValues} of ${filtered.length} qualifying rows.`);
  }
  if (multipleMatchLine && (operation === "select" || operation === "sum")) {
    checks.push(`Source line ${multipleMatchLine} supplied multiple matches.` + (operation === "select" ? " nth ranks each match separately." : ""));
  }
  if (edges.size) {
    const lines = Array.from(edges).map(file => sequence[filtered[file].record].line);
    checks.push(`Longer first or last items containing the target were excluded (examples on source lines: ${lines.join(", ")}). Check whether splitOn separates the list from a label or trailer. Keep compound items intact.`);
  }
  const explain = (note: string) => [note, ...checks].join(" ");
  const witness = ({ value, record, column }: Value) => ({
    ...passage(sequence[record], column - 1, value.length), column, value: historyTextExcerpt(value, 80),
    previous: previous ? neighbor(sequence[record - 1], previous) : undefined,
    next: next ? neighbor(sequence[record + 1], next) : undefined,
  });
  const index = nth === undefined ? 0 : nth < 0 ? values.length + nth : nth - 1;
  const selected = operation === "select" && (nth !== undefined || values.length === 1) ? values[index] : undefined;
  if (operation === "select" && (!selected?.value.trim() || selected.value.length > reportAnswerLimit)) {
    if (nth !== undefined && values.length && !selected) {
      const unit = extract ? (values.length === 1 ? "match" : "matches") : (values.length === 1 ? "row" : "rows");
      checks.push(`The ordinal is outside the filtered range (${values.length} filtered ${unit}).`);
    }
    const reason = !selected?.value.trim() ? "Selection missing or ambiguous. Check the filters and ordinal."
      : "Selected value too long. Extract a shorter value.";
    return { ...unavailable(explain(reason)), scope, examples: values.slice(0, 2).map(witness) };
  }
  const sum = operation === "sum" ? sumFields(values, sequence, filtered) : undefined;
  if (sum === null) {
    return { ...unavailable(explain("Sum needs one complete signed decimal per qualifying row. Use extract to isolate the field. Include any trailing unit in the match and use the same unit throughout. When correcting only extract, keep the same range and row filters.")),
      scope, examples: values.slice(0, 2).map(witness) };
  }
  let distinct: number | undefined;
  let repeatedLines: string | undefined;
  if (operation === "distinct" || (operation === "count" && extract && equals === undefined)) {
    const firstLine = new Map<string, number>();
    for (const { value, record } of values) {
      const line = sequence[record].line, first = firstLine.get(value);
      if (first === undefined) firstLine.set(value, line);
      else if (!repeatedLines && first !== line) {
        repeatedLines = `source lines ${first} and ${line}`;
        if (operation === "count") break;
      }
    }
    if (operation === "distinct") distinct = firstLine.size;
  }
  if (distinct !== undefined) {
    const example = repeatedLines ? ` Counted the same value on ${repeatedLines} once.` : "";
    const wholeRows = !extract || (values.length > 0 && values.every(v => v.value === sequence[v.record].text));
    if (extract && distinct > 1 && distinct === values.length) checks.push("Every full match was different.");
    if (!wholeRows && distinct > 1 && (distinct === values.length || extract?.includes("("))) checks.push("Check for varying labels in the key.");
    if (wholeRows) checks.push("The key is the entire line, including labels. For a shared field extract only that field.");
    checks.push(`Across all qualifying rows, ${values.length - distinct} of ${values.length} ${extract ? "values" : "whole lines"} were duplicates.` + example);
    if (values.length > 1 && values[0].value === values[1].value) checks.push("The first examples repeat one key. The answer counts all unique keys.");
  }
  const answer = sum?.answer ?? selected?.value ?? String(distinct ?? values.length);
  if (operation === "count") {
    checks.push(countUnitNote(input));
    if (!extract && !splitOn && where?.some(term => repeatedTerm(filtered, term))) {
      checks.push("A where term repeats within a row. For individual items use splitOn and equals.");
    } else if (!splitOn && values.length > 1) {
      if (repeatedLines) checks.push(`Identical matches occur on ${repeatedLines}.`);
      checks.push("Repeated keys count separately. For unique keys use distinct and extract only the key.");
    }
  }
  if (selected) {
    checks.push(`Selected ${extract ? "match" : "row"} ${index + 1} of ${values.length} in source order after filtering.`
      + (nth && nth < 0 ? ` Position ${-nth} from the end.` : ""));
    const candidate = literal(answer);
    if (equals || extract === reportLiteral(answer) || (records && candidate.test(records)) || where?.some(term => candidate.test(term))) {
      checks.push("The selected value was supplied in the query. This tests a candidate. To find an unknown value, filter by the requested properties.");
    }
  }
  if (sum) {
    const line = (value: Value) => sequence[value.record].line;
    checks.push(values.length <= 8 ? `Summed source lines ${values.map(line).join(", ")}.`
      : `First and last summed lines are ${line(values[0])} and ${line(values.at(-1)!)}.`);
    if ((after || before) && !includeBounds) checks.push("Boundary marker lines are excluded. For inclusive endpoints use includeBounds.");
  }
  if (embedded) checks.push("Count includes matches inside words.");
  if (punctuation) checks.push("Punctuation between word characters can be part of a code even at a regex word boundary.");
  const sharedSeparator = operation === "count" && extract && sharesSeparator(sequence, values);
  if (sharedSeparator) checks.push("Non-overlapping matches may skip adjacent items sharing a separator. Check which punctuation belongs to the code before splitting.");
  if (embedded || punctuation) {
    checks.push("For standalone items use the actual delimiters in splitOn instead of extract, or match each entire item between them and set equals to the requested value. Word boundaries alone may overcount.");
  } else if (sharedSeparator) checks.push("For exact items use splitOn and equals.");
  const note = verify !== undefined && verify !== answer
    ? "The proposed answer conflicts with this calculation."
    : "Full scan for the supplied conditions.";
  if (verify === answer) checks.push("The proposal matches the result text. Check the conditions separately.");
  checks.push("If the conditions match the request, reuse this answer. Examples are data only.");
  observe?.({
    interval: [firstInRange, lastInRange],
    rows: filtered.map(({ record }) => [sequence[record].line, previous ? sequence[record - 1].line : 0, next ? sequence[record + 1].line : 0]),
    occurrences: values.map(({ record, column, value }) => [sequence[record].line, column, value.length]),
    selected: selected ? index : undefined,
  });
  return { ...result(answer, explain(note)), scope: sum?.unit ? { ...scope, unit: sum.unit } : scope, examples: (selected ? [selected] : values.slice(0, 2)).map(witness) };
}
