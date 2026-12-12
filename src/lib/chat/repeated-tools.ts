import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";

// Compare complete calls and their results within this turn. Never retain
// payloads or let provider IDs turn an identical step into apparent progress.
type Step = { toolCalls: readonly { toolName: string; toolCallId: string; input: unknown }[];
  toolResults: readonly { toolCallId: string; output: unknown }[] };
const waiting = /^(?:askUser|checkSubagents|wait.*|readTerminal.*|.*Status)$/i;
function fingerprint(step: Step) {
  if (!step.toolCalls.length || step.toolCalls.length !== step.toolResults.length) return;
  const outputs = new Map(step.toolResults.map(r => [r.toolCallId, r.output]));
  const hash = createHash("sha256");
  try {
    for (const call of step.toolCalls) {
      if (waiting.test(call.toolName) || !outputs.has(call.toolCallId)) return;
      hash.update(JSON.stringify([call.toolName, call.input, outputs.get(call.toolCallId)], (_, value) =>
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
