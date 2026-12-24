import assert from "node:assert/strict";
import { test } from "node:test";
import type { UIMessage } from "ai";
import { stageReceipts, toolActivity } from "@/features/chat/tool-activity";

type Part = UIMessage["parts"][number];
const label = (tool: string) => tool;
const result = (tool: string, id: string, output: unknown, input: unknown = {}): Part =>
  ({ type: `tool-${tool}`, toolCallId: id, input, state: "output-available", output });
const mkdir = (runId: string, id: string) => result("organizeProjectFile", id,
  { runId, status: "done", items: [{ path: "week", outcome: "written" }] }, { operation: "mkdir", path: "week" });
const progress = (id: string): Part => ({
  type: "tool-runTerminalCommand", toolCallId: id, state: "input-available", input: { command: "private script" },
});

test("consecutive directory results collapse across batches without recounting replay or hiding another run", () => {
  const parts = Array.from({ length: 24 }, (_, i) => mkdir("one", String(i)));
  const merged = toolActivity([...parts, mkdir("two", "1"), ...parts, progress("1")], label);
  assert.equal(merged.lines.length, 1);
  assert.equal(merged.lines[0].active, false);
  assert.equal(merged.fallback, "已创建 25 个目录");
  assert.equal(merged.warning, null);
  const edit = result("editProjectFiles", "repeat", { status: "done", items: [{ outcome: "written" }, { outcome: "written" }] });
  assert.equal(toolActivity([...parts, edit], label).fallback, "已完成 26 项变更");
});

test("the last activity row represents all live calls and pauses for approvals", () => {
  const parts: Part[] = [mkdir("one", "1"), result("searchProjectFiles", "2", {}), result("readProjectFile", "3", {}, { path: "/private/path/name.txt" }),
    progress("4"), progress("5"), progress("6"), progress("7")];
  const { lines } = toolActivity(parts, label, { locale: "en-US" });
  assert.equal(lines.length, 4);
  assert.deepEqual(lines.map(line => line.active), [false, false, false, true]);
  assert.match(lines[2].text, /name.txt/);
  assert.match(lines[3].text, /Processing 4 actions/);
  assert.doesNotMatch(JSON.stringify(lines), /private/);
  const waiting = toolActivity([...parts, { type: "tool-askUser", toolCallId: "8", state: "approval-requested", approval: { id: "a" }, input: {} }], label);
  assert.ok(waiting.lines.every(line => !line.active));
  assert.equal(waiting.fallback, null);
});

test("consecutive mkdir calls use one stable slot and report only confirmed names and counts", () => {
  const start = mkdir("one", "1");
  const next: Part = { type: "tool-organizeProjectFile", state: "input-available", toolCallId: "2",
    input: { operation: "mkdir", path: "private/week-02", additional: [{ operation: "mkdir", path: "private/week-03" }] } };
  const preparing: Part = { ...next, state: "input-streaming" };
  const end = result("organizeProjectFile", "2", { status: "done", items: ["week-02", "week-03"].map(path =>
    ({ action: "mkdir", outcome: "written", path: "private/" + path })) });
  for (const part of [preparing, next, end]) {
    const { lines } = toolActivity([start, part], label);
    assert.deepEqual(lines.map(line => line.id), ["1"]);
    assert.doesNotMatch(lines[0].text, /private/);
    if (part === preparing) assert.doesNotMatch(lines[0].text, /week/);
    if (part === next) assert.equal(lines[0].text, "正在创建目录 week-02/ … week-03/");
    if (part === end) assert.equal(lines[0].text, "已创建 3 个目录 · week/ … week-03/");
  }
});

test("recent activities show up to five safe targets, including an active call", () => {
  const parts = [
    result("webSearch", "a", { query: "private" }),
    result("listProjectDirectory", "b", {}, { directory: "private/课程/" }),
    result("navigateProjectCode", "c", {}, { path: "private\\app.ts" }),
    result("readDocument", "d", { filename: "private/课表.docx" }),
    result("editProjectFiles", "e", { status: "done", items: [{ outcome: "written", path: "private/test.ts" }] }),
    result("readProjectFile", "f", { status: "out-of-range" }, { path: "private/unsafe\nname" }),
  ];
  const { lines } = toolActivity(parts, label);
  assert.deepEqual(lines.map(line => line.id), ["b", "c", "d", "e", "f"]);
  for (const [i, leaf] of ["课程/", "app.ts", "课表.docx", "test.ts"].entries()) assert.ok(lines[i].text.includes(leaf));
  assert.equal(lines[4].tone, "error");
  assert.doesNotMatch(JSON.stringify(lines), /private|unsafe/);
  assert.deepEqual(toolActivity([...parts, progress("g")], label).lines.map(line => line.id), ["c", "d", "e", "f", "g"]);
});

test("only nonempty answer text after the latest visible tool retires the activity", () => {
  const parts: Part[] = [progress("1"), { type: "text", text: "  " }];
  assert.equal(toolActivity(parts, label).answered, false);
  parts.push({ type: "text", text: "Answer" }, result("updatePlan", "plan", {}));
  assert.equal(toolActivity(parts, label).answered, true);
  parts.push(result("generateImage", "image", {}));
  assert.equal(toolActivity(parts, label, { imagePreview: true }).answered, true);
  assert.equal(toolActivity(parts, label).answered, false);
  parts.push({ type: "dynamic-tool", toolName: "extension", toolCallId: "ext", input: {}, state: "input-available" });
  const later = toolActivity(parts, label, { imagePreview: true });
  assert.equal(later.answered, false);
  assert.deepEqual(later.lines.map(line => line.id), ["ext"]);
});

test("preparation does not expose partial paths or commands, and dedicated cards own their progress", () => {
  const parts: Part[] = [{ type: "tool-readProjectFile", toolCallId: "a", state: "input-streaming", input: { path: "secret" } },
    ...["runSubagent", "checkSubagents", "updatePlan", "askUser", "generateImage"].map(tool => result(tool, tool, {}))];
  const { lines } = toolActivity(parts, label, { imagePreview: true });
  assert.deepEqual(lines, [{ id: "a", active: true, text: "正在准备 readProjectFile" }]);
  const denied: Part = { type: "tool-editProjectFile", toolCallId: "b", state: "approval-responded", input: {}, approval: { id: "a", approved: false } };
  assert.match(toolActivity([denied], label).lines[0].text, /已跳过/);
  const unavailable = toolActivity([result("editProjectFiles", "off", { skipped: "temporarilyUnavailable" })], label);
  assert.match(unavailable.lines[0].text, /已跳过/);
  assert.equal(unavailable.warning, null);
  assert.equal(toolActivity([result("readProjectFile", "r", { status: { toString: null } })], label).fallback, "未收到最终答复");
});

test("partial and cancelled writes count only explicit outcomes, independently of file observations", () => {
  for (const status of ["partial", "cancelled", "done"]) {
    const part = result("organizeExternalProjectFile", "a", {
      status, fileChanges: { complete: true }, items: ["written", "needs-check", "not-run", "not-run"].map(outcome => ({ outcome })),
    });
    const activity = toolActivity([part], label);
    assert.equal(activity.warning, "1 项待核验、2 项未执行");
    assert.equal(activity.fallback, null);
    assert.match(activity.lines[0].text, /未完成/);
  }
  assert.equal(toolActivity([result("editProjectFiles", "a", { status: "partial" })], label).warning, "变更范围待核验");
  const conflicts = Array.from({ length: 15 }, (_, i) => result("editProjectFile", String(i), { status: "conflict" }, { path: `${i}.txt` }));
  assert.match(toolActivity(conflicts, label).warning!, /另有 13 条提示/);
});

test("project diff activity distinguishes an unavailable read, incomplete coverage and a complete result", () => {
  const read = (output: unknown, locale: "zh-CN" | "en-US" = "zh-CN") =>
    toolActivity([result("readProjectDiff", "diff", output)], label, { locale }).lines[0].text;
  for (const status of ["git-unavailable", "not-a-repository", "outside-workspace", "run-unavailable", "git-read-incomplete"]) {
    assert.equal(read({ status, ...(status === "git-read-incomplete" ? { complete: false } : {}) }), "readProjectDiff · 未完成");
    assert.equal(read({ status }, "en-US"), "readProjectDiff · Incomplete");
  }
  for (const scope of ["run", "workspace"]) {
    assert.equal(read({ status: "ok", scope, files: [], complete: false }), "readProjectDiff · 部分结果");
    assert.equal(read({ status: "ok", scope, files: [], complete: false }, "en-US"), "readProjectDiff · Partial result");
    assert.equal(read({ status: "ok", scope, files: [], complete: true }), "readProjectDiff · 已返回");
  }
});

test("read activities follow the completeness contracts of their receipts", () => {
  const incomplete: [string, unknown][] = [
    ["listProjectDirectory", { status: "truncated", entries: [], nextOffset: null }],
    ["searchProjectFiles", { status: "truncated", matches: [], nextCursor: "page" }],
    ["searchProjectFiles", { status: "incomplete", matches: [], nextCursor: null }],
    ["findExternalProjectFiles", { status: "incomplete", candidates: [] }],
    ["navigateProjectCode", { partial: true, truncated: false, items: [] }],
    ["navigateProjectCode", { partial: false, truncated: true, items: [] }],
    ["readProjectFile", { kind: "local-file-table", complete: false, cells: [] }],
    ["readExternalProjectFile", { status: "ok", lines: [{ line: 1, text: "excerpt", truncated: true }] }],
    ["readTerminalLog", { complete: false, lines: [] }],
    ["readWorkspaceActivity", { facts: { complete: false, counts: {} } }],
    ["ext" + "1".repeat(56), { extension: "Test", tool: "query", truncated: true, result: "excerpt" }],
  ];
  for (const [tool, output] of incomplete) {
    assert.equal(toolActivity([result(tool, "call", output)], label).lines[0].text, `${tool} · 部分结果`);
  }
  for (const tool of ["readProjectFile", "readExternalProjectFile"]) {
    assert.equal(toolActivity([result(tool, "call", { status: "out-of-range", lines: [] })], label).lines[0].text, `${tool} · 未完成`);
    assert.equal(toolActivity([result(tool, "call", { status: "empty", lines: [] })], label).lines[0].text, `${tool} · 已返回`);
  }
  assert.match(toolActivity([result("findExternalProjectFiles", "call", { status: "unavailable" })], label).lines[0].text, /未完成/);
});

test("ordinary paged reads and domain data do not inherit unrelated status semantics", () => {
  const complete: [string, unknown][] = [
    ["readProjectFile", { status: "ok", lines: [{ line: 1, text: "example" }], nextLine: 2 }],
    ["readWebPage", { content: "example", nextOffset: 10 }],
    ["listProjectDirectory", { status: "ok", entries: [], nextOffset: 5 }],
    ["searchProjectFiles", { status: "not-found", matches: [] }],
    ["findExternalProjectFiles", { status: "ambiguous", candidates: [{}, {}] }],
    ["navigateProjectCode", { items: [{ severity: "error" }], partial: false, truncated: false }],
    ["runTerminalCommand", { status: "completed", exitCode: 0, truncated: true, fileChanges: { complete: false } }],
    ["readWorkspaceActivity", { facts: { complete: true, omitted: 10 } }],
    ["ext" + "1".repeat(56), { extension: "Test", tool: "query", truncated: false, result: { status: "failed", complete: false, truncated: true } }],
  ];
  for (const [tool, output] of complete) {
    assert.equal(toolActivity([result(tool, "call", output)], label).lines[0].text, `${tool} · 已返回`);
  }
  assert.match(toolActivity([result("extractMemory", "call", { status: "scheduled" })], label).lines[0].text, /已安排/);
});

test("a terminal check settles only its command, never a sibling failure", () => {
  const background = result("runTerminalCommand", "1", { id: "build", status: "running" });
  const failure = result("runTerminalCommand", "2", { id: "test", status: "failed", exitCode: 1, stderr: "private" });
  const done = result("checkTerminalCommand", "3", { id: "build", status: "completed", exitCode: 0 });
  const stale = result("checkTerminalCommand", "4", { id: "build", status: "running" });
  assert.equal(toolActivity([background], label).warning, "本次回复结束前未确认后台命令结果");
  assert.equal(toolActivity([background, done], label).warning, null);
  assert.equal(toolActivity([background, failure, done], label).warning, "runTerminalCommand · 未完成");
  assert.deepEqual(toolActivity([background, done, stale], label), toolActivity([background, done], label));
});

test("stopping a background command clears its pending state and preserves sibling failures", () => {
  const background = result("runTerminalCommand", "1", { id: "watcher", status: "running" });
  const stopped = result("stopTerminalCommand", "2", { id: "watcher", status: "stopped" });
  const checked = result("checkTerminalCommand", "3", { id: "watcher", status: "stopped" });
  const failed = result("runTerminalCommand", "4", { id: "test", status: "failed" });
  assert.equal(toolActivity([background, stopped, checked], label).warning, null);
  assert.match(toolActivity([background, stopped], label).lines.at(-1)!.text, /已停止/);
  assert.equal(toolActivity([background, failed, stopped], label).warning, "runTerminalCommand · 未完成");
});

test("a closed stage keeps individual tool outcomes and excludes pending or duplicate calls", () => {
  const skipped = result("readProjectFile", "s", { skipped: "revised" }, { path: "calendar.md" });
  const receipts = stageReceipts([
    skipped, skipped, progress("pending"),
    { type: "dynamic-tool", toolName: "other", toolCallId: "failed", state: "output-error", input: {}, errorText: "private" },
    result("runTerminalCommand", "shell", { status: "running" }, { command: "private" }),
    ...Array.from({ length: 6 }, (_, i) => mkdir("one", String(i))),
  ], label, {});
  assert.equal(receipts.length, 9);
  assert.match(receipts[0].text, /calendar\.md.*已跳过/);
  assert.equal(receipts[1].tone, "error");
  assert.match(receipts[2].text, /后台运行中/);
  assert.doesNotMatch(JSON.stringify(receipts), /private|pending/);
});
