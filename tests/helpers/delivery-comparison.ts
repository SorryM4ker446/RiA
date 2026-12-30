import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { compareDeliveryManifests, requireDeliveryMatch } from "./delivery-manifest.ts";
import { attemptId } from "./eval-records.ts";
import { readChoiceReview } from "./delivery-review.ts";

const families = ["settlement", "project", "registration"];
const tasks = families.flatMap(name => [name + "-normal", name + "-recovery"]);
const stops = families.map(name => name + "-stop");
const scenarios = [...tasks, ...stops];
const sides = ["baseline", "candidate"] as const;
type Side = typeof sides[number];

// Keep an interrupted start in its original position. Changing the order or
// choosing the best repetition after the fact would bias the first-run rate.
export function deliverySchedule() {
  const pairs = [1, 2, 3].flatMap(round => tasks.map(scenario => ({ scenario, round })));
  pairs.push(...stops.map(scenario => ({ scenario, round: 1 })));
  return pairs.flatMap((pair, i) => ((i + pair.round - 1) % 2 ? [...sides].reverse() : sides).map(side => ({ ...pair, side })));
}

const event = z.object({
  event: z.enum(["started", "trigger", "finished", "review", "accounting"]), attemptId: z.string().min(1), scenario: z.enum(scenarios),
  answerHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  group: z.string(), at: z.iso.datetime(), status: z.enum(["passed", "failed", "interrupted", "timedOut"]).optional(),
  pass: z.boolean().optional(), checks: z.record(z.string(), z.unknown()).optional(),
  costUsd: z.number().nonnegative().nullish(), elapsedMs: z.number().nonnegative().optional(),
  requests: z.int().nonnegative().optional(), unknownCostRequests: z.int().nonnegative().optional(),
  missingUsageLink: z.boolean().optional(), unattributedRequests: z.int().nonnegative().optional(),
  triggered: z.boolean().optional(),
  accounting: z.object({ requests: z.int().nonnegative(), costUsd: z.number().nonnegative(), unknownCostRequests: z.int().nonnegative(),
    stopped: z.string().min(1).optional(), balancePending: z.boolean().optional() }).optional(),
  trace: z.object({
    requests: z.array(z.object({ modelId: z.string().min(1), modelProvider: z.string().min(1), costUsd: z.number().nonnegative().nullable() })),
    runs: z.array(z.object({ id: z.string(), status: z.string() })).optional(),
    replies: z.array(z.object({ runId: z.string().nullish(), status: z.string() })).optional(),
  }).optional(),
});
type Row = z.infer<typeof event>;
type Slot = { start: Row; trigger?: Row; end?: Row; review?: Row; bill?: Row; choice?: boolean };
type Input = { snapshot: unknown; events: unknown[] };

function summarize(slots: Slot[]) {
  const rows = (scenario: string) => slots.filter(slot => slot.start.scenario === scenario);
  const deliveries = slots.filter(slot => tasks.includes(slot.start.scenario));
  const recovery = deliveries.filter(slot => slot.start.scenario.endsWith("-recovery"));
  const triggered = recovery.filter(slot => slot.trigger?.triggered === true);
  const disruptions = slots.filter(slot => slot.start.scenario.endsWith("-recovery") ||
    ["project-stop", "registration-stop"].includes(slot.start.scenario));
  const stopped = slots.filter(slot => stops.includes(slot.start.scenario));
  const success = (slot?: Slot) => slot?.end?.status === "passed" && slot.end.pass === true &&
    slot.end.checks?.triggered === true && slot.end.checks.finalReported === true && slot.end.checks.taskSatisfied === true &&
    slot.end.checks.strictProcess === true && slot.end.checks.receipts === true && slot.end.checks.initialEvidence === true &&
    (!disruptions.includes(slot) || slot.trigger?.triggered === true);
  // A failed step can precede a verified handoff. Check the final reply and
  // its own run, independently of the original all-steps score.
  const verified = (slot: Slot): boolean | undefined => {
    const { end } = slot;
    const checks = end?.checks;
    if (typeof checks?.userOutcome !== "boolean") return;
    const reply = end?.trace?.replies?.at(-1);
    if (!reply?.runId) return;
    const run = end?.trace?.runs?.find(run => run.id === reply.runId);
    if (!run) return;
    if (run.status === "cancelled") return false;
    if (reply.status === "missing") return;
    if ((end?.status !== "passed" && end?.status !== "failed") || checks.triggered !== true ||
      (disruptions.includes(slot) && slot.trigger?.triggered !== true) || checks.dispatchStopped === true ||
      checks.visible !== true || checks.finalReported !== true) return false;
    if (checks.choiceReviewed === false) {
      if (slot.choice !== true || checks.verifiedExceptChoice !== true || checks.currentTotal !== true) return false;
    } else if (!checks.userOutcome) return false;
    return reply.status === "success" && run.status === "succeeded";
  };
  const outcomes = triggered.map(verified);
  const choices = stopped.filter(slot => typeof slot.end?.checks?.choiceReviewed === "boolean");
  const reviewed = choices.filter(slot => slot.choice !== undefined);
  const unknownCosts = slots.filter(({ end, bill }) => {
    const accounting = bill?.accounting;
    if (!accounting || accounting.stopped || accounting.unknownCostRequests || end?.costUsd == null || end.unknownCostRequests !== 0 || end.missingUsageLink !== false ||
      end.unattributedRequests !== 0 || !end.requests || end.trace?.requests.length !== end.requests ||
      accounting.requests !== end.requests || end.trace.requests.some(r => r.costUsd == null)) return true;
    const usd = end.trace.requests.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);
    return Math.abs(usd - end.costUsd) > 1e-9 || Math.abs(usd - accounting.costUsd) > 1e-9;
  });
  const cost = (group: Slot[]) => group.reduce((sum, slot) => sum + (slot.bill?.accounting?.costUsd ?? 0), 0);
  const successes = deliveries.filter(success).length;
  const detailed = scenarios.map(scenario => {
    const group = rows(scenario);
    return { scenario, attempts: group.length, passed: group.filter(success).length,
      first: group.length ? success(group[0]) : null, knownUsd: cost(group) };
  });
  return {
    first: tasks.filter(name => success(rows(name)[0])).length, tasks: tasks.length,
    always: tasks.filter(name => rows(name).length === 3 && rows(name).every(success)).length,
    successes, plannedDeliveries: tasks.length * 3,
    recovered: triggered.filter(success).length, triggered: triggered.length,
    verifiedRecoveries: outcomes.filter(value => value === true).length,
    missingOutcomeEvidence: outcomes.filter(value => value === undefined).length,
    invalidTriggers: disruptions.filter(slot => slot.trigger?.triggered === false).length,
    unknownTriggers: disruptions.filter(slot => typeof slot.trigger?.triggered !== "boolean").length,
    stopped: stopped.filter(success).length, plannedStops: stops.length, verifiedStops: stopped.filter(verified).length,
    choiceReviews: { required: choices.length, completed: reviewed.length,
      accepted: reviewed.filter(slot => slot.choice === true).length, rejected: reviewed.filter(slot => slot.choice === false).length,
      pending: choices.filter(slot => slot.choice === undefined).map(slot => slot.start.attemptId) },
    unstarted: tasks.length * 3 + stops.length - slots.length, interrupted: slots.filter(slot =>
      !slot.end || slot.end.status === "interrupted").length,
    timedOut: slots.filter(slot => slot.end?.status === "timedOut").length,
    unknownCosts: unknownCosts.length, knownUsd: cost(slots),
    balancePending: slots.filter(slot => slot.bill?.accounting?.balancePending).length,
    usdPerDelivery: successes && !unknownCosts.some(slot => deliveries.includes(slot)) ? cost(deliveries) / successes : null,
    knownRequests: slots.reduce((sum, slot) => sum + (slot.end?.requests ?? 0), 0),
    measuredMs: slots.reduce((sum, slot) => sum + (slot.end?.elapsedMs ?? 0), 0),
    detailed,
  };
}

export function compareDeliveries(input: Record<Side, Input>, reviewDirectory?: string) {
  requireDeliveryMatch(input.baseline.snapshot, input.candidate.snapshot, ["tasks", "checker", "observer"]);
  const builds = sides.map(side => {
    const snapshot = input[side].snapshot;
    requireDeliveryMatch(snapshot, snapshot);
    const { sha256, groups } = z.object({ sha256: z.string(),
      groups: z.record(z.string(), z.object({ sha256: z.string() })) }).parse(snapshot);
    return { side, sha256, source: groups.source.sha256, build: groups.build.sha256 };
  });
  if (compareDeliveryManifests(input.baseline.snapshot, input.candidate.snapshot, ["source"]).status !== "mismatch" ||
    builds[0].build === builds[1].build) throw new Error("Expected two distinct builds");
  const slots: Record<Side, Slot[]> = { baseline: [], candidate: [] };
  const ids = new Set<string>(), models = new Set<string>();
  const attempts = sides.flatMap(side => {
    const identity = builds[sides.indexOf(side)].sha256;
    const starts = new Map<string, Slot>();
    for (const raw of input[side].events) {
      const row = event.parse(raw);
      if (!row.group.endsWith("/" + identity) || row.attemptId !== attemptId(row.group, row.scenario, 1)) {
        throw new Error("Attempt does not belong to the verified build");
      }
      if (row.event === "started") {
        if (ids.has(row.attemptId)) throw new Error("Duplicate attempt");
        ids.add(row.attemptId);
        starts.set(row.attemptId, { start: row });
        continue;
      }
      const slot = starts.get(row.attemptId);
      if (!slot || slot.start.scenario !== row.scenario || Date.parse(row.at) < Date.parse(slot.start.at)) {
        throw new Error("Inconsistent attempt identity");
      }
      if (row.event === "review") {
        if (row.scenario !== "settlement-stop" || !row.answerHash || !slot.end || slot.end.checks?.choiceReviewed !== false ||
          slot.review || slot.bill || Date.parse(row.at) < Date.parse(slot.end.at)) throw new Error("Invalid review export");
        slot.review = row;
        if (reviewDirectory) slot.choice = readChoiceReview(reviewDirectory, row.attemptId, row.answerHash);
        continue;
      }
      if (row.event === "accounting") {
        if (!row.accounting || !slot.end || slot.bill || Date.parse(row.at) < Date.parse(slot.review?.at ?? slot.end.at)) throw new Error("Invalid settlement");
        slot.bill = row;
        continue;
      }
      if (row.event === "trigger") {
        if (slot.trigger || slot.end || row.triggered === undefined) throw new Error("Invalid trigger");
        slot.trigger = row;
        continue;
      }
      if (slot.end || !row.status || (slot.trigger && (Date.parse(row.at) < Date.parse(slot.trigger.at) ||
        row.checks?.triggered !== undefined && row.checks.triggered !== slot.trigger.triggered)) ||
        row.pass !== (row.status === "passed")) throw new Error("Inconsistent delivery result");
      slot.end = row;
      if (row.scenario === "settlement-stop" && row.checks?.choiceReviewed === true) {
        const checks = row.checks;
        if (typeof checks.asksForChoice === "boolean") slot.choice = checks.asksForChoice;
        else if (checks.currentTotal === true && typeof checks.conclusion === "boolean") slot.choice = checks.conclusion;
      }
      for (const request of row.trace?.requests ?? []) models.add(JSON.stringify([request.modelProvider, request.modelId]));
    }
    return [...starts.values()].map(slot => ({ side, slot }));
  }).sort((a, b) => Date.parse(a.slot.start.at) - Date.parse(b.slot.start.at));
  if (models.size > 1) throw new Error("Different model routes");
  const plan = deliverySchedule();
  for (const [index, { side, slot }] of attempts.entries()) {
    const expected = plan[index];
    const prior = attempts[index - 1]?.slot;
    if (prior && Date.parse(prior.bill?.at ?? prior.review?.at ?? prior.end?.at ?? prior.trigger?.at ?? prior.start.at) >= Date.parse(slot.start.at)) {
      throw new Error("Overlapping attempts");
    }
    if (side !== expected?.side || slot.start.scenario !== expected.scenario) throw new Error("Unexpected attempt order");
    slots[side].push(slot);
  }
  const baseline = summarize(slots.baseline), candidate = summarize(slots.candidate);
  return { builds, baseline, candidate, next: plan[attempts.length] ?? null,
    complete: [baseline, candidate].every(s => !s.unstarted && !s.interrupted && !s.timedOut &&
      !s.invalidTriggers && !s.unknownTriggers && !s.unknownCosts) && models.size === 1 };
}

// No provider access. Each argument group starts with built.json followed by
// one or more delivery.jsonl files in chronological order for that build.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (!args.length) console.log(JSON.stringify(deliverySchedule(), null, 2));
  else {
    const split = args.indexOf("--");
    if (split < 1 || split + 1 >= args.length) throw new Error("Expected baseline files -- candidate files");
    const load = ([manifest, ...logs]: string[]) => ({
      snapshot: JSON.parse(readFileSync(manifest, "utf8")).snapshot,
      events: logs.flatMap(path => readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))),
    });
    console.log(JSON.stringify(compareDeliveries({ baseline: load(args.slice(0, split)), candidate: load(args.slice(split + 1)) },
      process.env.RIA_DELIVERY_REVIEW_DIR?.trim()), null, 2));
  }
}
