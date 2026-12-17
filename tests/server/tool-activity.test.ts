import assert from "node:assert/strict";
import { test } from "node:test";
import type { UIMessage } from "ai";
import { toolActivity } from "@/features/chat/tool-activity";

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
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.map(line => line.active), [false, false, true]);
  assert.match(lines[1].text, /name.txt/);
  assert.match(lines[2].text, /Processing 4 actions/);
  assert.doesNotMatch(JSON.stringify(lines), /private/);
  const waiting = toolActivity([...parts, { type: "tool-askUser", toolCallId: "8", state: "approval-requested", approval: { id: "a" }, input: {} }], label);
  assert.ok(waiting.lines.every(line => !line.active));
  assert.equal(waiting.fallback, null);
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
