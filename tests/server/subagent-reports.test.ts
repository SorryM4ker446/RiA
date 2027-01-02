import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3GenerateResult, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { SubagentOutcome } from "@/lib/agents/subagents";
import { createTestDatabase } from "../helpers/database";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, resetProviderState } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { startRun } = await import("@/lib/agent/runs");
const { createChatToolSet } = await import("@/tools/execution");
const { listSubagents, onSubagentEvent, onSubagentFinished, readSubagent, startSubagent, stopSubagent, formatReports } = await import("@/lib/agents/subagents");

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "info", () => {});
  process.env.APP_RUNTIME = "test";
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  resetProviderState();
  await seedTestModelPreferences(db);
});
after(async () => { await db.$disconnect(); cleanup(); });

test("new runs record a brief by default and follow-ups cannot request another parent context", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Brief" } });
  const params = { chatId, title: "Review", task: "Check", background: false,
    modelRef: CHAT_MODEL_REF, parentToolCallId: "delegate", userText: ["Private detail"] };
  const first = await startSubagent(params);
  const brief = { requested: "fresh", actual: "fresh" };
  assert.deepEqual((await first.outcome).contextInfo, brief);
  assert.deepEqual((await db.subagentRun.findUniqueOrThrow({ where: { id: first.id } })).contextInfo, brief);
  const continuation = { ...params, previousId: first.id, parentToolCallId: "follow" };
  for (const context of ["fresh", "summary", "fork"] as const) {
    await assert.rejects(startSubagent({ ...continuation, context }), { code: "VALIDATION_ERROR" });
  }
  const follow = await startSubagent(continuation);
  const result = await follow.outcome;
  assert.equal(result.status, "done");
  assert.equal(result.contextInfo, undefined);
  assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: follow.id } })).contextInfo, null);
  const rows = await listSubagents(chatId);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.find(row => row.id === first.id)?.contextInfo, brief);
  assert.equal(rows.find(row => row.id === follow.id)?.contextInfo, undefined);
});

test("a stop at launch preserves the requested mode without claiming a context decision", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Stop before fitting" } });
  const off = onSubagentEvent(event => {
    if (event.chatId === chatId && event.status === "running") stopSubagent(chatId, event.id);
  });
  try {
    const child = await startSubagent({ chatId, title: "Review", task: "Check", context: "fork", background: false,
      modelRef: CHAT_MODEL_REF, parentToolCallId: "delegate", userText: [] });
    const result = await child.outcome;
    assert.equal(result.status, "stopped");
    const request = { requested: "fork" };
    assert.deepEqual(result.contextInfo, request);
    assert.deepEqual((await readSubagent(chatId, child.id))?.contextInfo, request);
    const tools = await createChatToolSet({ chatId, modelRef: CHAT_MODEL_REF });
    const detail = await tools.checkSubagents.execute!({ id: child.id }, { toolCallId: "check", messages: [] });
    assert.deepEqual(detail.contextInfo, request);
  } finally { off(); }
});

test("interrupted runs retain context metadata without exposing extra or unknown fields", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Restart" } });
  const contextInfo = { requested: "fork", actual: "summary", reason: "window" };
  const saved = await db.subagentRun.create({ data: { id: "prior-context", chatId, title: "Review", task: "Check",
    toolCallId: "prior", background: true, contextInfo: { ...contextInfo, contents: "unrecognized field" } } });
  const record = await readSubagent(chatId, saved.id);
  assert.equal(record?.status, "interrupted");
  assert.deepEqual(record.contextInfo, contextInfo);
  assert.deepEqual((await listSubagents(chatId))[0].contextInfo, contextInfo);
  for (const invalid of [{ ...contextInfo, reason: "unknown reason" }, { requested: "fork", actual: "invalid" },
    { requested: "fork", reason: "invalid" }, { requested: "unknown" }]) {
    await db.subagentRun.update({ where: { id: saved.id }, data: { contextInfo: invalid } });
    assert.equal((await readSubagent(chatId, saved.id))?.contextInfo, undefined);
  }
});

test("a blocked handoff publishes the same reason as its stored record without implying the child ran", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "No parent" } });
  const events: unknown[] = [];
  t.after(onSubagentEvent(event => {
    if (event.chatId === chatId && event.contextInfo) events.push([event.status, event.contextInfo]);
  }));
  const child = await startSubagent({ chatId, title: "Review", task: "Check", context: "summary", background: true,
    modelRef: CHAT_MODEL_REF, parentToolCallId: "delegate", userText: [] });
  const result = await child.outcome;
  const blocked = { requested: "summary", reason: "unavailable" };
  assert.equal(result.status, "failed");
  assert.deepEqual(result.contextInfo, blocked);
  assert.deepEqual(events, [["running", blocked], ["failed", blocked]]);
  assert.deepEqual((await readSubagent(chatId, child.id))?.contextInfo, blocked);
});

test("a task cannot claim a manual background report through a follow-up before delivery", async () => {
  const { runInTurn } = await import("@/lib/agent/turn-context");
  const { settleHeldSubagentReports } = await import("@/lib/agents/subagents");
  const { id: chatId } = await db.chat.create({ data: { title: "Background" } });
  const params = { chatId, title: "Review", task: "Check", background: true,
    modelRef: CHAT_MODEL_REF, parentToolCallId: "delegate", userText: [] };
  const child = await startSubagent(params);
  assert.equal((await child.outcome).status, "done");
  const resume = () => runInTurn({ ended: false, notify() {}, taskRunId: "another-task" }, () =>
    startSubagent({ ...params, previousId: child.id, background: false, parentToolCallId: "follow" }));
  await assert.rejects(resume(), { code: "CONFLICT" });
  const tools = await createChatToolSet({ chatId, modelRef: CHAT_MODEL_REF });
  await assert.rejects(async () => runInTurn({ ended: false, notify() {}, taskRunId: "another-task" }, async () =>
    tools.checkSubagents.execute!({ id: child.id, search: "result" }, { toolCallId: "search", messages: [] })), { code: "NOT_FOUND" });
  await assert.rejects(async () => runInTurn({ ended: false, notify() {}, taskRunId: "another-task" }, async () =>
    tools.analyzeReport.execute!({ id: child.id, operation: "count" }, { toolCallId: "count", messages: [] })), { code: "NOT_FOUND" });
  await settleHeldSubagentReports([child.id]);
  assert.equal((await (await resume()).outcome).status, "done");
});

test("report analysis respects ownership and completed status and cannot count pending actions", async () => {
  const { deliveryEvidence } = await import("@/lib/chat/finish-reason");
  const { historicalToolText } = await import("@/lib/chat/tool-history");
  const chat = await db.chat.create({ data: { title: "Results" } });
  const other = await db.chat.create({ data: { title: "Other" } });
  const row = await db.subagentRun.create({ data: { id: "scope-archive", chatId: chat.id, title: "Log", task: "Read", status: "done",
    toolCallId: "test", report: "Row One\nRow Two", notRun: [{ tool: "writeProjectFile", input: { content: "Row Private" } }] } });
  const input = { id: row.id, operation: "count", records: "Row", verify: "3" };
  const read = async (chatId: string) => (await createChatToolSet({ chatId, modelRef: CHAT_MODEL_REF })).analyzeReport
    .execute!(input, { toolCallId: "count", messages: [] });
  await assert.rejects(read(other.id), { code: "NOT_FOUND" });
  const output = await read(chat.id);
  assert.equal(output.answer, "2");
  assert.equal(output.verification.matches, false);
  assert.doesNotMatch(JSON.stringify(output), /Private/);
  const part = { type: "dynamic-tool", toolName: "analyzeReport", toolCallId: "analysis", state: "output-available", input, output } as const;
  assert.equal(deliveryEvidence([part]).delivery, "reported");
  assert.match(output.note, /held for approval did not run/);
  const current = { toolName: "runSubagent", state: "output-available", output: { id: row.id, status: "running" } };
  assert.equal(deliveryEvidence([current, part]).delivery, "blocked");
  const receipt = JSON.parse(historicalToolText(part, 600).split("\n").at(-1)!);
  assert.deepEqual([receipt.answer, receipt.notRunCount, receipt.verification.matches], ["2", 1, false]);
  assert.equal(receipt.criteria.records, "Row");
  const clipped = JSON.parse(historicalToolText({ ...part, output: { ...output, answer: "X".repeat(256) } }, 320).split("\n").at(-1)!);
  assert.equal(clipped.answerOmitted, true);
  assert.equal(clipped.answer, undefined);
  assert.equal(clipped.notRunCount, 1);
  await db.subagentRun.update({ where: { id: row.id }, data: { error: "operation-denied" } });
  assert.deepEqual(await read(chat.id), output);
  await db.subagentRun.update({ where: { id: row.id }, data: { error: "persistence-error" } });
  await assert.rejects(read(chat.id), { code: "VALIDATION_ERROR" });
  await db.subagentRun.update({ where: { id: row.id }, data: { error: "operation-denied", notRun: [] } });
  await assert.rejects(read(chat.id), { code: "VALIDATION_ERROR" });
  await db.subagentRun.update({ where: { id: row.id }, data: { error: null } });
  for (const status of ["failed", "interrupted", "stopped"]) {
    await db.subagentRun.update({ where: { id: row.id }, data: { status } });
    await assert.rejects(read(chat.id), { code: "VALIDATION_ERROR" });
  }
});

for (const scenario of ["hold alone", "failure first", "hold first", "successful retry", "lost receipt"] as const)
test(`a held child action cannot mask other work in a stored report (${scenario})`, async t => {
  const { pendingSubagentReports } = await import("@/lib/agents/subagents");
  const { id: chatId } = await db.chat.create({ data: { title: scenario, approvalRule: "ask" } });
  const { id: runId } = await startRun({ chatId, goal: "Read and propose a note" });
  const documentId = "source-" + chatId;
  const provideSource = () => db.knowledgeDocument.create({ data: { id: documentId, filename: documentId + ".txt",
    format: "txt", byteSize: 4, characterCount: 4, pages: [{ pageNumber: null, text: "data" }], contentHash: "v1", indexVersion: 4 } });
  if (scenario === "lost receipt") {
    await provideSource();
    await db.$executeRawUnsafe("CREATE TRIGGER refuse_read_receipt BEFORE UPDATE OF output ON agent_steps WHEN OLD.toolName='readDocument' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
    t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER refuse_read_receipt"); });
  }
  const held = { toolName: "saveKnowledgeEntry", input: JSON.stringify({ key: "Observation", value: "A proposed note." }) };
  const read = { toolName: "readDocument", input: JSON.stringify({ documentId }) };
  const initial = scenario === "hold alone" ? [held] : scenario === "hold first" ? [held, read] : [read, held];
  let step = 0;
  t.mock.method(languageModel, "doGenerate", async (): Promise<LanguageModelV3GenerateResult> => {
    if (step === 1 && scenario === "successful retry") await provideSource();
    const batch = step === 0 ? initial : step === 1 && scenario === "successful retry" ? [read] : [];
    step++;
    return { content: batch.length ? batch.map((call, i) => ({ type: "tool-call", toolCallId: `tool-${step}-${i}`, ...call }))
      : [{ type: "text", text: "Summary supplied." }], finishReason: { unified: batch.length ? "tool-calls" : "stop", raw: undefined },
      warnings: [], usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } } };
  });
  const child = await startSubagent({ chatId, runId, title: "Inspect", task: "Read and propose a note", background: true,
    access: "inherit", tools: ["saveKnowledgeEntry", "readDocument"], modelRef: CHAT_MODEL_REF, parentToolCallId: "delegate", userText: [] });
  const result = await child.outcome;
  const recorded = await db.agentStep.findMany({ where: { runId, toolName: "readDocument" }, orderBy: { position: "asc" } });
  if (scenario === "lost receipt") assert.equal(recorded[0]?.errorCode, "OUTCOME_UNKNOWN");
  else assert.deepEqual(recorded.map(item => item.state), scenario === "hold alone" ? [] : scenario === "successful retry" ? ["failed", "done"] : ["failed"]);
  const complete = scenario === "hold alone" || scenario === "successful retry";
  assert.equal(result.status, "done");
  assert.equal(result.notRun.length, 1);
  assert.equal(result.error, complete ? "operation-denied" : "awaiting-verification");
  const saved = await readSubagent(chatId, child.id);
  assert.equal(saved?.error, result.error);
  assert.equal(saved?.notRun.length, 1);
  assert.equal((await pendingSubagentReports(chatId, [], null, [], { manualRunIds: ["later"] })).unverified, !complete);
  const tools = await createChatToolSet({ chatId, modelRef: CHAT_MODEL_REF });
  const scan = async () => tools.analyzeReport.execute!({ id: child.id, operation: "count" }, { toolCallId: "scan", messages: [] });
  if (complete) assert.equal((await scan()).answer, "1");
  else await assert.rejects(scan, { code: "VALIDATION_ERROR" });
});

test("the current reply owns pending actions from all its approval stages, while a later manual turn can read the report", async () => {
  const { pendingSubagentReports } = await import("@/lib/agents/subagents");
  const { id: chatId } = await db.chat.create({ data: { title: "Earlier report" } });
  const first = await startRun({ chatId, goal: "Prepare findings" });
  const row = await db.subagentRun.create({ data: { id: "held-background-report", chatId, runId: first.id,
    title: "Results", task: "Report", toolCallId: "first", background: true, status: "done", report: "Results",
    notRun: [{ tool: "save", reason: "needs approval" }], error: "operation-denied", finishedAt: new Date() } });
  const batch = (manualRunIds: string[]) => pendingSubagentReports(chatId, [], null, [], { manualRunIds });
  assert.equal((await pendingSubagentReports(chatId)).unverified, true);
  assert.equal((await batch([first.id])).unverified, true);
  assert.equal((await batch([first.id, "continued"])).unverified, true);
  assert.equal((await batch([])).unverified, true);
  const later = await batch(["later"]);
  assert.equal(later.unverified, false);
  assert.match(later.text, /Not run, needs the user's approval/);
  assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: row.id } })).delivered, false);
  for (const change of [{ error: "persistence-error" }, { error: null, report: "  " }, { status: "failed", report: "Results" }]) {
    await db.subagentRun.update({ where: { id: row.id }, data: change });
    assert.equal((await batch(["later"])).unverified, true);
  }
});

test("an independent child with the same brief cannot discharge another child's failure", async () => {
  const { deliveryEvidence } = await import("@/lib/chat/finish-reason");
  const launch = (id: string, error?: string) => ({ toolName: "runSubagent", state: "output-available",
    input: { title: "Inspect", task: "Check both sources" }, output: { id, status: "done", report: "Findings", error } });
  const failed = launch("first", "awaiting-verification"), clean = launch("second");
  for (const pair of [[failed, clean], [clean, failed]]) assert.equal(deliveryEvidence(pair).delivery, "unverified");
  assert.equal(deliveryEvidence([clean]).delivery, "reported");
  const rejected = { toolName: "runSubagent", input: clean.input, state: "output-error" };
  assert.equal(deliveryEvidence([rejected, clean]).delivery, "reported");
  assert.equal(deliveryEvidence([{ ...rejected, input: { ...clean.input, task: "Different" } }, clean]).delivery, "unverified");
});

test("background delivery and explicit reads agree on the same child's outstanding work", async () => {
  const { pendingSubagentReports } = await import("@/lib/agents/subagents");
  const { classifyAnswer } = await import("@/lib/chat/finish-reason");
  const { id: chatId } = await db.chat.create({ data: { title: "Compare report evidence" } });
  const run = await startRun({ chatId, goal: "Review" });
  const { id } = await db.subagentRun.create({ data: { id: "sa_000000000012", chatId, runId: run.id,
    title: "Review", task: "Inspect", background: true, status: "done", toolCallId: "launch", finishedAt: new Date() } });
  const tools = await createChatToolSet({ chatId, modelRef: CHAT_MODEL_REF });
  const answer = { stopped: false, waiting: false, finishReason: "stop", text: "Summary" };
  const state = "output-available";
  const launch = { toolName: "runSubagent", state, output: { id, status: "running", background: true } };
  for (const [report, error, held, current, expected] of [
    ["Note", "operation-denied", true, true, "blocked"],
    ["Note", "operation-denied", true, false, "reported"],
    ["Note", "awaiting-verification", true, false, "blocked"],
    ["Note", "awaiting-verification", false, false, "unverified"],
    [null, null, false, true, "unverified"],
    ["  ", null, false, false, "unverified"],
    ["Note", null, false, true, "reported"],
  ] as const) {
    await db.subagentRun.update({ where: { id }, data: { report, error, notRun: held ? [{ tool: "save", reason: "approval" }] : [] } });
    const batch = await pendingSubagentReports(chatId, [], null, [], { manualRunIds: current ? [run.id, "resumed"] : ["later"] });
    const operations = current ? [launch] : [];
    const notice = classifyAnswer({ ...answer, operations, received: batch.ids, unverified: batch.unverified, blocked: batch.blocked });
    assert.equal(notice.completion?.delivery, expected);
    for (const input of [{ id }, { id, search: "unrelated" }]) {
      const output = await tools.checkSubagents.execute!(input, { toolCallId: "read", messages: [] });
      const read = { toolName: "checkSubagents", state, input, output };
      assert.deepEqual(classifyAnswer({ ...answer, operations: [...operations, read] }).completion, notice.completion);
    }
  }
  assert.equal((await readSubagent(chatId, id))?.report, "Note");
  assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id } })).delivered, false);
});

test("a task follow-up owns a child's held action even when it reads the report without a launch or notice", async t => {
  const { runInTurn } = await import("@/lib/agent/turn-context");
  const { releaseTaskReports } = await import("@/lib/agents/subagents");
  const { runUnattendedTurn } = await import("@/lib/chat/unattended");
  const { compactionsSettled } = await import("@/lib/chat/compaction");
  t.after(() => compactionsSettled());
  const { id: chatId } = await db.chat.create({ data: { title: "Task follow-up" } });
  const taskRunId = "task-with-follow-up";
  t.after(() => releaseTaskReports(taskRunId, false));
  const child = await runInTurn({ ended: false, notify() {}, taskRunId }, () =>
    startSubagent({ chatId, title: "Review", task: "Check", background: true,
      modelRef: CHAT_MODEL_REF, parentToolCallId: "delegate", userText: [] }));
  assert.equal((await child.outcome).status, "done");
  // Isolate the explicit read. No pending preview or inherited completion
  // can identify the task that owns the action in this reply.
  await db.subagentRun.update({ where: { id: child.id }, data: { delivered: true, report: "Findings",
    error: "operation-denied", notRun: [{ tool: "save", reason: "approval" }] } });
  let read: { toolName: string; input: string } | undefined;
  t.mock.method(languageModel, "doStream", async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
    const request = read;
    read = undefined;
    controller.enqueue({ type: "stream-start", warnings: [] });
    if (request) controller.enqueue({ type: "tool-call", toolCallId: "read", ...request });
    else {
      controller.enqueue({ type: "text-start", id: "reply" });
      controller.enqueue({ type: "text-delta", id: "reply", delta: "1" });
      controller.enqueue({ type: "text-end", id: "reply" });
    }
    controller.enqueue({ type: "finish", finishReason: { unified: request ? "tool-calls" : "stop", raw: undefined },
      usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
    controller.close();
  } }) }));
  for (const [owner, toolName, query] of [
    [taskRunId, "checkSubagents", {}], [taskRunId, "checkSubagents", { search: "Findings" }],
    [taskRunId, "analyzeReport", { operation: "count" }], ["different-task", "checkSubagents", {}],
    [undefined, "checkSubagents", {}],
  ] as const) {
    read = { toolName, input: JSON.stringify({ id: child.id, ...query }) };
    const outcome = await runUnattendedTurn({ chatId, taskRunId: owner, source: owner ? "task" : "chat",
      text: "How many findings?", signal: new AbortController().signal });
    assert.equal(outcome.delivery, owner === taskRunId ? "blocked" : "reported", toolName);
  }
});

test("a cancelled task keeps its report isolated when retirement fails", async t => {
  t.mock.method(console, "error", () => {});
  const { runInTurn } = await import("@/lib/agent/turn-context");
  const { releaseTaskReports, hasReportToContinue, pendingSubagentReports } = await import("@/lib/agents/subagents");
  const { id: chatId } = await db.chat.create({ data: { title: "Cancelled report" } });
  const taskRunId = "retiring-task";
  const child = await runInTurn({ ended: false, notify() {}, taskRunId }, () =>
    startSubagent({ chatId, title: "Review", task: "Check", background: true,
      modelRef: CHAT_MODEL_REF, parentToolCallId: "delegate", userText: [] }));
  assert.equal((await child.outcome).status, "done");
  await db.$executeRawUnsafe("CREATE TRIGGER reject_retirement BEFORE UPDATE OF delivered ON subagent_runs BEGIN SELECT RAISE(ABORT, 'failure'); END");
  try {
    await assert.rejects(releaseTaskReports(taskRunId, true));
    assert.equal(await hasReportToContinue(chatId), false);
    assert.deepEqual((await pendingSubagentReports(chatId)).ids, []);
  } finally { await db.$executeRawUnsafe("DROP TRIGGER reject_retirement"); }
  assert.deepEqual((await pendingSubagentReports(chatId)).ids, []);
  assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: child.id } })).delivered, true);
});

test("a stop delivered during report persistence cannot claim it cancelled the child", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Settling" } });
  const update = db.subagentRun.update;
  const stops: boolean[] = [];
  // Inject the stop at the exact handoff to the real database write.
  db.subagentRun.update = args => {
    stops.push(stopSubagent(chatId, args.where.id!));
    return update(args);
  };
  t.after(() => { db.subagentRun.update = update; });
  const child = await startSubagent({ chatId, title: "Review", task: "Check", background: false,
    modelRef: CHAT_MODEL_REF, parentToolCallId: "delegate", userText: [] });
  assert.equal((await child.outcome).status, "done");
  assert.deepEqual(stops, [false]);
  assert.equal((await readSubagent(chatId, child.id))?.status, "done");
});

test("a child report excludes progress from the same step and cannot succeed on progress alone", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Report body" } });
  let calls = 0;
  t.mock.method(languageModel, "doGenerate", async (): Promise<LanguageModelV3GenerateResult> => {
    const content: LanguageModelV3GenerateResult["content"] = [
      { type: "text", text: "Checking the index.", providerMetadata: { riaDisplay: { phase: "commentary" } } },
    ];
    calls++;
    if (calls === 1) content.push({ type: "text", text: "  Index ready. ", providerMetadata: { riaDisplay: { phase: "final_answer" } } });
    return { content, finishReason: { unified: "stop", raw: "stop" }, warnings: [],
      usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } } };
  });
  for (const report of ["Index ready.", ""]) {
    const child = await startSubagent({ chatId, title: "Review", task: "Check", background: false,
      modelRef: CHAT_MODEL_REF, parentToolCallId: crypto.randomUUID(), userText: [] });
    const outcome = await child.outcome;
    assert.deepEqual([outcome.status, outcome.report, outcome.error], report ? ["done", report, undefined] : ["failed", "", "empty-report"]);
    assert.equal((await readSubagent(chatId, child.id))?.report, report || null);
  }
  assert.equal(calls, 2);
});

for (const [reason, text, error] of [
  ["length", "The first part", "output-limit"],
  ["content-filter", "Visible excerpt", "content-filter"],
  ["stop", " \n ", "empty-report"],
  ["stop", "All checks passed", undefined],
  ["stop", "Storage refused this report", "persistence-error"],
] as const) {
  test(`sub-agent report, event, execution step and stored outcome agree on ${error ?? "a complete report"}`, async t => {
    if (error === "persistence-error") {
      t.mock.method(console, "error", () => {});
      await db.$executeRawUnsafe("CREATE TRIGGER reject_report BEFORE UPDATE OF report ON subagent_runs BEGIN SELECT RAISE(ABORT, 'Synthetic report refusal'); END");
      t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER reject_report"); });
    }
    let calls = 0;
    t.mock.method(languageModel, "doGenerate", async (): Promise<LanguageModelV3GenerateResult> => {
      calls++;
      return {
        content: [{ type: "text", text }], finishReason: { unified: reason, raw: undefined }, warnings: [],
        usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
      };
    });
    const { id: chatId } = await db.chat.create({ data: { title: "Report" } });
    const { id: runId } = await startRun({ chatId, goal: "Check" });
    const events: string[] = [];
    const finished: SubagentOutcome[] = [];
    t.after(onSubagentEvent(event => { if (event.chatId === chatId) events.push(event.status); }));
    t.after(onSubagentFinished((id, result) => { if (id === chatId) finished.push(result); }));
    const tools = await createChatToolSet({ runId, chatId, modelRef: CHAT_MODEL_REF });
    const brief = { title: "Review", task: "Check", background: false };
    const outcome = await tools.runSubagent.execute!(brief, { toolCallId: "delegate", messages: [] }) as SubagentOutcome & { id: string };
    const status = error ? "failed" : "done";
    assert.deepEqual(events, ["running", status]);
    assert.deepEqual([outcome.status, outcome.error, outcome.report], [status, error, text.trim()]);
    assert.deepEqual(finished.map(result => [result.status, result.error, result.report]), [[status, error, outcome.report]]);
    const view = await readSubagent(chatId, outcome.id);
    assert.ok(view?.finishedAt);
    assert.deepEqual([view.status, view.error, view.report], [status, error ?? null, error === "persistence-error" ? null : text.trim() || null]);
    const steps = await db.agentStep.findMany({ where: { runId } });
    assert.deepEqual(steps.map(step => [step.toolName, step.state]), [["runSubagent", status]]);
    if (error) {
      assert.ok(formatReports([view]).includes(error));
      await assert.rejects(startSubagent({ ...brief, previousId: view.id, chatId, runId, modelRef: CHAT_MODEL_REF, parentToolCallId: "follow", userText: [] }),
        { code: "CONFLICT" });
    }
    assert.equal(calls, 1);
  });
}

test("background receipts share one allowance and preserve blocked actions for exact, scoped readback", async () => {
  const { contextBudget, estimateTextTokens } = await import("@/lib/models/context-budget");
  const { createStepContext } = await import("@/lib/chat/step-context");
  const { pendingSubagentReports } = await import("@/lib/agents/subagents");
  const { reportNotice } = await import("@/lib/agents/report-context");
  const { deliveryEvidence, toolStepState } = await import("@/lib/chat/finish-reason");
  const { id: chatId } = await db.chat.create({ data: { title: "Review" } });
  const { id: other } = await db.chat.create({ data: { title: "Separate" } });
  const notRun = [{ tool: "Edit", input: { content: "私有🙂".repeat(3400) }, reason: "Approval required" }];
  const report = "First\n" + "Review evidence. ".repeat(1000) + "\nLast";
  const rows = Array.from({ length: 4 }, (_, i) => ({
    chatId, id: "sa_" + String(i).padStart(12, "0"), toolCallId: "call-" + i, task: "Check", title: "Review " + i,
    background: true, status: i === 2 ? "failed" : "done", error: i === 2 ? "interrupted" : null, report,
    notRun: i ? [] : notRun, finishedAt: new Date(1 + i),
  }));
  await db.subagentRun.createMany({ data: rows.slice(0, 2) });
  const first = await pendingSubagentReports(chatId);
  assert.ok(first.unverified);
  await db.subagentRun.createMany({ data: rows.slice(2) });
  const later = await pendingSubagentReports(chatId, first.ids);
  const all = await pendingSubagentReports(chatId);
  assert.deepEqual([...first.ids, ...later.ids], all.ids);
  for (const contextLength of [10_000, 32_000, 128_000, undefined]) {
    const budget = contextBudget({ contextLength });
    const active = reportNotice([...first.previews, ...later.previews], 0, budget.inputTokens);
    assert.equal(active, reportNotice(all.previews, 0, budget.inputTokens));
    assert.ok(estimateTextTokens(active) <= Math.min(4096, budget.inputTokens / 8));
    for (const text of [active, all.text]) {
      assert.match(text, /1 not run/);
      assert.match(text, /failed/);
      assert.match(text, /checkSubagents/);
      assert.doesNotMatch(text, /私有/);
      for (const { id } of rows) assert.equal(text.split(id).length, 2);
      const context = createStepContext({ budget, system: "You are RiA.", summarize: async () => assert.fail("no fold needed") });
      context.setStepNotes([{ role: "user", content: text }]);
      await context.prepare([{ role: "user", content: "Summarize their results." }]);
    }
  }
  const tools = await createChatToolSet({ chatId, modelRef: CHAT_MODEL_REF });
  const id = rows[0].id;
  const launch = { toolName: "runSubagent", state: "output-available", output: { id, status: "running", background: true } };
  const read = (offset?: number) => tools.checkSubagents.execute!({ id, offset }, { toolCallId: "read-" + offset, messages: [] }) as Promise<{
    offset: number; nextOffset?: number; fragment: string; notRunCount: number }>;
  let offset: number | undefined, json = "";
  do {
    const page = await read(offset);
    assert.equal(page.offset, json.length);
    assert.ok(page.fragment.length && !/[\uD800-\uDFFF]/u.test(page.fragment));
    assert.ok(estimateTextTokens(JSON.stringify(page.fragment)) <= 1600);
    assert.equal(page.notRunCount, 1);
    assert.equal(toolStepState("checkSubagents", page), "done");
    const readPage = { toolName: "checkSubagents", input: { id, offset }, state: "output-available", output: page };
    assert.equal(deliveryEvidence([launch, readPage]).delivery, "blocked");
    assert.equal(deliveryEvidence([readPage]).delivery, "reported");
    json += page.fragment;
    offset = page.nextOffset;
  } while (offset !== undefined);
  assert.deepEqual(JSON.parse(json), { report, notRun });
  assert.deepEqual((await pendingSubagentReports(chatId)).ids, all.ids);
  await assert.rejects(read(json.length), { code: "VALIDATION_ERROR" });
  await assert.rejects(read(json.indexOf("🙂") + 1), { code: "VALIDATION_ERROR" });
  const elsewhere = await createChatToolSet({ chatId: other, modelRef: CHAT_MODEL_REF });
  await assert.rejects(async () => elsewhere.checkSubagents.execute!({ id, offset: 0 }, { toolCallId: "read", messages: [] }), { code: "NOT_FOUND" });
  await assert.rejects(async () => elsewhere.checkSubagents.execute!({ id, search: "Review" }, { toolCallId: "search", messages: [] }), { code: "NOT_FOUND" });
  const miss = await tools.checkSubagents.execute!({ id, search: "私有" }, { toolCallId: "search", messages: [] });
  assert.deepEqual(miss.matches, []);
  const find = async (searchOffset?: number) => tools.checkSubagents.execute!({ id, search: "review", searchOffset },
    { toolCallId: "find-" + searchOffset, messages: [] });
  const firstHits = await find();
  assert.ok(firstHits.nextSearchOffset > 0);
  const secondHits = await find(firstHits.nextSearchOffset);
  assert.equal(secondHits.matches[0].matchStart, firstHits.nextSearchOffset);
  assert.equal(secondHits.searchOffset, firstHits.nextSearchOffset);
  assert.equal(secondHits.firstMatchStart, secondHits.searchOffset);
  assert.equal(secondHits.notRunCount, 1);
  assert.doesNotMatch(JSON.stringify(secondHits), /私有/);
  await assert.rejects(find(report.length), { code: "VALIDATION_ERROR" });
  assert.equal(miss.notRunCount, 1);
  assert.equal(miss.literalHits, 0);
  assert.equal(miss.firstMatchStart, undefined);
  assert.equal(miss.lastMatchStart, undefined);
  assert.doesNotMatch(JSON.stringify(miss), /私有/);
  const lookup = { toolName: "checkSubagents", input: { id, search: "私有" }, state: "output-available", output: miss };
  assert.equal(deliveryEvidence([launch, lookup]).delivery, "blocked");
  assert.equal(deliveryEvidence([lookup]).delivery, "reported");
  assert.deepEqual((await pendingSubagentReports(chatId)).ids, all.ids);
});

test("report continuations require an issued cursor for the same report and query", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Round trip" } });
  const report = "Sensor reading measured.\n".repeat(600);
  const ids = ["source-east", "source-west"];
  await db.subagentRun.createMany({ data: ids.map(id => ({
    id, chatId, toolCallId: id, task: "Inspect", title: id, background: true, status: "done", report, finishedAt: new Date(),
  })) });
  const tools = await createChatToolSet({ chatId, modelRef: CHAT_MODEL_REF });
  const read = async (id: string, search: string, searchOffset?: number, set = tools) =>
    set.checkSubagents.execute!({ id, search, searchOffset }, { toolCallId: "inspect", messages: [] });
  const [a, b] = ids;
  const first = await read(a, "Sensor");
  const offset = first.nextSearchOffset;
  assert.ok(offset > 0);
  const unknown = { code: "VALIDATION_ERROR", message: /nextSearchOffset.*same id and search.*omit searchOffset/ };
  await assert.rejects(read(a, "Sensor", report.indexOf("Sensor", 1)), unknown);
  await assert.rejects(read(b, "Sensor", offset), unknown);
  await assert.rejects(read(a, "Sen", offset), unknown);
  await assert.rejects(read(a, "reading", offset), unknown);
  await assert.rejects(read(a, "Sensor", offset, await createChatToolSet({ chatId, modelRef: CHAT_MODEL_REF })), unknown);
  assert.equal((await read(a, "reading", 0)).searchOffset, 0);
  assert.equal((await read(a, "Sensor", offset)).matches[0].matchStart, offset);
  assert.equal((await read(a, "Sensor", offset)).matches[0].matchStart, offset);
  const fitted = await createChatToolSet({ chatId, modelRef: CHAT_MODEL_REF, acceptsReportCursor: () => false });
  assert.equal((await read(a, "Sensor", 0, fitted)).nextSearchOffset, offset);
  await assert.rejects(read(a, "Sensor", offset, fitted), unknown, "the raw page cannot override what was actually shown");
  const resumable = await createChatToolSet({ chatId, modelRef: CHAT_MODEL_REF,
    acceptsReportCursor: (id, term, n) => id === a && term === "Sensor" && n === offset,
    nextReportCursor: (id, term) => id === a && term === "Sensor" ? offset : undefined });
  await assert.rejects(read(a, "Sensor", offset + 1, resumable), {
    code: "VALIDATION_ERROR", details: { reason: "unknown-report-cursor", nextSearchOffset: offset },
    message: new RegExp("searchOffset " + offset + "\\b"),
  });
  for (const [source, term] of [[b, "Sensor"], [a, "reading"]]) {
    await assert.rejects(read(source, term, offset + 1, resumable), {
      code: "VALIDATION_ERROR", details: { reason: "unknown-report-cursor" },
    });
  }
  assert.equal((await read(a, "Sensor", offset, resumable)).matches[0].matchStart, offset);
  await db.subagentRun.delete({ where: { id: a } });
  await assert.rejects(read(a, "Sensor", offset), { code: "NOT_FOUND" });
});

test("report searches return bounded literal excerpts with original positions, separate from the complete JSON cursor", async () => {
  const { searchReport, prepareReportNotice, reportPreview } = await import("@/lib/agents/report-context");
  const { estimateTextTokens } = await import("@/lib/models/context-budget");
  const report = ("🙂".repeat(111) + "İ [a.*] 编号\n" + "文".repeat(155)).repeat(50);
  const view = { id: "sa_reports", title: "Records", report, notRun: [], status: "done" as const, error: null };
  const hits = searchReport(view, "[A.*] 编号");
  assert.ok(hits && hits.matches.length > 0);
  assert.equal(hits.more, true);
  assert.ok(estimateTextTokens(JSON.stringify(hits.matches)) <= 1200);
  for (const match of hits.matches) {
    assert.equal(report.slice(match.start, match.start + match.text.length), match.text);
    assert.ok(match.text.includes("[a.*] 编号"));
    assert.doesNotMatch(match.text, /[\uD800-\uDFFF]/u);
  }
  assert.deepEqual(searchReport(view, "[axxx]")?.matches, []);
  assert.equal(searchReport(view, "[A.*] 编号", 1), null);
  const preview = reportPreview(view);
  const long = prepareReportNotice([preview], 0, 24000, 400);
  assert.equal(long.offerLookup, true);
  for (const limit of [0, 24000]) {
    const stopped = prepareReportNotice([{ ...preview, held: 2, label: "sa_reports: done, 2 not run (approval required)" }],
      0, limit, 400, undefined, { started: new Set([view.id]), calculated: new Map(), answerOnly: true });
    assert.equal(stopped.offerLookup, false);
    assert.match(stopped.text, /2 not run \(approval required\)/);
    assert.doesNotMatch(stopped.text, /checkSubagents|analyzeReport/);
  }
  assert.ok(estimateTextTokens(long.text) + 400 <= 3000);
  assert.equal(prepareReportNotice([preview], 0, 7000, 400).offerLookup, false);
  assert.equal(prepareReportNotice([reportPreview({ ...view, report: "Done." })], 0, 24000, 400).offerLookup, false);
});


test("overlapping report hits retain the evidence following each literal", async () => {
  const { searchReport } = await import("@/lib/agents/report-context");
  const view = { id: "r", title: "Notes", report: "key" + " ".repeat(117) + "key:VALUE", notRun: [], status: "done" as const, error: null };
  const found = searchReport(view, "key");
  assert.ok(found);
  assert.deepEqual(found.matches, [{ start: 0, matchStart: 0, text: view.report }]);
  assert.equal(found.literalHits, 2);
  assert.deepEqual(found.hitsPerPassage, [2]);
  assert.equal(found.firstMatchStart, 0);
  assert.equal(found.lastMatchStart, 120);
  const overlap = { ...view, report: "ababa" + "-".repeat(119) + "!" };
  const merged = searchReport(overlap, "aba");
  assert.ok(merged && merged.matches[0].text.endsWith("!"));
  assert.equal(merged.literalHits, 2);
  assert.equal(merged.lastMatchStart, 2);
  const suffix = searchReport(overlap, "aba", 1);
  assert.ok(suffix && !suffix.more);
  assert.equal(suffix.searchOffset, 1);
  assert.equal(suffix.literalHits, 1);
  assert.equal(suffix.hitsPerPassage, undefined);
  assert.equal(suffix.firstMatchStart, 2);
  assert.equal(suffix.lastMatchStart, 2);
  assert.equal(searchReport(overlap, "aba", 3)?.literalHits, 0);
});

test("dense literal counts and cursors cover each source position once across overlapping excerpts and pages", async () => {
  const { searchReport } = await import("@/lib/agents/report-context");
  const { estimateTextTokens } = await import("@/lib/models/context-budget");
  const report = ("🙂" + "Aa".repeat(1000) + "\n").repeat(3);
  const view = { id: "r", title: "Notes", report, notRun: [], status: "done" as const, error: null };
  const positions = Array.from(report.matchAll(/(?=aa)/gi), m => m.index);
  let cursor = 0, covered = 0;
  do {
    const page = searchReport(view, "aa", cursor);
    assert.ok(page && page.literalHits > 0);
    assert.equal(page.searchOffset, cursor);
    assert.ok(estimateTextTokens(JSON.stringify(page.matches)) <= 1200);
    const visible = positions.slice(covered).filter(pos => page.matches.some(hit =>
      hit.start <= pos && pos + 2 <= hit.start + hit.text.length));
    assert.equal(page.literalHits, visible.length);
    const counts = page.matches.map(() => 0);
    for (const pos of visible) counts[page.matches.findIndex(m => m.start <= pos && pos + 2 <= m.start + m.text.length)]++;
    assert.deepEqual(page.hitsPerPassage, counts);
    assert.equal(page.firstMatchStart, visible[0]);
    assert.equal(page.lastMatchStart, visible.at(-1));
    assert.deepEqual(visible, positions.slice(covered, covered + visible.length));
    covered += visible.length;
    assert.equal(page.nextSearchOffset, positions[covered]);
    if (!page.more) break;
    assert.ok(page.nextSearchOffset && page.nextSearchOffset > cursor);
    cursor = page.nextSearchOffset;
  } while (true);
  assert.ok(cursor > 0);
  assert.equal(covered, positions.length);
});

test("dense prose still has a readable passage and a forward cursor in a small history excerpt", async () => {
  const { searchReport } = await import("@/lib/agents/report-context");
  const { historicalToolText, shownExcerptCharacters } = await import("@/lib/chat/tool-history");
  const report = ("key" + "a".repeat(97)).repeat(30);
  const view = { id: "r", title: "Notes", report, notRun: [], status: "done" as const, error: null };
  const page = searchReport(view, "key");
  assert.ok(page);
  const stored = historicalToolText({ type: "dynamic-tool", toolName: "checkSubagents", state: "output-available",
    input: { id: view.id, search: "key" }, output: { id: view.id, ...page }, toolCallId: "read" }, shownExcerptCharacters(8000));
  const shown = JSON.parse(stored.split("\n").at(-1)!);
  assert.ok(shown.matches.length && shown.nextSearchOffset > 0);
  assert.equal(shown.nextSearchOffset, page.matches[shown.matches.length].matchStart);
  assert.equal(shown.literalHits, undefined);
  assert.ok(shown.matches.every((m: { start: number; text: string }) => m.start + m.text.length < shown.nextSearchOffset + "key".length));
  const next = searchReport(view, "key", shown.nextSearchOffset);
  assert.equal(next?.matches[0].matchStart, shown.nextSearchOffset);
});

test("report searches exhaust distant hits in order without skipping records or splitting Unicode", async () => {
  const { searchReport } = await import("@/lib/agents/report-context");
  const { estimateTextTokens } = await import("@/lib/models/context-budget");
  const lines = Array.from({ length: 95 }, (_, i) => `🙂 ${i} | [${i % 2 ? "t" : "T"}] | 文件 ${i}.txt`);
  const report = lines.join("\r\n" + "在庫🙂".repeat(90) + "\n");
  const view = { id: "r", title: "Notes", report, notRun: [], status: "done" as const, error: null };
  let offset = 0;
  const seen = [];
  do {
    const page = searchReport(view, "[t]", offset);
    assert.ok(page && page.matches.length);
    assert.equal(page.searchOffset, offset);
    assert.equal(page.literalHits, page.matches.length);
    assert.equal(page.firstMatchStart, page.matches[0].matchStart);
    assert.equal(page.lastMatchStart, page.matches.at(-1)?.matchStart);
    if (offset) assert.equal(page.matches[0].matchStart, offset);
    else assert.ok(page.matches.length > 3, "short matching lines share the same token allowance");
    assert.ok(estimateTextTokens(JSON.stringify(page.matches)) <= 1200);
    for (const hit of page.matches) {
      assert.equal(hit.text, report.slice(hit.start, hit.start + hit.text.length));
      assert.equal(report.slice(hit.matchStart, hit.matchStart + 3).toLowerCase(), "[t]");
      assert.doesNotMatch(hit.text, /[\uD800-\uDFFF]/u);
      assert.ok(hit.text.includes(lines[seen.length]));
      seen.push(hit.matchStart);
    }
    assert.equal(page.more, page.nextSearchOffset !== undefined);
    if (!page.more) break;
    assert.ok(page.nextSearchOffset && page.nextSearchOffset > offset);
    offset = page.nextSearchOffset;
  } while (true);
  assert.deepEqual(seen, Array.from(report.matchAll(/\[t\]/gi), hit => hit.index));
});

test("an oversized list leaves every unannounced background receipt pending for a later turn", async () => {
  const { estimateTextTokens } = await import("@/lib/models/context-budget");
  const { pendingSubagentReports, settleHeldSubagentReports } = await import("@/lib/agents/subagents");
  const { id: chatId } = await db.chat.create({ data: { title: "Many reports" } });
  const ids = Array.from({ length: 80 }, (_, i) => "sa_" + String(i + 100).padStart(12, "0"));
  await db.subagentRun.createMany({ data: ids.map(id => ({
    scheduled: id === ids.at(-1),
    id, chatId, toolCallId: id, background: true, task: "Review", title: "Review", status: "done", report: "Checked",
    notRun: [{ tool: "Write", reason: "Permission required" }], finishedAt: new Date(123),
  })) });
  const received: string[] = [];
  while (received.length < ids.length) {
    const batch = await pendingSubagentReports(chatId);
    assert.equal(batch.scheduled, true, "a scheduled report outside the visible batch still constrains the turn");
    assert.ok(batch.ids.length && batch.ids.length < ids.length);
    assert.ok(estimateTextTokens(batch.text) <= 1024);
    assert.deepEqual(batch.text.match(/sa_\d+/g), batch.ids);
    assert.ok(batch.unverified);
    const next = await pendingSubagentReports(chatId, batch.ids, null, batch.previews);
    assert.equal(next.ids.length, 0);
    await settleHeldSubagentReports(batch.ids);
    received.push(...batch.ids);
  }
  assert.deepEqual(received, ids);
  assert.deepEqual((await pendingSubagentReports(chatId)).ids, []);
});
