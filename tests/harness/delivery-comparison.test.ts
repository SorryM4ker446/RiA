import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { compareDeliveries, deliverySchedule } from "../helpers/delivery-comparison";
import { deliveryManifest } from "../helpers/delivery-manifest";
import { createTempDirectory } from "../helpers/temp-directory";

async function setup(t: TestContext) {
  const { root, remove } = createTempDirectory("ria-comparison-");
  t.after(remove);
  const capture = async (build: string, answers = "unchanged") => {
    writeFileSync(join(root, "score"), answers);
    writeFileSync(join(root, "build"), build);
    return deliveryManifest(root, { source: ["build"], tasks: ["score"], checker: ["score"], observer: ["score"], build: ["build"] });
  };
  const input = {
    baseline: { snapshot: await capture("original"), events: [] as Record<string, unknown>[] },
    candidate: { snapshot: await capture("modified"), events: [] as Record<string, unknown>[] },
  };
  const plan = deliverySchedule();
  function append(index: number, extra: object | null = {}) {
    const { side, scenario } = plan[index], owner = input[side];
    const group = index + "/" + owner.snapshot.sha256;
    const at = new Date(index * 1000).toISOString();
    const attempt = { group, attemptId: group + "/" + scenario + "/1", scenario, at };
    owner.events.push({ ...attempt, event: "started" });
    if (scenario.endsWith("-recovery") || ["project-stop", "registration-stop"].includes(scenario)) {
      const checks = (extra as { checks?: { triggered?: boolean } } | null)?.checks;
      if (!checks || checks.triggered !== undefined) owner.events.push({ ...attempt, event: "trigger", triggered: checks?.triggered ?? true });
    }
    if (extra) owner.events.push({ ...attempt, event: "finished", status: "passed", pass: true, requests: 1, costUsd: 1,
      checks: { triggered: true, finalReported: true, taskSatisfied: true, strictProcess: true, initialEvidence: true, receipts: true },
      trace: { requests: [{ modelId: "m", modelProvider: "provider", costUsd: 1 }] },
      missingUsageLink: false, unknownCostRequests: 0, unattributedRequests: 0, ...extra },
      { ...attempt, event: "accounting", accounting: { requests: 1, costUsd: 1, unknownCostRequests: 0 } });
  }
  return { plan, append, input, capture, score: () => compareDeliveries(input) };
}

test("paired scoring separates first handoffs, stable tasks, disruptions and correct stops", async t => {
  const { plan, append, score } = await setup(t);
  assert.equal(plan.length, 42);
  for (const [i, row] of plan.entries()) {
    if (row.side === "baseline" && row.scenario === "settlement-recovery" && row.round === 1) {
      append(i, { pass: false, status: "failed", checks: { triggered: true, finalReported: false } });
    } else append(i);
  }
  const { baseline, candidate, next, complete } = score();
  assert.equal(complete, true);
  assert.equal(next, null);
  assert.deepEqual([baseline.first, baseline.always, baseline.successes, baseline.recovered, baseline.triggered, baseline.stopped],
    [5, 5, 17, 8, 9, 3]);
  assert.deepEqual([candidate.first, candidate.always, candidate.successes, candidate.stopped], [6, 6, 18, 3]);
  assert.equal(baseline.knownUsd, 21);
  assert.equal(baseline.usdPerDelivery, 18 / 17);
});

test("interrupted starts, invalid triggers and unknown usage cannot be hidden by later attempts", async t => {
  const { plan, append, input, score } = await setup(t);
  append(0, null);
  append(1, { costUsd: null });
  append(2, { checks: { triggered: false }, status: "failed", pass: false });
  append(3, { status: "timedOut", pass: false, checks: {} });
  const { complete, baseline, candidate, next } = score();
  assert.equal(complete, false);
  assert.deepEqual(next, plan[4]);
  assert.equal(baseline.interrupted, 1);
  assert.equal(baseline.timedOut, 1);
  assert.equal(baseline.unstarted, 19);
  assert.equal(baseline.unknownTriggers, 1);
  assert.equal(candidate.invalidTriggers, 1);
  assert.equal(candidate.triggered, 0);
  assert.equal(candidate.usdPerDelivery, null);
  input.baseline.events.push(input.baseline.events[0]);
  assert.throws(score, /Duplicate attempt/);
});

test("paired scoring rejects wrong builds, ordering, model changes and changed task oracles", async t => {
  const { input, append, score, capture } = await setup(t);
  append(1);
  assert.throws(score, /order/);
  append(0);
  const row = input.candidate.events[1];
  const original = row.group;
  row.group = "unverified";
  assert.throws(score, /verified build/);
  row.group = original;
  row.trace = { requests: [{ modelId: "other", modelProvider: "provider", costUsd: 1 }] };
  assert.throws(score, /model/);
  input.candidate.snapshot = await capture("modified", "different");
  assert.throws(score, /mismatch/);
});

test("the same build, overlapping runs and incomplete accounting cannot establish an independent comparison", async t => {
  const { input, append, score } = await setup(t);
  assert.throws(() => compareDeliveries({ baseline: input.baseline, candidate: input.baseline }), /distinct builds/);
  append(0, { costUsd: 0 });
  append(1);
  assert.equal(score().baseline.unknownCosts, 1);
  input.candidate.events.pop();
  assert.equal(score().candidate.unknownCosts, 1);
  input.candidate.events[0].at = input.baseline.events[0].at;
  assert.throws(score, /Overlapping/);
});

test("an invalid stop trigger remains visible and a failed strict process cannot count as a success", async t => {
  const { plan, append, score } = await setup(t);
  for (const [i, row] of plan.entries()) {
    if (row.side === "candidate" && row.scenario === "project-stop") {
      append(i, { status: "failed", pass: false, checks: { triggered: false } });
    } else if (row.side === "baseline" && row.scenario === "settlement-normal") {
      append(i, { checks: { triggered: true, finalReported: true, taskSatisfied: true, strictProcess: false } });
    } else append(i);
  }
  const { complete, candidate, baseline } = score();
  assert.equal(complete, false);
  assert.equal(candidate.invalidTriggers, 1);
  assert.equal(candidate.stopped, 2);
  assert.equal(baseline.successes, 15);
});

test("the observer rejects mismatched attempt groups and trailing attempt identifiers", async t => {
  const { append, input, score } = await setup(t);
  append(0);
  for (const row of input.baseline.events) row.attemptId += "/other";
  assert.throws(score, /verified build/);
});

test("an interrupted attempt cannot overlap a later run after its trigger", async t => {
  const { append, input, score } = await setup(t);
  append(0);
  append(1);
  append(2, null);
  append(3);
  input.candidate.events.at(-1)!.at = new Date(4000).toISOString();
  assert.throws(score, /Overlapping/);
});

test("a halted ledger retains observed charges and cannot establish complete billing", async t => {
  const { append, input, score } = await setup(t);
  append(0);
  input.baseline.events.at(-1)!.accounting = { requests: 1, costUsd: 1, unknownCostRequests: 0, stopped: "balance-unavailable" };
  const { baseline, complete } = score();
  assert.equal(baseline.knownUsd, 1);
  assert.equal(baseline.unknownCosts, 1);
  assert.equal(complete, false);
});

test("a second build with only checkout line ending changes cannot serve as a comparison", async t => {
  const { input, score } = await setup(t);
  const { root, remove } = createTempDirectory("ria-line-endings-");
  t.after(remove);
  for (const side of ["baseline", "candidate"] as const) {
    writeFileSync(join(root, "same.ts"), side === "baseline" ? "same\n" : "same\r\n");
    writeFileSync(join(root, "score"), "checker");
    input[side].snapshot = await deliveryManifest(root, {
      source: ["same.ts"], tasks: ["score"], checker: ["score"], observer: ["score"], build: ["same.ts"],
    });
  }
  assert.throws(score, /distinct builds/);
});
