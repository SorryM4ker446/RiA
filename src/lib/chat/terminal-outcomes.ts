import { failedOperation, operationKey, toolStepState } from "./tool-outcome";

// Missing timestamps occur in older records. A malformed timestamp, unlike
// an absent one, cannot establish that two executions were sequential.
const timestamp = (value: unknown) => value === undefined ? undefined : typeof value === "string" ? Date.parse(value) : NaN;
type Probe = { id: string; grantId: string; revision: string };
type Failure = { tool: string; order: number; finishedAt?: number; probe?: Probe; answered?: true };

// Alternative observations can support the answer without making the failed
// command successful. Only consider settled, bound foreground observations.
function probe(input: unknown, output: Record<string, unknown>): Probe | undefined {
  const request = input as { grantId?: unknown; binding?: { grantId?: unknown; sessionId?: unknown; revision?: unknown };
    runInBackground?: boolean; interactive?: boolean; verifyFile?: unknown; deliverables?: unknown } | undefined;
  const binding = request?.binding;
  const changes = output.fileChanges as { complete?: unknown; files?: unknown } | undefined;
  if (!binding || request?.runInBackground || request?.interactive || request?.verifyFile || request?.deliverables
    || changes?.complete !== true || !Array.isArray(changes.files) || changes.files.length || output.fileCheck
    || typeof output.id !== "string" || binding.sessionId !== output.id || typeof binding.revision !== "string"
    || typeof binding.grantId !== "string" || binding.grantId !== request?.grantId || binding.grantId !== output.grantId
    || (output.grantRevision !== undefined && output.grantRevision !== binding.revision)
    || !Number.isInteger(output.exitCode)) return;
  return { id: output.id, grantId: binding.grantId, revision: binding.revision };
}

/** Project one reply's receipts into process outcomes and unresolved calls.
 * A check can succeed while the command it observes has failed. A new launch
 * can resolve a failure only for the same command, options and authorization. */
export class TerminalOutcomes {
  readonly pending = new Set<string>();
  readonly failures = new Map<string, Failure>();
  private readonly launches = new Map<string, { key: string; order: number; startedAt?: number }>();
  private readonly finished = new Set<string>();
  private order = 0;

  get unresolved() {
    for (const failure of this.failures.values()) if (!failure.answered) return true;
    return false;
  }

  private fail(key: string, tool: string, order: number, finishedAt?: number, observation?: Probe) {
    // Later checks can describe older exits. Retain the latest failed exit
    // even when an earlier exit or a failed tool call is observed last.
    const previous = this.failures.get(key);
    if (previous?.finishedAt !== undefined) finishedAt = Math.max(previous.finishedAt, finishedAt ?? previous.finishedAt);
    // A new probe can have its own alternative, but cannot answer two outstanding failures.
    this.failures.set(key, { tool, order, finishedAt, probe: previous && !previous.answered ? undefined : observation });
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
    const observation = launch && !inconsistent && startedAt !== undefined && finishedAt !== undefined
      ? probe(input, output) : undefined;
    if (failedOperation(tool, output, undefined) || output.status === "interrupted"
      || (typeof output.exitCode === "number" && output.exitCode !== 0)) {
      this.fail(operation.key, "runTerminalCommand", order, inconsistent ? NaN : finishedAt,
        output.status === "failed" && output.exitCode !== 0 ? observation : undefined);
      return "failed";
    }
    const alternative = (input as { alternativeTo?: string } | undefined)?.alternativeTo;
    if (observation && alternative && output.status === "completed" && output.exitCode === 0 && output.truncated === false) {
      const prior = this.launches.get(alternative);
      const failure = prior && this.failures.get(prior.key);
      if (failure?.probe?.id === alternative && failure.probe.grantId === observation.grantId
        && failure.probe.revision === observation.revision && failure.finishedAt !== undefined
        && startedAt !== undefined && startedAt > failure.finishedAt) failure.answered = true;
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
