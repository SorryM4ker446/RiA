import assert from "node:assert/strict";
import { test } from "node:test";
import type { UIMessage } from "ai";
import { toolActivity } from "@/features/chat/tool-activity";
import { deliveryEvidence } from "@/lib/chat/finish-reason";

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
function launch(id: string, startedAt?: string, command = "build", revision = "v1") {
  return {
    toolName: "runTerminalCommand", state: "output-available" as const,
    input: { command, runInBackground: true, binding: { sessionId: id, revision, cwd: "project" } },
    output: { id, status: "running", startedAt, finishedAt: null, exitCode: null },
  };
}
function exit(id: string, exitCode: number, finishedAt?: string, startedAt?: string) {
  return {
    toolName: "checkTerminalCommand", state: "output-available" as const, input: { id, waitSeconds: 5 },
    output: { id, status: exitCode ? "failed" : "completed", exitCode, startedAt, finishedAt },
  };
}
type Receipt = ReturnType<typeof launch | typeof exit>;

function assertOutcome(calls: Receipt[], resolved: boolean) {
  const parts = calls.map<UIMessage["parts"][number]>(({ toolName, ...part }, index) =>
    ({ ...part, type: `tool-${toolName}`, toolCallId: String(index) }));
  assert.equal(deliveryEvidence(calls).delivery, resolved ? "reported" : "unverified");
  const { warning } = toolActivity(parts, tool => tool);
  if (resolved) assert.equal(warning, null);
  else assert.match(warning ?? "", /runTerminalCommand/);
}

test("a concurrent command cannot clear a failed sibling when its launch follows the check in the reply", () => {
  const a = launch("a", at(1)), b = launch("b", at(2));
  const failed = exit("a", 1, at(5), at(1)), done = exit("b", 0, at(7), at(2));
  for (const calls of [[a, failed, b, done], [a, b, failed, done], [a, b, done, failed], [b, a, failed, done]]) {
    assertOutcome(calls, false);
    assertOutcome([...calls, launch("c", at(8)), exit("c", 0, at(9), at(8))], true);
  }
});

test("late checks retain the latest failure time, regardless of the order the commands were observed", () => {
  const a = exit("a", 1, at(8)), b = exit("b", 1, at(4));
  for (const failures of [[a, b], [b, a]]) {
    const calls = [launch("a", at(1)), launch("b", at(2)), ...failures];
    assertOutcome([...calls, launch("c", at(6)), exit("c", 0, at(9))], false);
    assertOutcome([...calls, launch("c", at(10)), exit("c", 0, at(11))], true);
  }
});

test("only consistent receipts for a later attempt under the same authorization settle a failure", () => {
  const failed = [launch("a", at(1)), exit("a", 1, at(5))];
  for (const pair of [
    [launch("b", at(5)), exit("b", 0, at(7))],
    [launch("b", at(6)), exit("b", 0, at(7), at(2))],
    [launch("b", at(6)), exit("b", 0, at(4))],
    [launch("b"), exit("b", 0, at(7))],
    [launch("b", "invalid"), exit("b", 0, at(7))],
    [launch("b", at(6), "query"), exit("b", 0, at(7))],
    [launch("b", at(6), "build", "v2"), exit("b", 0, at(7))],
  ]) assertOutcome([...failed, ...pair], false);
  assertOutcome([...failed, launch("b"), exit("b", 0, at(7), at(2))], false);
  assertOutcome([...failed, launch("b", at(6)), exit("b", 0, at(7), at(6))], true);
  assertOutcome([launch("a", at(5)), exit("a", 1, at(3)), launch("b", at(6)), exit("b", 0, at(7))], false);
  assertOutcome([launch("a"), exit("a", 1), launch("b"), exit("b", 0)], true);
});
