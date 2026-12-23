import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";
import type { TerminalCommandUpdate } from "@/lib/terminal/runtime";
import type { CheckTerminalCommandInput } from "@/tools/terminal";

// Compare complete calls and their results within this turn. Never retain
// payloads or let provider IDs turn an identical step into apparent progress.
type Step = { toolCalls: readonly { toolName: string; toolCallId: string; input: unknown }[];
  toolResults: readonly { toolCallId: string; output: unknown }[];
  content?: readonly { type: string; toolCallId?: string; error?: unknown }[] };

// A check may return immediately even with a timeout, e.g. when a saved
// line already matches. Only a real wait breaks the cycle for this step.
function waited(call: Step["toolCalls"][number], output: unknown) {
  if (call.toolName === "askUser") return !!output && typeof output === "object" && "answers" in output
    && Array.isArray(output.answers) && output.answers.length > 0;
  if (call.toolName !== "checkTerminalCommand") return false;
  const input = call.input as CheckTerminalCommandInput | undefined;
  const result = output as TerminalCommandUpdate | undefined;
  if (typeof input?.waitSeconds !== "number" || !(input.waitSeconds > 0) || result?.status !== "running") return false;
  return input.waitForOutput ? result.outputEvidence?.outcome === "wait-expired" : !result.outputEvidence;
}

// checkSubagents is an immediate snapshot. Its clock advances even when
// the reported activity, tool count and result are unchanged.
function subagentProgress(output: unknown): unknown {
  if (!output || typeof output !== "object") return output;
  if ("subagents" in output && Array.isArray(output.subagents)) return { ...output, subagents: output.subagents.map(subagentProgress) };
  if ("seconds" in output) {
    const { seconds: _seconds, ...progress } = output;
    return progress;
  }
  return output;
}

function fingerprint(step: Step) {
  if (!step.toolCalls.length) return;
  const outputs = new Map(step.toolResults.map(r => [r.toolCallId, { failed: false, value: r.output }]));
  const hash = createHash("sha256");
  try {
    // The SDK continues after a tool-error, but exposes it only in content.
    // Error.message is non-enumerable and the stack can vary between attempts.
    for (const part of step.content ?? []) {
      if (part.type !== "tool-error" || !part.toolCallId) continue;
      const { error } = part;
      const value = error instanceof Error
        ? { name: error.name, message: error.message, code: "code" in error ? error.code : undefined }
        : error;
      outputs.set(part.toolCallId, { failed: true, value });
    }
    if (outputs.size !== step.toolCalls.length) return;
    for (const call of step.toolCalls) {
      const output = outputs.get(call.toolCallId);
      if (!output || (!output.failed && waited(call, output.value))) return;
      const result = !output.failed && call.toolName === "checkSubagents" ? subagentProgress(output.value) : output.value;
      hash.update(JSON.stringify([call.toolName, call.input, output.failed, result], (_, value) =>
        value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value));
    }
    return hash.digest("hex");
  } catch { return; }
}

export function repetitionAdvice(steps: readonly Step[]): { messages: ModelMessage[]; stop: boolean } {
  const keys: (string | undefined)[] = [];
  const key = (i: number) => keys[i] ??= fingerprint(steps[steps.length - 1 - i]) ?? "";
  for (let period = 1; period <= 4 && period * 3 <= steps.length; period++) {
    let matched = period;
    while (matched < Math.min(period * 4, steps.length) && key(matched) && key(matched) === key(matched % period)) matched++;
    if (matched < 3 * period) continue;
    const stop = matched === 4 * period;
    const content = stop
      ? "The same tool calls and results repeated four times without progress. Finish now with the verified findings and remaining blocker. Do not claim unverified success."
      : "The same tool calls and results repeated three times. Change approach or report the blocker instead of repeating these calls.";
    return { messages: [{ role: "user", content }], stop };
  }
  return { messages: [], stop: false };
}
