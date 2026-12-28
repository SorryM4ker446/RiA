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
  const steps = operations.map(op => ({ ...op, state: "done" }));
  const savedContent = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: answer, tools: calls,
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
  const write = (path: string) => ({ toolName: "editProjectFile", output: version(path) });
  return { save, text, read, write, score: (...turns: Turn[]) => task.score(folder, turns) };
}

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
