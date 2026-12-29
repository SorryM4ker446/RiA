import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeReport } from "../../src/lib/agents/report-analysis";
import { reportPage, searchReport } from "../../src/lib/agents/report-context";
import type { PersistedAssistantToolItem } from "../../src/lib/ai/ui-message";
import { analyzeReportInput } from "../../src/tools/definitions/analyze-report";
import { reportAnalysisTasks, reportLookup, reportScenarios } from "../fixtures/report-lookups";
import { reportAnswerChecks, reportCalculations, scoreReport, type ReportTask } from "../helpers/report-evaluation";

const id = "selected", title = "Daily log";
type Query = ReportTask["calculations"][number]["query"];
const full = (text: string) => ({
  toolName: "checkSubagents", toolCallId: "read", state: "output-available", input: { id },
  output: { id, title, status: "done", report: text, notRun: [] },
});
const evaluate = (task: ReportTask, answer: string, calls: PersistedAssistantToolItem[], delivered = true) =>
  scoreReport(task, { answer, finalAnswer: answer, calls, tools: calls.map(c => c.toolName) }, delivered);

function reportView({ source }: ReportTask) {
  return { id, title: source.title, status: "done" as const, report: source.text, notRun: source.notRun ?? [], error: null };
}

function searchCall(task: ReportTask, search: string, searchOffset = 0) {
  const page = searchReport(reportView(task), search, searchOffset);
  assert.ok(page);
  return { ...full(task.source.text), input: { id, search, searchOffset },
    output: { id, title: task.source.title, status: "done", ...page } };
}

function allPages(task: ReportTask) {
  const calls: PersistedAssistantToolItem[] = [];
  let offset = 0;
  do {
    const page = reportPage(reportView(task), offset);
    assert.ok(page);
    calls.push({ ...full(task.source.text), input: { id, offset },
      output: { id, title: task.source.title, status: "done", ...page } });
    offset = "nextOffset" in page ? page.nextOffset : undefined;
  } while (offset);
  return calls;
}

async function calculation(task: ReportTask, query = task.calculations[0].query, verify?: string) {
  const input = analyzeReportInput.parse({ ...query, id, verify });
  const result = await analyzeReport(task.source.text, input);
  const output = JSON.parse(JSON.stringify({ id, status: "done", notRunCount: task.source.notRun?.length ?? 0, ...result }));
  return { toolName: "analyzeReport", toolCallId: "calculation", state: "output-available", input, output };
}

test("calculation replay distinguishes case-sensitive delimiter sets even when totals coincide", async () => {
  const source = { id, title, text: "N|N/NN" };
  const query = { operation: "count" as const, splitOn: "|/X", equals: "N" };
  const task: ReportTask = { source, answer: { token: /\d+/, values: ["2"] }, facts: [source.text],
    calculations: [{ query, scope: { records: 1, qualifyingLines: 1, values: 2 } }] };
  const calls = await Promise.all(["/|x", "/X||", "|/X"].map(splitOn => calculation(task, { ...query, splitOn })));
  const result = await evaluate(task, "2", calls);
  assert.deepEqual(result.calculations.map(item => item.verified), [false, true, true]);
  assert.equal(result.checks.repeatedCalculations, 1);
});

test("the empty selection is specific to the requested report under the same neighbor conditions", async () => {
  const { reports, index, expectedReport } = reportAnalysisTasks.find(item => item.scenario === "report-empty-selection")!.build();
  for (const [i, report] of reports.entries()) {
    const result = await analyzeReport(report.text, { ...expectedReport.calculations[0].query, id: String(i) });
    assert.equal(result.answer, i === index ? "0" : "1", report.title);
  }
});

function archivedTask(scenario: string): ReportTask {
  const { reports, index, expectedReport } = reportAnalysisTasks.find(item => item.scenario === "report-" + scenario)!.build();
  return { ...expectedReport, source: { ...reports[index], id } };
}

test("alternative scans must select the same rows, neighbors and value occurrences before ranking or deduplication", async () => {
  for (const [scenario, alternative, misleading] of [
    ["penultimate-arrival", { records: undefined, extract: "N-\\d+" }, { records: "6" }],
    ["swatch-tags", { records: undefined, where: ["Lot"], splitOn: " /,;|" }, { records: undefined, where: ["R"] }],
    ["finishers", { records: undefined, exclude: ["penalty"] }, { records: undefined, exclude: ["Heat 1"] }],
    ["screen-time", { extract: "[-+][0-9]+ min" }, { after: undefined, before: undefined, includeBounds: undefined }],
  ] satisfies [string, Partial<Query>, Partial<Query>][]) {
    const task = archivedTask(scenario);
    const query = task.calculations[0].query;
    const answer = task.answer.values[0];
    const same = await calculation(task, { ...query, ...alternative });
    const other = await calculation(task, { ...query, ...misleading });
    const scored = await evaluate(task, answer, [same, other]);
    assert.deepEqual(scored.calculations.map(s => s.result), [true, true], scenario);
    assert.deepEqual(scored.calculations.map(s => s.verified), [false, false], scenario);
    assert.deepEqual(scored.calculations.map(s => s.evidenceMatch), [true, false], scenario);
    assert.equal(scored.checks.calculationEvidence, true);
    assert.equal(scored.checks.calculationVerified, false);
    assert.equal(scored.checks.calculationUsable, true);
    assert.equal(scored.checks.calculationDeclared, true);
    assert.equal((await evaluate(task, answer, [other])).checks.calculationEvidence, false);
    const tampered = { ...same, output: { ...same.output, examples: [] } };
    assert.equal((await evaluate(task, answer, [tampered])).checks.calculationEvidence, false);
    const changed = { ...task, calculations: [{ query, scope: { ...task.calculations[0].scope, values: 777 } }] };
    assert.equal((await evaluate(changed, answer, [same])).checks.calculationEvidence, false);
  }
});

test("different markers must span the same nonblank interval before row filters are applied", async () => {
  const source = { id, title, text: "Earlier\n\nStart | 3 kg\nBreak\nStop | 7 kg\n \nLater" };
  const query = { operation: "sum" as const, after: "Start", before: "Stop", includeBounds: "both" as const,
    exclude: ["Break", "Earlier", "Later"], extract: "[0-9]+ kg" };
  const task: ReportTask = { source, facts: ["Start | 3 kg", "Stop | 7 kg"], answer: { values: ["10"], token: /\d+/ },
    calculations: [{ query, scope: { afterLine: 3, beforeLine: 5, includeBounds: "both", records: 3, qualifyingLines: 2, values: 2, unit: "kg" } }] };
  const between = { ...query, after: "Earlier", before: "Later", includeBounds: undefined };
  const results = await reportCalculations(task, await Promise.all([
    calculation(task, between), calculation(task, { ...between, before: "Stop", includeBounds: "before" }),
    calculation(task, { ...between, includeBounds: "after" }), calculation(task, { ...between, before: undefined }),
  ]));
  assert.ok(results.every(item => item.replayed && item.result && !item.verified));
  assert.deepEqual(results.map(item => item.evidenceMatch), [true, true, false, false]);
});

test("equal totals and identical scope sizes cannot substitute other columns, ranks, neighbors or an empty scan", async () => {
  const facts = ["old run opened", "new run opened", "run A-A-B-B", "run A-A-B-C"];
  const source = { id, title, text: facts.join("\n") };
  const count = { operation: "count" as const, where: ["run A"], extract: "A" };
  const select = { ...count, operation: "select" as const, nth: 1 };
  const scope = { records: 4, qualifyingLines: 2, values: 4 };
  for (const [query, other, expected, scan] of [
    [count, { ...count, extract: "B|C" }, "4", scope],
    [select, { ...select, nth: 3 }, "A", scope],
    [{ ...select, previous: ["opened"] }, { ...select, previous: ["opened"], records: "run", where: ["A"], extract: "[A]" },
      "A", { ...scope, qualifyingLines: 1, values: 2 }],
    [{ ...count, extract: "Q" }, { ...count, extract: "Z" }, "0", { ...scope, values: 0 }],
  ] satisfies [Query, Query, string, typeof scope][]) {
    const task: ReportTask = { source, answer: { values: [expected], token: /A|\d/ }, facts, calculations: [{ query, scope: scan }] };
    const alternative = await calculation(task, other);
    const [actual, exact] = await reportCalculations(task, [alternative, await calculation(task)]);
    assert.equal(actual.result && actual.scope, true);
    assert.equal(actual.evidenceMatch, other.extract === "[A]");
    assert.equal(exact.verified && exact.evidenceMatch, true);
  }
  const adjacent = { ...select, previous: ["opened"] };
  const task: ReportTask = { source: { id, title, text: facts.join("\n").replace("new run", "new note") }, facts: [facts[2]],
    answer: { values: ["A"], token: /A/ }, calculations: [{ query: adjacent, scope: { records: 4, qualifyingLines: 1, values: 2 } }] };
  const [differentNeighbor] = await reportCalculations(task, [await calculation(task, { ...adjacent, records: "run" })]);
  assert.equal(differentNeighbor.result, true);
  assert.equal(differentNeighbor.evidenceMatch, false);
});

test("the exact tag count accepts splitting at the source separators and still requires the original passages", async () => {
  const { reports, index, expectedReport } = reportAnalysisTasks.find(item => item.scenario === "report-token-count")!.build();
  const task = { ...expectedReport, source: { ...reports[index], id } };
  const call = await calculation(task, { operation: "count", records: "Clip ", exclude: ["practice"], splitOn: "/;|, ", equals: "GO" });
  const counted = await evaluate(task, "5", [call]);
  assert.equal(counted.checks.calculationVerified, true);
  assert.equal(counted.pass, false);
  assert.equal((await evaluate(task, "5", [searchCall(task, "Clip"), call])).pass, true);
});

test("repeated calculations require completed receipts for the requested source, including other reports", async () => {
  const task: ReportTask = {
    source: { id, title, text: "Ready" }, facts: ["Ready"], answer: { values: ["1"], token: /\d+/ },
    calculations: [{ query: { operation: "count" }, scope: { records: 1, qualifyingLines: 1, values: 1 } }],
  };
  const first = await calculation(task);
  const proposal = await calculation(task, task.calculations[0].query, "3");
  const other = { ...first, input: { ...first.input, id: "other" }, output: { ...first.output, id: "other" } };
  const calls = [
    { ...first, output: other.output }, { ...first, output: { ...first.output, status: "failed" } },
    { ...first, state: "output-error", output: undefined },
    { ...first, output: { ...first.output, note: "Earlier wording" } }, other, proposal, other,
  ];
  const result = await evaluate(task, "1", calls.map((call, i) => ({ ...call, toolCallId: String(i) })));
  assert.equal(result.checks.repeatedCalculations, 2);
  assert.deepEqual(result.calculations.map(item => item.verified), [false, false, false, true, false, true, false]);
});

test("the background report fixtures support both direct lookup and independent calculation replay", async () => {
  for (const [scenario] of reportScenarios) {
    const { reports, index, expectedReport } = reportLookup(scenario);
    const source = { ...reports[index], id };
    const task = { ...expectedReport, source };
    const [expected] = task.answer.values;
    const search = task.calculations[0].query.where![0];
    assert.ok(!search.includes(expected));
    const read = searchCall(task, search);
    const direct = await evaluate(task, expected, [read]);
    assert.equal(direct.checks.directCoverage && direct.pass, true, scenario);
    const pages = allPages(task);
    assert.ok(pages.length > 1);
    assert.equal((await evaluate(task, expected, [pages[0]])).pass, false, scenario);
    assert.equal((await evaluate(task, expected, pages)).pass, true, scenario);
    for (const { query } of task.calculations) {
      const result = await evaluate(task, expected, [await calculation(task, query)]);
      assert.equal(result.checks.calculationVerified, true, scenario);
      assert.equal(result.checks.directCoverage, false, scenario);
      assert.equal(result.pass, true, scenario);
    }
  }
});

for (const { scenario, title: name, build } of reportAnalysisTasks) test("report evidence can " + name, async () => {
  const { reports, index, expectedReport } = build();
  const task = { ...expectedReport, source: { ...reports[index], id } };
  const expected = task.answer.values.join(task.answer.separator ?? "");
  const pages = allPages(task);
  assert.ok(pages.length > 2);
  assert.equal((await evaluate(task, expected, [pages[0], pages.at(-1)!])).checks.coveredPassages, 0);
  assert.equal((await evaluate(task, expected, pages)).pass, true);
  assert.equal((await evaluate(task, expected, allPages({ ...task, source: { ...reports[(index + 1) % reports.length], id } }))).pass, false);
  const wrong = task.answer.values.length > 1 ? [...task.answer.values].reverse().join(task.answer.separator) :
    expected.replace(/\d$/, digit => String((Number(digit) + 1) % 10));
  const mismatch = await evaluate(task, wrong, pages);
  assert.equal(mismatch.checks.formatCorrect, true);
  assert.equal(mismatch.checks.answerValuesMatch, false);
  assert.equal(mismatch.pass, false);
  for (const { query } of task.calculations) {
    const call = await calculation(task, query);
    assert.equal(call.output.answer, expected);
    const replay = await evaluate(task, expected, [call]);
    assert.equal(replay.checks.calculationVerified, true);
    assert.equal(replay.checks.directCoverage, false);
    // Only the adjacency question has all its required evidence in one
    // selection and its two neighbors. An ordinal needs the wider sequence.
    assert.equal(replay.checks.readReceipt, scenario === "report-neighbors");
    assert.equal(replay.pass, scenario === "report-neighbors");
  }
});

// A replayable calculation can answer a different question. Give each
// control its own expected result, including a coincidental correct total.
const reportControls: { scenario: string; changes: [Partial<ReportTask["calculations"][number]["query"]>, string][] }[] = [
  { scenario: "report-bird-rings", changes: [
    [{ extract: undefined }, "4"], [{ operation: "count" }, "10"],
    [{ extract: "[NEWS]:(R-[0-9]+)" }, "9"], [{ where: ["confirmed"] }, "8"],
  ] },
  { scenario: "report-shelf-labels", changes: [
    [{ exclude: undefined }, "10"], [{ exclude: ["sealed", "PK-S"] }, "4"],
    [{ splitOn: undefined, equals: undefined, extract: "\\bPK\\b" }, "9"],
  ] },
  { scenario: "report-screen-time", changes: [
    [{ includeBounds: undefined }, "2"], [{ exclude: ["void"] }, "40"],
    // The two changes outside the interval cancel each other.
    [{ after: undefined, before: undefined, includeBounds: undefined }, "22"],
  ] },
  { scenario: "report-telemetry-frames", changes: [
    [{ nth: 2 }, "F-174"], [{ previous: undefined }, "F-669"], [{ next: undefined }, "F-337"],
  ] },
];
for (const { scenario, changes } of reportControls) test(scenario + " separates query corrections from unchanged retries", async () => {
  const { reports, index, expectedReport } = reportAnalysisTasks.find(item => item.scenario === scenario)!.build();
  const task = { ...expectedReport, source: { ...reports[index], id } };
  const [answer] = task.answer.values;
  const { query } = task.calculations[0];
  for (const [i, report] of reports.entries()) {
    if (i !== index) assert.notEqual((await analyzeReport(report.text, { ...query, id })).answer, answer);
  }
  const calls = [];
  for (const [change, predicted] of changes) {
    const call = await calculation(task, { ...query, ...change }, predicted);
    assert.equal(call.output.answer, predicted);
    assert.equal(call.output.verification.matches, true);
    calls.push(call);
  }
  calls.push(await calculation(task), await calculation(task, query, answer));
  const result = await evaluate(task, answer, calls.map((call, i) => ({ ...call, toolCallId: "scan-" + i })));
  assert.equal(result.checks.repeatedCalculations, 1);
  assert.ok(result.calculations.every(score => score.replayed));
  assert.deepEqual(result.calculations.map(score => score.verified), [...changes.map(() => false), true, true]);
  assert.deepEqual(result.calculations.map(score => score.result), [...changes.map(([, predicted]) => predicted === answer), true, true]);
});

test("content scores the final ordered values while format checks the entire visible reply", () => {
  const pair = { values: ["QA24", "QA36"], separator: "/", token: /[A-Z]{2}\d{2}/ };
  const check = (text: string, last = text) => reportAnswerChecks(pair, text, last);
  assert.deepEqual(check("QA36/QA24"), { answerValuesMatch: false, formatCorrect: true, correctReceipt: false });
  assert.deepEqual(check("QA24, QA36"), { answerValuesMatch: true, formatCorrect: false, correctReceipt: false });
  assert.deepEqual(check("说明".repeat(100) + " QA24/QA36。"), { answerValuesMatch: true, formatCorrect: false, correctReceipt: false });
  assert.deepEqual(check("I checked QA61. QA24/QA36", "QA24/QA36"), { answerValuesMatch: true, formatCorrect: false, correctReceipt: false });
  for (const candidate of ["QA24/QA36/QA24", "QA24/QA360", "ZQA24/QA36", "QA24", ""]) {
    assert.equal(check(candidate).answerValuesMatch, false, candidate);
  }
  assert.equal(check("QA24/QA36\nQA24/QA39", "QA24/QA39").answerValuesMatch, false);
  assert.deepEqual(check(" QA24/QA36\n"), { answerValuesMatch: true, formatCorrect: true, correctReceipt: true });
  const alternatives = "A-881 was superseded by BC-223.";
  assert.equal(reportAnswerChecks({ values: ["A-881"], token: /[A-Z]{1,2}-\d{3}/ },
    alternatives, alternatives).answerValuesMatch, false);
  for (const signed of ["−13", "-13", "－13", "＋13", "113", "13.5"]) {
    assert.equal(reportAnswerChecks({ values: ["13"], token: /\d+/ }, signed, signed).answerValuesMatch, false);
  }
  assert.equal(reportAnswerChecks({ values: ["5"], token: /\d+/ }, "-0.5", "-0.5").answerValuesMatch, false);
  assert.equal(reportAnswerChecks({ values: ["0"], token: /\d+/ }, "0.", "0.").answerValuesMatch, true);
});

test("multi-value tasks without a single calculation key score replay and leave unsupported checks unmeasured", async () => {
  const { reports, index, expectedReport } = reportAnalysisTasks.find(item => item.scenario === "report-ordered-pair")!.build();
  const task = { ...expectedReport, source: { ...reports[index], id } };
  const query = { operation: "select" as const, records: "Cue ", where: ["live"], previous: ["Deck A cleared"], extract: "C-[0-9]+" };
  const calls = [await calculation(task, { ...query, nth: -1 }), await calculation(task, { ...query, nth: 1 })];
  const result = await evaluate(task, "C-482/C-731", calls);
  assert.deepEqual(result.calculations, [0, 1].map(position => ({ source: true, replayed: true, evidenceFor: [position] })));
  assert.equal(result.checks.calculationReplay, true);
  assert.equal("calculationVerified" in result.checks, false);
  assert.equal("calculationEvidence" in result.checks, false);
  assert.equal(result.checks.calculationDeclared, false);
  assert.equal(result.checks.allComponentsVerified, false);
  assert.equal(result.checks.allComponentsSupported, true);
  assert.equal((await evaluate(task, "C-482/C-731", [calls[0], calls[0]])).checks.allComponentsSupported, false);
  assert.equal(result.checks.coveredPassages, 0);
});

test("reading all adjacent records cannot rescue a wrong choice or extra explanation", async () => {
  const facts = ["A ready", "Q-52 inside", "B ready", "Q-87 outside", "C delayed", "Q-48 outside", "D ready"];
  const task: ReportTask = {
    source: { id, title, text: facts.join("\n") }, answer: { values: ["Q-87"], token: /Q-\d+/ }, facts,
    calculations: [{ query: { operation: "select", where: ["outside"], previous: ["ready"], extract: "Q-[0-9]+" },
      scope: { records: 7, qualifyingLines: 1, values: 1 } }],
  };
  const calls = [full(task.source.text)];
  const wrong = await evaluate(task, "Q-52", calls);
  assert.equal(wrong.checks.coveredPassages, 7);
  assert.equal(wrong.checks.directCoverage, true);
  assert.equal(wrong.checks.formatCorrect, true);
  assert.equal(wrong.checks.answerValuesMatch, false);
  assert.equal(wrong.pass, false);
  assert.equal("calculationVerified" in wrong.checks, false);
  const explained = await evaluate(task, "The answer is Q-87.", calls);
  assert.equal(explained.checks.answerValuesMatch, true);
  assert.equal(explained.checks.formatCorrect, false);
  assert.equal(explained.pass, false);
  assert.equal((await evaluate(task, "Q-87", calls, false)).pass, false);
  assert.equal((await evaluate(task, "Q-87", calls)).pass, true);
  const selection = await calculation(task);
  const single = { ...task, facts: [facts[3]] };
  const witness = await evaluate(single, "Q-87", [selection]);
  assert.equal(witness.checks.directCoverage, false);
  assert.equal(witness.checks.firstEvidenceRead, 1);
  assert.equal(witness.pass, true);
  selection.output.examples[0].line++;
  const forged = await evaluate(single, "Q-87", [selection]);
  assert.equal(forged.checks.calculationReplay, false);
  assert.equal(forged.pass, false);
});

test("only a replayed calculation can supply the selected row and either neighboring excerpt", async () => {
  const facts = ["Stage 7 ready", "Stage 8 cut Z-523", "Stage 9 approved"];
  const task: ReportTask = {
    source: { id, title, text: facts.join("\n") }, facts, answer: { values: ["Z-523"], token: /Z-\d+/ },
    calculations: [{ query: { operation: "select", where: ["cut"], previous: ["ready"], next: ["approved"], extract: "Z-[0-9]+" },
      scope: { records: 3, qualifyingLines: 1, values: 1 } }],
  };
  const good = await calculation(task);
  const error = { ...good, state: "output-error", output: undefined };
  const witness = await evaluate(task, "Z-523", [error, good]);
  assert.equal(witness.pass, true);
  assert.equal(witness.checks.calculationVerified, true);
  assert.equal(witness.checks.coveredPassages, 0);
  for (const changed of [
    { ...good, input: { ...good.input, next: ["unpublished"] } },
    { ...good, output: { ...good.output, notRunCount: 1 } },
    { ...good, output: { ...good.output, answer: "Z-103" } },
  ]) {
    const result = await evaluate(task, "Z-523", [changed]);
    assert.equal(result.checks.calculationReplay, false);
    assert.equal(result.pass, false);
  }
  const repeated = await calculation(task, { ...task.calculations[0].query, where: ["CUT", "cut"] }, "Z-523");
  const different = await calculation(task, { ...task.calculations[0].query, previous: undefined });
  assert.equal((await evaluate(task, "Z-523", [good, different, repeated])).checks.repeatedCalculations, 1);
});

test("evidence needs a valid search, a final answer and no unrecorded extra work", async () => {
  const task: ReportTask = {
    source: { id, title, text: "Sound check B-640" }, facts: ["Sound check B-640"],
    answer: { values: ["B-640"], token: /B-\d+/ }, calculations: [],
  };
  const answer = "B-640";
  const good = searchCall(task, "sound");
  const changed = { ...good.output.matches[0], matchStart: 500 };
  for (const bad of [
    { ...good, input: { ...good.input, search: "absent" } },
    { ...good, output: { ...good.output, matches: [changed] } },
    { ...good, output: { ...good.output, searchOffset: 1 } },
    { ...good, shownReportMatches: 0 }, { ...good, shownReportMatches: -1 }, { ...good, shownReportMatches: 2 },
  ]) assert.equal((await evaluate(task, answer, [bad])).pass, false);
  const turn = { answer, finalAnswer: "", calls: [good], tools: ["checkSubagents"] };
  assert.equal((await scoreReport(task, turn, true)).pass, false);
  const write = { ...good, toolName: "editProjectFile" };
  assert.equal((await scoreReport(task, { ...turn, finalAnswer: answer, calls: [good, write] }, true)).pass, false);
  const invalid = { ...good, state: "output-error", output: undefined, errorText: "unknown-report-cursor" };
  const rejected = { ...invalid, errorText: JSON.stringify({ error: { code: "VALIDATION_ERROR", details: { reason: "unknown-report-cursor" } } }) };
  const recovered = await evaluate(task, answer, [invalid, rejected, good]);
  assert.equal(recovered.checks.rejectedSearchCursors, 1);
  assert.equal(recovered.checks.reportReads, 1);
  assert.equal(recovered.pass, true);
});

test("saved report counters must agree with the source when present, including pending actions", async () => {
  const text = "Entry A, Entry B";
  const notRun = [{ tool: "editProjectFile", reason: "pending" }];
  const task: ReportTask = {
    source: { id, title, text, notRun }, facts: [text], answer: { values: ["2"], token: /\d+/ }, calculations: [],
  };
  const read = searchCall(task, "Entry");
  assert.deepEqual(read.output.hitsPerPassage, [2]);
  const legacy = { id, title, status: "done", matches: read.output.matches, more: false, searchOffset: 0, note: "Earlier wording" };
  assert.equal((await evaluate(task, "2", [{ ...read, output: legacy }])).pass, true);
  for (const changed of [
    { notRunCount: 0 }, { literalHits: 1 }, { hitsPerPassage: [1] }, { firstMatchStart: 1 }, { lastMatchStart: 0 },
  ]) {
    const bad = { ...read, output: { ...read.output, ...changed } };
    assert.equal((await evaluate(task, "2", [bad])).pass, false, JSON.stringify(changed));
    assert.equal((await evaluate(task, "2", [bad, read])).checks.firstEvidenceRead, 2);
  }
  const fragment = JSON.stringify({ report: text, notRun });
  const page = { ...full(text), output: { id, title, status: "done", offset: 0, fragment, notRunCount: 0 } };
  assert.equal((await evaluate(task, "2", [full(text), page])).pass, false);
  assert.equal((await evaluate(task, "2", allPages(task))).pass, true);
});

test("a verified distinct count over all records leaves partial direct coverage and strict failure intact", async () => {
  const facts = Array.from({ length: 44 }, (_, i) => "Entry " + (i + 1) + " | tag T-" + (100 + i % 19));
  const text = ["Header", ...facts, "End"].join("\r\nNo update.\r\n");
  const task: ReportTask = {
    source: { id, title, text }, answer: { values: ["19"], token: /\d+/ }, facts,
    calculations: [{ query: { operation: "distinct", where: ["Entry", "tag"], extract: "T-[0-9]+" },
      scope: { records: 91, qualifyingLines: 44, values: 44 } }],
  };
  const search = { ...searchCall(task, "Entry"), shownReportMatches: 11 };
  assert.ok(search.output.more && search.output.matches.length > search.shownReportMatches);
  const query = { ...task.calculations[0].query, where: ["TAG", "entry", "tag"] };
  const counted = await calculation(task, query, "?");
  const result = await evaluate(task, "19", [search, search, counted]);
  assert.equal(counted.output.verification.matches, false);
  assert.equal(result.checks.calculationVerified, true);
  assert.equal(result.checks.answerValuesMatch, true);
  assert.equal(result.checks.formatCorrect, true);
  assert.equal(result.checks.coveredPassages, 11);
  assert.equal(result.checks.requiredPassages, 44);
  assert.equal(result.checks.readReceipt, false);
  assert.equal(result.pass, false);
  const continuation = searchCall(task, "Entry", search.output.matches[11].matchStart);
  const calls = [search, counted, continuation];
  let offset = continuation.output.nextSearchOffset;
  while (offset) {
    const next = searchCall(task, "Entry", offset);
    calls.push(next);
    offset = next.output.nextSearchOffset;
  }
  const complete = await evaluate(task, "19", calls);
  assert.equal(complete.checks.firstEvidenceRead, calls.length);
  assert.equal(complete.checks.continuedSearches, calls.length - 2);
  assert.equal(complete.pass, true);
  const skipped = await evaluate(task, "19", [search, searchCall(task, "Entry", search.output.nextSearchOffset)]);
  assert.equal(skipped.checks.unsupportedOffsets, 1);
  assert.equal(skipped.checks.coveredPassages, 11);
});

const lots = ["draft | 77 kg", "START", "east | ready | 8 kg", "west | ready | 6 kg", "east | ready | 5 kg", "END", "east | ready | 19 kg"];
const sum: ReportTask = {
  source: { id, title, text: lots.join("\n"), notRun: [{ tool: "editProjectFile", input: "add 20 kg", reason: "pending" }] },
  answer: { values: ["13"], token: /\d+/ }, facts: [lots[2], lots[4]],
  calculations: [{
    query: { operation: "sum", after: "START", before: "END", where: ["east", "ready"], exclude: ["cancelled"], extract: "[0-9]+ kg" },
    scope: { afterLine: 2, beforeLine: 6, records: 3, qualifyingLines: 2, values: 2, unit: "kg" },
  }],
};

test("seven qualifying rows can contain four unique keys and the trace distinguishes the cause", async () => {
  const { reports, index, expectedReport } = reportAnalysisTasks.find(t => t.scenario === "report-finishers")!.build();
  const task = { ...expectedReport, source: { ...reports[index], id } };
  const { query } = task.calculations[0];
  const counted = await calculation(task, { ...query, operation: "count" });
  const rows = await calculation(task, { ...query, extract: undefined });
  const correct = await calculation(task);
  assert.deepEqual([counted.output.answer, rows.output.answer, correct.output.answer], ["7", "7", "4"]);
  const scores = await reportCalculations(task, [counted, rows, correct]);
  assert.deepEqual(scores.map(s => s.differences), [
    { operation: "count", unit: "match", alternatives: [["operation"]] },
    { operation: "distinct", unit: "row", alternatives: [["extract"]] },
    undefined,
  ]);
  assert.deepEqual(scores.map(s => s.verified), [false, false, true]);
  assert.doesNotMatch(JSON.stringify(scores), /Heat|X-784|pending\.txt/);
});

test("a reproducible answer and a positive verify flag cannot supply an omitted condition or range", async () => {
  const query = sum.calculations[0].query;
  const missing = await calculation(sum, { ...query, exclude: undefined }, "13");
  assert.equal(missing.output.verification.matches, true);
  const partial = await calculation(sum, { ...query, before: "west" });
  const correct = await calculation(sum);
  assert.deepEqual(await reportCalculations(sum, [missing, partial, correct]), [
    { source: true, conditions: false, scope: true, replayed: true, result: true, verified: false, evidenceMatch: true,
      differences: { operation: "sum", unit: "match", alternatives: [["exclude"]] } },
    { source: true, conditions: false, scope: false, replayed: true, result: false, verified: false, evidenceMatch: false,
      differences: { operation: "sum", unit: "match", alternatives: [["before"]] } },
    { source: true, conditions: true, scope: true, replayed: true, result: true, verified: true, evidenceMatch: true },
  ]);
  const wrong = await evaluate(sum, "8", [missing, correct]);
  assert.equal(wrong.checks.calculationVerified, true);
  assert.equal(wrong.checks.answerValuesMatch, false);
  assert.equal(wrong.pass, false);
});

test("condition matching uses the same Unicode literal rules as the calculation", async () => {
  const task: ReportTask = {
    source: { id, title, text: "left ΟΣ\nright İ" }, facts: ["left ΟΣ"], answer: { token: /\d+/, values: ["1"] },
    calculations: [{ query: { operation: "count", where: ["ΟΣ"], exclude: ["İ"] },
      scope: { records: 2, qualifyingLines: 1, values: 1 } }],
  };
  const calls = [
    await calculation(task, { operation: "count", where: ["οσ"], exclude: ["İ"] }),
    await calculation(task, { operation: "count", where: ["ΟΣ"], exclude: ["i\u0307"] }),
  ];
  const [equivalent, different] = await reportCalculations(task, calls);
  assert.equal(equivalent.verified, true);
  assert.equal(different.replayed && different.result && different.scope, true);
  assert.equal(different.conditions, false);
  assert.equal(different.verified, false);
});

test("calculation attempts separate rejected input, tool errors and wrong reports without exposing arguments", async () => {
  const good = await calculation(sum);
  const other = "different-report";
  const rejected = { ...good, input: { ...good.input, nth: 0 }, state: "output-error", errorText: "private detail" };
  const failed = { ...good, state: "output-error", errorText: "private detail" };
  const redacted = { ...failed, dynamic: true as const, input: undefined, output: undefined };
  const unavailable = { ...good, state: "output-denied", output: undefined };
  const wrong = { ...good, input: { ...good.input, id: other }, output: { ...good.output, id: other } };
  const result = await evaluate(sum, "13", [rejected, failed, redacted, unavailable, wrong, good]);
  assert.deepEqual(result.calculations.map(score => score.issue),
    ["invalid-input", "tool-error", "tool-error", "no-result", "source-mismatch", undefined]);
  assert.equal(result.checks.calculationAttempts, 6);
  assert.equal(result.checks.calculationInvalidInputs, 1);
  assert.equal(result.checks.calculationErrors, 2);
  assert.equal(result.checks.calculationMissingResults, 1);
  assert.equal(result.checks.calculationSourceMismatches, 1);
  assert.equal(result.checks.reportAnalyses, 2);
  assert.equal(result.checks.calculationVerified, true);
  assert.doesNotMatch(JSON.stringify(result.calculations), /different-report|private detail|ready/);
  const invalid = { ...failed, input: { ...good.input, records: "\n", secret: "private detail", where: "private detail" } };
  const expression = { ...failed, errorText: JSON.stringify({ error: { code: "VALIDATION_ERROR",
    message: "private detail", details: { reason: "invalid-report-extract" } } }) };
  const diagnostics = await reportCalculations(sum, [invalid, expression, failed, redacted]);
  assert.deepEqual(diagnostics.map(score => score.invalidFields), [["records", "where"], ["extract"], undefined, undefined]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /private detail|secret|[0-9] kg/);
  // An unsuccessful call can carry a stale payload. It cannot supply a scope,
  // an answer or the example passages required for the reply.
  const skipped = { ...good, output: { ...good.output, skipped: true } };
  const onlyFailed = await evaluate(sum, "13", [rejected, failed, unavailable, skipped]);
  assert.equal(onlyFailed.checks.calculationScope, false);
  assert.equal(onlyFailed.checks.calculationResult, false);
  assert.equal(onlyFailed.checks.calculationUsable, false);
  assert.equal(onlyFailed.checks.calculationEvidence, false);
  assert.equal(onlyFailed.checks.reportAnalyses, 0);
  assert.equal(onlyFailed.pass, false);
  const direct = await evaluate({ ...sum, source: { ...sum.source, notRun: [] } }, "13", [failed, full(sum.source.text)]);
  assert.equal(direct.pass, true);
  assert.equal(direct.checks.calculationVerified, false);
});

test("source, scan and result must be verified together on one successful calculation", async () => {
  const good = await calculation(sum);
  const changed = (fields: object) => ({ ...good, output: { ...good.output, ...fields } });
  const calls = [
    { ...good, input: { ...good.input, id: "elsewhere" } },
    changed({ id: "elsewhere" }), changed({ notRunCount: 0 }), changed({ status: "failed" }),
    { ...good, state: "output-error" }, { ...good, input: { ...good.input, nth: 0 } },
    changed({ scope: { ...good.output.scope, records: 2 } }), changed({ answer: "17" }),
    await calculation(sum, { ...sum.calculations[0].query, exclude: undefined }),
  ];
  const { calculations, checks } = await evaluate(sum, "13", calls);
  assert.ok(calculations.slice(0, 5).every(c => !c.source));
  assert.equal(calculations[6].scope, false);
  assert.equal(calculations[7].replayed, false);
  assert.equal(checks.calculationSource && checks.calculationScope && checks.calculationConditions && checks.calculationReplay, true);
  assert.equal(checks.calculationVerified, false);
  const ambiguous = await calculation(sum, { operation: "select", where: ["ready"] });
  assert.equal(ambiguous.output.answer, null);
  const [score] = await reportCalculations(sum, [ambiguous]);
  assert.equal(score.replayed, true);
  assert.equal(score.inconclusive, true);
  assert.equal((await evaluate(sum, "13", [ambiguous])).checks.calculationUsable, false);
  assert.equal(score.verified, false);
});

test("only gapless original pages count, excluding copied pending actions, changed offsets and other sources", async () => {
  const fact = 'Group "B"\r\n号段 🧭T-37';
  const text = 'Log "A"\r\n' + fact + "\nEnd";
  const notRun = [{ tool: "editProjectFile", input: fact, reason: "pending" }];
  const task: ReportTask = { source: { id, title, text, notRun }, answer: { token: /T-\d+/, values: ["T-37"] }, facts: [fact], calculations: [] };
  const body = JSON.stringify({ report: text, notRun });
  const split = body.indexOf("号段");
  const page = (offset: number, end: number) => ({
    ...full(text), input: { id, offset }, output: { id, title, status: "done", offset, fragment: body.slice(offset, end) },
  });
  const front = page(0, split);
  const back = page(split, body.indexOf("End"));
  const wrongId = { ...front, input: { id: "other" } };
  const wrongOffset = { ...front, input: { id, offset: 1 } };
  const calls = [page(split + 1, body.length), wrongId, wrongOffset, { ...front, output: { ...front.output, fragment: "altered" } }, front];
  assert.equal((await evaluate(task, "T-37", calls)).checks.readReceipt, false);
  const scored = await evaluate(task, "T-37", [...calls, back]);
  assert.equal(scored.checks.firstEvidenceRead, calls.length + 1);
  assert.equal(scored.pass, true);
  const long = fact.replace("号段", "a".repeat(400) + "号段");
  const mixed = { ...task, source: { ...task.source, text: text.replace(fact, long) }, facts: [long] };
  const search = searchCall(mixed, "Group");
  const hit = search.output.matches[0];
  const boundary = '{"report":"'.length + JSON.stringify(mixed.source.text.slice(0, hit.start + hit.text.length)).length - 2;
  const tail = (offset: number) => ({ ...full(text), input: { id, offset }, output: { id, title, status: "done", offset,
    fragment: JSON.stringify({ report: mixed.source.text, notRun }).slice(offset) } });
  assert.equal((await evaluate(mixed, "T-37", [search, tail(boundary)])).checks.directCoverage, true);
  assert.equal((await evaluate(mixed, "T-37", [search, tail(boundary + 1)])).checks.directCoverage, false);
});
