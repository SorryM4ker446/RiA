import { failedOperation, operationKey, toolStepState } from "./tool-outcome";

/** Project one reply's receipts into process outcomes and unresolved calls.
 * A check can succeed while the command it observes has failed. A new launch
 * can resolve a failure only for the same command, options and authorization. */
export class TerminalOutcomes {
  readonly pending = new Set<string>();
  readonly failures = new Map<string, { tool: string; order: number }>();
  private readonly launches = new Map<string, { key: string; order: number }>();
  private readonly finished = new Set<string>();
  private order = 0;

  observe(tool: string, input: unknown, output: Record<string, unknown>, available: boolean) {
    const launch = tool === "runTerminalCommand";
    const id = typeof output.id === "string" ? output.id : undefined;
    const key = operationKey(tool, input);
    const order = ++this.order;
    if (!available || output.error || toolStepState(tool, output) === "skipped"
      || (!output.status && typeof output.exitCode !== "number")) {
      this.failures.set(key, { tool, order });
      return "error";
    }
    const session = id ?? key;
    if (launch && id && !this.launches.has(id)) this.launches.set(id, { key, order });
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
    if (failedOperation(tool, output, undefined) || output.status === "interrupted"
      || (typeof output.exitCode === "number" && output.exitCode !== 0)) {
      this.failures.set(operation.key, { tool: "runTerminalCommand", order });
      return "failed";
    }
    // Observing an older command's success cannot resolve the failure of
    // its sibling. Only a launch after the failure can be a retry.
    if ((this.failures.get(operation.key)?.order ?? 0) < operation.order) this.failures.delete(operation.key);
    return "completed";
  }
}
