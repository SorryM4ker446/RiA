import { AsyncLocalStorage } from "node:async_hooks";
import { appendEval, attemptId } from "./eval-records";
import { beginTrace, executionTrace, readTurn, type Submission } from "./eval-trace";

export type Evidence = { pass: boolean; checks: Record<string, boolean | number | string>; tools: string[]; answer: string };
const submissions = new AsyncLocalStorage<Submission[]>();

export function trackSubmission(chatId: string, messageId: string) {
  const submission: Submission = { chatId, id: messageId };
  submissions.getStore()!.push(submission);
  return submission;
}

export function submittedTurn(database: string, chatId: string) {
  const id = submissions.getStore()?.filter(item => item.chatId === chatId).at(-1)?.id;
  if (!id) throw new Error("Evaluation has not submitted a message in this conversation");
  return readTurn(database, chatId, id);
}

type Execution = ReturnType<typeof executionTrace>;
function lastRun(trace: Execution["trace"]) {
  const reply = trace.replies.at(-1);
  return trace.runs.find(run => run.id === reply?.runId);
}

function failureType(error: unknown, evidence?: Execution) {
  const reason = evidence && lastRun(evidence.trace)?.stopReason;
  if (["output-limit", "content-filter", "provider-error", "empty-report", "context-limit", "unfinished-tools"].includes(reason)) return "model";
  if (reason === "persistence-error" || error instanceof Error && /^(No saved answer|Saved answer links|Expected authenticated browser response|the message was accepted)/.test(error.message)) return "application";
  if (!evidence || error instanceof Error && ("code" in error || /Target page, context or browser has been closed/.test(error.message))) return "environment";
  return error ? "unclassified" : "acceptance";
}

export async function measure<T extends Evidence>(
  database: string, group: string, scenario: string, run: number, work: () => Promise<T>, testStatus?: () => string,
) {
  const attempt = { attemptId: attemptId(group, scenario, run), group, scenario, run };
  appendEval({ ...attempt, event: "started" });
  const start = performance.now();
  const messages: Submission[] = [];
  let evidence: Execution | undefined;
  let outcome: T | undefined;
  let failure: unknown;
  try {
    const before = beginTrace(database);
    try {
      outcome = await submissions.run(messages, work);
    } catch (error) {
      failure = error;
    }
    try { evidence = executionTrace(database, before, messages); }
    catch (traceError) { throw failure ?? traceError; }
    if (!outcome) throw failure;
    // A truncated response may already contain every expected keyword. Its
    // execution still failed. A request for approval can itself be expected.
    const final = lastRun(evidence.trace);
    const reply = evidence.trace.replies.at(-1);
    if (final && ["failed", "cancelled", "paused", "running"].includes(final.status)
      || reply?.status !== "success" || ["incomplete", "stopped"].includes(reply?.completion?.delivery)) outcome.pass = false;
    return outcome;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const checks = Object.fromEntries(Object.entries(outcome?.checks ?? {}).filter(([, value]) =>
      typeof value === "boolean" || typeof value === "number"));
    const runner = testStatus?.();
    const timeout = runner === "timedOut" || failure instanceof Error
      && (failure.name === "TimeoutError" || /Timed out|Timeout \d+ms exceeded/i.test(failure.message));
    const pass = !timeout && runner !== "interrupted" && !failure && outcome?.pass === true;
    const status = runner === "interrupted" ? "interrupted" : timeout ? "timedOut" : pass ? "passed" : "failed";
    appendEval({ ...attempt, event: "finished", status, pass, checks, tools: outcome?.tools ?? [],
      failureType: pass ? undefined : failureType(failure, evidence), elapsedMs: Math.round(performance.now() - start), ...evidence });
    console.log(`[eval] ${scenario} #${run}: ${status} ${JSON.stringify(checks)} ${evidence ? "$" + evidence.costUsd.toFixed(5) : "cost unknown"}`);
  }
}
