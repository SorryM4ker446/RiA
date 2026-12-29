import type { FullConfig, Reporter, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import { spawnSync } from "node:child_process";
import { appendEval, attemptId, EVAL_PLAN, EVAL_UNAVAILABLE, groupId, remainingEvaluations } from "./eval-records";

// Register the filtered suite before the first worker starts. Even a killed worker
// cannot lose the unstarted repetitions or the attempt it had already opened.
export default class EvalReporter implements Reporter {
  private remaining?: ReturnType<typeof remainingEvaluations>;
  private register(test: TestCase, retry: number) {
    const description = test.annotations.find(item => item.type === EVAL_PLAN)?.description;
    if (!description) return;
    const group = groupId(test.id, test.repeatEachIndex, retry);
    const { repeats, scenarios } = JSON.parse(description) as { repeats: number; scenarios: string[] };
    for (let run = 1; run <= repeats; run++) {
      for (const scenario of scenarios) {
        if (this.remaining && (retry || !this.remaining(test.id, test.repeatEachIndex, scenario, run))) continue;
        appendEval({ event: "planned", group, scenario, run, attemptId: attemptId(group, scenario, run) });
      }
    }
  }

  onBegin(_config: FullConfig, suite: Suite) {
    const tests = suite.allTests().filter(test => test.annotations.some(item => item.type === EVAL_PLAN));
    if (!tests.length || process.argv.includes("--list")) return;
    this.remaining = remainingEvaluations();
    const git = (...args: string[]) => spawnSync("git", args, { encoding: "utf8", windowsHide: true });
    const revision = git("rev-parse", "HEAD");
    const changes = git("status", "--porcelain");
    appendEval({
      event: "suite", suiteId: process.env.RIA_E2E_RUN_ID,
      revision: revision.status === 0 ? revision.stdout.trim() : null,
      dirty: changes.status === 0 ? Boolean(changes.stdout) : null,
      node: process.version, platform: process.platform,
      provider: process.env.RIA_REAL_PROVIDER, model: process.env.RIA_REAL_MODEL,
      imageModel: process.env.RIA_REAL_IMAGE_MODEL || null, maxUsd: Number(process.env.RIA_REAL_MAX_USD ?? "0.05"),
    });
    for (const test of tests) this.register(test, 0);
  }

  onTestBegin(test: TestCase, result: TestResult) {
    if (result.retry) this.register(test, result.retry);
  }

  onTestEnd(test: TestCase, result: TestResult) {
    if (test.annotations.some(item => item.type === EVAL_PLAN)) {
      const unavailable = result.annotations?.filter(item => item.type === EVAL_UNAVAILABLE).map(item => JSON.parse(item.description!));
      // Teardown checks billing after the scenario has already been graded.
      // Keep its disposition, without copying the local request ledger path.
      const receipt = result.attachments?.find(item => item.name === "accounting" && item.contentType === "application/json")?.body;
      const accounting = receipt ? JSON.parse(receipt.toString("utf8")) : undefined;
      appendEval({ event: "test-end", group: groupId(test.id, test.repeatEachIndex, result.retry), status: result.status,
        ...(accounting && { billing: { balancePending: accounting.balancePending, stopped: accounting.stopped } }),
        ...(unavailable?.length && { unavailable }) });
    }
  }
}
