import { AsyncLocalStorage } from "node:async_hooks";
import type { TurnSteering } from "@/lib/chat/steering";

export type SlotNotice = { state: "queued"; ahead: number } | { state: "running" }
  | { state: "retrying"; attempt: number; seconds: number } | { state: "reviewing" };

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

export function runInTurn<T>(turn: TurnContext, work: () => T): T { return turns.run(turn, work); }

export function currentTurn(): TurnContext | null {
  const turn = turns.getStore();
  return turn && !turn.ended ? turn : null;
}
