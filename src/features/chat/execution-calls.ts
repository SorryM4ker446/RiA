import type { UIMessage } from "ai";
import type { RunView } from "@/lib/agent/runs";
import { isToolPart, type ToolPart } from "./page-utils";

type ExecutionStep = RunView["steps"][number] & { runId?: string };
type ExecutionRun = Omit<RunView, "steps"> & { steps: ExecutionStep[] };
/** `children`: a task sub-agent's own calls, recorded under the call that started it. */
export type ExecutionCall = { key: string; part?: ToolPart; step?: ExecutionStep; children?: ExecutionCall[] };

function uniqueBy<T>(items: T[], key: (item: T) => string | undefined) {
  const index = new Map<string, T | null>();
  for (const item of items) {
    const id = key(item);
    if (id) index.set(id, index.has(id) ? null : item);
  }
  return index;
}

function launchKey(callId: string | null | undefined, output: unknown) {
  const id = (output as { id?: unknown } | null)?.id;
  return callId && typeof id === "string" && id ? JSON.stringify([callId, id]) : undefined;
}

/** Enrich only exact call identities within an already linked request. */
export function executionCalls(run?: ExecutionRun, message?: UIMessage): ExecutionCall[] {
  const parts = message?.parts.filter(isToolPart) ?? [];
  const steps = run?.steps ?? [];
  const byId = uniqueBy(parts, part => part.toolCallId);
  const partCall = (part: ToolPart, index: number): ExecutionCall => ({
    key: byId.get(part.toolCallId) ? `call:${part.toolCallId}` : `part:${index}`, part,
  });
  // Old steps have no call identity. A safely linked full message can stand on
  // its own, but its calls must never be paired by name or array position.
  if (!steps.length || (parts.length && steps.every(step => !step.toolCallId))) {
    return parts.map(partCall).reverse();
  }
  // Only main-model calls can appear in the reply. An independent child model
  // may reuse both the launch ID and the IDs of other children.
  const top = steps.filter(step => !step.parentToolCallId);
  const topById = uniqueBy(top, step => step.toolCallId ?? undefined);
  const launches = uniqueBy(parts, part => part.type === "tool-runSubagent" ? launchKey(part.toolCallId, part.output) : undefined);
  const attached = new Set<ToolPart>();
  const calls: ExecutionCall[] = steps.map(step => {
    const saved = { key: `step:${step.id}`, step };
    if (step.parentToolCallId || !step.toolCallId) return saved;
    const unique = topById.get(step.toolCallId) === step;
    const launch = step.toolName === "runSubagent" ? launchKey(step.toolCallId, step.output) : undefined;
    const candidate = unique ? byId.get(step.toolCallId) : undefined;
    const part = launch && (!candidate || candidate.state === "output-available") ? launches.get(launch) : candidate;
    if ((part && (attached.has(part) || (step.toolName && part.type !== `tool-${step.toolName}`)))
      || (!part && byId.has(step.toolCallId))) return saved;
    const key = unique ? `call:${step.toolCallId}` : saved.key;
    if (!part) return { key, step };
    attached.add(part);
    return { key, step, part };
  });
  // A sub-agent's calls go inside the call that started it, in the order they ran.
  const scope = (step: ExecutionStep, id: string) => JSON.stringify([step.runId ?? run?.id, id]);
  const parents = uniqueBy(calls, ({ step }) => step?.toolName === "runSubagent" && !step.parentToolCallId && step.toolCallId
    ? scope(step, step.toolCallId) : undefined);
  const nested = calls.filter(call => {
    const parent = call.step?.parentToolCallId ? parents.get(scope(call.step, call.step.parentToolCallId)) : undefined;
    if (!parent) return true;
    (parent.children ??= []).push(call);
    return false;
  });
  parts.forEach((part, index) => {
    if (!attached.has(part)) nested.push(partCall(part, index));
  });
  return nested.reverse();
}
