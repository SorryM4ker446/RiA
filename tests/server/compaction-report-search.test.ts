import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { ModelMessage, UIMessage } from "ai";
import { createTestDatabase } from "../helpers/database";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
process.env.OPENROUTER_API_KEY = "offline-summary";
const { db } = await import("@/db");
const { visibleReportIds } = await import("@/lib/agents/subagents");
const { searchReport, prepareReportNotice, reportPreview } = await import("@/lib/agents/report-context");
const { reportSearchProgress } = await import("@/lib/chat/compaction-report-search");
const { foldIntoState, readSummaryState, EMPTY_SUMMARY_STATE, toolCallsIn } = await import("@/lib/chat/compaction-state");
const { compactForRequest, compactOnRequest } = await import("@/lib/chat/compaction");
const { createCompactionAllowance } = await import("@/lib/chat/task-summary");
const { storedSummary } = await import("@/lib/chat/model-context");
const { encodePersistedAssistantToolMessage, decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { createStepContext } = await import("@/lib/chat/step-context");
const { contextBudget, estimateContextTokens, estimateTextTokens } = await import("@/lib/models/context-budget");
const { runInTurn } = await import("@/lib/agent/turn-context");
after(async () => { await db.$disconnect(); cleanup(); });

const search = "发票 [Q]";
const report = Array.from({ length: 58 }, (_, i) => `${search} ${i} 请查验对应档案。`).join("\n");
const toolName = "checkSubagents";
function read(id: string, offset = 0) {
  const view = { id, title: "Register", status: "done" as const, error: null, report, notRun: [] };
  const output = { ...searchReport(view, search, offset)!, id, status: view.status };
  return { toolName, toolCallId: "search-" + offset, state: "output-available", input: { id, search, searchOffset: offset }, output };
}

test("compact notices keep source titles alongside their ids and approvals within the group allowance", () => {
  for (const [count, inputTokens, reader] of [[13, 6144, 0], [18, 32000, 550]]) {
    const items = Array.from({ length: count }, (_, i) => reportPreview({
      id: "sa_" + String(i).padStart(12, "0"), title: "File" + i + (reader ? " 备份".repeat(22) : ""),
      report: "Record ".repeat(3000), status: "done", error: null,
      notRun: [{ tool: "write", input: { body: "private input" }, reason: "approval" }],
    }));
    const notice = prepareReportNotice(items, 1, inputTokens, reader);
    assert.ok(estimateTextTokens(notice.text) + reader <= inputTokens / 8);
    assert.equal(notice.offerLookup, reader > 0);
    assert.doesNotMatch(notice.text, /private input/);
    const parts = notice.text.split("\n\n");
    for (const [i, item] of items.entries()) {
      const part = parts.find(line => line.includes(item.id));
      assert.ok(part?.includes("File" + i), item.id);
      assert.match(part!, /1 not run \(approval required\)/);
    }
  }
});

test("a report resume position follows only a contiguous search and never reopens on replay", () => {
  const id = "sample", first = read(id), second = read(id, first.output.nextSearchOffset), last = read(id, second.output.nextSearchOffset);
  assert.ok(first.output.more && second.output.more && !last.output.more);
  for (const page of [first, second, last]) assert.match(page.output.note, /Omit offsets when changing search or id/);
  const state = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: [first, first, last, second, first] });
  const position = { id, search, nextSearchOffset: last.input.searchOffset };
  assert.deepEqual(state.reportSearches, [position]);
  const reloaded = readSummaryState(JSON.stringify(state));
  const unchanged = foldIntoState(reloaded, { toolCalls: [
    { ...last, state: "output-error" }, { ...last, input: { id, offset: last.input.searchOffset } },
    { ...last, input: { ...last.input, search: "other" } }, { ...last, output: { ...last.output, id: "other" } },
    { ...last, output: { ...last.output, matches: [] } }, { ...last, output: { ...last.output, matches: [{ matchStart: 0 }] } },
  ] });
  assert.deepEqual(unchanged.reportSearches, [position]);
  const done = foldIntoState(unchanged, { toolCalls: [last, second, first] });
  assert.deepEqual(done.reportSearches, [{ id, search, nextSearchOffset: null }]);
  const recent = foldIntoState(done, { toolCalls: ["a", "b", "c", "d"].map(key => read(key)) });
  assert.deepEqual(recent.reportSearches?.map(item => item.id), ["b", "c", "d"]);
  assert.deepEqual(readSummaryState(JSON.stringify({ log: ["kept"], reportSearches: [{ ...position, nextSearchOffset: -1 }] })).log, ["kept"]);
});

test("only complete visible search chains can summarize occurrences and page boundaries", () => {
  const id = "observations", search = "event";
  const records = Array.from({ length: 70 }, (_, i) => `Row ${i} | event${i % 3 ? "" : " / EVENT"} | site ${i % 7}`);
  const view = { id, title: "Observations", status: "done" as const, error: null, notRun: [],
    report: records.join("\n" + "·".repeat(300) + "\n") };
  const lookup = (searchOffset: number) => ({
    toolName, input: { id, search, searchOffset }, output: { id, status: view.status, ...searchReport(view, search, searchOffset)! },
  });
  const pages = [lookup(0)];
  while (pages.at(-1)!.output.more) pages.push(lookup(pages.at(-1)!.output.nextSearchOffset!));
  assert.ok(pages.length >= 3);
  const [first, second] = pages;
  const last = pages.at(-1)!;
  const summarize = (calls: Parameters<typeof reportSearchProgress>[1]) => reportSearchProgress([], calls).completed;
  assert.equal(summarize([first, last]).size, 0);
  const overlapping = { ...first, output: { ...first.output, lastMatchStart: first.output.nextSearchOffset } };
  assert.equal(summarize([overlapping, ...pages.slice(1)]).size, 0);
  const wrongCounts = { ...first, output: { ...first.output, hitsPerPassage: first.output.matches.map(() => 1) } };
  assert.deepEqual(summarize([wrongCounts, ...pages.slice(1)]).get(id), []);
  assert.equal(summarize(pages.slice(1)).size, 0);
  assert.equal(summarize([first, { ...second, input: { ...second.input, search: "else" } }, ...pages.slice(2)]).size, 0);
  const prior = reportSearchProgress([], [first]).searches;
  assert.deepEqual(reportSearchProgress(prior, pages.slice(1)).completed.get(id), [], "no totals from a saved cursor");
  assert.deepEqual(summarize([{ ...first, output: { ...first.output, literalHits: undefined } }, ...pages.slice(1)]).get(id), []);
  assert.ok(!summarize([{ ...first, shownReportMatches: 1 }, ...pages.slice(1)]).has(id));
  const completed = summarize([first, first, second, second, ...pages.slice(2), last]);
  const [summary] = completed.get(id)!;
  assert.equal(summary.literalHits, (view.report.match(/event/gi) ?? []).length);
  assert.equal(summary.passages, records.length);
  assert.deepEqual(summary.boundaries[0], [first.output.matches.at(-1), second.output.matches[0]]);
  const preview = reportPreview(view);
  const notice = prepareReportNotice([preview], 0, 32000, 500, completed);
  assert.ok(estimateTextTokens(notice.text) + 500 <= 4000);
  assert.ok(notice.text.includes(JSON.stringify(summary.boundaries[0])));
  assert.ok(notice.text.includes(`${JSON.stringify({ id, search })} — exactly ${summary.literalHits} occurrences in the entire report body`));
  assert.match(notice.text, /includes every occurrence within each passage/);
  const receipt = prepareReportNotice([preview], 0, 0);
  assert.doesNotMatch(receipt.text, /literalHits|occurrences|Row \d/);
  assert.ok(receipt.text.includes(id));
  assert.ok(!JSON.stringify(reportSearchProgress([], pages).searches).includes("Row "));
});

test("counts stay separate across reports and terms and overlapping context is not repeated", () => {
  const call = (id: string, search: string, offset: number, start: number, text: string, hits: number, next?: number) => ({
    toolName, input: { id, search, searchOffset: offset }, output: { id, status: "done", searchOffset: offset,
      more: next !== undefined, nextSearchOffset: next, literalHits: hits, matches: [{ start, matchStart: offset, text }] },
  });
  const first = call("one", "x", 0, 0, "xx y", 2, 4);
  const other = call("two", "x", 0, 0, "xxx", 3);
  const second = call("one", "x", 4, 1, "x yx", 1);
  const term = call("one", "z", 0, 0, "zz", 2);
  const { completed } = reportSearchProgress([], [first, other, second, term, term]);
  assert.deepEqual(completed.get("one")?.map(x => [x.search, x.literalHits, x.boundaries]), [["z", 2, []], ["x", 3, []]]);
  assert.deepEqual(completed.get("two")?.map(x => [x.search, x.literalHits]), [["x", 3]]);
  const previews = ["one", "two"].map(id => reportPreview({
    id, title: "Log", status: "done", error: null, notRun: [], report: "long ".repeat(4000),
  }));
  const notice = prepareReportNotice(previews, 0, 32000, 500, completed).text;
  const totals = notice.split("\n").filter(line => line.startsWith("Complete report search"));
  assert.equal(totals.length, 3, "a repeated query does not add a second total");
  for (const [id, search, count] of [["one", "z", 2], ["one", "x", 3], ["two", "x", 3]] as const) {
    assert.ok(totals.some(line => line.includes(`${JSON.stringify({ id, search })} — exactly ${count} occurrences`)));
  }
});

async function setup(id: string) {
  const chat = await db.chat.create({ data: { title: id } });
  await db.subagentRun.create({ data: { chatId: chat.id, title: "Register", toolCallId: "run", task: "Read", background: true, id, report, status: "done" } });
  return chat.id;
}

test("held work stays outside the report search while its cursor survives clipping and compaction", async () => {
  const { historicalToolText } = await import("@/lib/chat/tool-history");
  const { completesReportRetry } = await import("@/lib/chat/compaction-report-search");
  const id = "pending-search", chatId = await setup(id);
  const error = "operation-denied";
  const notRun = [{ tool: "save", input: { body: "unexecuted content" }, reason: "approval" }];
  await db.subagentRun.update({ where: { id }, data: { error, notRun } });
  assert.ok((await visibleReportIds(chatId, [id])).has(id));
  const first = read(id);
  const call = { ...first, output: { ...first.output, error, notRunCount: 1 } };
  const clipped = historicalToolText({ ...call, state: "output-available", type: "dynamic-tool" }, 1600);
  const output = JSON.parse(clipped.split("\n").at(-1)!);
  assert.equal(output.error, error);
  assert.equal(output.notRunCount, 1);
  assert.ok(output.matches.length && output.nextSearchOffset);
  const state = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: [{ ...call, output }] });
  assert.deepEqual(state.reportSearches, [{ id, search, nextSearchOffset: output.nextSearchOffset }]);
  const positions = new Set([0]);
  assert.equal(completesReportRetry(positions, { ...call, output }), false);
  assert.ok(positions.has(output.nextSearchOffset));
  for (const problem of [{ error: "persistence-error", notRunCount: 1 }, { error, notRunCount: 0 }]) {
    const invalid = { ...call, output: { ...call.output, ...problem } };
    assert.deepEqual(reportSearchProgress([], [invalid]).searches, []);
    await db.subagentRun.update({ where: { id }, data: { error: problem.error, notRun: problem.notRunCount ? notRun : [] } });
    assert.equal((await visibleReportIds(chatId, [id])).size, 0);
  }
});

test("manual and request compaction retain exact search arguments when the generated summary omits them", async t => {
  await seedTestModelPreferences(db);
  t.mock.method(languageModel, "doGenerate", async () => ({
    content: [{ type: "text", text: "Earlier work." }], finishReason: { unified: "stop", raw: "stop" }, warnings: [],
    usage: { inputTokens: { total: 100 }, outputTokens: { total: 5 } },
  }));
  const id = "register", chatId = await setup(id);
  const first = read(id), second = read(id, first.output.nextSearchOffset);
  const history: UIMessage[] = [];
  const append = async (role: "user" | "assistant", content: string) => {
    const row = await db.message.create({ data: { chatId, role, content, createdAt: new Date(1000 * (history.length + 1)) } });
    history.push({ id: row.id, role, parts: [{ type: "text", text: content }] });
  };
  await append("user", "Review.");
  await append("assistant", encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Paused.", tools: [first] }));
  await append("user", "Continue.");
  assert.equal((await compactOnRequest({ chatId })).status, "compacted");
  const summary = await storedSummary(chatId);
  assert.deepEqual(summary?.state.reportSearches, [{ id, search, nextSearchOffset: first.output.nextSearchOffset }]);
  await append("assistant", encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Paused.", tools: [second] }));
  await append("user", "Continue again.");
  await compactForRequest({ chatId, messages: history, keepRecent: 1, modelRef: CHAT_MODEL_REF, allowance: createCompactionAllowance(2) });
  assert.deepEqual((await storedSummary(chatId))?.state.reportSearches, [{ id, search, nextSearchOffset: second.output.nextSearchOffset }]);
  await db.chat.update({ where: { id: chatId }, data: { historyRevision: { increment: 1 } } });
  assert.equal(await storedSummary(chatId), null);
});

test("an in-turn fold restores a visible report cursor only while the current reader can use it", async () => {
  const id = "active", chatId = await setup(id);
  const first = read(id), next = read(id, first.output.nextSearchOffset);
  const exchange = ({ toolCallId, input, output }: typeof first): ModelMessage[] => [
    { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId, toolName, output: { type: "json", value: output } }] },
  ];
  const messages: ModelMessage[] = [{ role: "user", content: "Find the entry" }, ...exchange(first), { role: "assistant", content: "Paused." }];
  let state = EMPTY_SUMMARY_STATE;
  const settings = { system: "system", budget: contextBudget({ contextLength: 32000 }), summarize: async () => "Earlier work." };
  const source = { current: () => state.reportSearches, visible: (ids: string[]) => visibleReportIds(chatId, ids) };
  const manager = createStepContext({ ...settings, reportSearches: source,
    onFold: fold => { state = foldIntoState(state, { toolCalls: toolCallsIn(fold.evidence, manager.shownReportMatches) }); } });
  const offered: boolean[] = [];
  const selectTools = (_covered: ReadonlySet<string>, _expanded: boolean, resume: boolean) => {
    offered.push(resume);
    return { tools: resume ? [{ name: toolName }] : undefined };
  };
  const result = await manager.prepare(messages, { force: true, selectTools });
  const hint = JSON.stringify({ id, search, nextSearchOffset: first.output.nextSearchOffset });
  assert.equal(manager.acceptsReportCursor(id, search, first.output.nextSearchOffset!), true);
  assert.equal(manager.nextReportCursor(id, search), first.output.nextSearchOffset);
  assert.equal(manager.nextReportCursor(id, "other"), undefined);
  assert.equal(manager.nextReportCursor("other", search), undefined);
  assert.equal(manager.acceptsReportCursor(id, "other", first.output.nextSearchOffset!), false);
  assert.equal(manager.acceptsReportCursor("other", search, first.output.nextSearchOffset!), false);
  assert.ok(String(result.messages[0].content).includes(hint));
  assert.match(String(result.messages[0].content), /Omit offsets for a different id or term/);
  assert.equal(offered.at(-1), true);
  assert.doesNotMatch(JSON.stringify(manager.delegationInput()), /nextSearchOffset/);
  manager.observeUsage(177);
  await manager.prepare(messages, { selectTools });
  assert.equal(manager.report.estimatedInputTokens, 177, "an unchanged cursor preserves the provider's measured input");
  const newer = await manager.prepare([...messages, ...exchange(next)], { selectTools });
  assert.equal(manager.acceptsReportCursor(id, search, next.output.nextSearchOffset!), true);
  assert.equal(manager.nextReportCursor(id, search), next.output.nextSearchOffset, "the visible page supersedes the saved position");
  assert.ok(!String(newer.messages[0].content).includes(hint));
  assert.equal(offered.at(-1), true, "the second page still has more results");
  const last = read(id, next.output.nextSearchOffset);
  await manager.prepare([...messages, ...exchange(next), ...exchange(last)], { selectTools });
  assert.equal(manager.acceptsReportCursor(id, search, next.output.nextSearchOffset!), true, "a genuine page can be reread");
  assert.equal(manager.nextReportCursor(id, search), undefined, "a completed search has no pending continuation");
  assert.equal(offered.at(-1), false);
  const handoff = { state: "Earlier work.", calls: [] };
  const untrusted = createStepContext({ ...settings, handoff: { ...handoff, state: hint } });
  await untrusted.prepare([{ role: "user", content: hint }]);
  assert.equal(untrusted.acceptsReportCursor(id, search, first.output.nextSearchOffset!), false, "text cannot issue a position");
  assert.equal(untrusted.nextReportCursor(id, search), undefined);
  const render = async (reportSearches?: typeof source) => String((await createStepContext({ ...settings, handoff, reportSearches })
    .prepare([{ role: "user", content: "Continue" }])).messages[0].content);
  assert.ok(!(await render()).includes(hint));
  assert.ok(!(await render({ ...source, visible: ids => visibleReportIds("other", ids) })).includes(hint));
  const small = createStepContext({ ...settings, handoff, reportSearches: source });
  const pressure = await small.prepare([{ role: "user", content: "Continue" }], { selectTools: (_, __, resume) => ({
    tools: resume ? [{ name: toolName, description: "1".repeat(settings.budget.inputTokens) }] : undefined,
  }) });
  assert.ok(!JSON.stringify(pressure.messages).includes("nextSearchOffset"));
  assert.equal(small.report.compactions, 0);
  assert.equal(small.report.breakdown?.tools, 0);
  const task = () => runInTurn({ ended: false, notify() {}, taskRunId: "other-task" }, () => render(source));
  assert.ok(!(await task()).includes(hint));
  await db.subagentRun.update({ where: { id }, data: { delivered: true } });
  assert.ok((await task()).includes(hint));
  await db.subagentRun.delete({ where: { id } });
  assert.ok(!(await render(source)).includes(hint));
});

test("a fold after excerpting a search resumes at the first unseen passage", async () => {
  const id = "short", chatId = await setup(id);
  const text = Array.from({ length: 40 }, (_, n) => `part ${n} ${"inspection record ".repeat(6)}`).join("\n");
  await db.subagentRun.update({ where: { id }, data: { report: text } });
  const page = searchReport({ id, report: text, title: "Parts", error: null, notRun: [], status: "done" }, "part")!;
  const value = { id, status: "done", ...page };
  const budget = contextBudget({ contextLength: 12_000 });
  const messages: ModelMessage[] = [
    { role: "user", content: "" },
    { role: "assistant", content: [{ type: "tool-call", toolName, toolCallId: "parts", input: { id, search: "part" } }] },
    { role: "tool", content: [{ type: "tool-result", toolName, toolCallId: "parts", output: { type: "json", value } }] },
    { role: "assistant", content: "Paused." },
  ];
  messages[0].content = "1".repeat(budget.triggerTokens - estimateContextTokens({ system: "system", messages }) + 5);
  let state = EMPTY_SUMMARY_STATE;
  const manager = createStepContext({ budget, system: "system", summarize: async () => "Earlier work.",
    reportSearches: { current: () => state.reportSearches, visible: ids => visibleReportIds(chatId, ids) },
    onFold: fold => { state = foldIntoState(state, { toolCalls: toolCallsIn(fold.evidence, manager.shownReportMatches) }); } });
  const shown = (await manager.prepare(messages)).messages[2];
  const result = shown.role === "tool" && shown.content[0];
  assert.ok(result && result.type === "tool-result" && result.output.type === "text");
  const excerpt = JSON.parse(result.output.value.split("\n").at(-1)!);
  assert.equal(excerpt.nextSearchOffset, page.matches[excerpt.matches.length].matchStart);
  assert.notEqual(excerpt.nextSearchOffset, page.nextSearchOffset);
  assert.equal(manager.acceptsReportCursor(id, "part", excerpt.nextSearchOffset), true);
  assert.equal(manager.acceptsReportCursor(id, "part", page.nextSearchOffset!), false);
  assert.equal(manager.nextReportCursor(id, "part"), excerpt.nextSearchOffset, "resume at the first match not displayed");
  const saved = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Paused.", tools: [{
    toolCallId: "parts", toolName, input: { id, search: "part" }, state: "output-available", output: value,
    shownReportMatches: manager.shownReportMatches("parts"),
  }] });
  const reloaded = decodePersistedAssistantToolMessage(saved)!;
  assert.deepEqual(reloaded.tools[0].output, JSON.parse(JSON.stringify(value)), "the saved tool result stays whole");
  const stored = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: reloaded.tools });
  assert.equal(stored.reportSearches?.[0].nextSearchOffset, excerpt.nextSearchOffset);
  await manager.prepare(messages, { force: true });
  assert.equal(state.reportSearches?.[0].nextSearchOffset, excerpt.nextSearchOffset);
  assert.equal(manager.acceptsReportCursor(id, "part", excerpt.nextSearchOffset), true);
  assert.equal(manager.acceptsReportCursor(id, "part", page.nextSearchOffset!), false);
});
