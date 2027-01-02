import type { Prisma } from "@prisma/client";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { notifyObserver } from "@/lib/observer";
import { isBudgetRefusal, UNKNOWN_STEP_OUTCOME } from "./run-budget";
import { executionRefusal, type ExecutionScope, type RunExecution } from "./run-permission";
import { cancelUndispatchedStep, finishToolStep, reserveRunStep, updateStep } from "./runs";

/** The caller can lose its SDK stream between dispatch and delivery. Only
 * the reservation that performed the action can confirm its receipt. */
export type ToolOutcome = { output: unknown } | { error: unknown };
export type ToolReceipt = { recorded: Promise<boolean> } & ToolOutcome;
export type ToolDispatch = {
  (call: { toolName: string; toolCallId: string; input: unknown; closeUnknown: () => Promise<boolean> }): (receipt: ToolReceipt) => void;
  preparing?: (cancel: () => Promise<boolean>) => () => void;
};

export class StepRefused extends ApiError {
  readonly reason: string;
  constructor(reason: string) {
    super({ code: "CONFLICT", message: t(isBudgetRefusal(reason) ? "execution.guidance.budget" : "server.conversation.changed") });
    this.reason = reason;
  }
}

/** A tool holds one position through preparation, queued provider calls
 * and the final action. No checkpoint can obtain a replacement position.
 * Standalone calls still check their scope and signal without a run log. */
export async function beginToolStep(owner: RunExecution | null,
  operation: { toolName: string; toolCallId?: string; input: unknown },
  options: {
    signal?: AbortSignal;
    scope?: ExecutionScope;
    verifyAccess?: (client: Prisma.TransactionClient) => Promise<string | null>;
    onReceiptFailure?: () => void;
    preparing?: ToolDispatch["preparing"];
  }) {
  const { signal, verifyAccess, onReceiptFailure, preparing } = options;
  signal?.throwIfAborted();
  let settlement: Promise<boolean> | undefined;
  let release: (() => void) | undefined;
  let preparationSubmitted = false;
  function endPreparation() {
    release?.();
    release = undefined;
  }
  function cancelPreparation(id: string) {
    return settlement ??= (preparationSubmitted
      ? finishToolStep(id, { state: "cancelled", errorCode: UNKNOWN_STEP_OUTCOME })
      : cancelUndispatchedStep(id)).finally(endPreparation);
  }
  const reservation = owner
    ? await reserveRunStep({ ...owner, ...operation }, preparing && (id => {
      signal?.throwIfAborted();
      release = preparing(() => cancelPreparation(id));
    })).catch(() => {
      endPreparation();
      signal?.throwIfAborted();
      return { step: null, reason: "run-budget-unreadable" };
    })
    : null;
  if (reservation && !reservation.step) return { allowed: false, reason: reservation.reason ?? "run-stopped" } as const;
  const step = reservation?.step;

  async function refusal(tx?: Prisma.TransactionClient) {
    signal?.throwIfAborted();
    if (settlement) return new StepRefused("step-closed");
    const reason = await executionRefusal(owner, { reservedStepId: step?.id }, options.scope, verifyAccess, tx);
    signal?.throwIfAborted();
    if (settlement) return new StepRefused("step-closed");
    return reason ? new StepRefused(reason) : null;
  }

  return {
    allowed: true,
    id: step?.id,
    beginSubmission(stage: "prepare" | "execute") {
      signal?.throwIfAborted();
      if (settlement) throw new StepRefused("step-closed");
      // A preparatory request may incur a charge. Keep cancellation with
      // the reservation until dispatch takes ownership of the tool receipt.
      if (stage === "prepare") preparationSubmitted = true;
      else endPreparation();
    },
    writeRefusal: refusal,
    async canStart() { return (await refusal()) === null; },
    async requirePermission() {
      const error = await refusal();
      if (error) throw error;
    },
    async recordProgress(output: unknown) {
      return !!step && !settlement && (await updateStep(step.id, { output })).count === 1;
    },
    // The work may have taken effect. A missing receipt changes delivery
    // evidence, never the returned tool result or the number of executions.
    settle(data: Parameters<typeof finishToolStep>[1]) {
      if (release && step && signal?.aborted) return cancelPreparation(step.id);
      endPreparation();
      return settlement ??= (async () => {
        if (!step) return false;
        const recorded = await finishToolStep(step.id, data);
        if (!recorded && onReceiptFailure) {
          void notifyObserver("agent.step.observer_failed", onReceiptFailure);
        }
        return recorded;
      })();
    },
  } as const;
}
