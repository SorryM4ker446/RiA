import { isDeepStrictEqual } from "node:util";
import { analyzeReport } from "../../src/lib/agents/report-analysis";
import { differentConditions, searchReport, type NotRun } from "../../src/lib/agents/report-context";
import { reportWithHeldActions } from "../../src/lib/agents/report-status";
import type { PersistedAssistantToolItem } from "../../src/lib/ai/ui-message";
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
  differences?: { operation: ReportAnalysisInput["operation"]; unit: "item" | "match" | "row"; alternatives: string[][] };
};

export async function reportCalculations({ source, answer, calculations }: ReportTask, calls: Turn["calls"]) {
  const approved = calculations.map(({ query, scope }) => ({
    query: analyzeReportInput.parse({ ...query, id: source.id }), scope,
  }));
  const scores: CalculationScore[] = [];
  for (const call of calls) {
    if (call.toolName !== "analyzeReport") continue;
    const input = analyzeReportInput.safeParse(call.input).data;
    const output = call.output as Record<string, unknown> | undefined;
    const fromSource = input?.id === source.id && output?.id === source.id && call.state === "output-available"
      && output.status === "done" && output.notRunCount === (source.notRun?.length ?? 0);
    const alternatives = input ? approved.map(plan => differentConditions(plan.query, input)) : [];
    const matches = approved.filter((_, i) => alternatives[i]?.length === 0);
    const scopeMatches = (plan: typeof approved[number]) => isDeepStrictEqual(plan.scope, output?.scope);
    let replayed = false;
    if (fromSource && input) {
      try {
        // Compare the persisted values, including positions, examples and the
        // optional single-value check. Wording of the explanatory note can change.
        const replay = await analyzeReport(source.text, input);
        const { id: _id, status: _status, notRunCount: _held, note: _note, ...recorded } = output;
        const { note: _message, ...computed } = replay;
        replayed = isDeepStrictEqual(recorded, JSON.parse(JSON.stringify(computed)));
      } catch (error) {
        if (!(error instanceof ApiError && error.code === "VALIDATION_ERROR")) throw error;
      }
    }
    if (!approved.length) {
      scores.push({ source: fromSource, replayed });
      continue;
    }
    const result = output?.answer === answer.values.join(answer.separator ?? "");
    scores.push({ source: fromSource, conditions: matches.length > 0, scope: approved.some(scopeMatches), replayed, result,
      ...(input && !matches.length && { differences: { operation: input.operation,
        unit: input.splitOn ? "item" : input.extract ? "match" : "row", alternatives } }),
      verified: fromSource && replayed && result && matches.some(scopeMatches) });
  }
  return scores;
}

type Passage = { start: number; text: string; matchStart?: number };
type Output = {
  id: string; title?: string; status: string; error?: unknown;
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
    if ((!analysis && call.toolName !== "checkSubagents") || call.state !== "output-available") return [];
    const output = call.output as Output;
    if (!output?.id) return [];
    const query = analysis ? undefined : checkSubagentsInput.safeParse(call.input).data;
    const plan = analysis ? analyzeReportInput.safeParse(call.input).data : undefined;
    const completed = output.id === (plan ?? query)?.id && output.status === "done"
      && (!output.error || (!analysis && reportWithHeldActions(output)));
    const target = completed && output.id === source.id && (analysis || output.title === source.title);
    return [{ ...output, analysis, toolName: call.toolName, toolCallId: call.toolCallId,
      plan: completed ? plan : undefined, target, query, replayed: calculation?.replayed, verified: calculation?.verified,
      shownReportMatches: call.shownReportMatches }];
  });
}

function rejectedSearchCursor(call: PersistedAssistantToolItem) {
  if (call.toolName !== "checkSubagents" || call.state !== "output-error" || !call.errorText) return false;
  try {
    const error = JSON.parse(call.errorText)?.error;
    return error?.code === "VALIDATION_ERROR" && error.details?.reason === "unknown-report-cursor";
  } catch { return false; }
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
  let verifiedVisible = false;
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
    ...(components && { verifiedComponents: parts.size, allComponentsVerified: parts.size === components.length }) };
  finalRanges.sort(ordered);
  const shown = (item: typeof required[number]) => covers(finalRanges, item) || finalExamples.has(item.fact);
  const passages = required.filter(shown).length, records = eligible.filter(shown).length;
  return { ...checks, ...(visible && {
    ...(reads.some(read => read.verified) && { verifiedCalculationVisible: verifiedVisible }),
    ...(components && { finalComponentsComplete: finalParts.size === components.length }),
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
    repeatedCalculations: plans.filter((plan, i) => plans.slice(0, i).some(prior =>
      plan.id === prior.id && !differentConditions(plan, prior).length)).length,
    rejectedSearchCursors: calls.filter(rejectedSearchCursor).length,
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
  | "calculationReplay" | "calculationResult" | "calculationVerified", boolean>>;

export function calculationChecks(scores: CalculationScore[]): CalculationChecks {
  if (!scores.length) return {};
  const available = { calculationSource: scores.some(s => s.source), calculationReplay: scores.some(s => s.replayed) };
  if (!scores.some(score => score.verified !== undefined)) return available;
  return {
    ...available, calculationConditions: scores.some(s => s.conditions), calculationScope: scores.some(s => s.scope),
    calculationResult: scores.some(s => s.result), calculationVerified: scores.some(s => s.verified),
  };
}
