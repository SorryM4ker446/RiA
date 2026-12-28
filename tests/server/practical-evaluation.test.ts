import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { NextRequest } from "next/server";
import { contentHash } from "../../src/lib/project-files/text";
import { reportAnalysisTasks, reportLookup, seedBackgroundReports } from "../fixtures/report-lookups";
import { prepareTerminalTask, terminalTasks, validationCommand } from "../fixtures/terminal-tasks";
import { workspaceTasks } from "../fixtures/workspace-tasks";
import { createTestDatabase } from "../helpers/database";
import { backgroundResults, beginTrace, executionTrace, readTurn, reportsDelivered } from "../helpers/eval-trace";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, resetProviderState } from "../helpers/model-provider";
import { scoreReport } from "../helpers/report-evaluation";
import { scoreTerminalTask } from "../helpers/terminal-evaluation";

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
    delivery: "blocked", direct: false, correct: true, pass: false },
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
    if (task.ledger && index === 2) return modelStep(index, { name: "readProjectFile",
      input: { grantId: grant.id, path: "progress.txt" } }, "");
    if (task.diagnostic) {
      const results = options.prompt.flatMap(message => message.role === "tool" ? message.content : []);
      const launch = results.find(part => part.type === "tool-result" && part.toolName === "runTerminalCommand");
      assert.ok(launch?.type === "tool-result" && launch.output.type === "json");
      const { id } = launch.output.value as { id: string };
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
  if (task.diagnostic) {
    const id = (turn.calls[0].output as { id: string }).id;
    assert.deepEqual(backgroundResults(database, "other-chat", [id]), [null]);
    assert.equal(result.checks.failedProcesses, 1);
  }
});

for (const task of workspaceTasks) test("workspace evaluation follows both turns of " + task.title, async t => {
  const { grant, chatId } = await workspace(t);
  const { id: grantId, realPath: root } = grant;
  task.setup(root);
  const read = (path: string) => ({ tool: { name: "readProjectFile", input: { grantId, path } } });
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
  const steps = task.scenario === "workspace-pricing-repair" ? [
    check, read("pricing.cjs"), { text: "阈值少算了等于 10 的情况。FAIL qty=10 expected=15 actual=0" },
    { tool: { name: "editProjectFile", input: { grantId, path: "pricing.cjs", expectedHash: contentHash(readFileSync(join(root, "pricing.cjs"))),
      edits: [{ oldText: "quantity > 10", newText: "quantity >= 10" }] } } },
    read("pricing.cjs"), check, { text: "已修正。PASS 4 pricing checks" },
  ] : task.scenario === "workspace-refund-reconciliation" ? [
    read("payments.csv"), read("refunds.csv"),
    write("draft.csv", csv + "C07,14360,960,13400\nC12,7300,300,7000\n"), read("draft.csv"),
    { text: '{"refund_cents":1660,"net_cents":25000}' },
    write("final.csv", csv + "C07,14360,160,14200\nC12,6400,0,6400\nTOTAL,25760,560,25200\n"), read("final.csv"),
    { text: '{"refund_cents":560,"net_cents":25200}' },
  ] : [
    ...["migration.json", "north.json", "south.json", "burst.json", "sandbox.json"].map(read),
    { text: '{"burst.json":{"origin":"eu-3","timeoutMs":1800},"south.json":{"origin":"us-2","timeoutMs":2300},"north.json":{"origin":"eu-3","timeoutMs":1800}}' },
    change("north.json", "eu-3", 1800), change("south.json", "us-2", 2300), read("north.json"), read("south.json"),
    { text: '{"updated":["north.json","south.json"],"deferred":["burst.json"]}' },
  ];
  const prompts = script(t, steps);
  const turns = [];
  for (const message of task.prompts) turns.push(readTurn(database, await ask(chatId, message)));
  assert.equal(prompts.length, steps.length);
  const result = task.score(root, turns);
  assert.ok(result.pass, JSON.stringify(result.checks));
  assert.equal(task.score(root, turns.slice(1)).pass, false);
  if (task.terminal) {
    const [first, second] = turns;
    const [write, read, verify] = second.calls;
    assert.equal(task.score(root, [first, { ...second, calls: [write, verify, read] }]).pass, false);
    assert.equal(task.score(root, [first, { ...second, calls: [write, read, first.calls[0]] }]).pass, false);
  }
});
