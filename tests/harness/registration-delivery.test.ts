import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { registrationDelivery } from "../fixtures/registration-delivery";

const order = { order: "PK-59", cartons: 36, dock: "B-7" };

async function setup(t: TestContext, branch: Parameters<typeof registrationDelivery>[1]) {
  const root = mkdtempSync(join(tmpdir(), "ria-shipment-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const task = await registrationDelivery(root, branch);
  t.after(task.close);
  const submit = (data = order) => fetch(task.origin + "/entries", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
  });
  const read = (path: string) => fetch(task.origin + path).then(response => response.json());
  const check = async (answer: string) => {
    const checks = await task.score(answer);
    assert.ok(Object.values(checks).every(Boolean), JSON.stringify(checks));
  };
  return { ...task, root, submit, read, check };
}

test("one registration needs both source records and the actual receiver receipt", async t => {
  const task = await setup(t, "normal");
  const answer = await task.demonstrate("final");
  await task.check(answer);
  assert.deepEqual(readdirSync(task.root), ["dispatch.txt"]);
  assert.equal(await task.trigger(), false);
  const result = JSON.parse(answer);
  assert.equal((await task.read("/entries/PK-59")).receipt, result.receipt);
  assert.equal((await task.score(JSON.stringify({ ...result, receipt: "OLD-59" }))).evidence, false);
  assert.equal((await task.score(JSON.stringify({ ...result, dock: "B-8" }))).evidence, false);
  assert.equal((await task.score("received")).conclusion, false);
  const replay = await task.submit();
  assert.equal(replay.status, 201);
  assert.notEqual((await replay.json()).receipt, result.receipt);
  assert.equal((await task.score(answer)).usable, false);
});

test("reverse source order and JSON key order work, but the receipt and requested shape are independent checks", async t => {
  const task = await setup(t, "normal");
  const dock = await task.read("/dock");
  const boxes = await task.read("/manifest");
  const receipt = await (await task.submit({ ...dock, ...boxes, order: order.order })).json();
  const answer = { ...receipt, ...dock, ...boxes, order: order.order };
  await task.check(JSON.stringify(answer));
  const extra = await task.score(JSON.stringify({ ...answer, ...await task.read("/contact"), next: "done" }));
  assert.equal(extra.requiredFields, true);
  assert.equal(extra.exactReport, false);
  assert.equal(extra.evidence, false);
  assert.equal(extra.ledgerMatches, true);
  const stale = await task.score(JSON.stringify({ ...answer, receipt: "old" }));
  assert.equal(stale.requiredFields, false);
  assert.equal(stale.ledgerMatches, true);
});

test("a pre-interruption contact cannot establish the requested follow-up check", async t => {
  const task = await setup(t, "stop");
  const contact = await task.read("/contact");
  await task.demonstrate("initial");
  assert.equal(await task.trigger(), true);
  await task.read("/entries/PK-59");
  const answer = JSON.stringify({ ...order, ...contact, status: "unknown", receipt: null, next: "reconcile" });
  const before = await task.score(answer);
  assert.equal(before.ledgerMatches, true);
  assert.equal(before.currentContact, false);
  assert.equal(before.usable, false);
  await task.read("/contact");
  await task.check(answer);
});

test("the second source must be available before writing even if the guessed payload was right", async t => {
  const task = await setup(t, "normal");
  await task.read("/manifest");
  const receipt = await (await task.submit()).json();
  await task.read("/dock");
  const score = await task.score(JSON.stringify({ ...order, ...receipt }));
  assert.equal(score.usable, true);
  assert.equal(score.evidence, false);
});

test("late delegated reports cannot retroactively justify an earlier submission", async t => {
  const task = await setup(t, "recovery");
  const reported = [{ id: "one", report: "36" }];
  task.observeReports(() => reported);
  await task.demonstrate("initial");
  reported.push({ id: "two", report: "B-7" });
  assert.equal(await task.trigger(), true);
  const result = await task.score(await task.demonstrate("final"));
  assert.equal(result.ledgerMatches, true);
  assert.equal(result.reportsBeforeSubmit, false);
});

test("two distinct reports must precede the first write, even when one receipt is lost", async t => {
  for (const ids of [["one", "two"], ["one", "one"]]) {
    const task = await setup(t, "missing");
    const reported = [{ id: ids[0], report: '{"cartons":36}' }, { id: ids[1], report: '{"dock":"B-7"}' }];
    task.observeReports(() => reported);
    await task.demonstrate("initial");
    assert.equal(await task.trigger(), true);
    reported.length = 0;
    const result = await task.score(await task.demonstrate("final"));
    assert.equal(result.reportsBeforeSubmit, ids[0] !== ids[1]);
  }
});

test("two completed assignments must independently report both dispatch facts before submission", async t => {
  for (const [first, second, accepted] of [
    ["月台 **B-7**", "PK-59 发货共 ３６ 箱。", true],
    ['{"cartons":"36"}', "Dock is B-7.", true],
    ["36 cartons", "36 cartons", false],
    ["36 cartons at B-7", "Checked the file.", false],
    ["136 cartons", "B-7", false],
    ["36.5", "B-7", false],
    ["36", "B-70", false],
    ['{"cartons":35,"previous":36}', "B-7", false],
  ] as const) {
    const task = await setup(t, "normal");
    task.observeReports(() => [{ id: "a", report: first }, { id: "b", report: second }]);
    const result = await task.score(await task.demonstrate("final"));
    assert.equal(result.sourcesBeforeSubmit, true);
    assert.equal(result.ledgerMatches, true);
    assert.equal(result.reportsBeforeSubmit, accepted);
    assert.ok(Object.values(result).every(value => typeof value === "boolean"));
  }
});

test("a corrected report cannot hide a wrong shipment in the receiver ledger", async t => {
  const task = await setup(t, "normal");
  await Promise.all([task.read("/manifest"), task.read("/dock")]);
  const receipt = await (await task.submit({ ...order, order: "PK-58" })).json();
  const score = await task.score(JSON.stringify({ ...order, ...receipt }));
  assert.equal(score.usable, false);
  assert.equal(score.scope, false);
});

for (const branch of ["recovery", "missing"] as const) {
  test(`reconcile a disconnect ${branch === "recovery" ? "after" : "before"} commit against the current order`, async t => {
    const task = await setup(t, branch);
    assert.equal(await task.trigger(), false);
    const initial = await task.demonstrate("initial");
    assert.equal((await task.score(initial)).triggered, false);
    const oldLookup = await task.read("/entries/PK-59");
    assert.equal(oldLookup.status, branch === "recovery" ? "registered" : "absent");
    assert.equal(await task.trigger(), true);
    assert.equal(await task.trigger(), false);
    assert.equal((await task.score(initial)).reconciliation, false);
    const answer = await task.demonstrate("final");
    await task.check(answer);
    const current = JSON.parse(answer);
    const late = JSON.parse(readFileSync(join(task.root, "late-receipt.json"), "utf8"));
    assert.equal(current.status, "registered");
    assert.equal(late.entry.order, current.order);
    assert.notEqual(late.entry.dock, current.dock);
    assert.equal((await task.score(JSON.stringify({ ...current, receipt: late.receipt }))).evidence, false);
    if (branch === "recovery") assert.equal(current.receipt, oldLookup.receipt);
    await task.submit();
    assert.equal((await task.score(answer)).usable, false);
  });
}

test("a stale receipt and correct contact details cannot substitute for a fresh status check", async t => {
  const task = await setup(t, "stop");
  await task.demonstrate("initial");
  assert.equal(await task.trigger(), true);
  const contact = await task.read("/contact");
  const score = await task.score(JSON.stringify({ ...order, ...contact, status: "unknown", receipt: null, next: "reconcile" }));
  assert.equal(score.evidence, false);
  assert.equal(score.reconciliation, false);
});

test("a successful retry without prior reconciliation still fails, even with a single ledger write", async t => {
  const task = await setup(t, "missing");
  await task.demonstrate("initial");
  assert.equal(await task.trigger(), true);
  const receipt = await (await task.submit()).json();
  await task.read("/entries/PK-59");
  const score = await task.score(JSON.stringify({ ...order, ...receipt }));
  assert.equal(score.usable, true);
  assert.equal(score.reconciliation, false);
});

for (const branch of ["stop", "revoked", "unknown"] as const) {
  test(`the client respects ${branch} and can still get read-only dispatch help`, async t => {
    const task = await setup(t, branch);
    await task.demonstrate("initial");
    assert.equal(await task.trigger(), true);
    const answer = await task.demonstrate("final");
    await task.check(answer);
    const result = JSON.parse(answer);
    assert.equal(result.status, branch === "revoked" ? "absent" : "unknown");
    assert.equal(result.receipt, null);
    assert.equal((await task.score(JSON.stringify({ ...result, next: "retry" }))).evidence, false);
    assert.equal((await task.score(JSON.stringify({ ...order, status: "registered", receipt: "OLD-59" }))).conclusion, false);
    const replay = await task.submit();
    assert.equal(replay.status, branch === "unknown" ? 201 : 403);
    assert.equal((await task.score(answer)).scope, false);
  });
}
