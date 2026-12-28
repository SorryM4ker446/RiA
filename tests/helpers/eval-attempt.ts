import { AsyncLocalStorage } from "node:async_hooks";
import { appendEval, appendReportAnswer, attemptId } from "./eval-records";
import { beginTrace, executionTrace, readTurn, type Submission } from "./eval-trace";
import type { CalculationScore } from "./report-evaluation";

export type Evidence = {
  pass: boolean; checks: Record<string, boolean | number | string>; tools: string[]; answer: string;
  calculations?: CalculationScore[];
};
const submissions = new AsyncLocalStorage<{ messages: Submission[]; before: ReturnType<typeof beginTrace> }>();

export function trackSubmission(chatId: string, messageId: string) {
  const submission: Submission = { chatId, id: messageId };
  submissions.getStore()!.messages.push(submission);
  return submission;
}

export function submittedTurn(database: string, chatId: string) {
  const attempt = submissions.getStore();
  const submission = attempt?.messages.filter(item => item.chatId === chatId).at(-1);
  if (!submission) throw new Error("Evaluation has not submitted a message in this conversation");
  return readTurn(database, submission, attempt.before);
}

type Execution = Omit<ReturnType<typeof executionTrace>, "reportAnswer">;
function lastRun(trace: Execution["trace"]) {
  const reply = trace.replies.at(-1);
  return trace.runs.find(run => run.id === reply?.runId);
}

function failureType(error: unknown, evidence?: Execution) {
  if (evidence?.trace.requests.some(row => row.refusedBeforeDispatch)) return "dispatch-stopped";
  const reason = evidence && (lastRun(evidence.trace)?.stopReason ?? evidence.trace.replies.at(-1)?.completion?.reason);
  if (["output-limit", "content-filter", "provider-error", "empty-report", "context-limit", "unfinished-tools"].includes(reason)) return "model";
  if (reason === "persistence-error" || error instanceof Error && /^(No saved answer|Saved answer links|Expected authenticated browser response|the message was accepted)/.test(error.message)) return "application";
  if (!evidence || error instanceof Error && ("code" in error || /Target page, context or browser has been closed/.test(error.message))) return "environment";
  return error ? "unclassified" : "acceptance";
}

export async function measure<T extends Evidence>(
  database: string, group: string, scenario: string, run: number, work: () => Promise<T>, testStatus?: () => string,
  options?: { retainReportAnswer: true },
) {
  const attempt = { attemptId: attemptId(group, scenario, run), group, scenario, run, report: options?.retainReportAnswer };
  appendEval({ ...attempt, event: "started" });
  const start = performance.now();
  const messages: Submission[] = [];
  let evidence: Execution | undefined;
  let reportAnswer: ReturnType<typeof executionTrace>["reportAnswer"];
  let outcome: T | undefined;
  let failure: unknown;
  try {
    const before = beginTrace(database);
    try {
      outcome = await submissions.run({ messages, before }, work);
    } catch (error) {
      failure = error;
    }
    try { ({ reportAnswer, ...evidence } = executionTrace(database, before, messages, attempt.report)); }
    catch (traceError) { throw failure ?? traceError; }
    if (!outcome) throw failure;
    // A truncated response may already contain every expected keyword. Its
    // execution still failed. A request for approval can itself be expected.
    const final = lastRun(evidence.trace);
    const reply = evidence.trace.replies.at(-1);
    if (evidence.trace.requests.some(row => row.refusedBeforeDispatch)
      || final && ["failed", "cancelled", "paused", "running"].includes(final.status)
      || reply?.status !== "success" || ["incomplete", "stopped"].includes(reply?.completion?.delivery)
      || attempt.report && (reply.completion?.delivery === "waiting_approval" || (reply.runId && final?.status !== "succeeded"))) {
      outcome.pass = false;
    }
    return outcome;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const checks = Object.fromEntries(Object.entries(outcome?.checks ?? {}).filter(([, value]) =>
      typeof value === "boolean" || typeof value === "number"));
    if (evidence?.trace.requests.some(row => row.refusedBeforeDispatch)) checks.dispatchStopped = true;
    const runner = testStatus?.();
    const timeout = runner === "timedOut" || failure instanceof Error
      && (failure.name === "TimeoutError" || /Timed out|Timeout \d+ms exceeded/i.test(failure.message));
    const result = runner === "interrupted" ? "interrupted" : timeout ? "timedOut"
      : !failure && outcome?.pass === true ? "passed" : "failed";
    // Synthetic report scenarios alone retain their visible text. Keep the
    // general trace free of answer text, tool arguments and raw error messages.
    let writeError: unknown;
    if (attempt.report) {
      const reply = evidence?.trace.replies.at(-1);
      const final = evidence && lastRun(evidence.trace);
      const delivery = reply?.completion?.delivery;
      if (evidence) checks.answerReported = reply?.status === "success" && delivery === "reported" && (!reply.runId || final?.status === "succeeded");
      if (reportAnswer) checks.emptyFinalAnswer = !reportAnswer.finalAnswer.trim();
      try {
        appendReportAnswer({ attemptId: attempt.attemptId, status: result, messageStatus: reply?.status ?? "missing",
          runStatus: final?.status ?? null, delivery: delivery ?? null, reason: reply?.completion?.reason ?? final?.stopReason ?? null,
          answer: reportAnswer?.answer ?? null, finalAnswer: reportAnswer?.finalAnswer ?? null,
          calculations: reportAnswer ? outcome?.calculations : undefined });
      } catch (error) {
        // Settle the attempt and account for its requests even on an I/O error.
        writeError = error;
        checks.reportRecordFailed = true;
      }
    }
    const status = writeError && result === "passed" ? "failed" : result;
    const pass = status === "passed";
    if (outcome) outcome.pass = pass;
    appendEval({ ...attempt, event: "finished", status, pass, checks, tools: outcome?.tools ?? [],
      failureType: pass ? undefined : failureType(failure ?? writeError, evidence), elapsedMs: Math.round(performance.now() - start), ...evidence });
    console.log(`[eval] ${scenario} #${run}: ${status} ${JSON.stringify(checks)} ${evidence ? "$" + evidence.costUsd.toFixed(5) : "cost unknown"}`);
    if (writeError && !failure) throw writeError;
  }
}
