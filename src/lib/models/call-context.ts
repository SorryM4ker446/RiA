import { AsyncLocalStorage } from "node:async_hooks";

export const callSources = ["chat", "summary", "scheduled", "tool", "agent", "embedding", "media", "unattributed"] as const;
export type CallSource = typeof callSources[number];
type UsageStage = { id: string; chatId: string };
const stages = globalThis as typeof globalThis & { modelUsageStage?: AsyncLocalStorage<UsageStage> };
const stage = stages.modelUsageStage ??= new AsyncLocalStorage<UsageStage>();

// Independent of HTTP requests and slot notifications. A child can finish after
// its parent stream, while a new answer always starts a separate stage.
export function outsideUsageStage<T>(work: () => T): T { return stage.exit(work); }
export const currentUsageStage = () => stage.getStore();
export function withUsageStage<T>(owner: UsageStage, work: () => T): T { return stage.run(owner, work); }

const state = globalThis as typeof globalThis & { modelCallContext?: AsyncLocalStorage<CallSource> };
const context = state.modelCallContext ??= new AsyncLocalStorage<CallSource>();
export const modelCallSource = (): CallSource => context.getStore() ?? "unattributed";
export function withModelCallSource<T>(source: CallSource, operation: () => T): T { return context.run(source, operation); }
