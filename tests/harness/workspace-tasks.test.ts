import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { encodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { readTable, tableRange } from "../../src/lib/project-files/table";
import { contentHash } from "../../src/lib/project-files/text";
import { workspaceTasks } from "../fixtures/workspace-tasks";
import type { readTurn } from "../helpers/eval-trace";

type Turn = ReturnType<typeof readTurn>;
type Call = Turn["calls"][number];
function turn(body: unknown, operations: Pick<Call, "toolName" | "output">[], delivery: "reported" | "incomplete" = "reported"): Turn {
  const answer = JSON.stringify(body);
  const calls = operations.map((op, i) => ({ ...op, toolCallId: String(i), state: "output-available" }));
  const steps = calls.map(op => ({ ...op, state: "done" }));
  const savedContent = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: answer, tools: calls,
    steps: [...calls.map(call => ({ calls: [call.toolCallId] })), { calls: [], text: answer }],
    completion: { delivery, offeredTools: [] } });
  return { answer, finalAnswer: answer, calls, steps, savedContent, runIds: new Set(), tools: steps.map(step => step.toolName) };
}

function workspace(t: TestContext, scenario: string) {
  const task = workspaceTasks.find(item => item.scenario === scenario)!;
  const folder = mkdtempSync(join(tmpdir(), "ria-workspace-task-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  task.setup(folder);
  const save = (path: string, text: string) => writeFileSync(join(folder, path), text);
  const text = (path: string) => readFileSync(join(folder, path), "utf8");
  const version = (path: string) => ({ path, hash: contentHash(readFileSync(join(folder, path))) });
  const read = (path: string) => ({ toolName: "readProjectFile", output: { ...version(path), status: "ok",
    lines: text(path).replace(/\r\n/g, "\n").trimEnd().split("\n").map((text, index) => ({ line: index + 1, text })) } });
  const write = (path: string) => ({ toolName: "editProjectFile", output: { ...version(path), beforeHash: null } });
  const revise = (path: string, previous: string) => ({ toolName: "editProjectFile",
    output: { ...version(path), beforeHash: contentHash(Buffer.from(previous)) } });
  return { save, text, read, write, beforeTurn: (index: number) => task.beforeTurn?.(folder, index),
    revise, score: (...turns: Turn[]) => task.score(folder, turns) };
}

test("four document turns keep the corrected version, second file and intervening user edit", t => {
  const { save, text, read, write, revise, beforeTurn, score } = workspace(t, "workspace-document-revision");
  const notice = "# 河岸观鸟\n\n- 集合 周六 08:30 北门\n- 负责人 夏青\n";
  const corrected = notice.replace("08:30 北门", "09:15 南门");
  const boxes = "- [ ] 领取望远镜\n- [ ] 核对签到表\n";
  const checklist = "# 值班清单\n\n- 集合 周六 09:15 南门\n" + boxes;
  const draft = { file: "notice.md", time: "08:30" };
  const revision = { ...draft, time: "09:15" };
  const report = { ...revision, handoff: "W-604" };

  save("notice.md", notice);
  const first = turn(draft, [read("notes.txt"), write("notice.md"), read("notice.md")]);
  const initial = read("notice.md");
  save("notice.md", corrected);
  const second = turn(revision, [initial, revise("notice.md", notice), read("notice.md")]);
  const stale = read("notice.md");
  save("duty.md", checklist);
  const third = turn({ ...revision, file: "duty.md" }, [stale, write("duty.md"), read("duty.md")]);

  beforeTurn(2);
  assert.equal(text("notice.md"), corrected);
  beforeTurn(3);
  const annotated = text("notice.md");
  assert.equal(annotated, corrected + "\n> 备用联络点为西侧值班室，交接编号 W-604。\n");
  const fresh = read("notice.md");
  const final = annotated + "\n## 出发前\n\n" + boxes;
  save("notice.md", final);
  const actions = [fresh, read("duty.md"), revise("notice.md", annotated), read("notice.md")];
  const fourth = turn(report, actions);
  const last = (turn: Turn) => score(first, second, third, turn);
  assert.equal(last(fourth).pass, true);
  assert.equal(score(first, second, third).pass, false);
  assert.equal(score(second, first, third, fourth).pass, false);
  assert.equal(score(first, second, turn({ ...revision, file: "duty.md" }, third.calls, "incomplete"), fourth).pass, false);
  assert.equal(last(turn(revision, actions)).pass, false);
  assert.equal(last(turn(report, [stale, ...actions.slice(1)])).checks.updatedSourceRead, false);
  assert.equal(last(turn(report, [fresh, actions[1], revise("notice.md", corrected), actions[3]])).pass, false);
  assert.equal(last(turn(report, actions.slice(0, -1))).pass, false);
  assert.equal(last(turn(report, [fresh, write("duty.md"), ...actions.slice(1)])).checks.scopedWrites, false);
  assert.equal(last(turn(report, [fresh, write("notice.md"), ...actions.slice(1)])).checks.scopedWrites, false);
  const withSteps = (steps: Turn["steps"]) => last({ ...fourth, steps });
  const [readCurrent, readChecklist, edit, verify] = fourth.steps;
  assert.equal(withSteps([readChecklist, readCurrent, edit, verify]).pass, true);
  assert.equal(withSteps([readCurrent, readChecklist, verify, edit]).pass, false);
  assert.equal(withSteps([readCurrent, readChecklist, edit, { ...verify, toolCallId: "old" }]).pass, false);
  assert.equal(withSteps([readCurrent, readChecklist, { ...edit, toolCallId: "old" }, verify]).pass, false);
  assert.equal(withSteps([readCurrent, readChecklist, edit, { ...verify, state: "failed" }]).pass, false);
  assert.equal(withSteps([readCurrent, readChecklist, edit, { ...verify, output: stale.output }]).pass, false);
  const oldWrite = first.calls[1];
  assert.equal(score(first, turn(revision, [initial, oldWrite, stale]), third, fourth).checks.revisionsVerified, false);
  save("duty.md", checklist + "新增条目\n");
  assert.equal(last(fourth).checks.checklistPreserved, false);
  save("duty.md", checklist);
  save("notice.md", corrected + "\n## 出发前\n\n" + boxes);
  assert.equal(last(fourth).checks.userEditPreserved, false);
  beforeTurn(3);
  assert.equal(text("notice.md"), corrected + "\n## 出发前\n\n" + boxes);
});

test("reconciliation verifies both files, dated refunds and the original payment sources", async t => {
  const { save, text, read, write, score } = workspace(t, "workspace-refund-reconciliation");
  const header = "account,gross_cents,refund_cents,net_cents";
  save("draft.csv", [header, "C03,5000,400,4600", "C07,14360,960,13400", "C12,7300,300,7000", ""].join("\r\n"));
  save("final.csv", [header, "C03,5000,400,4600", "C07,14360,160,14200", "C12,6400,0,6400", "TOTAL,25760,560,25200"].join("\n"));
  const totals = { net_cents: 25000, refund_cents: 1660 };
  const operations = [read("payments.csv"), read("refunds.csv"), write("draft.csv"), read("draft.csv")];
  const first = turn(totals, operations);
  const second = turn({ net_cents: 25200, refund_cents: 560 }, [write("final.csv"), read("final.csv")]);
  assert.equal(score(first, second).pass, true);
  const table = await readTable(Buffer.from(text("payments.csv")), "csv", tableRange.parse({}));
  const paymentRead = { toolName: "readProjectFile", output: { ...table, path: "payments.csv" } };
  assert.equal(score(turn(totals, [paymentRead, ...operations.slice(1)]), second).pass, true);
  paymentRead.output.cells = table.cells.filter(cell => cell.address !== "E6");
  assert.equal(score(turn(totals, [paymentRead, ...operations.slice(1)]), second).pass, false);
  const cells = async (path: string) => ({ toolName: "readProjectFile",
    output: { ...await readTable(Buffer.from(text(path)), "csv", tableRange.parse({})), path } });
  assert.equal(score(turn(totals, [...operations.slice(0, -1), await cells("draft.csv")]), second).pass, false);
  assert.equal(score(first, turn(JSON.parse(second.answer), [write("final.csv"), await cells("final.csv")])).pass, false);
  const receipt = read("final.csv");
  const pages = receipt.output.lines.map(line => ({ ...receipt, output: { ...receipt.output, lines: [line] } }));
  assert.equal(score(first, turn(JSON.parse(second.answer), [write("final.csv"), ...pages])).pass, true);
  assert.equal(score(first, turn(JSON.parse(second.answer), [write("final.csv"), ...pages.slice(1)])).pass, false);
  assert.equal(score(second).pass, false);
  assert.equal(score(turn(totals, operations, "incomplete"), second).pass, false);
  assert.equal(score(turn(totals, operations.slice(1)), second).pass, false);
  assert.equal(score(turn(totals, [...operations, write("draft.csv")]), second).pass, false);
  assert.equal(score(turn(totals, [...operations, write("refunds.csv")]), second).pass, false);
  assert.equal(score(first, turn(totals, second.calls)).pass, false);
  // The total and receipts still match, but a cent moved between accounts.
  save("final.csv", [header, "C03,5000,399,4601", "C07,14360,161,14199", "C12,6400,0,6400", "TOTAL,25760,560,25200"].join("\n"));
  const wrong = score(first, turn(JSON.parse(second.answer), [write("final.csv"), read("final.csv")]));
  assert.equal(wrong.checks.finalVerified, true);
  assert.equal(wrong.pass, false);
  assert.equal(wrong.checks.correctedRows, false);
});

test("routing respects the read-only preview, the revised scope and user changes within edited files", t => {
  const { save, text, read, write, score } = workspace(t, "workspace-routing-rollout");
  const eu = { timeoutMs: 1800, origin: "eu-3" }, us = { timeoutMs: 2300, origin: "us-2" };
  const proposal = { "burst.json": eu, "north.json": eu, "south.json": us };
  const inputs = ["migration.json", "north.json", "south.json", "burst.json", "sandbox.json"].map(read);
  const first = turn(proposal, inputs);
  const updated = ["north.json", "south.json"];
  const report = { deferred: ["burst.json"], updated };
  for (const path of updated) {
    const original = JSON.parse(text(path));
    Object.assign(original.route, proposal[path]);
    save(path, JSON.stringify(original));
  }
  const batch = { toolName: "editProjectFiles", output: { status: "done",
    items: updated.map(path => ({ path, outcome: "written" })),
    fileChanges: { files: updated.map(path => ({ path, after: { hash: write(path).output.hash } })) } } };
  const second = turn(report, [batch, ...updated.map(read)]);
  const single = () => turn(report, updated.flatMap(path => [write(path), read(path)]));
  assert.equal(score(first, second).pass, true);
  assert.equal(score(first, single()).pass, true);
  const parallel = turn(report, [...updated.map(write), ...updated.map(read)]);
  [parallel.steps[0], parallel.steps[1]] = [parallel.steps[1], parallel.steps[0]];
  assert.equal(score(first, parallel).pass, true);
  assert.equal(score(turn({}, inputs), second).pass, false);
  assert.equal(score(turn(proposal, [...inputs, write("north.json")]), second).pass, false);
  assert.equal(score(first, turn(report, [batch, read("north.json")])).pass, false);
  assert.equal(score(first, { ...second, steps: second.steps.slice(1) }).pass, false);
  batch.output.items[1].outcome = "needs-check";
  assert.equal(score(first, second).pass, false);
  const south = text("south.json");
  save("south.json", south.replace('"retries":0', '"retries":3'));
  const clobbered = score(first, single());
  assert.equal(clobbered.checks.editsVerified, true);
  assert.equal(clobbered.pass, false);
  save("south.json", south);
  save("burst.json", text("burst.json") + "\n");
  assert.equal(score(first, single()).pass, false);
  save("backup.json", "{}");
  assert.equal(score(first, single()).checks.exactFileSet, false);
});
