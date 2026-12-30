import assert from "node:assert/strict";
import { test } from "node:test";
import { convertToModelMessages, type UIMessage } from "ai";
import { historicalToolText, historyTextExcerpt, TOOL_HISTORY_CHARACTERS } from "@/lib/chat/tool-history";
import { buildChatContext, historicalText } from "@/lib/chat/context";
import { modelHistoryRecords, withoutToolRecords } from "@/lib/chat/step-context";
import { projectTerminalInputs } from "@/lib/terminal/model-input";
import { inspectionCommand } from "@/lib/terminal/inspect-command";
import { terminalResultForModel } from "@/lib/terminal/model-output";
import { EMPTY_SUMMARY_STATE, foldIntoState, readSummaryState, recordedFacts, toolCallsIn } from "@/lib/chat/compaction-state";

function terminal(overrides: Record<string, unknown> = {}): UIMessage["parts"][number] {
  return { type: "tool-runTerminalCommand", toolCallId: "compiler-call", state: "output-available",
    input: { grantId: "folder", command: "# begin\n" + "# padding\n".repeat(100_000) + "Write-Output 'end'", binding: { cwd: "C:\\project" } },
    output: { status: "failed", exitCode: 2, truncated: false,
      stdout: "build started\n" + "ordinary progress\n".repeat(1000) + "src/main.cpp:42: error: missing symbol\n" + "ordinary progress\n".repeat(1000) + "Tests: 34 passed, 2 failed\n",
      stderr: "compiler diagnostic details", fileChanges: { complete: true, files: [{ path: "src/main.cpp", kind: "modified" }] },
    }, ...overrides,
  } as UIMessage["parts"][number];
}

test("edit history and compaction retain a skipped check only when the save confirms it", async () => {
  const input = { grantId: "project", path: "index.ts", deferDiagnostics: true };
  for (const deferred of [true, false]) {
    const part = {
      type: "tool-editProjectFile", toolCallId: "save", state: "output-available", input,
      output: { path: input.path, hash: "0123456789abcdef", diff: "+export const x = 1;\n".repeat(500),
        ...(deferred ? { diagnostics: { deferred: true } } : {}) },
    } as const;
    const history = historicalToolText(part);
    assert.equal(history.includes('"diagnosticsDeferred":true'), deferred);
    const calls = toolCallsIn(await convertToModelMessages([{ role: "assistant", parts: [part] }]));
    const state = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: calls });
    const facts = recordedFacts(readSummaryState(JSON.stringify(state)));
    assert.match(facts, /index\.ts/);
    assert.equal(facts.includes("diagnostics skipped"), deferred);
  }
});

test("long commands cannot displace terminal outcomes, middle diagnostics, test summaries or file changes", () => {
  const part = terminal();
  const before = structuredClone(part);
  const text = historicalToolText(part);
  assert.ok(text.length <= TOOL_HISTORY_CHARACTERS);
  assert.match(text, /"status":"failed"/);
  assert.match(text, /"exitCode":2/);
  assert.match(text, /"capturedOutputTruncated":false/);
  assert.match(text, /src\/main\.cpp:42: error: missing symbol/);
  assert.match(text, /Tests: 34 passed, 2 failed/);
  assert.match(text, /compiler diagnostic details/);
  assert.match(text, /modified: src\/main\.cpp/);
  assert.match(text, /\[truncated\]/);
  assert.deepEqual(part, before);
});

test("only exact inspection previews fold to the reviewed lookup scope", () => {
  const inspectTool = ["pack", "pack.exe"];
  const command = inspectionCommand(inspectTool)!;
  for (const extra of ["", "\nWrite-Output 'other'"]) {
    const input = { inspectTool, command: command + extra };
    for (const output of [{ exitCode: 0 }, { id: "session", status: "completed", exitCode: 0 }]) {
      const history = historicalToolText(terminal({ input, output }));
      const state = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: [{ toolName: "runTerminalCommand", input, output }] });
      for (const text of [history, recordedFacts(state)]) {
        assert.match(text, /pack\.exe/);
        assert.equal(text.includes("PSModuleAutoLoadingPreference"), !!extra);
      }
    }
  }
});

test("terminal excerpts retain captured stream ends and declare incomplete file observations", () => {
  const text = historicalToolText(terminal({ output: {
    status: "completed", exitCode: 0, truncated: true,
    stdout: "stdout-start\n" + "noise\n".repeat(5000) + "stdout-end",
    stderr: "stderr-start\n" + "noise\n".repeat(5000) + "stderr-end",
    fileChanges: { complete: false, files: Array.from({ length: 20 }, (_, i) => ({ path: `file-${i}.ts`, kind: i === 19 ? "deleted" : "created" })) },
  } }));
  for (const value of ["stdout-start", "stdout-end", "stderr-start", "stderr-end", '"exitCode":0', '"capturedOutputTruncated":true', "captureComplete=false", "reportedFiles=20", "omittedFromHistory=15", "created: file-0.ts", "deleted: file-19.ts"]) assert.ok(text.includes(value), value);
  assert.ok(text.length <= TOOL_HISTORY_CHARACTERS);
});

test("empty, stopped and failed historical calls never invent successful execution", () => {
  const stopped = historicalToolText(terminal({ output: { status: "stopped", exitCode: null, stdout: "EXIT=0\n--- run sample ---", stderr: "", truncated: false } }));
  assert.match(stopped, /"status":"stopped"/);
  assert.match(stopped, /"exitCode":null/);
  assert.doesNotMatch(stopped, /"status":"completed"/);
  const failed = historicalToolText(terminal({ state: "output-error", output: undefined, errorText: "Access was revoked" }));
  assert.match(failed, /Access was revoked/);
  assert.match(failed, /"state":"output-error"/);
  const empty = historicalToolText(terminal({ output: undefined, input: undefined, state: "input-available" }));
  assert.doesNotMatch(empty, /exitCode|completed|failed/);
});

test("folded command receipts distinguish skipped and held actions from executed commands", () => {
  const detail = "private-detail".repeat(1000);
  for (const [output, expected] of [
    [{ skipped: "dependency-unmet", message: detail }, { skipped: "dependency-unmet" }],
    [{ skipped: "approval-rule-changed", message: detail }, { skipped: "approval-rule-changed" }],
    [{ skipped: "user-instruction-changed", message: detail }, { skipped: "user-instruction-changed" }],
    [{ skipped: "budget" }, { skipped: "budget" }],
    [{ skipped: detail }, { skipped: true }],
    [{ notRun: true, reason: detail }, { notRun: true, reason: "approval-required" }],
  ] as const) {
    const [folded] = modelHistoryRecords([
      { role: "assistant", content: [{ type: "tool-call", toolName: "runTerminalCommand", toolCallId: "compiler-call", input: { command: "build" } }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "runTerminalCommand", toolCallId: "compiler-call", output: { type: "json", value: output } }] },
    ], 1600);
    for (const text of [folded, historicalToolText(terminal({ output }), 500)]) {
      const receipt = JSON.parse(text.split("\n")[1]);
      for (const [key, value] of Object.entries(expected)) assert.equal(receipt[key], value);
      assert.doesNotMatch(text, /private-detail|exitCode|"status":"completed"/);
    }
  }
  const log = historicalToolText({ type: "dynamic-tool", toolName: "readTerminalLog", state: "output-available",
    toolCallId: "log", input: {}, output: { skipped: "runStopped" } });
  assert.match(log, /"skipped":"runStopped"/);
});

test("fixed records retain skipped actions without trusting a free-form reason or restoring unexecuted inputs", () => {
  const skipped = { skipped: "dependency-unmet", message: "private-detail" };
  const command = toolCallsIn([
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "verify", toolName: "runTerminalCommand", input: { command: "private-command" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "verify", toolName: "runTerminalCommand", output: { type: "json", value: skipped } }] },
  ]);
  const original = { grantId: "g", path: "notes.txt", hash: "original" };
  const state = foldIntoState({ ...EMPTY_SUMMARY_STATE, files: [original] }, { toolCalls: [
    ...command,
    { toolName: "editProjectFile", input: { grantId: "g", path: "notes.txt" }, output: { notRun: true, reason: "private-reason" } },
    { toolName: "readProjectFile", input: { grantId: "g", path: "private-path" }, output: skipped },
    { toolName: "readPluginSkill", input: { packageId: "private-skill" }, output: skipped },
    { toolName: "editProjectFiles", input: {}, output: { skipped: "approval-rule-changed" } },
    { toolName: "organizeProjectFile", toolCallId: "id\nprivate-id", input: { operation: "move", path: "private-path" },
      output: { skipped: "private-code", status: "completed" } },
    { toolName: "private-tool", output: skipped },
    { toolName: "updatePlan", input: { items: [{ content: "Check", status: "pending" }] } },
    { toolName: "updatePlan", input: { items: [{ content: "Check", status: "completed" }] }, output: skipped },
  ] });
  const facts = recordedFacts(readSummaryState(JSON.stringify(state)));
  assert.match(facts, /runTerminalCommand.*not run.*dependency-unmet.*toolCallId=verify/);
  assert.match(facts, /editProjectFile.*not run.*approval-required/);
  assert.match(facts, /editProjectFiles.*not run.*approval-rule-changed/);
  assert.match(facts, /organizeProjectFile.*not run/);
  assert.doesNotMatch(facts, /no result recorded|outcome unknown|completed/);
  assert.doesNotMatch(JSON.stringify(state), /private-/);
  assert.deepEqual(state.files, [original]);
  assert.ok(!("skills" in state));
  assert.deepEqual(state.plan, [{ content: "Check", status: "pending" }]);
});

test("folds preserve all declared files but replay only a bounded preview", () => {
  const paths = ["first.txt", ...Array.from({ length: 99 }, (_, i) => "b".repeat(3900) + i)];
  const input = { items: [{ content: "Write files", status: "pending" }], deliverables: { grantId: "workspace", paths } };
  const state = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: [
    { toolName: "updatePlan", input, output: { completed: 0, total: 1 } },
  ] });
  const restored = readSummaryState(JSON.stringify(state));
  assert.deepEqual(restored.planFiles?.paths, paths);
  const facts = recordedFacts(restored);
  assert.ok(facts.length < 5000);
  assert.match(facts, /workspace.*first\.txt.*"omitted":98/);
  assert.doesNotMatch(facts, /bbb1/);
  const receipt = { status: "completed", deliverables: paths };
  assert.deepEqual(terminalResultForModel(receipt), { ...receipt, deliverables: paths.slice(0, 2), omittedDeliverables: 98 });
  assert.equal(receipt.deliverables.length, 100);
});

test("folds retain confirmed plans without turning skill reads into standing instructions", async () => {
  const plan = { items: [{ content: "Inspect", status: "pending" }], deliverables: { grantId: "project", paths: ["review.txt"] } };
  const proposed = { items: [{ content: "Publish", status: "completed" }] };
  const calls = toolCallsIn(await convertToModelMessages([{ role: "assistant", parts: [
    { type: "tool-updatePlan", toolCallId: "1", state: "output-available", input: plan, output: { total: 1, completed: 0 } },
    { type: "tool-readPluginSkill", toolCallId: "2", state: "output-available", input: { packageId: "one" },
      output: { packageId: "one", skills: [{ instructions: "Read." }] } },
    { type: "tool-updatePlan", toolCallId: "3", state: "output-error", input: proposed, errorText: "failed" },
    { type: "tool-readPluginSkill", toolCallId: "4", state: "output-error", input: { packageId: "two", path: "absent" }, errorText: "missing" },
  ] }]));
  const before = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: calls });
  assert.deepEqual(before.plan, plan.items);
  assert.deepEqual(calls.find(call => call.toolCallId === "2")?.output, { packageId: "one", skills: [{ instructions: "Read." }] });
  assert.ok(!("skills" in before));
  const legacy = readSummaryState(JSON.stringify({ ...before, skills: ["one"] }));
  assert.deepEqual(legacy, before);
  const after = foldIntoState(legacy, { toolCalls: [
    ...[undefined, { skipped: true }, { notRun: true }, { status: "failed" }, { error: "missing" }].flatMap(output => [
      { toolName: "readPluginSkill", toolCallId: "skill", input: { packageId: "two" }, output },
      { toolName: "updatePlan", toolCallId: "plan", input: proposed, output },
    ]),
    { toolName: "updatePlan", state: "output-error", input: proposed, output: { total: 1, completed: 1 } },
    { toolName: "updatePlan", state: "output-available", input: proposed, output: { total: 1, completed: 0 } },
    { toolName: "readPluginSkill", input: { packageId: "two" }, output: { packageId: "other", skills: [] } },
    { toolName: "readPluginSkill", input: { packageId: "two", path: "a" }, output: { packageId: "two", path: "b", contents: "" } },
    { toolName: "readPluginSkill", input: { packageId: "three", path: "b" }, output: { packageId: "three", path: "b", contents: "" } },
  ] });
  assert.ok(!("skills" in after));
  assert.deepEqual(after.plan, plan.items);
  assert.match(recordedFacts(after), /Inspect/);
  assert.doesNotMatch(recordedFacts(after), /Publish/);
  const done = foldIntoState(after, { toolCalls: [{ toolName: "updatePlan", input: proposed, output: { total: 1, completed: 1 } }] });
  assert.match(recordedFacts(done), /review\.txt/);
  assert.deepEqual(done.plan, proposed.items);
});

test("edit timing stays out of history excerpts while terminal and extension times survive projection", async () => {
  const local = { status: "done", startedAt: "2025-02-01T01:00:00.000Z", items: [{ path: "changed.txt" }] };
  const extension = { startedAt: "2025-02-01T02:00:00.000Z" };
  const parts = ["editProjectFiles", "organizeProjectFile", "organizeExternalProjectFile", "extension-build"].map(name => ({
    type: `tool-${name}`, toolCallId: name, state: "output-available", input: {},
    output: name === "extension-build" ? extension : local,
  } as UIMessage["parts"][number]));
  const message: UIMessage = { id: "edits", role: "assistant", parts };
  const model = await convertToModelMessages([message]);
  for (const excerpt of [historicalText(message), modelHistoryRecords(model, 12_000).join("\n"), JSON.stringify(withoutToolRecords(model))]) {
    assert.ok(!excerpt.includes(local.startedAt));
    assert.ok(excerpt.includes(extension.startedAt));
    assert.match(excerpt, /changed\.txt/);
  }
  for (const toolName of ["runTerminalCommand", "checkTerminalCommand", "stopTerminalCommand", "extension-build"]) {
    const result = { ...extension, finishedAt: "2025-02-01T03:00:00.000Z" };
    const prompt = [{ role: "tool" as const, content: [{ type: "tool-result" as const, toolName, toolCallId: "call",
      output: { type: "json" as const, value: result } }] }];
    const expected = structuredClone(prompt);
    assert.deepEqual(projectTerminalInputs(prompt), expected);
  }
  assert.equal(local.startedAt, "2025-02-01T01:00:00.000Z");
});

test("generic and dynamic tool records prioritize output and errors over large input", () => {
  for (const type of ["tool-writeLocalFile", "dynamic-tool"] as const) {
    const part = { type, toolName: "extension-build", toolCallId: "external-call", state: "output-available", input: { content: "long input".repeat(100_000) }, output: { status: "failed", error: "Required template missing" } } as UIMessage["parts"][number];
    const text = historicalToolText(part);
    assert.match(text, /Required template missing/);
    assert.ok(text.indexOf("output (excerpt)") < text.indexOf("input (excerpt)"));
    assert.ok(text.length <= TOOL_HISTORY_CHARACTERS);
  }
});

test("small history budgets retain the latest tool outcome instead of an earlier command prefix", () => {
  const message: UIMessage = { id: "answer", role: "assistant", parts: [
    ...Array.from({ length: 8 }, (_, i) => terminal({ toolCallId: `old-${i}`, output: { status: "completed", exitCode: 0, stdout: `old result ${i}` } })),
    terminal(), { type: "text", text: "assistant commentary ".repeat(1000) },
  ] };
  for (const budget of [0, 100, 500, 1500]) {
    const excerpt = historicalText(message, budget);
    assert.ok(excerpt.length <= budget);
    if (budget >= 500) {
      assert.match(excerpt, /"exitCode":2/);
      assert.match(excerpt, /missing symbol/);
      assert.match(excerpt, /earlier tool calls omitted/);
    }
  }
  const history = buildChatContext([
    { id: "question", role: "user", parts: [{ type: "text", text: "Build the app" }] }, message,
    { id: "next", role: "user", parts: [{ type: "text", text: "Explain the failure" }] },
  ], { maxMessages: 2 });
  const excerpt = history.historyGap().text;
  assert.match(excerpt, /"exitCode":2/);
  assert.match(excerpt, /missing symbol/);
});

test("skill bodies stay out of earlier excerpts even outside the message window", () => {
  const chat: UIMessage[] = [
    { id: "first", role: "user", parts: [{ type: "text", text: "Label the sample." }] },
    { id: "reply", role: "assistant", parts: [
      { type: "dynamic-tool", toolName: "readPluginSkill", toolCallId: "read", input: { packageId: "botany", path: "SKILL.md" },
        state: "output-available", output: { packageId: "botany", path: "SKILL.md", offset: 0, contents: "PRIVATE_SKILL_BODY" } },
      { type: "text", text: "Label supplied." },
    ] },
    { id: "next", role: "user", parts: [{ type: "text", text: "New topic." }] },
  ];
  for (const toolRecords of [undefined, {}]) {
    const gap = buildChatContext(chat, { maxMessages: 2, toolRecords }).historyGap();
    assert.match(gap.text, /Label supplied/);
    assert.match(gap.text, /guidanceOmitted/);
    assert.doesNotMatch(gap.text, /PRIVATE_SKILL_BODY/);
  }
  assert.match(JSON.stringify(chat), /PRIVATE_SKILL_BODY/);
});

test("Unicode and escaping survive bounded excerpts without splitting surrogate pairs", () => {
  const source = "开头🙂\"\n" + "中间🙂\\".repeat(5000) + "末尾🙂";
  const excerpt = historyTextExcerpt(source, 200);
  assert.ok(excerpt.length <= 200);
  assert.match(excerpt, /^开头🙂/);
  assert.match(excerpt, /末尾🙂$/);
  assert.equal(Buffer.from(excerpt, "utf8").toString("utf8"), excerpt);
});

test("active approval retains its complete command and reasoning through model conversion", async () => {
  const command = "# begin\n" + "# exact command\n".repeat(10_000) + "Write-Output 'end'";
  const reasoning = "r".repeat(141_815);
  const messages: UIMessage[] = [
    { id: "user", role: "user", parts: [{ type: "text", text: "Run the approved command" }] },
    { id: "approval", role: "assistant", parts: [
      { type: "reasoning", text: reasoning, state: "done" },
      { type: "tool-runTerminalCommand", toolCallId: "active-call", state: "approval-responded", input: { grantId: "folder", command }, approval: { id: "decision", approved: true } } as UIMessage["parts"][number],
    ] },
  ];
  const context = buildChatContext(messages);
  assert.deepEqual(context.messages, messages);
  const model = await convertToModelMessages(context.messages);
  const serialized = JSON.stringify(model);
  assert.ok(serialized.includes(JSON.stringify(command)));
  assert.ok(serialized.includes(reasoning));
});
