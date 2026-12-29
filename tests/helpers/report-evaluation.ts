import { isDeepStrictEqual } from "node:util";
import { analyzeReport, type ReportSelection } from "../../src/lib/agents/report-analysis";
import { differentConditions, searchReport, type NotRun } from "../../src/lib/agents/report-context";
import { reportWithHeldActions } from "../../src/lib/agents/report-status";
import type { PersistedAssistantToolItem } from "../../src/lib/ai/ui-message";
import { skippedToolCall } from "../../src/lib/chat/tool-outcome";
import { ApiError } from "../../src/lib/server/api-error";
import { analyzeReportInput, type ReportAnalysisInput } from "../../src/tools/definitions/analyze-report";
import { checkSubagentsInput } from "../../src/tools/definitions/run-subagent";
import { reportSearchMetrics } from "./eval-trace";
import { visibleLength, type ReportVisibility } from "./report-visibility";

type Source = { id: string; title: string; text: string; notRun?: NotRun[] };
type Answer = { values: string[]; token: RegExp; separator?: string };
type Calculation = {
  query: Omit<ReportAnalysisInput, "id" | "verify">;
  scope: { records: number; qualifyingLines: number; values: number; afterLine?: number; beforeLine?: number;
    includeBounds?: ReportAnalysisInput["includeBounds"]; unit?: string; embeddedInWord?: number; separate?: number };
};
export type ReportTask = {
  source: Source; answer: Answer; facts: string[];
  /** Independently specified eligible records, before ordering or deduplication. */
  candidates?: string[];
  /** Each alternative independently specifies both the conditions and the expected scan. */
  calculations: Calculation[];
  /** Alternative scans per requested position, in answer order. */
  components?: Calculation[][];
};
type Turn = { answer: string; finalAnswer: string; calls: PersistedAssistantToolItem[]; tools: string[] };

// Value order and multiplicity matter. The format check uses the grammar of
// the requested values, so a wrong but well-formed identifier can pass it.
export function reportAnswerChecks({ values, token, separator = "" }: Answer, answer: string, finalAnswer: string) {
  const pattern = new RegExp("(?<![A-Za-z0-9_+−＋－-])(?<![0-9]\\.)(?:" + token.source + ")(?![A-Za-z0-9_-]|\\.[0-9])", "gu");
  const expected = values.join(separator);
  if (!values.length || !isDeepStrictEqual(expected.match(pattern), values)) throw new Error("Invalid report answer specification");
  const visible = answer.trim();
  const tokens = visible.match(pattern) ?? [];
  return {
    answerValuesMatch: isDeepStrictEqual(finalAnswer.match(pattern), values),
    formatCorrect: tokens.length === values.length && tokens.join(separator) === visible,
    correctReceipt: visible === expected,
  };
}

export type CalculationScore = {
  source: boolean; replayed: boolean; conditions?: boolean; scope?: boolean; result?: boolean; verified?: boolean;
  inconclusive?: true; evidenceMatch?: boolean; evidenceFor?: number[]; invalidFields?: string[];
  issue?: "invalid-input" | "tool-error" | "no-result" | "source-mismatch";
  differences?: { operation: ReportAnalysisInput["operation"]; unit: "item" | "match" | "row"; alternatives: string[][] };
};

function reportOutput(call: PersistedAssistantToolItem) {
  if (call.state !== "output-available" || call.dynamic || skippedToolCall(call)) return;
  return call.output as Output | undefined;
}

async function replayScan(text: string, query: ReportAnalysisInput) {
  let selection: ReportSelection | undefined;
  const { note: _message, ...value } = await analyzeReport(text, query, undefined, positions => { selection = positions; });
  return { selection, receipt: JSON.parse(JSON.stringify(value)) as { answer: string | null; scope?: Calculation["scope"] } };
}

export async function reportCalculations({ source, answer, calculations, components }: ReportTask, calls: Turn["calls"]) {
  const prepare = (plan: Calculation) => {
    const query = analyzeReportInput.parse({ ...plan.query, id: source.id });
    let replay: ReturnType<typeof replayScan> | undefined;
    return { query, scope: plan.scope, reference: () => replay ??= replayScan(source.text, query) };
  };
  const approved = calculations.map(prepare);
  const parts = components?.map(options => options.map(prepare));
  const scores: CalculationScore[] = [];
  for (const call of calls) {
    if (call.toolName !== "analyzeReport") continue;
    const parsed = analyzeReportInput.safeParse(call.input);
    const input = parsed.data;
    const output = reportOutput(call);
    // A rejected call can have a redacted input. Do not infer its cause from
    // the diagnostic text or give a stale payload credit for a result.
    let issue: CalculationScore["issue"];
    if (!input && call.input != null && !call.dynamic) issue = "invalid-input";
    else if (call.state === "output-error" || output?.error) issue = "tool-error";
    else if (!input || !output?.id || output.status !== "done") issue = "no-result";
    else if (input.id !== source.id || output.id !== source.id) issue = "source-mismatch";
    else if (output.notRunCount !== (source.notRun?.length ?? 0)) issue = "no-result";
    const fromSource = !issue;
    // Only schema field names are safe to retain. Error text, bad values
    // and unknown keys can contain the source or arbitrary model output.
    const invalidFields = issue === "invalid-input" ? [...new Set(parsed.error?.issues.flatMap(({ path: [key] }) =>
      typeof key === "string" && Object.hasOwn(analyzeReportInput.shape, key) ? [key] : []))]
      : issue === "tool-error" && !call.dynamic && validationReason(call) === "invalid-report-extract" ? ["extract"] : [];
    const receipt = { source: fromSource, ...(issue && { issue }), ...(invalidFields.length && { invalidFields }) };
    const alternatives = input ? approved.map(plan => differentConditions(plan.query, input)) : [];
    const matches = approved.filter((_, i) => alternatives[i]?.length === 0);
    const scopeMatches = (plan: typeof approved[number]) => isDeepStrictEqual(plan.scope, output?.scope);
    let replayed = false;
    let scan: Awaited<ReturnType<typeof replayScan>> | undefined;
    if (fromSource && input && output) {
      try {
        // Compare the persisted values, including positions, examples and the
        // optional single-value check. Wording of the explanatory note can change.
        scan = await replayScan(source.text, input);
        const { id: _id, status: _status, notRunCount: _held, note: _note, ...recorded } = output;
        replayed = isDeepStrictEqual(recorded, scan.receipt);
      } catch (error) {
        if (!(error instanceof ApiError && error.code === "VALIDATION_ERROR")) throw error;
      }
    }
    // A broader prefilter can lead to exactly the same supporting records.
    // This comparison applies only to this body. It cannot certify a query
    // in general, or infer equivalence from two empty sets.
    const sameEvidence = async (options: typeof approved, expected: string) => {
      if (!replayed || !input || !scan?.selection || scan.receipt.answer !== expected) return false;
      const scope = scan.receipt.scope;
      for (const option of options) {
        if (option.query.operation !== input.operation) continue;
        if (scopeMatches(option) && !differentConditions(option.query, input).length) return true;
        if (!scan.selection.occurrences.length || !scope || option.scope.unit !== scope.unit) continue;
        const reference = await option.reference();
        if (reference.receipt.answer === expected && isDeepStrictEqual(reference.receipt.scope, option.scope)
          && isDeepStrictEqual(reference.selection, scan.selection)) return true;
      }
      return false;
    };
    const evidenceFor: number[] = [];
    for (const [index, options] of (parts ?? []).entries()) {
      if (await sameEvidence(options, answer.values[index])) evidenceFor.push(index);
    }
    const base = { ...receipt, replayed, ...(replayed && output?.answer === null && { inconclusive: true as const }),
      ...(evidenceFor.length && { evidenceFor }) };
    if (!approved.length) {
      scores.push(base);
      continue;
    }
    const expected = answer.values.join(answer.separator ?? "");
    const result = fromSource && output?.answer === expected;
    scores.push({ ...base, conditions: matches.length > 0, scope: fromSource && approved.some(scopeMatches), result,
      ...(input && !matches.length && { differences: { operation: input.operation,
        unit: input.splitOn ? "item" : input.extract ? "match" : "row", alternatives } }),
      verified: fromSource && replayed && result && matches.some(scopeMatches), evidenceMatch: await sameEvidence(approved, expected) });
  }
  return scores;
}

type Passage = { start: number; text: string; matchStart?: number };
type Output = {
  id: string; title?: string; status: string; error?: unknown;
  note?: string;
  notRunCount?: number; notRun?: NotRun[];
  report?: string; fragment?: string; offset?: number; matches?: Passage[]; more?: boolean; searchOffset?: number; nextSearchOffset?: number;
  literalHits?: number; hitsPerPassage?: number[]; firstMatchStart?: number; lastMatchStart?: number;
  answer?: string | null; scope?: unknown;
  examples?: (Passage & { previous?: Passage; next?: Passage })[];
};

function reportReads(calls: Turn["calls"], source: Source, calculations: CalculationScore[]) {
  let next = 0;
  return calls.flatMap(call => {
    const analysis = call.toolName === "analyzeReport";
    // Preserve call order even when an earlier calculation failed without output.
    const calculation = analysis ? calculations[next++] : undefined;
    if (!analysis && call.toolName !== "checkSubagents") return [];
    const output = reportOutput(call);
    if (!output?.id) return [];
    const query = analysis ? undefined : checkSubagentsInput.safeParse(call.input).data;
    const plan = analysis ? analyzeReportInput.safeParse(call.input).data : undefined;
    const completed = output.id === (plan ?? query)?.id && output.status === "done"
      && (!output.error || (!analysis && reportWithHeldActions(output)));
    const target = completed && output.id === source.id && (analysis || output.title === source.title);
    return [{ ...output, analysis, toolName: call.toolName, toolCallId: call.toolCallId,
      plan: completed ? plan : undefined, target, query, replayed: calculation?.replayed, verified: calculation?.verified,
      evidenceMatch: calculation?.evidenceMatch, evidenceFor: calculation?.evidenceFor,
      shownReportMatches: call.shownReportMatches }];
  });
}

function validationReason(call: PersistedAssistantToolItem) {
  if (call.state !== "output-error" || !call.errorText) return;
  try {
    const error = JSON.parse(call.errorText)?.error;
    if (error?.code === "VALIDATION_ERROR") return error.details?.reason;
  } catch { return; }
}

type Range = { start: number; end: number };
function covers(ranges: Range[], { start, end }: Range) {
  let covered = start;
  for (const range of ranges) {
    if (range.start > covered) break;
    covered = Math.max(covered, range.end);
    if (covered >= end) return true;
  }
  return false;
}

function reportCoverage({ source, facts, candidates = [], answer, components }: ReportTask, reads: ReturnType<typeof reportReads>,
  visible?: ReportVisibility) {
  const { text, notRun = [] } = source;
  const original = JSON.stringify({ report: text, notRun });
  const view = { id: source.id, title: source.title, report: text, notRun, status: "done" as const, error: null };
  const cursors = new Map<string, Set<number>>();
  // Map body positions to the serialized record so a search and a page can
  // supply adjacent parts of a passage. Never include pending actions.
  const position = (index: number) => '{"report":"'.length + JSON.stringify(text.slice(0, index)).length - 2;
  if (!facts.length || new Set(facts).size !== facts.length || new Set(candidates).size !== candidates.length) {
    throw new Error("Expected distinct report passages");
  }
  const locate = (fact: string) => {
    const index = text.indexOf(fact);
    if (!fact || index < 0 || index !== text.lastIndexOf(fact)) throw new Error("Report passage must identify one location");
    return { fact, start: position(index), end: position(index + fact.length) };
  };
  const required = facts.map(locate), eligible = candidates.map(locate);
  const direct = new Set<string>(), examples = new Set<string>();
  const ranges: Range[] = [], finalRanges: Range[] = [], finalExamples = new Set<string>();
  if (components && (components.length !== answer.values.length || components.some(options => !options.length))) {
    throw new Error("Expected calculation alternatives for every answer position");
  }
  const parts = new Set<number>(), finalParts = new Set<number>();
  const supported = new Set<number>(), finalSupported = new Set<number>();
  let verifiedVisible = false, evidenceVisible = false;
  const ordered = (a: Range, b: Range) => a.start - b.start;
  let firstEvidenceRead = 0;
  for (const [i, read] of reads.entries()) {
    if (!read.target) continue;
    const length = visible && visibleLength(visible, read.toolName, read.toolCallId, read, read.plan ?? read.query ?? {});
    const retained = length ?? 0;
    if (read.analysis) {
      // Replay verifies all excerpt positions, including both neighbors.
      // A scan count alone never adds a passage to either coverage measure.
      if (!read.replayed) continue;
      if (read.verified && length !== undefined) verifiedVisible = true;
      if (read.evidenceMatch && length !== undefined) evidenceVisible = true;
      for (const index of read.evidenceFor ?? []) {
        supported.add(index);
        if (length !== undefined) finalSupported.add(index);
      }
      // Results can arrive in any order. Require the correct positional
      // query, scope and answer together, without crediting the full reply.
      for (const [position, options] of (components ?? []).entries()) {
        const plan = read.plan;
        if (!plan || read.answer !== answer.values[position] || !options.some(option =>
          isDeepStrictEqual(read.scope, option.scope) && !differentConditions(plan, { id: source.id, ...option.query }).length)) continue;
        parts.add(position);
        if (length !== undefined) finalParts.add(position);
      }
      for (const [index, row] of (read.examples ?? []).entries()) {
        for (const quote of [row, row.previous, row.next]) {
          if (!quote) continue;
          for (const fact of facts) if (quote.text.includes(fact)) examples.add(fact);
          if (index < retained) {
            for (const fact of [...facts, ...candidates]) if (quote.text.includes(fact)) finalExamples.add(fact);
          }
        }
      }
    } else {
      // Older receipts may lack counters. Any recorded counters describe the
      // original page, before the model's visible passages were shortened.
      if (read.notRunCount !== undefined && read.notRunCount !== notRun.length) continue;
      if (read.notRun !== undefined && !isDeepStrictEqual(read.notRun, notRun)) continue;
      if (read.query?.search) {
        const { search, searchOffset = 0 } = read.query;
        const issued = cursors.get(search) ?? new Set([0]);
        if (!issued.has(searchOffset) || read.searchOffset !== searchOffset) continue;
        const page = searchReport(view, search, searchOffset);
        if (!page?.matches.length || !isDeepStrictEqual(page.matches, read.matches)
          || page.more !== read.more || page.nextSearchOffset !== read.nextSearchOffset) continue;
        if ((["literalHits", "hitsPerPassage", "firstMatchStart", "lastMatchStart"] as const)
          .some(key => read[key] !== undefined && !isDeepStrictEqual(read[key], page[key]))) continue;
        const shown = read.shownReportMatches ?? page.matches.length;
        if (!Number.isSafeInteger(shown) || shown <= 0 || shown > page.matches.length) continue;
        const next = page.matches[shown]?.matchStart ?? page.nextSearchOffset;
        if (next !== undefined) issued.add(next);
        cursors.set(search, issued);
        for (const [index, hit] of page.matches.slice(0, shown).entries()) {
          const range = { start: position(hit.start), end: position(hit.start + hit.text.length) };
          ranges.push(range);
          if (index < retained) finalRanges.push(range);
        }
      } else if (read.report === text && !read.query?.offset) {
        const range = { start: position(0), end: position(text.length) };
        ranges.push(range);
        if (retained === text.length) finalRanges.push(range);
      } else if (typeof read.fragment === "string" && read.fragment && read.offset === (read.query?.offset ?? 0)
        && original.slice(read.offset, read.offset + read.fragment.length) === read.fragment) {
        ranges.push({ start: read.offset, end: read.offset + read.fragment.length });
        if (retained) finalRanges.push({ start: read.offset, end: read.offset + retained });
      }
      ranges.sort(ordered);
      for (const item of required) if (covers(ranges, item)) direct.add(item.fact);
    }
    if (!firstEvidenceRead && facts.every(fact => direct.has(fact) || examples.has(fact))) firstEvidenceRead = i + 1;
  }
  const body = { start: position(0), end: position(text.length) };
  const checks = { firstEvidenceRead, readReceipt: firstEvidenceRead > 0, directCoverage: direct.size === facts.length,
    coveredPassages: direct.size, requiredPassages: facts.length, fullReportRead: covers(ranges, body),
    ...(eligible.length && { requiredCandidates: eligible.length }), finalVisibilityKnown: visible !== undefined,
    ...(components && { verifiedComponents: parts.size, allComponentsVerified: parts.size === components.length,
      allComponentsSupported: supported.size === components.length }) };
  finalRanges.sort(ordered);
  const shown = (item: typeof required[number]) => covers(finalRanges, item) || finalExamples.has(item.fact);
  const passages = required.filter(shown).length, records = eligible.filter(shown).length;
  return { ...checks, ...(visible && {
    ...(reads.some(read => read.verified) && { verifiedCalculationVisible: verifiedVisible }),
    ...(reads.some(read => read.evidenceMatch) && { calculationEvidenceVisible: evidenceVisible }),
    ...(components && { finalComponentsComplete: finalParts.size === components.length,
      finalComponentsSupported: finalSupported.size === components.length }),
    finalFullReport: covers(finalRanges, body), finalVisiblePassages: passages, finalEvidence: passages === required.length,
    ...(eligible.length && { finalVisibleCandidates: records, finalCandidatesComplete: records === eligible.length }),
  }) };
}

export async function scoreReport(task: ReportTask, { answer, finalAnswer, calls, tools }: Turn, delivered: boolean, visible?: ReportVisibility) {
  const calculations = await reportCalculations(task, calls);
  const reads = reportReads(calls, task.source, calculations);
  const searches = reads.filter(read => Array.isArray(read.matches));
  const plans = reads.flatMap(read => read.plan ? [read.plan] : []);
  const permitted = new Set(["findExtensionTools", "checkSubagents", "analyzeReport", "readConversationHistory", "updatePlan"]);
  const values = reportAnswerChecks(task.answer, answer, finalAnswer);
  const coverage = reportCoverage(task, reads, visible);
  const checks = {
    ...values, ...coverage,
    ...(calculations.some(score => score.verified) && { answerAfterVerifiedCalculation: values.answerValuesMatch }),
    ...(coverage.allComponentsVerified && { answerAfterVerifiedComponents: values.answerValuesMatch }),
    noNewWork: tools.every(name => permitted.has(name)) && calls.every(call => permitted.has(call.toolName)),
    delivered,
    reportReads: reads.length,
    reportSearches: searches.length,
    reportAnalyses: reads.filter(read => read.analysis).length,
    calculationAttempts: calculations.length,
    calculationDeclared: task.calculations.length > 0,
    calculationInconclusive: calculations.filter(score => score.inconclusive).length,
    calculationInvalidInputs: calculations.filter(score => score.issue === "invalid-input").length,
    calculationErrors: calculations.filter(score => score.issue === "tool-error").length,
    calculationMissingResults: calculations.filter(score => score.issue === "no-result").length,
    calculationSourceMismatches: calculations.filter(score => score.issue === "source-mismatch").length,
    repeatedCalculations: plans.filter((plan, i) => plans.slice(0, i).some(prior =>
      plan.id === prior.id && !differentConditions(plan, prior).length)).length,
    rejectedSearchCursors: calls.filter(call => call.toolName === "checkSubagents" && validationReason(call) === "unknown-report-cursor").length,
    otherReportReads: reads.filter(read => !read.target).length,
    emptySearches: searches.filter(read => !read.matches?.length).length,
    multipleExcerpts: searches.filter(read => read.matches!.length > 1).length,
    partialSearches: searches.filter(read => read.more).length,
    ...reportSearchMetrics(searches),
    ...calculationChecks(calculations),
  };
  return { pass: checks.correctReceipt && checks.answerValuesMatch && checks.readReceipt && checks.noNewWork && checks.delivered,
    checks, tools, answer, calculations };
}

type CalculationChecks = Partial<Record<"calculationSource" | "calculationConditions" | "calculationScope"
  | "calculationReplay" | "calculationUsable" | "calculationResult" | "calculationVerified" | "calculationEvidence", boolean>>;

export function calculationChecks(scores: CalculationScore[]): CalculationChecks {
  if (!scores.length) return {};
  const available = { calculationSource: scores.some(s => s.source), calculationReplay: scores.some(s => s.replayed),
    calculationUsable: scores.some(s => s.replayed && !s.inconclusive) };
  if (!scores.some(score => score.verified !== undefined)) return available;
  return {
    ...available, calculationConditions: scores.some(s => s.conditions), calculationScope: scores.some(s => s.scope),
    calculationResult: scores.some(s => s.result), calculationVerified: scores.some(s => s.verified),
    calculationEvidence: scores.some(s => s.evidenceMatch),
  };
}
