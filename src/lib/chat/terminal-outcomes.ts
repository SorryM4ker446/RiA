import { failedOperation, operationKey, toolStepState } from "./tool-outcome";

// Missing timestamps occur in older records. A malformed timestamp, unlike
// an absent one, cannot establish that two executions were sequential.
const timestamp = (value: unknown) => value === undefined ? undefined : typeof value === "string" ? Date.parse(value) : NaN;

/** Project one reply's receipts into process outcomes and unresolved calls.
 * A check can succeed while the command it observes has failed. A new launch
 * can resolve a failure only for the same command, options and authorization. */
export class TerminalOutcomes {
  readonly pending = new Set<string>();
  readonly failures = new Map<string, { tool: string; order: number; finishedAt?: number }>();
  private readonly launches = new Map<string, { key: string; order: number; startedAt?: number }>();
  private readonly finished = new Set<string>();
  private order = 0;

  private fail(key: string, tool: string, order: number, finishedAt?: number) {
    // Later checks can describe older exits. Retain the latest failed exit
    // even when an earlier exit or a failed tool call is observed last.
    const previous = this.failures.get(key)?.finishedAt;
    if (previous !== undefined) finishedAt = Math.max(previous, finishedAt ?? previous);
    this.failures.set(key, { tool, order, finishedAt });
  }

  observe(tool: string, input: unknown, output: Record<string, unknown>, available: boolean) {
    const launch = tool === "runTerminalCommand";
    const id = typeof output.id === "string" ? output.id : undefined;
    const key = operationKey(tool, input);
    const order = ++this.order;
    if (!available || output.error || toolStepState(tool, output) === "skipped"
      || (!output.status && typeof output.exitCode !== "number")) {
      this.fail(key, tool, order, timestamp(output.finishedAt ?? undefined));
      return "error";
    }
    const session = id ?? key;
    const observedStart = timestamp(output.startedAt);
    if (launch && id && !this.launches.has(id)) this.launches.set(id, { key, order, startedAt: observedStart });
    if (!launch) this.failures.delete(key);
    // Exit may precede the final folder snapshot. Older receipts omit
    // finishedAt, but an explicit null means the result is still settling.
    const pending = output.status === "running" || output.finishedAt === null;
    if (id && this.finished.has(id)) return pending ? "stale" : "repeated";
    if (pending) {
      this.pending.add(session);
      return "pending";
    }
    if (id) this.finished.add(id);
    this.pending.delete(session);
    // A stop resolves its own request, never a previous failed launch.
    if (!launch && output.status === "stopped") return "completed";
    const operation = this.launches.get(session) ?? { key: launch ? key : `terminal/${session}`, order };
    const startedAt = operation.startedAt ?? observedStart, finishedAt = timestamp(output.finishedAt);
    const inconsistent = Number.isNaN(startedAt) || Number.isNaN(finishedAt)
      || (observedStart !== undefined && startedAt !== observedStart)
      || (startedAt !== undefined && finishedAt !== undefined && startedAt > finishedAt);
    if (failedOperation(tool, output, undefined) || output.status === "interrupted"
      || (typeof output.exitCode === "number" && output.exitCode !== 0)) {
      this.fail(operation.key, "runTerminalCommand", order, inconsistent ? NaN : finishedAt);
      return "failed";
    }
    // A check and a launch may run concurrently in the same model step.
    // Their position in the reply alone cannot establish a retry. Keep
    // the original ordering rule for records without timing information.
    const failure = this.failures.get(operation.key);
    if (failure && failure.order < operation.order && !inconsistent && !Number.isNaN(failure.finishedAt)) {
      if (failure.finishedAt === undefined || (startedAt === undefined && finishedAt === undefined)
        || (startedAt !== undefined && startedAt > failure.finishedAt)) this.failures.delete(operation.key);
    }
    return "completed";
  }
}
