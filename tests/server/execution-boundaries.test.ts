import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test, type TestContext } from "node:test";
import type { TerminalCommandResult } from "@/lib/terminal/schema";
import { priorNodeInspection } from "../fixtures/terminal-inspection";
import { observeExecutionDependencies } from "../helpers/execution-dependencies";

const dependencies = observeExecutionDependencies();
after(dependencies.close);
// Observe the first load of the SQLite client even if a test helper uses it first.
const { createTestDatabase } = await import("../helpers/database");
after(createTestDatabase());

/** Observe resolved imports, including re-exports and lazy readers
 * reached only while preparing a real step. */
function watchImports(t: TestContext) {
  const root = new URL("../../src/", import.meta.url).href;
  const modules = new Set<string>();
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      if (result.url.startsWith(root)) modules.add(result.url.slice(root.length).replace(/\.tsx?$/, ""));
      return result;
    },
  });
  t.after(() => hook.deregister());
  return modules;
}

test("terminal inspection history replays current and older results without loading the inspector or storage", async t => {
  const loaded = watchImports(t);
  const { terminalInputSchema } = await import("@/lib/terminal/schema");
  const { inspectionCommand } = await import("@/lib/terminal/inspect-command");
  const { terminalModelOutput } = await import("@/lib/terminal/model-output");
  const { projectTerminalInputs, sanitizeTerminalToolCall } = await import("@/lib/terminal/model-input");
  const { toolPart } = await import("@/lib/server/request-schemas");
  const { convertToModelMessages } = await import("ai");
  const command = inspectionCommand("node");
  assert.ok(command);
  assert.notEqual(command, priorNodeInspection);
  const current: TerminalCommandResult["toolResolution"] = {
    name: "node", scope: "current shell, loaded commands and PATH", runtimeVersion: "not probed", configuration: "unavailable",
    selected: null, shadowed: [], moreMatches: false, variables: {},
  };
  const earlier: TerminalCommandResult["toolResolution"] = {
    ...current, configuration: "read",
    selected: { kind: "Application", command: "node.exe", target: "C:\\tools\\node.exe", pathSource: "launch", locations: ["NVM_HOME"], possibleManagerEntry: true },
    variables: { NVM_HOME: { effective: "launch", empty: false, launch: true, machine: null, user: null } },
    requirements: [{ file: "package.json", fields: { "engines.node": ">=20" } }],
  };
  for (const [script, toolResolution] of [[command, current], [priorNodeInspection, earlier]] as const) {
    const input = { grantId: "project", inspectTool: "node", command: script };
    const output = { status: "completed", exitCode: 0, stdout: "", stderr: "", toolResolution };
    const part = { type: "tool-runTerminalCommand", toolCallId: "lookup", state: "output-available", input, output } as const;
    assert.deepEqual(toolPart.parse(part), part);
    const messages = await convertToModelMessages([{ role: "assistant", parts: [structuredClone(part)] }],
      { tools: { runTerminalCommand: { inputSchema: terminalInputSchema, toModelOutput: terminalModelOutput } } });
    const result = messages.find(message => message.role === "tool")?.content.find(part => part.type === "tool-result");
    assert.deepEqual(result?.output, { type: "json", value: output });
    const toolName = "runTerminalCommand";
    const projected = projectTerminalInputs([{ role: "assistant", content: [{ type: "tool-call", toolName, toolCallId: "lookup", input }] }]);
    assert.deepEqual(projected[0].content[0], { type: "tool-call", toolName, toolCallId: "lookup", input: { grantId: "project", inspectTool: "node" } });
    // New calls with both fields must still face strict input validation.
    const fresh = { toolName, input: JSON.stringify(input) };
    assert.deepEqual(sanitizeTerminalToolCall(fresh), fresh);
  }
  assert.ok(loaded.has("lib/terminal/schema"));
  const services = ["lib/terminal/tool-resolution", "lib/terminal/environment", "lib/terminal/runtime", "lib/project-files/service", "tools/execution"];
  assert.deepEqual([...loaded].filter(id => id.startsWith("db/") || services.includes(id)), []);
});

test("step planning can switch models and resume a visible search without storage or an executor", async t => {
  const loaded = watchImports(t);
  const { createStepHarness } = await import("@/lib/agent/step-harness");
  const { createStepTarget } = await import("@/lib/agent/model-step");
  const { createStepContext } = await import("@/lib/chat/step-context");
  const { createAnswerHarness } = await import("@/lib/chat/answer-harness");
  const { planToolLoading, DEFERRAL_COUNT } = await import("@/tools/deferred");
  const listings = Array.from({ length: DEFERRAL_COUNT + 1 }, (_, i) => ({
    id: String(i), displayName: `Tool ${i}`, description: "Lookup", modelDescription: "Find a record",
    extensionId: "records", alwaysLoad: i === 0,
  }));
  const loading = planToolLoading(listings);
  assert.deepEqual(loading?.catalog.map(entry => entry.id), listings.slice(1).map(entry => entry.id));
  const first = { providerId: "openrouter", modelId: "first" } as const;
  const second = { ...first, modelId: "second" };
  const seen: boolean[] = [];
  const target = createStepTarget(first, { supportsImageInput: true, contextLength: 32000 }, {}, {
    createLocalFileImages: supportsImages => ({ supportsImages }),
    async loadModel(ref) {
      assert.deepEqual(ref, second);
      return { model: { supportsImageInput: false, contextLength: 16000 }, calibration: 1.25 };
    },
    async prepareStepImages(messages, options) {
      seen.push(options.supportsImages);
      assert.equal(options.localFileImages.supportsImages(), options.supportsImages);
      return messages;
    },
  });
  const context = createStepContext({
    system: "", budget: target.initialBudget, handoff: { state: "Earlier work", calls: [] },
    summarize: async () => assert.fail("fits in both windows"),
    reportSearches: {
      current: () => [{ id: "report", search: "term", nextSearchOffset: 8 }],
      visible: async ids => new Set(ids),
    },
  });
  const harness = await createStepHarness();
  const answer = createAnswerHarness(harness, context);
  const loop = harness.startLoop();
  for (const model of [first, second]) {
    if (model === second) await target.retarget(second, context);
    const history = await target.project([{ role: "user", content: "Continue" }], context, { chatId: "current" });
    const selectTools = answer.beforeStep(loop, history, { first: true, revised: false, instructions: [] });
    const prepared = await context.prepare(history, { selectTools });
    assert.match(JSON.stringify(prepared.messages), /nextSearchOffset/);
  }
  assert.deepEqual(seen, [true, false]);
  assert.equal(context.report.budget.contextWindow, 16000);
  assert.equal(context.report.usageCalibration, 1.25);
  assert.ok(loaded.has("lib/agent/step-harness"));
  const services = [
    "lib/agent/model-runtime", "lib/agent/tool-runtime", "lib/agent/runs", "lib/agent/run-permission",
    "lib/agents/subagents", "lib/chat/stream", "lib/chat/live-turns", "lib/chat/restart-evidence", "lib/chat/step-images",
    "lib/project-files/content", "lib/project-files/service", "lib/local-files/project-instructions",
    "lib/terminal/runtime", "lib/terminal/background-records", "tools/execution",
  ];
  assert.deepEqual([...loaded].filter(id => id.startsWith("db/") || services.some(name => id.startsWith(name))), []);
});

test("a child projects a scoped handoff without loading a task executor, database or model client", async t => {
  const loaded = watchImports(t);
  const { taskHandoff } = await import("@/lib/agents/task-handoff");
  const { contextBudget } = await import("@/lib/models/context-budget");
  assert.ok(loaded.has("lib/agents/task-handoff"));
  const services = ["lib/agents/task-runtime", "lib/agents/internal", "lib/chat/task-summary", "lib/ai/client", "tools/execution"];
  const checkImports = () => assert.deepEqual([...loaded].filter(id => id.startsWith("db/") || services.includes(id)), []);
  checkImports();
  const decisions: string[] = [];
  const fit = await taskHandoff({
    task: "Review", context: "summary", chatId: "parent",
    parentContext: { chatId: "parent", runId: null, summary: "", excerpts: "", updates: ["Read only"], omittedSummary: false,
      records: [{ kind: "readDocument", documentId: "doc", contentHash: "v1", offset: 0, text: "Parent evidence" }] },
    async onContext(info) { decisions.push(info.actual ?? "blocked"); },
  }, {
    workspace: null, allows: tool => tool.id === "readDocument",
    async bindDocuments(sources) {
      return new Map(sources.map(source => [source.documentId, source.contentHash]));
    },
  }, { readDocument: {} }, {
    async check() {},
    async summarize(records, previous, focus) {
      assert.match(records.join(" "), /Parent evidence/);
      assert.equal(previous, "");
      assert.equal(focus, "Review");
      return "Condensed evidence";
    },
  });
  assert.ok(fit);
  const projected = await fit({ system: "", budget: contextBudget({ contextLength: 32000 }), calibration: 1,
    messages: [{ role: "user", content: "Review" }], notes: [] });
  assert.match(JSON.stringify(projected), /Condensed evidence.*Read only.*Review/);
  assert.deepEqual(decisions, ["summary"]);
  checkImports();
});

test("each selected restart page replaces the last one and survives step preparation without sharing its index", async () => {
  const { createStepContext } = await import("@/lib/chat/step-context");
  const { contextBudget } = await import("@/lib/models/context-budget");
  let pending: string | undefined;
  const context = createStepContext({
    system: "", budget: contextBudget({ contextLength: 32000 }),
    summarize: async () => assert.fail("the evidence fits"),
    restartEvidence: {
      text: "Initial overview", currentWorkspace: async () => null,
      takePage() { const page = pending; pending = undefined; return page; },
    },
  });
  const messages = [{ role: "user", content: "Continue" }] as const;
  const prepare = async () => JSON.stringify((await context.prepare([...messages])).messages);
  assert.match(await prepare(), /Initial overview/);
  pending = "First selected page";
  assert.match(await prepare(), /First selected page/);
  assert.equal(pending, undefined);
  assert.match(await prepare(), /First selected page/);
  pending = "Another selected page";
  const current = await prepare();
  assert.match(current, /Another selected page/);
  assert.doesNotMatch(current, /Initial overview|First selected page/);
  assert.deepEqual(messages, [{ role: "user", content: "Continue" }]);
});

test("model and tool permission share the run ledger without loading prompts or transcript readers", async t => {
  const loaded = watchImports(t);
  const { db } = await import("@/db");
  t.after(() => db.$disconnect());
  const { startRun } = await import("@/lib/agent/runs");
  const { createModelRuntime } = await import("@/lib/agent/model-runtime");
  const { beginToolStep } = await import("@/lib/agent/tool-runtime");
  const run = await startRun({ chatId: null, goal: "One operation", budget: { maxSteps: 1 } });
  const owner = { runId: run.id };
  const runtime = createModelRuntime(owner);
  await runtime.requirePermission();
  const step = await beginToolStep(owner, { toolName: "read", input: {} }, {});
  assert.ok(step.allowed);
  assert.ok(await step.canStart());
  await step.settle({ state: "done" });
  assert.equal(await step.canStart(), false);
  runtime.stepFinished();
  assert.equal(await runtime.canContinue(), false);
  assert.equal(runtime.refusal, "step-budget");
  assert.ok(loaded.has("lib/agent/tool-runtime"));
  assert.deepEqual([...loaded].filter(id => /^(lib\/(agent\/(model-step|step-harness|run-history)|chat\/(answer-harness|step-context|finish-reason|stream)|ai\/ui-message|prompts)|tools\/)/.test(id)), []);

  const { prepareDelegation } = await import("@/lib/agents/task-runtime");
  const delegation = await prepareDelegation({ tools: ["readDocument"] });
  await delegation.verifyWorkspace();
  assert.ok(delegation.allows({ id: "readDocument" }));
  assert.ok(loaded.has("lib/agents/task-runtime"));
  const planning = ["lib/agents/parent-context", "lib/agents/task-handoff", "lib/agents/internal", "lib/chat/task-summary",
    "lib/agent/step-harness", "lib/ai/client", "lib/approvals/auto-review", "tools/execution"];
  assert.deepEqual([...loaded].filter(id => planning.includes(id)), []);
});

test("runtime, policy and provider adapters keep separate execution dependencies", async t => {
  const execution = ["lib/agent/model-runtime", "lib/agent/tool-runtime", "lib/agent/run-permission", "lib/agent/turn-context"];
  const runtime = [
    ...execution, "lib/agent/run-budget", "lib/agent/runs", "lib/agent/run-history", "lib/agent/tool-schedule", "lib/observer",
    "lib/models/call-slots", "lib/models/call-controls", "lib/models/attempt-access", "lib/chat/live-turns",
    "lib/agents/task-runtime", "db/checked-write",
  ];
  const harness = [
    "lib/agent/model-step", "lib/agent/step-harness", "lib/agent/tool-progress", "lib/chat/answer-harness",
    "lib/chat/step-context", "lib/chat/finish-reason", "lib/chat/report-scan-recovery", "lib/chat/tool-definitions",
    "lib/models/context-budget", "tools/model-progress", "tools/deferred", "lib/agents/report-analysis",
    "lib/agents/parent-context", "lib/agents/task-handoff",
  ];
  const services = [
    "db/index", "tools/execution", "tools/builtins", "lib/ai/client", "lib/agents/subagents", "lib/agents/internal",
    "lib/agent/model-runtime", "lib/agent/tool-runtime", "lib/agents/task-runtime", "lib/chat/stream",
    "lib/project-files/service", "lib/terminal/runtime", "lib/terminal/tool-resolution", "lib/terminal/environment",
  ];
  const providers = ["lib/models/providers/index", "lib/models/providers/tool-stream"];
  const modelCalls = ["lib/models/observe-language", "lib/models/call-slots", "lib/models/connection-probe"];
  for (const id of [...harness, ...runtime, ...providers, ...modelCalls]) await import("@/" + id);
  const { failures, review } = dependencies.check({
    runtime, harness, services: [...services, ...providers, ...modelCalls],
    forbiddenLoads: [
      { from: providers, to: [...new Set([...runtime, ...harness, ...services, ...modelCalls, "@prisma/client", "node:sqlite"])],
        reason: "Provider loaded execution, policy or storage" },
      { from: execution, to: providers, reason: "Runtime loaded provider implementation" },
      { from: modelCalls, to: [...execution, "lib/chat/stream"], reason: "Model calls loaded turn execution" },
    ],
  });
  for (const path of review) t.diagnostic(path);
  assert.deepEqual(failures, []);
});
