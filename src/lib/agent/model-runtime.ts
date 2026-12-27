import { t } from "@/lib/locale";
import { isContextOverflow } from "@/lib/models/context-overflow";
import { ApiError } from "@/lib/server/api-error";
import { isBudgetRefusal } from "./run-budget";
import { executionRefusal, type ExecutionScope, type RunExecution } from "./run-permission";

type Executor = Omit<RunExecution, "runId"> & { runId?: string | null; signal?: AbortSignal };

/** One executor owns its cancellation, progress and first refusal. Siblings
 * share the run ledger, never the state of an individual model loop. */
export function createModelRuntime(owner: Executor, scope?: ExecutionScope) {
  const { runId, chatId, subagentId, parentToolCallId, signal } = owner;
  const execution = runId ? { runId, chatId, subagentId, parentToolCallId } : null;
  let refusal: string | null = null;
  let completedSteps = 0;

  async function allowed(access?: ExecutionScope) {
    if (signal?.aborted || refusal) return false;
    if (execution || access) {
      const reason = await executionRefusal(execution, { completedSteps }, access);
      refusal ??= reason;
    }
    return !refusal && !signal?.aborted;
  }

  async function requirePermission() {
    signal?.throwIfAborted();
    if (!await allowed(scope)) {
      signal?.throwIfAborted();
      throw new ApiError({ code: refusal === "run-budget-unreadable" ? "INTERNAL_ERROR" : "CONFLICT",
        message: t(isBudgetRefusal(refusal) ? "execution.guidance.budget" : "server.conversation.changed"), details: { reason: refusal } });
    }
  }

  return {
    canContinue: () => allowed(), requirePermission,
    get refusal() { return refusal; },
    get completedSteps() { return completedSteps; },
    // Count each SDK step once, including the last one. A steering update
    // starts another SDK stream under the same remaining allowance.
    stepFinished() { completedSteps++; },
    // A refused prompt has produced no output. Refit once without replaying
    // the SDK step, consuming a new instruction or dispatching tools.
    async recover<T, Input>(request: () => PromiseLike<T>, refit: (error: unknown) => Promise<Input>,
      resend: (prompt: Input) => PromiseLike<T>) {
      try { return await request(); }
      catch (error) {
        if (!isContextOverflow(error)) throw error;
        await requirePermission();
        const prompt = await refit(error);
        await requirePermission();
        return resend(prompt);
      }
    },
  };
}
