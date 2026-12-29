import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelMessage } from "ai";
import type { UIMessage } from "ai";
import { buildChatContext } from "@/lib/chat/context";

const { createStepContext } = await import("@/lib/chat/step-context");
const { reportPreview, prepareReportNotice, calculationReminder } = await import("@/lib/agents/report-context");
const { contextBudget } = await import("@/lib/models/context-budget");

/** A readProjectFile result as the tool returns it: about 64 KiB of the same 400 lines. */
function read(id: string, options: { hash?: string; startLine?: number; grantId?: string; marker?: string } = {}): ModelMessage[] {
  const startLine = options.startLine ?? 1;
  const lines = Array.from({ length: 400 }, (_, index) => ({ line: startLine + index, text: `${options.marker ?? "row"} ${startLine + index} ${"x".repeat(150)}` }));
  const value = { grantId: options.grantId ?? "grant-a", path: "src/big.ts", hash: options.hash ?? "0123456789abcdef", bytes: 66_000, totalLines: 2000, eol: "lf", bom: false, startLine, lines, nextLine: startLine + 400 };
  return [
    { role: "assistant", content: [{ type: "tool-call", toolName: "readProjectFile", toolCallId: id, input: { grantId: value.grantId, path: value.path, startLine } }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "readProjectFile", toolCallId: id, output: { type: "json", value } }] },
  ];
}
const manager = (handoff?: { state: string; calls: string[] }) => createStepContext({ budget: contextBudget({ contextLength: 1_000_000 }), system: "system", summarize: async () => "unused", ...(handoff ? { handoff } : {}) });
/** Each result as sent: the whole read, or the note naming the read it repeats. */
function results(messages: ModelMessage[]) {
  const calls = new Set<string>(), sent = new Map<string, string>();
  for (const message of messages) if (typeof message.content !== "string") for (const part of message.content) {
    if (part.type === "tool-call") calls.add(part.toolCallId);
    if (part.type === "tool-result") sent.set(part.toolCallId, part.output.type === "text" ? part.output.value : JSON.stringify(part.output));
  }
  return { calls, sent };
}

test("references to identical report searches preserve the exact query, cursor and approval notice", async () => {
  function search(id: string, start: number, pending = 0, term = "Finding", error?: string): ModelMessage[] {
    const value = { id: "review", status: "done", notRunCount: pending, more: true, nextSearchOffset: start + 900,
      ...(error ? { error } : {}),
      matches: [{ start, matchStart: start, text: "Finding " + "details ".repeat(80) }] };
    return [
      { role: "assistant", content: [{ type: "tool-call", toolName: "checkSubagents", toolCallId: id,
        input: { id: "review", search: term, searchOffset: start } }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "checkSubagents", toolCallId: id, output: { type: "json", value } }] },
    ];
  }
  const conversation: ModelMessage[] = [{ role: "user", content: "Review the findings" }, ...search("first", 0),
    ...search("second", 900), ...search("again", 0), ...search("held", 0, 1), ...search("still-held", 0, 1), ...search("changed", 0, 1, "Find"),
    ...search("denied", 0, 1, "Finding", "operation-denied"), ...search("still-denied", 0, 1, "Finding", "operation-denied"),
    ...search("error", 0, 1, "Finding", "persistence-error"), ...search("error-again", 0, 1, "Finding", "persistence-error"),
    ...search("no-hold", 0, 0, "Finding", "operation-denied"), ...search("no-hold-again", 0, 0, "Finding", "operation-denied")];
  const { sent } = results((await manager().prepare(conversation)).messages);
  const same = JSON.parse(sent.get("again")!);
  assert.deepEqual([same.unchanged, same.id, same.toolCallId, same.more, same.nextSearchOffset], [true, "review", "first", true, 900]);
  assert.match(same.note, /only once/);
  for (const id of ["first", "second", "held", "changed"]) assert.match(sent.get(id)!, /Finding details/);
  const held = JSON.parse(sent.get("still-held")!);
  assert.deepEqual([held.unchanged, held.toolCallId, held.search, held.nextSearchOffset, held.notRunCount], [true, "held", "Finding", 900, 1]);
  assert.match(held.note, /approval/);
  const denied = JSON.parse(sent.get("still-denied")!);
  assert.deepEqual([denied.unchanged, denied.error, denied.toolCallId, denied.notRunCount], [true, "operation-denied", "denied", 1]);
  assert.match(denied.note, /approval/);
  for (const id of ["denied", "error-again", "no-hold-again"]) assert.match(sent.get(id)!, /Finding details/);
  const folded = await manager({ state: "Read", calls: ["held"] }).prepare(conversation);
  assert.match(results(folded.messages).sent.get("still-held")!, /Finding details/);
});

test("a revised calculation with no result withdraws the answer hint only for its report", () => {
  const context = manager();
  function calculate(toolCallId: string, id: string, answer: string | null): ModelMessage[] {
    const input = { id, operation: "select", where: [toolCallId] };
    const value = { id, status: "done", notRunCount: 0, operation: "select", scope: { records: 5 }, answer };
    return [
      { role: "assistant", content: [{ type: "tool-call", toolName: "analyzeReport", toolCallId, input }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "analyzeReport", toolCallId, output: { type: "json", value } }] },
    ];
  }
  const history = [...calculate("north", "survey", "A"), ...calculate("west", "registry", "B")];
  const active = () => [...context.visibleReportEvidence(history, 0).calculated.keys()];
  assert.deepEqual(active(), ["survey", "registry"]);
  history.push(...calculate("south", "survey", null));
  assert.deepEqual(active(), ["registry"]);
  history.push(...calculate("east", "survey", "C"));
  assert.deepEqual(active(), ["registry", "survey"]);
  const [call] = calculate("bad", "registry", null);
  history.push(call, { role: "tool", content: [{ type: "tool-result", toolName: "analyzeReport", toolCallId: "bad",
    output: { type: "error-text", value: "invalid pattern" } }] });
  assert.deepEqual(active(), ["survey"]);
});

test("a repeat hint requires a single current calculation with the same complete and visible evidence", () => {
  const id = "kiln";
  const toolName = "analyzeReport";
  function calculate(toolCallId: string, request: { id?: string; where?: string[]; verify?: string } = {},
    response: { answer?: string | null; status?: string; notRunCount?: number; skipped?: boolean } = {}): ModelMessage[] {
    const input = { id, operation: "count", where: ["glaze", "shipped"], ...request };
    const value = { id: input.id, status: "done", notRunCount: 0, operation: "count", scope: { records: 5 }, answer: "0", ...response };
    return [
      { role: "assistant", content: [{ type: "tool-call", toolName, toolCallId, input }] },
      { role: "tool", content: [{ type: "tool-result", toolName, toolCallId, output: { type: "json", value } }] },
    ];
  }
  const first = calculate("first");
  const other = calculate("other", { where: ["ready"] });
  const last = calculate("last", { where: ["shipped", "glaze"] });
  const history = [...first, ...other, ...last];
  const context = manager();
  const activity = context.visibleReportEvidence(history, 0);
  assert.equal(activity.repeatedId, id);
  const equivalent = calculate("case", { where: ["SHIPPED", "Glaze", "glaze"] });
  assert.equal(context.visibleReportEvidence([...first, ...equivalent], 0).repeatedId, id);
  assert.equal(context.visibleReportEvidence([...first, ...calculate("boundary", { where: ["shipped ", "glaze"] })], 0).repeatedId, undefined);
  assert.equal(context.visibleReportEvidence([...history, ...calculate("last", { id: "warehouse" })], 0).repeatedId,
    undefined, "a reused call ID must not carry a repeat hint to another report");
  assert.equal(context.visibleReportEvidence(history, first.length).repeatedId, undefined);
  assert.equal(manager({ state: "Folded", calls: ["first"] }).visibleReportEvidence(history, 0).repeatedId, undefined);
  for (const candidate of [other, calculate("different", { id: "warehouse" }), calculate("verify", { verify: "0" }),
    calculate("changed", {}, { answer: "1" }), calculate("absent", {}, { answer: null }), calculate("failed", {}, { status: "failed" }),
    calculate("held", {}, { notRunCount: 1 }), calculate("skipped", {}, { skipped: true })]) {
    assert.equal(context.visibleReportEvidence([...first, ...candidate], 0).repeatedId, undefined);
  }
  const [call, result] = last, [otherCall, otherResult] = other;
  assert.ok(call.role === "assistant" && typeof call.content !== "string" && result.role === "tool");
  assert.ok(otherCall.role === "assistant" && typeof otherCall.content !== "string" && otherResult.role === "tool");
  const mixed: ModelMessage[] = [...first, { role: "assistant", content: [...otherCall.content, ...call.content] },
    { role: "tool", content: [...otherResult.content, ...result.content] }];
  assert.equal(context.visibleReportEvidence(mixed, 0).repeatedId, undefined);
  const split = [...mixed.slice(0, -1), otherResult, result];
  assert.equal(context.visibleReportEvidence(split, 0).repeatedId, undefined);
  assert.equal(context.visibleReportEvidence([...mixed.slice(0, -1), result], 0).repeatedId, undefined);
  const repeated = /same result again/;
  for (const report of ["Short text", "Long text ".repeat(2000)]) {
    const preview = reportPreview({ id, status: "done", title: "Review", report, error: null, notRun: [] });
    const notice = (tokens: number, answerOnly = false) =>
      prepareReportNotice([preview], 0, tokens, 0, undefined, { ...activity, answerOnly }).text;
    assert.match(notice(32_000), repeated);
    assert.doesNotMatch(notice(0), repeated);
    assert.doesNotMatch(notice(32_000, true), repeated);
    assert.doesNotMatch(prepareReportNotice([{ ...preview, id: "different" }], 0, 32_000, 0, undefined, activity).text, repeated);
  }
});

test("a filtered result never gains a competing literal total on a reread or the last text-only step", () => {
  const previews = ["inventory", "appendix"].map(id => reportPreview({ id, title: id, status: "done",
    report: "unabridged ".repeat(3000), error: null, notRun: [] }));
  const searched = new Map(previews.map(({ id }, index) => [id, [
    { search: "code", literalHits: 12 + index, passages: 2, boundaries: [] },
  ]]));
  const id = previews[0].id;
  const scan = { query: { id, operation: "distinct" as const, extract: "X[0-9]+" }, answer: "4" };
  for (const answerOnly of [false, true]) {
    for (const calculation of [scan, undefined]) {
      const notice = prepareReportNotice(previews, 0, 32_000, 500, searched, {
        started: new Set([id]), calculated: new Map([[id, calculation]]), revisited: calculation, answerOnly,
      });
      assert.doesNotMatch(notice.text, /exactly 12 occurrences/);
      assert.match(notice.text, /exactly 13 occurrences/);
      assert.equal(notice.text.includes("Latest calculation"), !!calculation && !answerOnly);
      assert.equal(notice.offerLookup, !answerOnly);
      if (answerOnly) assert.match(notice.text, /If it is incomplete, explain the limitation/);
    }
  }
});

test("a later report lookup keeps the exact visible calculation separate from literal hits", () => {
  const id = "archive";
  const preview = reportPreview({ id, status: "done", title: "Survey", report: "Item. ".repeat(4000),
    error: null, notRun: [{ tool: "edit", reason: "held" }] });
  const query = { id, operation: "distinct", where: ["checked"], extract: "Q[0-9]+" };
  const result = { id, status: "done", notRunCount: 1, operation: "distinct", scope: { records: 10 }, answer: "4" };
  const history: ModelMessage[] = [
    { role: "assistant", content: [{ type: "tool-call", toolName: "analyzeReport", toolCallId: "count", input: query }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "analyzeReport", toolCallId: "count", output: { type: "json", value: result } }] },
  ];
  const notice = (context = manager(), budget = 32_000) => {
    const evidence = context.visibleReportEvidence(history, 0);
    return prepareReportNotice([preview], 0, budget, 500, evidence.completed, evidence).text;
  };
  function search(source: string, toolCallId = source, term = "Item") {
    const match = { id: source, status: "done", matches: [{ text: term.repeat(2), matchStart: 0, start: 0 }], more: false, literalHits: 2, searchOffset: 0 };
    history.push(
      { role: "assistant", content: [{ type: "tool-call", toolName: "checkSubagents", toolCallId, input: { id: source, search: term } }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "checkSubagents", toolCallId, output: { type: "json", value: match } }] },
    );
  }
  assert.doesNotMatch(notice(), /Latest calculation/);
  search("other");
  assert.doesNotMatch(notice(), /Latest calculation/);
  search(id);
  const text = notice();
  assert.match(text, /1 not run/);
  const line = text.split("\n").find(row => row.includes("Latest calculation"))!;
  assert.deepEqual(JSON.parse(line.slice(line.indexOf("{"))), { query, answer: "4" });
  search(id, "separate", "Warning");
  assert.match(notice(), /Warning.*exactly 2 occurrences.*separate from the calculation/);
  assert.doesNotMatch(notice(), /"search":"Item"/);
  assert.doesNotMatch(notice(manager(), 0), /Latest calculation|Q\[0-9\]/);
  assert.doesNotMatch(notice(manager({ state: "Earlier work", calls: ["count"] })), /Latest calculation|Q\[0-9\]/);
  search("another-source");
  assert.doesNotMatch(notice(), /Latest calculation|Q\[0-9\]/, "a lookup of a different report must not revive this answer");
  search(id);
  assert.match(notice(), /Latest calculation/, "the same evidence is still available on a fresh lookup");
  search("other", id);
  assert.doesNotMatch(notice(), /Latest calculation/, "call IDs can recur in a later step for a different report");
});

test("a calculation reminder keeps the answer and conditions together without replaying a rejected proposal", () => {
  const query = { id: "log", operation: "count" as const, splitOn: "; ", equals: "a", verify: "77" };
  const result = { query, answer: "2" };
  assert.equal(calculationReminder(result, 20), "");
  const long = { ...query, where: Array(8).fill("A".repeat(120)) };
  assert.equal(calculationReminder({ ...result, query: long }, 4000), "");
  const line = calculationReminder(result, 500);
  assert.match(line, /each exact trimmed item, including repeats/);
  const rows = { id: "log", operation: "count" as const, where: ["x"] };
  assert.match(calculationReminder({ query: rows, answer: "1" }, 500), /each qualifying row once/);
  assert.match(calculationReminder({ query: { ...rows, extract: "x" }, answer: "3" }, 500), /each regex match/);
  assert.deepEqual(JSON.parse(line.slice(line.indexOf("{"))), {
    query: { id: "log", operation: "count", splitOn: "; ", equals: "a" }, answer: "2", proposalMatched: false,
  });
  assert.match(calculationReminder({ ...result, query: { ...query, verify: "2" } }, 500), /"proposalMatched":true/);
  assert.equal(query.verify, "77");
});

test("equivalent sets of list separators reuse only a complete visible receipt", async () => {
  const history: ModelMessage[] = [{ role: "user", content: "Check the list" }];
  for (const [toolCallId, splitOn] of [["first", "●📌A"], ["same", "A📌●●"], ["other", "A📌"], ["case", "a📌"]]) {
    const name = { toolCallId, toolName: "analyzeReport" };
    const input = { id: "list", operation: "count", splitOn, equals: "w" };
    const value = { id: "list", status: "done", notRunCount: 0, operation: "count", answer: "2",
      scope: { records: 1, qualifyingLines: 1, values: 2 }, examples: [{ line: 1, text: "w📌w" }] };
    history.push(
      { role: "assistant", content: [{ type: "tool-call", ...name, input }] },
      { role: "tool", content: [{ type: "tool-result", ...name, output: { type: "json", value } }] },
    );
  }
  const { sent } = results((await manager().prepare(history)).messages);
  assert.equal(JSON.parse(sent.get("same")!).toolCallId, "first");
  assert.match(sent.get("other")!, /w📌w/);
  assert.match(sent.get("case")!, /w📌w/);
  assert.equal(manager().visibleReportEvidence(history, 0).repeatedId, undefined);
  const folded = await manager({ state: "Summary", calls: ["first"] }).prepare(history);
  assert.match(results(folded.messages).sent.get("same")!, /w📌w/);
});

test("repeated computations require the same criteria and a visible matching result", async () => {
  function calculate(id: string, terms: string[], verify = "1", answer = "1"): ModelMessage[] {
    const input = { id: "run", operation: "count", where: terms, verify };
    const value = { id: "run", status: "done", notRunCount: 1, operation: "count", answer, verification: { matches: answer === verify },
      scope: { records: 8, qualifyingLines: 1, values: 1 }, examples: [{ line: 7, text: "ABCD" }] };
    return [
      { role: "assistant", content: [{ type: "tool-call", toolName: "analyzeReport", toolCallId: id, input }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "analyzeReport", toolCallId: id, output: { type: "json", value } }] },
    ];
  }
  const conversation: ModelMessage[] = [{ role: "user", content: "Inspect" }, ...calculate("initial", ["A", "C"]),
    ...calculate("same", ["C", "A", "A"]), ...calculate("diff", ["B"]), ...calculate("proposal", ["A", "C"], "2"),
    ...calculate("changed", ["A", "C"], "1", "0")];
  const { sent } = results((await manager().prepare(conversation)).messages);
  const ref = JSON.parse(sent.get("same")!);
  assert.deepEqual([ref.unchanged, ref.toolCallId, ref.notRunCount, ref.answer, ref.verification.matches], [true, "initial", 1, "1", true]);
  assert.match(ref.note, /approval/);
  for (const id of ["initial", "diff", "proposal", "changed"]) assert.match(sent.get(id)!, /ABCD/);
  const folded = await manager({ state: "Already counted", calls: ["initial"] }).prepare(conversation);
  assert.match(results(folded.messages).sent.get("same")!, /ABCD/);
});

test("a repeated report fragment points only to a visible copy of that exact JSON page", async () => {
  function page(id: string, offset: number, pending = 0): ModelMessage[] {
    const value = { id: "archive", status: "done", notRunCount: pending, offset, nextOffset: offset + 600,
      totalCharacters: 1800, fragment: "record".repeat(100) };
    return [
      { role: "assistant", content: [{ type: "tool-call", toolName: "checkSubagents", toolCallId: id, input: { id: value.id, offset } }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "checkSubagents", toolCallId: id, output: { type: "json", value } }] },
    ];
  }
  const messages: ModelMessage[] = [{ role: "user", content: "Review" }, ...page("first", 0), ...page("next", 600),
    ...page("again", 0), ...page("pending", 0, 1), ...page("still-pending", 0, 1)];
  const { sent } = results((await manager().prepare(messages)).messages);
  for (const id of ["first", "next", "pending", "still-pending"]) assert.match(sent.get(id)!, /recordrecord/);
  const reference = JSON.parse(sent.get("again")!);
  assert.deepEqual([reference.unchanged, reference.toolCallId, reference.offset, reference.nextOffset], [true, "first", 0, 600]);
  const folded = await manager({ state: "Reviewed", calls: ["first"] }).prepare(messages);
  assert.match(results(folded.messages).sent.get("again")!, /recordrecord/);
});

test("the same lines of the same file version read three times reach the model once; the later calls keep a result that points at it", async () => {
  const conversation: ModelMessage[] = [{ role: "user", content: "look at big.ts" }, ...read("read-1"), ...read("read-2"), ...read("read-3")];
  const once = manager();
  const prepared = await once.prepare(conversation);
  const { calls, sent } = results(prepared.messages);
  assert.deepEqual([...calls], ["read-1", "read-2", "read-3"]);
  assert.deepEqual([...sent.keys()], ["read-1", "read-2", "read-3"], "every call still has its result");
  assert.match(sent.get("read-1")!, /row 400 x{150}/);
  for (const id of ["read-2", "read-3"]) {
    assert.ok(sent.get(id)!.length < 600, `${id} is a short note`);
    const note = JSON.parse(sent.get(id)!);
    assert.deepEqual([note.unchanged, note.path, note.hash, note.startLine, note.endLine, note.nextLine], [true, "src/big.ts", "0123456789abcdef", 1, 400, 401]);
    assert.equal(note.toolCallId, "read-1");
  }
  // About a third of what the three whole copies took.
  const whole = JSON.stringify(conversation).length, now = JSON.stringify(prepared.messages).length;
  assert.ok(now < whole * 0.4, `${now} of ${whole}`);
  // The stored conversation is not changed: only what is sent.
  assert.match(JSON.stringify(conversation[4]), /row 400/);
  // The next step sends the same thing again, so a provider's cache keeps matching it.
  assert.equal(JSON.stringify((await once.prepare(conversation)).messages), JSON.stringify(prepared.messages));
});

test("a read of changed content, other lines or another folder is sent whole, and so is one whose earlier copy was folded into the summary", async () => {
  const changed = results((await manager().prepare([{ role: "user", content: "go" }, ...read("a"), ...read("b", { hash: "fedcba9876543210", marker: "edited" })])).messages).sent;
  assert.match(changed.get("b")!, /edited 400/);
  const range = results((await manager().prepare([{ role: "user", content: "go" }, ...read("a"), ...read("b", { startLine: 401 })])).messages).sent;
  assert.match(range.get("b")!, /row 800/);
  const folder = results((await manager().prepare([{ role: "user", content: "go" }, ...read("a"), ...read("b", { grantId: "grant-b" })])).messages).sent;
  assert.match(folder.get("b")!, /row 400/);
  // The first read now lives only in the summary: the model no longer has its text, so the later one is sent whole.
  const folded = await manager({ state: "Read big.ts earlier.", calls: ["a"] }).prepare([{ role: "user", content: "go" }, ...read("a"), ...read("b")]);
  const sent = results(folded.messages).sent;
  assert.equal(sent.has("a"), false);
  assert.match(sent.get("b")!, /row 400 x{150}/);
});

test("the history window counts references and terminal previews before deciding which turns fit", () => {
  const text = (id: string, role: "user" | "assistant", text: string): UIMessage => ({ id, role, parts: [{ type: "text", text }] });
  const output = { grantId: "folder", path: "test.txt", hash: "a", startLine: 1, lines: [{ line: 1, text: "example ".repeat(850) }], nextLine: null };
  const evidence = [1, 2, 3].flatMap(id => [
    { type: "tool-readProjectFile", toolCallId: `read-${id}`, state: "output-available", input: {}, output },
    { type: "step-start" },
  ]) as UIMessage["parts"];
  const messages = [text("constraint", "user", "Keep this earlier constraint."), text("ack", "assistant", "Understood."), text("read", "user", "Read that file."),
    { id: "evidence", role: "assistant" as const, parts: [...evidence, { type: "text" as const, text: "Read it." }] }, text("follow-up", "user", "Use the evidence.")];
  assert.deepEqual(buildChatContext(messages, { maxTokens: 4_000, refillRatio: .3, toolRecords: { keepPreviousToolTurn: true } }).messages.map(message => message.id), messages.map(message => message.id));
  const eligible = messages.slice(0, 3).concat({ id: "terminal", role: "assistant", parts: [
    { type: "tool-checkTerminalCommand", toolCallId: "check", state: "output-available", input: {}, output: { newStdout: "x".repeat(48 * 1024), newStderr: "", status: "completed" } },
  ] }, messages.at(-1)!);
  assert.deepEqual(buildChatContext(eligible, { maxTokens: 6_000, toolRecords: { keepPreviousToolTurn: true } }).messages.map(message => message.id), eligible.map(message => message.id));
});

test("the same version and range of a document uses one body, but a different range or a folded source does not", async () => {
  const document = { documentId: "doc", contentHash: "revision-1", offset: 0, nextOffset: 24, text: "the same document excerpt", pages: [{ pageNumber: 1, offset: 0 }] };
  const doc = (id: string, value = document): ModelMessage[] => [
    { role: "assistant", content: [{ type: "tool-call", toolName: "readDocument", toolCallId: id, input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "readDocument", toolCallId: id, output: { type: "json", value } }] },
  ];
  const messages: ModelMessage[] = [{ role: "user", content: "Read the report." }, ...doc("first"), ...doc("again"), ...doc("later", { ...document, offset: 25 }), ...doc("changed", { ...document, contentHash: "revision-2" }), ...doc("reparsed", { ...document, text: "The same document excerpt" })];
  const sent = results((await manager().prepare(messages)).messages).sent;
  assert.match(sent.get("first")!, /the same document excerpt/);
  assert.equal(JSON.parse(sent.get("again")!).toolCallId, "first");
  assert.match(sent.get("later")!, /the same document excerpt/);
  assert.match(sent.get("changed")!, /the same document excerpt/);
  assert.match(sent.get("reparsed")!, /The same document excerpt/);
  const folded = results((await manager({ state: "Read the report", calls: ["first"] }).prepare(messages)).messages).sent;
  assert.match(folded.get("again")!, /the same document excerpt/);
});
