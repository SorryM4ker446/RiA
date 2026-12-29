import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const EVAL_PLAN = "eval-plan";
export const EVAL_UNAVAILABLE = "eval-unavailable";
export function unavailableEvaluation(scenario: string, run: number, reason: string) {
  return { type: EVAL_UNAVAILABLE, description: JSON.stringify({ scenario, run, reason }) };
}

export function plan(repeats: number, ...scenarios: string[]) {
  if (!Number.isSafeInteger(repeats) || repeats <= 0) throw new Error("RIA_EVAL_REPEATS must be a positive integer");
  return { annotation: { type: EVAL_PLAN, description: JSON.stringify({ repeats, scenarios }) } };
}

export function groupId(testId: string, index: number, retry: number) {
  return `${process.env.RIA_E2E_RUN_ID}/${testId}/${index}/${retry}`;
}

export function attemptId(group: string, scenario: string, run: number) {
  return `${group}/${scenario}/${run}`;
}

// Only a planned attempt without a start is safe to run after interruption.
// A new suite and retry have different IDs, but they must not spend again
// for the same Playwright repetition, scenario and round.
export function remainingEvaluations(env: NodeJS.ProcessEnv = process.env) {
  const source = env.RIA_EVAL_RESUME_FROM;
  if (!source) return;
  const target = resolve(env.RIA_EVAL_OUT ?? ".desktop-data/eval/latest.jsonl");
  if (resolve(source).toLowerCase() === target.toLowerCase()) throw new Error("Keep the earlier evaluation log separate from the new results");
  const planned = new Set<string>(), excluded = new Set<string>();
  let suite: string | undefined;
  for (const line of readFileSync(source, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const item = JSON.parse(line);
    if (item.event === "suite") {
      if (suite || !item.suiteId || item.provider !== env.RIA_REAL_PROVIDER || item.model !== env.RIA_REAL_MODEL
        || (item.imageModel ?? "") !== (env.RIA_REAL_IMAGE_MODEL ?? "")) throw new Error("Resume from one matching provider and model suite");
      suite = item.suiteId;
      continue;
    }
    if (item.event === "test-end" && item.unavailable === undefined) continue;
    const [owner, test, index, retry] = String(item.group).split("/");
    if (!suite || owner !== suite || !test || !/^\d+$/.test(index) || !/^\d+$/.test(retry)) throw new Error("Invalid evaluation history");
    // A missing dependency in an expired workspace cannot be recovered by
    // another worker. Keep its attempt unstarted in the original report.
    if (item.event === "test-end") {
      if (!Array.isArray(item.unavailable)) throw new Error("Invalid evaluation history");
      for (const { scenario, run, reason } of item.unavailable) {
        const key = JSON.stringify([test, Number(index), scenario, run]);
        if (!planned.has(key) || typeof reason !== "string" || !reason) throw new Error("Invalid unavailable evaluation");
        excluded.add(key);
      }
      continue;
    }
    if (!item.scenario || !Number.isSafeInteger(item.run) || item.run < 1
      || item.attemptId !== attemptId(item.group, item.scenario, item.run)
      || !["planned", "started", "finished"].includes(item.event)) throw new Error("Invalid evaluation history");
    const key = JSON.stringify([test, Number(index), item.scenario, item.run]);
    (item.event === "planned" ? planned : excluded).add(key);
  }
  if (!planned.size) throw new Error("No planned evaluations to resume");
  return (test: string, index: number, scenario: string, run: number) => {
    const key = JSON.stringify([test, index, scenario, run]);
    return planned.has(key) && !excluded.has(key);
  };
}

function appendRecord(event: Record<string, unknown>, suffix: string) {
  const file = resolve(process.env.RIA_EVAL_OUT ?? ".desktop-data/eval/latest.jsonl") + suffix;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify({ ...event, at: new Date().toISOString() }) + "\n");
}

export function appendEval(event: Record<string, unknown>) {
  appendRecord(event, "");
}

export function appendReportAnswer(event: Record<string, unknown>) {
  appendRecord(event, ".reports.jsonl");
}
