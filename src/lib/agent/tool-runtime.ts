import type { Prisma } from "@prisma/client";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { notifyObserver } from "@/lib/observer";
import { isBudgetRefusal } from "./run-budget";
import { executionRefusal, type ExecutionScope, type RunExecution } from "./run-permission";
import { finishToolStep, reserveRunStep, updateStep } from "./runs";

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
  }) {
  const { signal, verifyAccess, onReceiptFailure } = options;
  signal?.throwIfAborted();
  const reservation = owner
    ? await reserveRunStep({ ...owner, ...operation }).catch(() => ({ step: null, reason: "run-budget-unreadable" }))
    : null;
  if (reservation && !reservation.step) return { allowed: false, reason: reservation.reason ?? "run-stopped" } as const;
  const step = reservation?.step;
  let settlement: Promise<void> | undefined;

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
      return settlement ??= (async () => {
        if (step && !await finishToolStep(step.id, data) && onReceiptFailure) {
          void notifyObserver("agent.step.observer_failed", onReceiptFailure);
        }
      })();
    },
  } as const;
}
