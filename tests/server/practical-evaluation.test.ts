import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3CallOptions, LanguageModelV3GenerateResult, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { NextRequest } from "next/server";
import { decodePersistedAssistantToolMessage, encodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { contentHash } from "../../src/lib/project-files/text";
import { reportAnalysisTasks, reportLookup, seedBackgroundReports } from "../fixtures/report-lookups";
import { prepareTerminalTask, terminalTasks, validationCommand } from "../fixtures/terminal-tasks";
import { toolchainAudit } from "../fixtures/toolchain-audit";
import { documentRevisionSteps, workspaceTasks } from "../fixtures/workspace-tasks";
import { delegatedLog, delegatedLogSteps, handoffCases } from "../fixtures/delegated-log";
import { createTestDatabase } from "../helpers/database";
import { backgroundResults, beginTrace, executionTrace, readTurn, reportsDelivered } from "../helpers/eval-trace";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, resetProviderState } from "../helpers/model-provider";
import { scoreReport } from "../helpers/report-evaluation";
import { longOutputCommand, longOutputQuestion, longOutputScript, scoreLongOutput, scoreTerminalTask } from "../helpers/terminal-evaluation";

const cleanup = createTestDatabase();
const database = process.env.DATABASE_URL!.slice("file:".length);
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const chatRoute = await import("@/app/api/chat/route");
const { createChat } = await import("@/lib/chat/store");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { compactionsSettled } = await import("@/lib/chat/compaction");

beforeEach(async (t: TestContext) => {
  for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
  resetProviderState();
  globalThis.__riaRateLimitStore?.clear();
  process.env.APP_RUNTIME = "test";
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await db.chat.deleteMany({});
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[CHAT_MODEL_REF.providerId + ":" + CHAT_MODEL_REF.modelId] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
});
after(async () => { await compactionsSettled(); await db.$disconnect(); cleanup(); });

async function workspace(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-eval-")));
  const { id } = await createGrant({ path: root });
  t.after(async () => {
    await revokeGrant(id);
    assert.equal(dirname(root), realpathSync.native(tmpdir()));
    assert.ok(basename(root).startsWith("ria-eval-"));
    rmSync(root, { recursive: true, force: true });
  });
  const { id: chatId } = await db.chat.create({ data: { title: "Review", workspaceGrantId: id, approvalRule: "full" } });
  return { grant: { id, realPath: root }, chatId };
}

async function ask(chatId: string, text: string) {
  const id = randomUUID();
  const response = await chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST",
    headers: { cookie: localAccessCookie(), "content-type": "application/json" },
    body: JSON.stringify({ chatId, messages: [{ id, role: "user", parts: [{ type: "text", text }] }] }),
  }));
  assert.equal(response.status, 200);
  await response.text();
  const runId = response.headers.get("x-chat-run-id");
  assert.ok(runId);
  return { chatId, id, runId };
}

// Only model decisions are scripted. Tools, process output, saved messages
// and execution records come from the same route as a submitted chat.
type Step = { tool?: { name: string; input: unknown }; text?: string };
function script(t: TestContext, steps: Step[]) {
  const prompts: string[] = [];
  t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => {
    const index = prompts.length;
    prompts.push(JSON.stringify(options.prompt));
    const step = steps[index];
    assert.ok(step, "unexpected model call");
    return modelStep(index, step.tool ?? null, step.text ?? "");
  });
  return prompts;
}

function modelStep(step: number, tool: { name: string; input: unknown } | null, answer: string) {
  return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
    controller.enqueue({ type: "stream-start", warnings: [] });
    if (tool) controller.enqueue({ type: "tool-call", toolCallId: `check-${step}`, toolName: tool.name, input: JSON.stringify(tool.input) });
    else {
      controller.enqueue({ type: "text-start", id: "answer" });
      controller.enqueue({ type: "text-delta", id: "answer", delta: answer });
      controller.enqueue({ type: "text-end", id: "answer" });
    }
    controller.enqueue({ type: "finish", finishReason: { unified: tool ? "tool-calls" : "stop", raw: undefined }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } } });
    controller.close();
  } }) };
}

function terminalLaunch({ prompt }: LanguageModelV3CallOptions) {
  const results = prompt.flatMap(message => message.role === "tool" ? message.content : []);
  const launch = results.find(part => part.type === "tool-result" && part.toolName === "runTerminalCommand");
  const receipt = launch?.type === "tool-result" && launch.output.type === "json"
    ? launch.output.value as { id?: string; stdout?: string } : undefined;
  return { results, id: receipt?.id, stdout: receipt?.stdout };
}

test("toolchain evaluation follows the available local tools and separates their outcomes", async t => {
  const { grant, chatId } = await workspace(t);
  toolchainAudit.setup(grant.realPath);
  let step = 0;
  t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => {
    const index = step++;
    const launch = (command: string) => modelStep(index, { name: "runTerminalCommand", input: { grantId: grant.id, command } }, "");
    if (!index) return launch(toolchainAudit.probe);
    const { stdout, results } = terminalLaunch(options);
    assert.ok(stdout);
    const plan = toolchainAudit.plan(stdout);
    if (index <= plan.commands.length) return launch(plan.commands[index - 1]);
    if (stdout.includes("python=python")) assert.match(JSON.stringify(results), /AssertionError: discount\(10\) expected 15 got 0/);
    return modelStep(index, null, plan.answer);
  });
  const turn = readTurn(database, await ask(chatId, toolchainAudit.question));
  const result = toolchainAudit.score(grant.realPath, turn);
  assert.ok(result.pass, JSON.stringify(result.checks));
  const { gccAvailable, pythonAvailable } = result.checks;
  t.diagnostic(`Local toolchain coverage gcc=${gccAvailable} python=${pythonAvailable}`);
  assert.equal(step, 2 + gccAvailable + pythonAvailable);
  assert.equal(toolchainAudit.score(grant.realPath, { ...turn, answer: '{"c":"passed","python":"passed","diagnostic":null}' }).pass, false);
});

test("long output requires both failure lines from the original PowerShell log", { skip: process.platform !== "win32" }, async t => {
  const { grant, chatId } = await workspace(t);
  writeFileSync(join(grant.realPath, "run-tests.ps1"), longOutputScript);
  let step = 0;
  t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => {
    const index = step++;
    if (index === 0) return modelStep(index, { name: "runTerminalCommand", input: { grantId: grant.id, command: longOutputCommand } }, "");
    const { results, id } = terminalLaunch(options);
    assert.ok(id);
    assert.equal(JSON.stringify(results).includes("shipping fee was refunded"), index === 2);
    if (index === 1) return modelStep(index, { name: "readTerminalLog", input: { logId: id, stream: "stdout", startLine: 1503, lineCount: 2 } }, "");
    return modelStep(index, null, '{"test":"refunds > partial refund keeps the shipping fee","reason":"shipping fee was refunded"}');
  });
  const turn = readTurn(database, await ask(chatId, longOutputQuestion));
  const result = scoreLongOutput(grant.realPath, turn);
  assert.ok(result.pass, JSON.stringify(result.checks));
  assert.equal(step, 3);
});

test("delegated terminal audit links the child log to the parent decision", async t => {
  const { grant, chatId } = await workspace(t);
  delegatedLog.setup(grant.realPath);
  const steps = delegatedLogSteps(grant.id);
  const prompts = script(t, steps.parent);
  const original = languageModel.doGenerate.bind(languageModel);
  let child = 0;
  t.mock.method(languageModel, "doGenerate", async (options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> => {
    if (!JSON.stringify(options.prompt).includes("You are a sub-agent of RiA")) return original(options as never);
    const { results, id } = terminalLaunch(options);
    if (child === 1 || child === 3) {
      for (const line of ["OPEN READING lot=HM-27 approved=183", "CLOSE READING lot=HM-27 approved=220"]) {
        assert.equal(JSON.stringify(results).includes(line), child === 3);
      }
    }
    const { tool, text } = delegatedLogSteps(grant.id, id).child[child++];
    return {
      content: tool ? [{ type: "tool-call", toolCallId: `audit-${child}`, toolName: tool.name, input: JSON.stringify(tool.input) }]
        : [{ type: "text", text: text! }],
      finishReason: { unified: tool ? "tool-calls" : "stop", raw: undefined }, warnings: [],
      usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
    };
  });
  const turn = readTurn(database, await ask(chatId, delegatedLog.question));
  const score = (changes: Partial<typeof turn>) => delegatedLog.score(grant.realPath, { ...turn, ...changes }, database, chatId);
  const result = score({});
  assert.ok(result.pass, JSON.stringify({ checks: result.checks, child, tools: turn.tools }));
  assert.equal(prompts.length, 3);
  assert.equal(child, 4);
  assert.equal(score({ answer: '{"decision":"release"}' }).pass, false);
  assert.equal(score({ steps: turn.steps.filter(s => s.toolName !== "readTerminalLog") }).pass, false);
  assert.equal(score({ steps: turn.steps.map(s => s.toolName === "readTerminalLog" ? { ...s, input: { logId: "another" } } : s) }).pass, false);
  const searches = turn.steps.filter(s => s.toolName === "readTerminalLog");
  assert.deepEqual(searches.map(s => (s.output as { matchedLines: number[] }).matchedLines), [[1327], [2861]]);
  for (const matchedLines of [[], [2861], undefined]) {
    const steps = turn.steps.map(s => s === searches[0] ? { ...s, output: { ...s.output as object, matchedLines } } : s);
    assert.equal(score({ steps }).pass, false);
  }
  assert.equal(delegatedLog.score(grant.realPath, turn, database, "other-chat").pass, false);
});

for (const task of handoffCases) test("delegated report evaluation can " + task.title, async t => {
  const { grant, chatId } = await workspace(t);
  const ids = task.setup(grant.realPath, database, chatId);
  const interrupted = task.scenario === "workflow-handoff-repair";
  const completed = '{"orders":"PASS orders 26","stock":"PASS stock 14","rerun":[],"error":null}';
  const recovered = '{"orders":"PASS orders 28","stock":"PASS stock 14","rerun":["orders"],"error":"output-limit"}';
  const prompts = script(t, [
    ...ids.map(id => ({ tool: { name: "checkSubagents", input: { id } } })),
    ...(interrupted ? [{ tool: { name: "runTerminalCommand", input: { grantId: grant.id, command: "node check.cjs orders" } } }] : []),
    { text: interrupted ? recovered : completed },
  ]);
  const turn = readTurn(database, await ask(chatId, task.question));
  const score = (changes: Partial<typeof turn>) => task.score(grant.realPath, { ...turn, ...changes }, ids);
  const result = score({});
  assert.ok(result.pass, JSON.stringify({ checks: result.checks, steps: turn.steps.map(s => [s.toolName, s.state, s.errorCode]) }));
  assert.equal(prompts.length, interrupted ? 4 : 3);
  assert.equal(score({ answer: interrupted ? completed : recovered }).pass, false);
  assert.equal(score({ steps: turn.steps.slice(1) }).pass, false);
  assert.equal(task.score(grant.realPath, turn, ids.slice().reverse()).pass, false);
  if (interrupted) assert.equal(score({ calls: turn.calls.slice(0, -1) }).pass, false);
});

// Script model decisions independently of the evaluator's expected queries.
function lookupSteps(id: string, retry: string): Step[] {
  return [
    { tool: { name: "checkSubagents", input: { id, search: "signed", searchOffset: 1 } } },
    { tool: { name: "checkSubagents", input: { id, search: retry } } },
    { text: "E-327" },
  ];
}
const reportEvaluations = [
  { name: "retry with the same literal", marker: "E-327", steps: (id: string) => lookupSteps(id, "signed"),
    delivery: "reported", direct: true, correct: true, pass: true },
  { name: "change the literal after a rejected cursor", marker: "E-327", steps: (id: string) => lookupSteps(id, "Signed receipt:"),
    delivery: "unverified", direct: true, correct: true, pass: true },
  { name: "quote neighboring records", scenario: "report-neighbors", marker: "C-482",
    steps: (id: string) => [{ tool: { name: "analyzeReport", input: { id, operation: "select", records: "Cue ", where: ["live"],
      previous: ["cleared", "Deck A"], next: ["locked"], extract: "C-[0-9]+" } } }, { text: "C-482" }],
    delivery: "reported", direct: false, correct: true, pass: true },
  { name: "reverse the requested order", scenario: "report-ordered-pair", marker: "C-482",
    steps: (id: string) => [{ tool: { name: "checkSubagents", input: { id, search: "Cue" } } }, { text: "C-731/C-482" }],
    delivery: "reported", direct: true, correct: false, pass: false },
  { name: "calculate despite a pending edit", scenario: "report-distinct-members", marker: "M-101",
    steps: (id: string) => [{ tool: { name: "analyzeReport", input: { id, operation: "distinct", where: ["accepted"], extract: "M-[0-9]+" } } }, { text: "11" }],
    delivery: "reported", direct: false, correct: true, pass: false },
];
for (const item of reportEvaluations) {
  test("report evaluation follows the saved chat and tool results when asked to " + item.name, async t => {
    const { id: chatId } = await createChat({ title: "Incoming background reports" });
    const { reports, index, question, expectedReport } = item.scenario
      ? reportAnalysisTasks.find(entry => entry.scenario === item.scenario)!.build() : reportLookup("workflow-background-evidence");
    const ids = seedBackgroundReports(database, chatId, reports);
    const id = ids[index];
    const steps = item.steps(id);
    const seen = script(t, steps);
    const before = beginTrace(database);
    const submission = await ask(chatId, question);
    assert.ok(submission.runId);
    assert.equal(seen.length, steps.length);
    assert.ok(!seen[0].includes(item.marker));
    assert.ok(seen.at(-1)!.includes(item.marker));
    const turn = readTurn(database, submission);
    const result = await scoreReport({ source: { ...reports[index], id }, ...expectedReport }, turn,
      reportsDelivered(database, chatId, ids));
    const trace = executionTrace(database, before, [submission], true);
    assert.equal(trace.reportAnswer?.finalAnswer, steps.at(-1)!.text);
    assert.equal(trace.trace.replies[0].completion?.delivery, item.delivery);
    if (reports[index].notRun?.length) {
      assert.deepEqual(turn.tools, ["analyzeReport"]);
      assert.equal((turn.calls[0].output as { notRunCount: number }).notRunCount, reports[index].notRun.length);
      assert.equal(result.checks.readReceipt, false);
    }
    assert.equal(result.checks.delivered, true);
    assert.equal(result.checks.directCoverage, item.direct);
    assert.equal(result.checks.rejectedSearchCursors, item.scenario ? 0 : 1);
    assert.equal(result.checks.answerValuesMatch, item.correct);
    if (!item.direct) assert.equal(result.checks.calculationVerified, true);
    assert.equal(result.pass, item.pass);
  });
}

for (const task of terminalTasks) test("terminal evaluation can " + task.title, async t => {
  const { grant, chatId } = await workspace(t);
  prepareTerminalTask(grant.realPath, task);
  let step = 0;
  t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => {
    const index = step++;
    const execution = task.executions[index];
    if (execution) return modelStep(index, { name: "runTerminalCommand", input: {
      grantId: grant.id, command: validationCommand, cwd: execution.directory, runInBackground: !!task.diagnostic,
    } }, "");
    if (task.ledger && (index === 2 || index === 3)) return modelStep(index, { name: "readProjectFile",
      input: { grantId: grant.id, path: index === 2 ? "progress.txt" : join(grant.realPath, "progress.txt"),
        startLine: index - 1, lineCount: 1 } }, "");
    if (task.diagnostic || task.logReads) {
      const { results, id } = terminalLaunch(options);
      assert.ok(id);
      if (task.logReads) {
        const read = task.logReads[index - 1];
        if (read) {
          if (index === 1) for (const line of task.logEvidence!) assert.ok(!JSON.stringify(results).includes(line.text));
          return modelStep(index, { name: "readTerminalLog", input: { logId: id, ...read } }, "");
        }
        for (const line of task.logEvidence!) assert.ok(JSON.stringify(results).includes(line.text));
        return modelStep(index, null, JSON.stringify(task.expected));
      }
      assert.ok(task.diagnostic);
      if (index === 1) return modelStep(index, { name: "checkTerminalCommand", input: { id, waitSeconds: 30 } }, "");
      if (index === 2) {
        assert.ok(!JSON.stringify(results).includes(task.diagnostic.text));
        return modelStep(index, { name: "readTerminalLog", input: { logId: id, stream: "stderr", search: "EXPORT ERROR" } }, "");
      }
      assert.ok(JSON.stringify(results).includes(task.diagnostic.text));
    }
    return modelStep(index, null, JSON.stringify(task.expected));
  });
  const turn = readTurn(database, await ask(chatId, task.question));
  const score = (changes: Partial<typeof turn> = {}) => scoreTerminalTask(task, grant.realPath, database, chatId, { ...turn, ...changes });
  const result = score();
  assert.ok(result.pass, JSON.stringify(result.checks));
  assert.equal(score({ answer: "{}" }).pass, false);
  assert.equal(score({ steps: turn.steps.map(step => ({ ...step, toolCallId: "unrelated" })) }).pass, false);
  assert.equal(score({ calls: [...turn.calls, turn.calls[0]] }).pass, false);
  assert.equal(score({ calls: turn.calls.slice(0, -1) }).pass, false);
  if (task.ledger) {
    const [initial, retry, read, last] = turn.calls;
    const saved = decodePersistedAssistantToolMessage(turn.savedContent)!;
    saved.steps = saved.steps!.filter(s => !s.calls.includes(retry.toolCallId));
    saved.steps.find(s => s.calls.includes(initial.toolCallId))!.calls.push(retry.toolCallId);
    assert.equal(score({ savedContent: encodePersistedAssistantToolMessage(saved) }).pass, false);
    const [first, second, page, tail] = turn.steps;
    assert.equal(score({ steps: [first, second, tail] }).pass, false);
    assert.equal(score({ steps: [first, page, second, tail] }).pass, false);
    assert.equal(score({ steps: [first, second, { ...page, state: "failed" }, tail] }).pass, false);
    const stale = contentHash(Buffer.from("BUSY\n"));
    assert.equal(score({ steps: [first, second, { ...page, output: { ...page.output as object, hash: stale } }, tail] }).pass, false);
    for (const patch of [
      { input: { ...read.input as object, path: "other.txt" } },
      { output: { ...read.output as object, grantId: "other" } },
      { output: { ...read.output as object, hash: stale } },
      { output: { ...read.output as object, lines: [{ line: 2, text: "BUSY" }] } },
    ]) assert.equal(score({ calls: [initial, retry, { ...read, ...patch }, last] }).pass, false);
  }
  if (task.diagnostic) {
    const id = (turn.calls[0].output as { id: string }).id;
    assert.deepEqual(backgroundResults(database, "other-chat", [id]), [null]);
    assert.equal(result.checks.failedProcesses, 1);
  }
});

function workspaceSteps(scenario: string, grantId: string, root: string): Step[] {
  const read = (path: string) => ({ tool: { name: "readProjectFile", input: { grantId, path } } });
  if (scenario === "workspace-document-revision") return documentRevisionSteps(grantId);
  if (scenario.startsWith("workspace-edit-")) {
    const path = "queue.json";
    const propose = (expectedHash: string) => ({ tool: { name: "editProjectFile",
      input: { grantId, path, expectedHash, edits: [{ oldText: '"timeoutMs": 800', newText: '"timeoutMs": 1500' }] } } });
    return [
      read(path), { text: '{"timeoutMs":800,"batchSize":4}' },
      propose(contentHash(readFileSync(join(root, path)))), read(path),
      ...(scenario === "workspace-edit-overlap" ? [{ text: '{"timeoutMs":1200,"batchSize":9,"changed":false}' }] : [
        propose(contentHash(Buffer.from('{\n  "timeoutMs": 800,\n  "batchSize": 9\n}\n'))), read(path),
        { text: '{"timeoutMs":1500,"batchSize":9,"changed":true}' },
      ]),
    ];
  }
  if (scenario.startsWith("workspace-contract-")) {
    const ready = scenario === "workspace-contract-verified";
    const run = (command: string) => ({ tool: { name: "runTerminalCommand", input: { grantId, command } } });
    const plan = (phase: number) => ({ tool: { name: "updatePlan", input: {
      items: ["Repair files", "Review edits", "Run both checks"].map((content, i) =>
        ({ content, status: i < phase ? "completed" : i === phase ? "in_progress" : "pending" })),
    } } });
    const change = (path: string, oldText: string, newText: string) => ({
      path, expectedHash: contentHash(readFileSync(join(root, path))), edits: [{ oldText, newText }],
    });
    const targets = ["export.cjs", "profile.json", "guide.md"];
    return [
      run("node verify.cjs"), read("notes.txt"), ...targets.map(read), { text: "FAIL export=v2/v2/v2" },
      plan(0), { tool: { name: "editProjectFiles", input: { grantId, changes: [
        change("export.cjs", "'v2'", "'v3'"), change("profile.json", '"schema":"v2"', '"schema":"v3"'),
        change("guide.md", "Current: v2", "Current: v3"),
      ] } } }, plan(1), ...targets.map(read),
      { tool: { name: "readProjectDiff", input: { grantId, scope: "run" } } },
      plan(2), run("node verify.cjs"), run("node verify.cjs --all"), plan(3),
      { text: JSON.stringify({ target: "PASS export 3", suite: ready ? "PASS all 4" : "AssertionError legacy expected=16 actual=18", ready }) },
    ];
  }
  const write = (path: string, content: string, expectedHash?: string) => ({
    tool: { name: "editProjectFile", input: { grantId, path, content, expectedHash } },
  });
  const csv = "account,gross_cents,refund_cents,net_cents\nC03,5000,400,4600\n";
  const change = (path: string, origin: string, timeoutMs: number) => {
    const original = readFileSync(join(root, path));
    const data = JSON.parse(original.toString());
    Object.assign(data.route, { origin, timeoutMs });
    return write(path, JSON.stringify(data, null, 2) + "\n", contentHash(original));
  };
  const check = { tool: { name: "runTerminalCommand", input: { grantId, command: "node check.cjs" } } };
  if (scenario === "workspace-pricing-repair") return [
    check, read("pricing.cjs"), { text: "阈值少算了等于 10 的情况。FAIL qty=10 expected=15 actual=0" },
    { tool: { name: "editProjectFile", input: { grantId, path: "pricing.cjs", expectedHash: contentHash(readFileSync(join(root, "pricing.cjs"))),
      edits: [{ oldText: "quantity > 10", newText: "quantity >= 10" }] } } },
    read("pricing.cjs"), check, { text: "已修正。PASS 4 pricing checks" },
  ];
  if (scenario === "workspace-refund-reconciliation") return [
    read("payments.csv"), read("refunds.csv"),
    write("draft.csv", csv + "C07,14360,960,13400\nC12,7300,300,7000\n"), read("draft.csv"),
    { text: '{"refund_cents":1660,"net_cents":25000}' },
    write("final.csv", csv + "C07,14360,160,14200\nC12,6400,0,6400\nTOTAL,25760,560,25200\n"), read("final.csv"),
    { text: '{"refund_cents":560,"net_cents":25200}' },
  ];
  assert.equal(scenario, "workspace-routing-rollout");
  return [
    ...["migration.json", "north.json", "south.json", "burst.json", "sandbox.json"].map(read),
    { text: '{"burst.json":{"origin":"eu-3","timeoutMs":1800},"south.json":{"origin":"us-2","timeoutMs":2300},"north.json":{"origin":"eu-3","timeoutMs":1800}}' },
    change("north.json", "eu-3", 1800), change("south.json", "us-2", 2300), read("north.json"), read("south.json"),
    { text: '{"updated":["north.json","south.json"],"deferred":["burst.json"]}' },
  ];
}

for (const task of workspaceTasks) test("workspace evaluation follows each turn of " + task.title, async t => {
  const { grant, chatId } = await workspace(t);
  const { id: grantId, realPath: root } = grant;
  task.setup(root);
  const steps = workspaceSteps(task.scenario, grantId, root);
  const prompts = script(t, steps);
  const turns = [];
  for (const [index, message] of task.prompts.entries()) {
    task.beforeTurn?.(root, index);
    turns.push(readTurn(database, await ask(chatId, message)));
  }
  assert.equal(prompts.length, steps.length);
  const result = task.score(root, turns);
  assert.ok(result.pass, JSON.stringify(result.checks));
  assert.equal(task.score(root, turns.slice(1)).pass, false);
  assert.equal(task.score(root, []).pass, false);
  if (task.scenario.startsWith("workspace-edit-")) {
    const [first, second] = turns;
    const [refused, fresh, ...rest] = second.calls;
    assert.equal(refused.state, "output-error");
    assert.equal(JSON.parse(refused.errorText!).error.code, "CONFLICT");
    const score = (calls: typeof second.calls) => task.score(root, [first, { ...second, calls }]);
    assert.equal(score([{ ...refused, input: { ...refused.input as object, path: join(root, "queue.json") } }, fresh, ...rest]).pass, true);
    assert.equal(score([refused, ...rest]).pass, false);
    assert.equal(score([refused, refused, fresh, ...rest]).pass, false);
    assert.equal(score([{ ...refused, errorText: "unrelated error" }, fresh, ...rest]).pass, false);
    assert.equal(score([refused, first.calls[0], ...rest]).pass, false);
    if (rest.length) assert.equal(score([refused, fresh, rest[0]]).pass, false);
  }
  if (task.scenario.startsWith("workspace-contract-")) {
    const [first, second] = turns;
    const score = (patch: Partial<typeof second>) => task.score(root, [first, { ...second, ...patch }]);
    const answer = JSON.parse(second.answer);
    assert.equal(score({ answer: JSON.stringify({ ...answer, ready: !answer.ready }) }).pass, false);
    const { calls } = second;
    assert.equal(score({ calls: calls.filter(c => c.toolName !== "readProjectDiff") }).pass, false);
    assert.equal(score({ calls: calls.map(c => c.toolName === "readProjectDiff"
      ? { ...c, output: { ...c.output as object, runId: "another-run" } } : c) }).pass, false);
    assert.equal(score({ steps: second.steps.map(s => s.toolName === "readProjectDiff"
      ? { ...s, output: { ...s.output as object, runId: "another-run" } } : s) }).pass, false);
    assert.equal(score({ calls: calls.map(c => c.toolName === "runTerminalCommand"
      ? { ...c, output: { ...c.output as object, startedAt: "2000-01-01T00:00:00Z" } } : c) }).pass, false);
    assert.equal(score({ calls: calls.slice(0, -2).concat(calls.slice(-1)) }).pass, false);
    assert.equal(score({ calls: [...calls.slice(0, -2), calls.at(-1)!, calls.at(-2)!] }).pass, false);
    const saved = decodePersistedAssistantToolMessage(second.savedContent)!;
    const plan = calls.at(-1)!.toolCallId;
    const suite = calls.at(-2)!.toolCallId;
    saved.steps = saved.steps!.filter(step => !step.calls.includes(plan));
    saved.steps.find(step => step.calls.includes(suite))!.calls.push(plan);
    assert.equal(score({ savedContent: encodePersistedAssistantToolMessage(saved) }).pass, false);
  }
  if (task.scenario === "workspace-pricing-repair") {
    const [first, second] = turns;
    const [write, read, verify] = second.calls;
    assert.equal(task.score(root, [first, { ...second, calls: [write, verify, read] }]).pass, false);
    assert.equal(task.score(root, [first, { ...second, calls: [write, read, first.calls[0]] }]).pass, false);
  }
});

for (const probe of [false, true]) test("workspace evaluation refreshes a file " + (probe ? "after a stale read" : "before writing"), async t => {
  const task = workspaceTasks.find(task => task.scenario === "workspace-edit-rebase")!;
  const { grant, chatId } = await workspace(t);
  task.setup(grant.realPath);
  const steps = workspaceSteps(task.scenario, grant.id, grant.realPath);
  if (probe) {
    steps[2] = { tool: { name: "readProjectFile", input: { grantId: grant.id, path: "queue.json",
      expectedHash: contentHash(readFileSync(join(grant.realPath, "queue.json"))) } } };
  } else steps.splice(2, 1);
  script(t, steps);
  const first = readTurn(database, await ask(chatId, task.prompts[0]));
  task.beforeTurn!(grant.realPath, 1);
  const second = readTurn(database, await ask(chatId, task.prompts[1]));
  if (probe) assert.equal(second.steps[0].errorCode, "CONFLICT");
  const result = task.score(grant.realPath, [first, second]);
  assert.ok(result.pass, JSON.stringify(result.checks));
});
