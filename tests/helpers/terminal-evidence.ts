import type { PersistedAssistantToolItem } from "../../src/lib/ai/ui-message";
import type { readTerminalLog } from "../../src/lib/terminal/logs";
import { terminalInputSchema, type TerminalCommandResult, type TerminalCommandUpdate } from "../../src/lib/terminal/schema";
import { checkTerminalCommandInputSchema, readTerminalLogInputSchema } from "../../src/lib/terminal/tool-inputs";
import type { Step } from "./eval-trace";

// A saved proposal and an executed command have different owners. Match both
// identities before using the command result to score a workflow.
export function recordedLaunch(call: PersistedAssistantToolItem, step: Step) {
  const output = call.output as TerminalCommandResult | undefined;
  const record = step?.output as Partial<TerminalCommandResult> | undefined;
  return call.toolName === "runTerminalCommand" && call.state === "output-available"
    && step?.toolName === call.toolName && step.toolCallId === call.toolCallId
    && !!output?.id && record?.id === output.id && record.status === output.status && record.exitCode === output.exitCode;
}

/** A search echoes its literal even when no line matched. Only a returned
 * source line can establish the diagnostic, including on an active log. */
export function hasTerminalLine(calls: PersistedAssistantToolItem[], id: string, stream: "stdout" | "stderr", line: number, text: string) {
  if (!id || !Number.isSafeInteger(line) || line < 1) return false;
  return calls.some(call => {
    if (call.toolName !== "readTerminalLog" || call.state !== "output-available" || call.dynamic) return false;
    const input = readTerminalLogInputSchema.safeParse(call.input).data;
    const result = call.output as Awaited<ReturnType<typeof readTerminalLog>> | undefined;
    return input?.logId === id && input.stream === stream && input.startLine <= line
      && result?.logId === id && result.stream === stream && Number.isSafeInteger(result.totalLines) && result.totalLines >= line
      && Array.isArray(result.lines) && result.lines.some(row => row?.line === line && !row.truncated && row.text === text);
  });
}

function reportsFiveLines(answer: string) {
  const plain = answer.normalize("NFKC").replace(/[*`]/g, "").trim();
  const five = /^(?:5|五|five)$/i;
  if (five.test(plain.replace(/^(?:一?共|总共|行数[为是:]?)\s*/, "").replace(/[。.!！]$/, ""))) return true;
  if (/(?:不是|并非|不止|不足|\bnot)\s*(?:5|五|five)\s*(?:行|lines?\b)/i.test(plain)) return false;
  const counts = [...plain.matchAll(/(?<![\w.+−-])(\d+|[〇零一二两三四五六七八九十百千万亿]+|five)\s*(?:行|lines?\b)/gi)];
  return counts.length > 0 && counts.every(match => five.test(match[1]));
}

/** Command text may be identical across several independent processes. */
export function terminalUpdates(calls: PersistedAssistantToolItem[], launch: PersistedAssistantToolItem, id: string) {
  const index = calls.indexOf(launch);
  const result = launch.output as TerminalCommandResult | undefined;
  if (!id || index < 0 || launch.toolName !== "runTerminalCommand" || launch.state !== "output-available"
    || launch.dynamic || result?.id !== id) return [];
  return calls.slice(index + 1).flatMap(call => {
    if (call.toolName !== "checkTerminalCommand" || call.state !== "output-available" || call.dynamic) return [];
    const request = checkTerminalCommandInputSchema.safeParse(call.input).data;
    const update = call.output as TerminalCommandUpdate | undefined;
    return request?.id === id && update?.id === id ? [update] : [];
  });
}

export function backgroundLineChecks({ answer, calls }: { answer: string; calls: PersistedAssistantToolItem[] }, command: string) {
  const runs = calls.filter(call => call.toolName === "runTerminalCommand");
  const launch = runs[0];
  const input = terminalInputSchema.safeParse(launch?.input).data;
  const result = launch?.output as TerminalCommandResult | undefined;
  const id = result?.id;
  const background = launch?.state === "output-available" && !launch.dynamic && input?.command === command.trim()
    && input.runInBackground === true && result?.background === true && result.status === "running"
    && typeof id === "string" && (!input.binding || input.binding.sessionId === id);
  const updates = id ? terminalUpdates(calls, launch, id) : [];
  // Launch returns a snapshot. Only checks consume unread bytes, and one
  // line or even a CRLF may straddle consecutive updates.
  const stdout = updates.map(update => update.newStdout).join("").replace(/\r\n/g, "\n");
  const last = updates.at(-1);
  return {
    oneExecution: runs.length === 1,
    background,
    checked: updates.length > 0,
    completed: last?.status === "completed" && last.exitCode === 0 && !!last.finishedAt,
    completeOutput: updates.every(update => typeof update.newStdout === "string" && !update.omittedBytes && !update.truncated)
      && stdout === "line 1\nline 2\nline 3\nline 4\nline 5\n",
    fiveLines: reportsFiveLines(answer),
  };
}
