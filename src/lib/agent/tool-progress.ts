import { createHash } from "node:crypto";

// Compare complete calls and their results within this turn. Never retain
// payloads or let provider IDs turn an identical step into apparent progress.
export type ToolStep = { toolCalls: readonly { toolName: string; toolCallId: string; input: unknown; invalid?: boolean; error?: unknown }[];
  toolResults: readonly { toolCallId: string; output: unknown; preliminary?: boolean }[];
  content?: readonly { type: string; toolCallId?: string; error?: unknown }[] };

type Projection = (call: ToolStep["toolCalls"][number], output: unknown, failed: boolean) =>
  { input: unknown; value: unknown; evidence?: unknown; advisoryOnly?: boolean; revisitAfter?: 2 | 3 } | undefined;

function canonical(_key: string, value: unknown) {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, (value as Record<string, unknown>)[key]]));
}

/** A new provider can reorder JSON keys without changing the operation. */
export function toolInputFingerprint(name: string, input: unknown) {
  return createHash("sha256").update(JSON.stringify([name, input], canonical)).digest("hex");
}

function fingerprint(step: ToolStep, project: Projection) {
  if (!step.toolCalls.length) return;
  const outputs = new Map<string, { failed: boolean; value: unknown }>();
  const hash = createHash("sha256");
  let advisoryOnly = false;
  let outcomes: ReturnType<typeof createHash> | undefined = createHash("sha256");
  let revisitAfter: 2 | 3 | undefined = 2;
  try {
    for (const result of step.toolResults) {
      if (result.preliminary || outputs.has(result.toolCallId)) return;
      outputs.set(result.toolCallId, { failed: false, value: result.output });
    }
    // The SDK continues after a tool-error, but exposes it only in content.
    // Error.message is non-enumerable and the stack can vary between attempts.
    for (const part of step.content ?? []) {
      if (part.type !== "tool-error" || !part.toolCallId) continue;
      const { error } = part;
      if (outputs.has(part.toolCallId)) return;
      const value = error instanceof Error
        ? { name: error.name, message: error.message, code: "code" in error ? error.code : undefined,
          details: "details" in error ? error.details : undefined }
        : error;
      outputs.set(part.toolCallId, { failed: true, value });
    }
    if (outputs.size !== step.toolCalls.length) return;
    for (const call of step.toolCalls) {
      const output = outputs.get(call.toolCallId);
      if (!output) return;
      outputs.delete(call.toolCallId);
      const projected = project(call, output.value, output.failed);
      if (!projected) return;
      if (projected.advisoryOnly) advisoryOnly = true;
      // All calls must opt in. Use the strictest threshold in the batch.
      if (!projected.revisitAfter) revisitAfter = undefined;
      else if (revisitAfter === 2) revisitAfter = projected.revisitAfter;
      const { value: result, evidence: signal } = projected;
      const receipt = JSON.stringify([call.toolName, output.failed, result], canonical);
      hash.update(JSON.stringify([projected.input], canonical)).update(receipt);
      if (outcomes) {
        if (signal === undefined) outcomes = undefined;
        else outcomes.update(signal === result ? receipt : JSON.stringify([call.toolName, output.failed, signal], canonical));
      }
    }
    return { exact: advisoryOnly ? undefined : hash.digest("hex"), evidence: outcomes?.digest("hex"), revisitAfter };
  } catch { return; }
}

const maxPeriod = 4;
export const progressWindow = 4 * maxPeriod;
type Stamp = NonNullable<ReturnType<typeof fingerprint>>;

function cycles(recent: readonly Stamp[], key: "exact" | "evidence") {
  let repeated = 0;
  for (let period = 1; period <= maxPeriod && period * 3 <= recent.length; period++) {
    let matched = period;
    while (matched < Math.min(period * 4, recent.length)
      && recent[matched][key] && recent[matched][key] === recent[matched % period][key]) matched++;
    // A three-step suffix can itself end the fourth longer cycle.
    if (matched === 4 * period) return 4;
    if (matched >= 3 * period) repeated = 3;
  }
  return repeated;
}

/** One window per model loop. Hash each completed batch once, retaining no
 * arguments, tool payloads or earlier SDK steps across a task revision. */
export class ToolProgress {
  private recent: Stamp[] = [];

  constructor(private readonly project: Projection) {}

  observe(previous?: ToolStep) {
    const stamp = previous && fingerprint(previous, this.project);
    if (!stamp) {
      this.recent.length = 0;
      return;
    }
    this.recent.unshift(stamp);
    if (this.recent.length > progressWindow) this.recent.pop();
    const repeated = cycles(this.recent, "exact");
    if (repeated) return repeated === 4 ? "finish" : "warn";
    // Revisiting immutable evidence between other steps can be useful.
    // Remind once per group of identical visits without disrupting cycles.
    if (stamp.revisitAfter && this.recent.slice(1, stamp.revisitAfter).some(s => s.exact !== stamp.exact)) {
      const visits = this.recent.filter(s => s.revisitAfter && s.exact === stamp.exact);
      if (visits.length >= stamp.revisitAfter) {
        for (const visit of visits) visit.revisitAfter = undefined;
        return "revisit";
      }
    }
    // Different attempts can be legitimate exploration. Suggest a new
    // approach at most once per three inconclusive steps, never revoke tools.
    if (stamp.evidence && cycles(this.recent, "evidence")) {
      stamp.evidence = undefined;
      return "replan";
    }
  }
}
