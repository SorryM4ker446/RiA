import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { analyzeReport } from "../../src/lib/agents/report-analysis";
import { searchReport } from "../../src/lib/agents/report-context";
import type { PersistedAssistantToolItem as Call } from "../../src/lib/ai/ui-message";
import { historicalToolText } from "../../src/lib/chat/tool-history";
import { createDeepSeekChatModel } from "../../src/lib/models/providers/deepseek-chat";
import { reportAnalysisTasks } from "../fixtures/report-lookups";
import { meteredFetch } from "../helpers/real-transport";
import { scoreReport, type ReportTask } from "../helpers/report-evaluation";
import { captureReportVisibility, observeReportRequest, type ReportVisibility } from "../helpers/report-visibility";

const directory = mkdtempSync(join(tmpdir(), "report-visibility-"));
const database = join(directory, "app.db");
const db = new DatabaseSync(database);
db.exec("CREATE TABLE model_requests (id TEXT, status TEXT, source TEXT, modelProvider TEXT, modelId TEXT);" +
  "INSERT INTO model_requests VALUES ('reply', 'success', 'chat', NULL, NULL); CREATE TABLE account_preferences (id TEXT, settings TEXT)");
after(() => { db.close(); rmSync(directory, { force: true, recursive: true }); });
const observations = () => readdirSync(directory).filter(name => name.includes(".report-watch"));
const question = "Which accepted item came second to last?";
const id = "daily", title = "Daily audit";
const facts = Array.from({ length: 48 }, (_, n) => "Record " + (n + 1) + " | " + (n % 5 === 4 ? "accepted" : "open") + " | T-" + (100 + n));
const candidates = facts.filter(line => line.includes("accepted"));
const text = facts.join("\r\n" + "Separate archive entry. ".repeat(12) + "\r\n");
const task: ReportTask = { source: { id, title, text }, facts, candidates, answer: { values: ["T-139"], token: /T-\d+/ }, calculations: [] };
const source = { id, title, status: "done" as const, report: text, error: null, notRun: [] };
const full = { toolName: "checkSubagents", toolCallId: "full", state: "output-available", input: { id }, output: source };
function search(term: string, offset = 0) {
  return { ...full, toolCallId: term + offset, input: { id, search: term, searchOffset: offset },
    output: { id, title, status: "done", ...searchReport(source, term, offset)! } };
}
function messages(call: Call) {
  return [
    { role: "assistant", tool_calls: [{ id: call.toolCallId, function: { name: call.toolName, arguments: JSON.stringify(call.input) } }] },
    { role: "tool", tool_call_id: call.toolCallId, content: typeof call.output === "string" ? call.output : JSON.stringify(call.output) },
  ];
}
const request = (...calls: Call[]) => ({ stream: true, messages: [{ role: "user", content: question }, ...calls.flatMap(messages)] });
const capture = (...requests: unknown[]) => captureReportVisibility(database, question, async () => {
  for (const body of requests) observeReportRequest(database, body, "reply");
});
const score = (calls: Call[], visible?: ReportVisibility, fixture = task) => {
  const answer = fixture.answer.values[0];
  return scoreReport(fixture, { calls, answer, finalAnswer: answer, tools: calls.map(call => call.toolName) }, true, visible);
};

test("both model adapters preserve the submitted question and receipt identity in outgoing chat requests", async () => {
  for (const provider of ["openrouter", "deepseek"]) {
    const modelId = provider === "openrouter" ? "offline/fixture" : "offline";
    const pricing = { prompt: "0.000001", completion: "0.000002" };
    db.prepare("UPDATE model_requests SET status = 'pending', modelProvider = ?, modelId = ?").run(provider, modelId);
    db.exec("DELETE FROM account_preferences");
    db.prepare("INSERT INTO account_preferences VALUES ('local', ?)").run(JSON.stringify({
      library: [{ providerId: provider, modelId, pricing, maxOutputTokens: 100 }],
    }));
    const visible = await captureReportVisibility(database, question, async () => {
      const fetch = meteredFetch(async () => {
        for (const file of observations()) {
          assert.doesNotMatch(readFileSync(join(directory, file), "utf8"), /Which accepted|Daily audit|Record 1|T-139|private|reply/);
        }
        return new Response('data: {"choices":[],"usage":{"cost":0.001}}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
      }, database, join(directory, provider + ".jsonl"), 1);
      const model = provider === "openrouter" ? createOpenRouter({ apiKey: "offline", fetch }).chat(modelId)
        : createDeepSeekChatModel({ modelId, fetch, getApiKey: () => "offline", baseURL: "https://api.deepseek.com" });
      const { stream } = await model.doStream({ prompt: [
        { role: "user", content: [{ type: "text", text: "private context" }, { type: "text", text: question }] },
        { role: "assistant", content: [{ type: "tool-call", toolName: full.toolName, toolCallId: "full", input: { id } }] },
        { role: "tool", content: [{ type: "tool-result", toolName: full.toolName, toolCallId: "full", output: { type: "json", value: source } }] },
      ] });
      await stream.pipeTo(new WritableStream());
      db.exec("UPDATE model_requests SET status = 'success'");
    });
    const result = await score([full], visible);
    assert.equal(result.checks.finalFullReport, true, provider);
    assert.equal(result.checks.finalEvidence, true);
    assert.equal(result.checks.finalVisibleCandidates, 9);
    assert.deepEqual(observations(), []);
  }
});

test("candidate completeness is independent of the strict score and the earlier read history", async () => {
  for (const term of ["accepted", "ACCEPTED", "| accepted |"]) {
    const call = search(term);
    assert.equal(call.output.matches.length, 9);
    const result = await score([call], await capture(request(call)));
    assert.equal(result.pass, false);
    assert.equal(result.checks.finalFullReport, false);
    assert.equal(result.checks.finalVisiblePassages, 9);
    assert.equal(result.checks.finalCandidatesComplete, true);
    const narrow = search("T-139");
    const folded = await score([full, narrow], await capture(request(full), request(narrow), { stream: false }));
    assert.equal(folded.pass, true);
    assert.equal(folded.checks.fullReportRead, true);
    assert.equal(folded.checks.finalVisibleCandidates, 1);
    assert.equal(folded.checks.finalCandidatesComplete, false);
  }
});

test("a shortened search or guessed continuation cannot supply omitted candidates", async () => {
  const call = search("accepted");
  const shortened = { ...call, output: { ...call.output, matches: call.output.matches.slice(0, -1) } };
  const partial = await score([call], await capture(request(shortened)));
  assert.equal(partial.checks.finalVisibleCandidates, 8);
  assert.equal(partial.checks.finalCandidatesComplete, false);
  const page = search("Record");
  const skipped = search("Record", page.output.nextSearchOffset);
  const result = await score([skipped], await capture(request(skipped)));
  assert.equal(result.checks.unsupportedOffsets, 1);
  assert.equal(result.checks.finalVisiblePassages, 0);
  const linked = await score([page, skipped], await capture(request(skipped)));
  assert.equal(linked.checks.finalVisiblePassages, skipped.output.matches.length);
});

test("reused call IDs retain the longest matching search prefix regardless of order", async () => {
  const call = search("accepted");
  let retained = 0;
  const output = historicalToolText({ ...call, type: "tool-checkSubagents", state: "output-available" }, 840,
    count => { retained = count; });
  const short = { ...call, output };
  assert.ok(retained > 0 && retained < candidates.length);
  const other = { ...search("accept"), toolCallId: call.toolCallId };
  assert.deepEqual(other.output.matches, call.output.matches);
  const altered = { ...call, output: { ...call.output, matches: call.output.matches.map((match, i) =>
    i === retained ? { ...match, text: "altered" } : match) } };
  for (const mismatch of [other, altered, { ...call, output: { ...call.output, searchOffset: 1 } }]) {
    const partial = await score([call], await capture(request(mismatch, short)));
    assert.equal(partial.checks.finalVisibleCandidates, retained);
  }
  for (const order of [[short, call], [call, short]]) {
    const result = await score([call, call], await capture(request(...order)));
    assert.equal(result.checks.finalVisibleCandidates, candidates.length);
  }
  const initial = { ...call, input: { search: call.input.search, id } };
  const compact = historicalToolText({ ...initial, type: "tool-checkSubagents", state: "output-available" }, 840);
  const shown = await score([initial], await capture(request({ ...initial, output: compact })));
  assert.equal(shown.checks.finalVisibleCandidates, retained);
  const changed = { ...initial, output: compact.replace('"accepted"', '"other"') };
  assert.equal((await score([initial], await capture(request(changed)))).checks.finalVisibleCandidates, 0);
});

test("an excerpted serialized page credits only retained characters and never pending arguments", async () => {
  const fragment = JSON.stringify({ report: text, notRun: [] });
  const call = { ...full, output: { id, title, status: "done", fragment, offset: 0, totalCharacters: fragment.length } };
  const output = historicalToolText({ ...call, type: "tool-checkSubagents", state: "output-available" }, 1600);
  const short = { ...call, output };
  const result = await score([call], await capture(request(short)));
  assert.equal(result.checks.fullReportRead, true);
  assert.equal(result.checks.finalFullReport, false);
  assert.ok(result.checks.finalVisiblePassages > 0 && result.checks.finalVisiblePassages < facts.length);
  const other = { ...call, input: { id, offset: 1 } };
  const partial = await score([call], await capture(request(short, other)));
  assert.equal(partial.checks.finalVisiblePassages, result.checks.finalVisiblePassages);
  const repeated = await score([call, call], await capture(request(short, call)));
  assert.equal(repeated.checks.finalFullReport, true);
});

test("matching passages from a different source, tool or folded summary give no verified coverage", async () => {
  const other = { ...full, input: { id: "other" }, output: { ...source, id: "other" } };
  const clipped = historicalToolText({ ...full, type: "tool-checkSubagents", state: "output-available" }, 1600);
  for (const body of [request(other), request({ ...other, output: source }), request({ ...full, toolName: "readProjectFile" }),
    request({ ...full, output: clipped }), request({ ...full, input: { id, search: "accepted" } }),
    { stream: true, messages: [{ role: "user", content: question }, { role: "user", content: text }] }]) {
    const result = await score([full], await capture(request(full), body));
    assert.equal(result.checks.finalVisiblePassages, 0);
  }
});

test("a completed report with an earlier denied action requires the same held count in the source and final request", async () => {
  const notRun = [{ tool: "editProjectFile", reason: "approval required", input: { content: "T-999" } }];
  const fixture = { ...task, source: { ...task.source, notRun }, facts: candidates };
  const read = search("accepted");
  const output = { ...read.output, error: "operation-denied", notRunCount: 1 };
  const held = { ...read, output };
  const complete = { ...full, output: { ...source, error: "operation-denied", notRun } };
  for (const valid of [held, complete]) {
    const result = await score([valid], await capture(request(valid)), fixture);
    assert.equal(result.pass, true);
    assert.equal(result.checks.finalCandidatesComplete, true);
  }
  for (const change of [{ notRunCount: 0 }, { notRunCount: 2 }, { notRunCount: undefined }, { status: "failed" },
    { error: "persistence-error" }, { notRun: [] }]) {
    const bad = { ...held, output: { ...output, ...change } };
    const visible = await capture(request(bad));
    const rejected = await score([bad], visible, fixture);
    assert.equal(rejected.pass, false);
    assert.equal(rejected.checks.finalVisibleCandidates, 0);
    assert.equal((await score([held], visible, fixture)).checks.finalVisibleCandidates, 0);
  }
});

test("absent, malformed or unrelated requests leave visibility unmeasured and cleanup survives failure", async () => {
  for (const body of [undefined, { stream: true, messages: [{}] }, { stream: true, messages: [{ role: "user", content: "different" }] }]) {
    const result = await score([full], body ? await capture(request(full), body) : await capture());
    assert.equal(result.checks.finalVisibilityKnown, false);
    assert.equal("finalCandidatesComplete" in result.checks, false);
    assert.equal(result.pass, true);
  }
  await assert.rejects(captureReportVisibility(database, question, async () => { throw new Error("stream error"); }), /stream error/);
  assert.deepEqual(observations(), []);
});

test("a failed, unlinked or later refused chat request cannot inherit an earlier observation", async () => {
  for (const id of ["earlier", null]) {
    const result = await captureReportVisibility(database, question, async () => observeReportRequest(database, request(full), id));
    assert.equal(result, undefined);
  }
  db.exec("INSERT INTO model_requests VALUES ('refused', 'error', 'chat', NULL, NULL)");
  try {
    assert.equal(await capture(request(full)), undefined);
    const failed = await captureReportVisibility(database, question, async () => observeReportRequest(database, request(full), "refused"));
    assert.equal(failed, undefined);
  } finally { db.exec("DELETE FROM model_requests WHERE id = 'refused'"); }
});

test("only replayed calculation examples present in the final input contribute neighboring passages", async () => {
  const { reports, index, expectedReport } = reportAnalysisTasks.find(item => item.scenario === "report-neighbors")!.build();
  const fixture = { ...expectedReport, source: { ...reports[index], id } };
  const input = { ...fixture.calculations[0].query, id };
  const output = JSON.parse(JSON.stringify({ id, status: "done", notRunCount: 0, ...await analyzeReport(fixture.source.text, input) }));
  const call = { ...full, toolName: "analyzeReport", input, output };
  const visible = await score([call], await capture(request(call)), fixture);
  assert.equal(visible.checks.finalVisiblePassages, 3);
  assert.equal(visible.checks.finalVisibleCandidates, 1);
  assert.equal(visible.checks.verifiedCalculationVisible, true);
  assert.equal(visible.checks.answerAfterVerifiedCalculation, true);
  const compact = historicalToolText({ ...call, type: "tool-analyzeReport", state: "output-available" }, 1600);
  const short = { ...call, output: compact };
  const retained = await score([call], await capture(request(short)), fixture);
  assert.equal(retained.checks.verifiedCalculationVisible, true);
  assert.equal(retained.checks.finalVisiblePassages, 0);
  for (const order of [[short, call], [call, short]]) {
    const repeated = await score([call, call], await capture(request(...order)), fixture);
    assert.equal(repeated.checks.verifiedCalculationVisible, true);
    assert.equal(repeated.checks.finalVisiblePassages, 3);
    assert.equal(repeated.checks.finalVisibleCandidates, 1);
  }
  const clipped = historicalToolText({ ...call, type: "tool-analyzeReport", state: "output-available" }, 230);
  assert.equal((await score([call], await capture(request({ ...call, output: clipped })), fixture)).checks.verifiedCalculationVisible, false);
  const forged = { ...call, output: { ...output, answer: "other" } };
  assert.equal((await score([forged], await capture(request(forged)), fixture)).checks.finalVisiblePassages, 0);
  for (const changed of [forged, { ...call, input: { ...input, where: ["wrong"] } },
    { ...call, output: compact.replace('"live"', '"wrong"') },
    { ...call, output: { ...output, examples: [{ ...output.examples[0], text: "altered" }] } },
    { ...call, output: { ...output, scope: { ...output.scope, records: 99 } } }]) {
    const result = await score([call], await capture(request(changed)), fixture);
    assert.equal(result.checks.finalVisiblePassages, 0);
    assert.equal(result.checks.verifiedCalculationVisible, false);
    assert.equal(result.checks.calculationVerified, true);
    const partial = await score([call], await capture(request(short, changed)), fixture);
    assert.equal(partial.checks.verifiedCalculationVisible, true);
    assert.equal(partial.checks.finalVisiblePassages, 0);
  }
  const wrong = await scoreReport(fixture, { answer: "C-283", finalAnswer: "C-283", calls: [call], tools: ["analyzeReport"] }, true);
  assert.equal(wrong.checks.answerAfterVerifiedCalculation, false);
  assert.equal(wrong.checks.verifiedCalculationVisible, undefined);
});

test("an ambiguous selection can show replayed examples without verifying a value", async () => {
  const input = { id, operation: "select" as const, records: "Record ", where: ["accepted"] };
  const output = JSON.parse(JSON.stringify({ id, status: "done", notRunCount: 0, ...await analyzeReport(text, input) }));
  assert.equal(output.answer, null);
  assert.equal(output.examples.length, 2);
  const call = { ...full, toolName: "analyzeReport", input, output };
  const result = await score([call], await capture(request(call)));
  assert.equal(result.checks.calculationReplay, true);
  assert.equal(result.checks.finalVisiblePassages, 2);
  assert.equal(result.checks.finalVisibleCandidates, 2);
  assert.equal(result.checks.verifiedCalculationVisible, undefined);
  for (const change of [{ answer: undefined }, { answerOmitted: true }, { examples: [] }, { scope: undefined }]) {
    const altered = { ...call, output: { ...output, ...change } };
    const hidden = await score([call], await capture(request(altered)));
    assert.equal(hidden.checks.finalVisiblePassages, 0);
  }
});

test("a verified zero with no examples may survive without contributing any source passage", async () => {
  const { reports, index, expectedReport } = reportAnalysisTasks.find(item => item.scenario === "report-empty-selection")!.build();
  const fixture = { ...expectedReport, source: { ...reports[index], id } };
  const input = { ...fixture.calculations[0].query, id };
  const output = JSON.parse(JSON.stringify({ id, status: "done", notRunCount: 0, ...await analyzeReport(fixture.source.text, input) }));
  const call = { ...full, toolName: "analyzeReport", input, output };
  const reordered = { ...call, input: Object.fromEntries(Object.entries(input).reverse()) };
  const result = await score([call], await capture(request(reordered)), fixture);
  assert.equal(result.checks.verifiedCalculationVisible, true);
  assert.equal(result.checks.calculationEvidenceVisible, true);
  assert.equal(result.checks.finalVisiblePassages, 0);
  assert.equal(result.pass, false);
  assert.equal((await score([call], await capture(request()), fixture)).checks.verifiedCalculationVisible, false);
});

test("separate component scans verify positions independently of arrival order and of the delivered pair", async () => {
  const { reports, index, expectedReport } = reportAnalysisTasks.find(item => item.scenario === "report-ordered-pair")!.build();
  const fixture = { ...expectedReport, source: { ...reports[index], id } };
  const [first, second] = await Promise.all(fixture.components!.map(async (options, position) => {
    const input = { ...options[position].query, id, verify: fixture.answer.values[position] };
    const output = JSON.parse(JSON.stringify({ id, status: "done", notRunCount: 0, ...await analyzeReport(fixture.source.text, input) }));
    return { ...full, toolName: "analyzeReport", toolCallId: "reused", input, output };
  }));
  const evaluate = async (calls: Call[], answer: string, retained: Call[]) =>
    scoreReport(fixture, { calls, answer, finalAnswer: answer, tools: calls.map(c => c.toolName) }, true, await capture(request(...retained)));
  const reversed = await evaluate([second, first], "C-731/C-482", [second, first]);
  assert.equal(reversed.checks.allComponentsVerified, true);
  assert.equal(reversed.checks.finalComponentsComplete, true);
  assert.equal(reversed.checks.finalComponentsSupported, true);
  assert.equal(reversed.checks.answerAfterVerifiedComponents, false);
  assert.equal(reversed.checks.calculationVerified, undefined);
  assert.equal(reversed.pass, false);
  const partial = await evaluate([first, second], "C-482/C-731", [second]);
  assert.equal(partial.checks.finalComponentsComplete, false);
  assert.equal(partial.checks.finalComponentsSupported, false);
  assert.equal(partial.checks.answerAfterVerifiedComponents, true);
  assert.equal(partial.pass, false, "two checks alone cannot cover all source passages");
  const repeated = await evaluate([first, first], "C-482/C-731", [first]);
  assert.equal(repeated.checks.verifiedComponents, 1);
  assert.equal(repeated.checks.allComponentsVerified, false);
  assert.equal(repeated.checks.answerAfterVerifiedComponents, undefined);
});

test("an alternative scan counts in the final request only when its own replayed receipt is retained", async () => {
  const { reports, index, expectedReport } = reportAnalysisTasks.find(item => item.scenario === "report-swatch-tags")!.build();
  const fixture = { ...expectedReport, source: { ...reports[index], id } };
  const input = { ...fixture.calculations[0].query, records: undefined, where: ["Lot"], id };
  const output = JSON.parse(JSON.stringify({ id, status: "done", notRunCount: 0, ...await analyzeReport(fixture.source.text, input) }));
  const call = { ...full, toolName: "analyzeReport", input, output };
  const result = await score([call], await capture(request(call)), fixture);
  assert.equal(result.checks.verifiedCalculationVisible, undefined);
  assert.equal(result.checks.calculationEvidenceVisible, true);
  assert.equal((await score([call], await capture(request()), fixture)).checks.calculationEvidenceVisible, false);
  const different = { ...call, input: { ...input, where: ["void"] } };
  assert.equal((await score([call], await capture(request(different)), fixture)).checks.calculationEvidenceVisible, false);
  for (const skipped of [true, "user-instruction-changed"]) {
    const stale = { ...call, output: { ...output, skipped } };
    const hidden = await score([call, stale], await capture(request(stale)), fixture);
    assert.equal(hidden.checks.calculationEvidenceVisible, false);
    assert.equal(hidden.checks.finalVisiblePassages, 0);
  }
});

test("including both endpoint lines differs from the default even for identical filters", async () => {
  const source = { id, title, text: "First | 2 kg\nMiddle | 3 kg\nLast | 4 kg" };
  const query = { operation: "sum" as const, after: "First", before: "Last", extract: "[0-9]+ kg" };
  const expected = { ...query, includeBounds: "both" as const };
  const fixture: ReportTask = { source, facts: source.text.split("\n"), answer: { values: ["9"], token: /\d+/ },
    calculations: [{ query: expected, scope: { afterLine: 1, beforeLine: 3, includeBounds: "both", records: 3,
      qualifyingLines: 3, values: 3, unit: "kg" } }] };
  const calls = await Promise.all([query, expected].map(async item => {
    const input = { ...item, id };
    const output = JSON.parse(JSON.stringify({ id, status: "done", notRunCount: 0, ...await analyzeReport(source.text, input) }));
    return { ...full, toolName: "analyzeReport", input, output };
  }));
  const result = await score(calls, undefined, fixture);
  assert.deepEqual(result.calculations.map(row => row.verified), [false, true]);
  assert.deepEqual(result.calculations.map(row => row.conditions), [false, true]);
  assert.equal(result.checks.repeatedCalculations, 0);
});

test("visibility denominators exclude missing final requests and undisclosed candidate sets", () => {
  const file = join(directory, "report.jsonl");
  const checks = [{ finalVisibilityKnown: false }, { finalVisibilityKnown: true, finalEvidence: false },
    { finalVisibilityKnown: true, finalEvidence: true, finalCandidatesComplete: false }];
  writeFileSync(file, checks.map(row => JSON.stringify({ scenario: "audit", pass: false, report: true, checks: row })).join("\n"));
  const output = execFileSync(process.execPath, ["scripts/eval-report.mjs", file], { encoding: "utf8", windowsHide: true });
  assert.match(output, /\| - \| - \| 1\/2 \| 0\/1 \| 1\/3 \|/);
});
