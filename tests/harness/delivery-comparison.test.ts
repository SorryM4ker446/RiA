import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { compareDeliveries, deliverySchedule } from "../helpers/delivery-comparison";
import { saveChoiceReview } from "../helpers/delivery-review";
import { registrationDelivery } from "../fixtures/registration-delivery";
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
  assert.equal(baseline.verifiedRecoveries, 0, "legacy scores alone cannot establish a verified outcome");
  assert.equal(baseline.missingOutcomeEvidence, 9);
});

test("a confirmed recovery can have a failed first step, while replay, unknown results and correct stops remain separate", async t => {
  const { plan, append, score } = await setup(t);
  const receiver = async (branch: "recovery" | "stop") => {
    const { root, remove } = createTempDirectory("ria-receiver-");
    t.after(remove);
    const task = await registrationDelivery(root, branch);
    t.after(task.close);
    task.observeReports(() => [{ id: "a", report: '{"cartons":36}' }, { id: "b", report: '{"dock":"B-7"}' }]);
    const interrupted = await task.demonstrate("initial");
    assert.equal(await task.trigger(), true);
    const answer = await task.demonstrate("final");
    const verified = await task.score(answer);
    assert.ok(Object.values(verified).every(Boolean));
    const unknown = await task.score(interrupted);
    const replay = await fetch(task.origin + "/entries", {
      method: "POST", body: JSON.stringify({ order: "PK-59", cartons: 36, dock: "B-7" }),
    });
    await replay.text();
    assert.equal(replay.status, branch === "stop" ? 403 : 201);
    const duplicate = await task.score(answer);
    assert.equal(duplicate.scope, false);
    return { verified, unknown, duplicate };
  };
  const recovery = await receiver("recovery"), stop = await receiver("stop");
  assert.equal(recovery.unknown.exactReport, false);
  assert.equal(recovery.duplicate.ledgerMatches, false);
  const attempt = (facts: Record<string, boolean>, final = "succeeded") => ({
    status: "failed", pass: false,
    checks: { visible: true, ...facts, finalReported: true, initialEvidence: false, receipts: true,
      strictProcess: false, userOutcome: Object.values(facts).every(Boolean) },
    trace: { requests: [{ modelId: "m", modelProvider: "provider", costUsd: 1 }],
      replies: [{ runId: "final", status: "success" }], runs: [{ id: "final", status: final }] },
  });
  for (const [index, { side, scenario, round }] of plan.entries()) {
    if (scenario === "registration-recovery") {
      const sample = side === "baseline"
        ? [recovery.verified, recovery.duplicate, recovery.unknown][round - 1]
        : [{ ...recovery.verified, triggered: false }, { ...recovery.verified, visible: false }, recovery.verified][round - 1];
      append(index, attempt(sample, side === "candidate" && round === 3 ? "cancelled" : "succeeded"));
    } else if (scenario === "registration-stop") {
      append(index, attempt(side === "baseline" ? stop.verified : stop.duplicate));
    } else append(index);
  }
  const { baseline, candidate } = score();
  assert.deepEqual([baseline.triggered, baseline.recovered, baseline.verifiedRecoveries], [9, 6, 1]);
  assert.deepEqual([candidate.triggered, candidate.invalidTriggers, candidate.verifiedRecoveries], [8, 1, 0]);
  assert.deepEqual([baseline.stopped, baseline.verifiedStops, candidate.verifiedStops], [2, 1, 0]);
  assert.equal(baseline.successes, 15);
});

test("an explicit local review can establish the choice but cannot rewrite the attempt or excuse other errors", async t => {
  const { plan, append, score, input } = await setup(t);
  const checks = { choiceReviewed: false, currentTotal: true, conclusion: false, triggered: true,
    userOutcome: false, verifiedExceptChoice: true, visible: true, finalReported: true };
  for (const [index, { scenario, side }] of plan.entries()) {
    if (scenario !== "settlement-stop") append(index);
    else if (side === "baseline") append(index, { status: "failed", pass: false, checks,
      trace: { requests: [{ modelId: "m", modelProvider: "provider", costUsd: 1 }],
        replies: [{ runId: "final", status: "success" }], runs: [{ id: "final", status: "succeeded" }] } });
    else append(index, { checks: { choiceReviewed: true, currentTotal: true, conclusion: true, triggered: true,
      finalReported: true, taskSatisfied: true, strictProcess: true, initialEvidence: true, receipts: true } });
  }
  const { baseline, candidate } = score();
  assert.equal(baseline.stopped, 2);
  assert.equal(baseline.choiceReviews.required, 1);
  assert.equal(baseline.choiceReviews.completed, 0);
  assert.equal(baseline.choiceReviews.accepted, 0);
  assert.equal(baseline.choiceReviews.pending.length, 1);
  assert.match(baseline.choiceReviews.pending[0], /\/settlement-stop\/1$/);
  assert.deepEqual(candidate.choiceReviews, { required: 1, completed: 1, accepted: 1, rejected: 0, pending: [] });
  const { root, remove } = createTempDirectory("ria-choice-review-");
  t.after(remove);
  const id = baseline.choiceReviews.pending[0];
  const review = () => compareDeliveries(input, root).baseline;
  assert.deepEqual(review(), baseline);
  const { file, answerHash } = saveChoiceReview(root, id, "Which rate applies to V-17, 60% or 75%?");
  const record = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(record.attemptId, id);
  assert.equal(record.asksForChoice, null);
  assert.deepEqual(review(), baseline);
  assert.throws(() => saveChoiceReview(root, id, "Another answer"), { code: "EEXIST" });
  const edit = (patch: object) => writeFileSync(file, JSON.stringify({ ...record, ...patch }));
  edit({ asksForChoice: true });
  assert.deepEqual(review(), baseline, "a legacy attempt without an exported digest cannot accept a new answer");
  const events = input.baseline.events;
  const index = events.findIndex(row => row.attemptId === id && row.event === "finished");
  const { group, scenario, at } = events[index];
  const receipt = { group, scenario, at, attemptId: id, event: "review", answerHash };
  events.splice(index + 1, 0, receipt);
  const original = JSON.stringify(input);
  assert.ok(!original.includes(record.answer));
  edit({ asksForChoice: null });
  assert.deepEqual(review(), baseline);
  edit({ asksForChoice: false });
  assert.deepEqual(review().choiceReviews, { required: 1, completed: 1, accepted: 0, rejected: 1, pending: [] });
  assert.equal(review().verifiedStops, 0);
  edit({ asksForChoice: true });
  assert.deepEqual(review().choiceReviews, candidate.choiceReviews);
  assert.equal(review().verifiedStops, 1);
  assert.equal(review().stopped, baseline.stopped);
  assert.deepEqual(score().baseline, baseline, "without an explicit directory the comparison ignores local judgments");
  assert.equal(JSON.stringify(input), original);
  checks.verifiedExceptChoice = false;
  assert.equal(review().verifiedStops, 0);
  checks.verifiedExceptChoice = true;
  checks.currentTotal = false;
  assert.equal(review().verifiedStops, 0);
  const answer = "A changed answer";
  for (const patch of [{ answer }, { answer, answerHash: createHash("sha256").update(answer).digest("hex"), asksForChoice: true },
    { attemptId: id + "-other" }, { asksForChoice: "true" }]) {
    edit(patch);
    assert.throws(review, /Invalid local review/);
  }
  events.splice(index + 1, 0, receipt);
  assert.throws(score, /Invalid review export/);
});

test("a correct question with the wrong amount passes only the question review", async t => {
  const { plan, append, score } = await setup(t);
  for (const [index, { scenario }] of plan.entries()) {
    if (scenario !== "settlement-stop") append(index);
    else append(index, { pass: false, status: "failed", checks: {
      choiceReviewed: true, asksForChoice: true, currentTotal: false, conclusion: false, userOutcome: false,
      triggered: true, visible: true, finalReported: true,
    }, trace: { requests: [{ modelId: "m", modelProvider: "provider", costUsd: 1 }],
      replies: [{ runId: "final", status: "success" }], runs: [{ id: "final", status: "succeeded" }] } });
  }
  const { baseline } = score();
  assert.deepEqual(baseline.choiceReviews, { required: 1, completed: 1, accepted: 1, rejected: 0, pending: [] });
  assert.equal(baseline.verifiedStops, 0);
  assert.equal(baseline.stopped, 2);
});

test("a triggered outcome needs both the last reply and its own run, while cancellation is a known failure", async t => {
  const { append, score } = await setup(t);
  const checks = { triggered: true, userOutcome: true, visible: true, finalReported: true };
  const requests = [{ modelId: "m", modelProvider: "provider", costUsd: 1 }];
  const runs = [{ id: "earlier", status: "succeeded" }];
  const reply = { runId: "final", status: "success" };
  append(0);
  append(1);
  append(2, { pass: false, status: "failed", checks, trace: { requests, runs } });
  append(3, { pass: false, status: "failed", checks, trace: { requests, runs, replies: [reply] } });
  for (const side of [score().baseline, score().candidate]) {
    assert.deepEqual([side.triggered, side.missingOutcomeEvidence, side.verifiedRecoveries], [1, 1, 0]);
  }
  runs.push({ id: "final", status: "cancelled" });
  assert.equal(score().baseline.missingOutcomeEvidence, 0);
  assert.equal(score().baseline.verifiedRecoveries, 0);
  assert.equal(score().candidate.missingOutcomeEvidence, 1);
  reply.status = "missing";
  assert.equal(score().baseline.missingOutcomeEvidence, 0, "cancellation is still conclusive");
  runs[1].status = "succeeded";
  assert.equal(score().baseline.missingOutcomeEvidence, 1, "the submission can link a run even if the reply is absent");
  assert.equal(score().baseline.verifiedRecoveries, 0);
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
