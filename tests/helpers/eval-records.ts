import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const EVAL_PLAN = "eval-plan";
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

export function appendEval(event: Record<string, unknown>) {
  const file = resolve(process.env.RIA_EVAL_OUT ?? ".desktop-data/eval/latest.jsonl");
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify({ ...event, at: new Date().toISOString() }) + "\n");
}
