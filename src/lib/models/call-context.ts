import { AsyncLocalStorage } from "node:async_hooks";
import type { CallSource } from "./call-sources";
import type { InternalModelRoute } from "./access";

export type { CallSource } from "./call-sources";
type UsageStage = { id: string; chatId: string; scheduled?: boolean };
const stages = globalThis as typeof globalThis & { modelUsageStage?: AsyncLocalStorage<UsageStage> };
const stage = stages.modelUsageStage ??= new AsyncLocalStorage<UsageStage>();

// Independent of HTTP requests and slot notifications. A child can finish after
// its parent stream, while a new answer always starts a separate stage.
export function outsideUsageStage<T>(work: () => T): T { return stage.exit(work); }
export const currentUsageStage = () => stage.getStore();
export function withUsageStage<T>(owner: UsageStage, work: () => T): T { return stage.run(owner, work); }

/** A search, approval review or summary can have its own usage label
 * while still drawing on the scheduled answer's spending allowance. */
export function isBackgroundCall(source: CallSource, scheduled?: boolean) {
  return source === "scheduled" || scheduled === true || currentUsageStage()?.scheduled === true;
}

/** An observer belongs to the caller. Waiting can outlive the operation
 * that opened the queue, so each waiter keeps its own pair of callbacks. */
export type QueueObserver = { position(ahead: number): void; finished(): void };
type CallObserver = {
  waiting(): QueueObserver | undefined;
  retry(attempt: number, delayMs: number): void;
};
type CallContext = { source: CallSource; internal?: InternalModelRoute; observer?: CallObserver };
const state = globalThis as typeof globalThis & { modelCallContext?: AsyncLocalStorage<CallContext> };
const context = state.modelCallContext ??= new AsyncLocalStorage<CallContext>();
export const modelCallSource = (): CallSource => context.getStore()?.source ?? "unattributed";
export const internalModelRoute = () => context.getStore()?.internal;
export const modelCallObserver = () => context.getStore()?.observer;
export function withModelCallObserver<T>(observer: CallObserver, operation: () => T): T {
  return context.run({ source: modelCallSource(), internal: internalModelRoute(), observer }, operation);
}
export function withModelCallSource<T>(source: CallSource, operation: () => T, internal = internalModelRoute()): T {
  return context.run({ source, internal, observer: modelCallObserver() }, operation);
}
