import { AsyncLocalStorage } from "node:async_hooks";
import type { TurnSteering } from "@/lib/chat/steering";
import { withModelCallObserver } from "@/lib/models/call-context";

export type SlotNotice = { state: "queued"; ahead: number } | { state: "running" }
  | { state: "retrying"; attempt: number; seconds: number; retryAt: number } | { state: "reviewing" };

/** Execution ownership follows the work, including continuations and tool
 * calls. A later turn in the same conversation has a different context. */
export type TurnContext = {
  steering?: TurnSteering;
  beginSettlement?: () => void;
  notify: (notice: SlotNotice) => void;
  ended: boolean;
  /** The specific scheduled invocation, including a task started manually. */
  taskRunId?: string;
  /** An automatic notice can read pending reports admitted to this turn
   * and children it launched. Already delivered history stays readable. */
  noticeReports?: Set<string>;
  /** Calls waiting for a provider slot keep the turn queued. */
  waiting?: number;
};

const shared = globalThis as typeof globalThis & { modelTurnContext?: AsyncLocalStorage<TurnContext> };
const turns = shared.modelTurnContext ??= new AsyncLocalStorage<TurnContext>();

export function runInTurn<T>(turn: TurnContext, work: () => T): T {
  return turns.run(turn, () => withModelCallObserver({
    waiting() {
      if (turn.ended) return;
      turn.waiting = (turn.waiting ?? 0) + 1;
      return {
        position(ahead) { if (!turn.ended) return turn.notify({ state: "queued", ahead }); },
        finished() {
          turn.waiting = Math.max(0, (turn.waiting ?? 1) - 1);
          if (!turn.ended && !turn.waiting) return turn.notify({ state: "running" });
        },
      };
    },
    retry(attempt, delayMs) {
      if (!turn.ended) return turn.notify({ state: "retrying", attempt, seconds: Math.max(1, Math.round(delayMs / 1000)),
        retryAt: Date.now() + Math.round(delayMs) });
    },
  }, work));
}

export function currentTurn(): TurnContext | null {
  const turn = turns.getStore();
  return turn && !turn.ended ? turn : null;
}
