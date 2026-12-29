import type { ModelMessage, ToolSet } from "ai";
import { ToolProgress, type ToolStep } from "@/lib/agent/tool-progress";
import { reportWithHeldActions } from "@/lib/agents/report-status";
import { operationInput } from "@/lib/chat/tool-outcome";
import type { TerminalCommandResult, TerminalCommandUpdate, TerminalInput } from "@/lib/terminal/schema";
import type { CheckTerminalCommandInput } from "@/lib/terminal/tool-inputs";

// A check may return immediately even with a timeout, e.g. when a saved
// line already matches. Check for real waits, new output and user answers.
function breaksCycle(call: ToolStep["toolCalls"][number], output: unknown) {
  if (call.toolName === "askUser") return !!output && typeof output === "object" && "answers" in output
    && Array.isArray(output.answers) && output.answers.length > 0;
  if (call.toolName !== "checkTerminalCommand") return false;
  const input = call.input as CheckTerminalCommandInput | undefined;
  const result = output as TerminalCommandUpdate | undefined;
  // These are deltas. Two identical lines can be two distinct events.
  if (result?.newStdout || result?.newStderr || result?.omittedBytes) return true;
  if (!result || typeof input?.waitSeconds !== "number" || !(input.waitSeconds > 0)) return false;
  // An exit code can precede the final file snapshot. Only an explicit
  // null keeps that wait open on a process that has already exited.
  if (result.status !== "running" && result.finishedAt !== null) return false;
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

function receiptValue(name: string, value: unknown) {
  if (name === "checkSubagents") return subagentProgress(value);
  if (!value || typeof value !== "object") return value;
  if (name === "searchKnowledge" && "diagnostics" in value && value.diagnostics && typeof value.diagnostics === "object") {
    const { durationMs: _duration, ...diagnostics } = value.diagnostics as Record<string, unknown>;
    return { ...value, diagnostics };
  }
  if (name === "webSearch") {
    const { requestId: _request, usage: _usage, ...result } = value as Record<string, unknown>;
    return result;
  }
  return value;
}

// Only a finished foreground command can establish the same failure. A
// partial capture can hide a different diagnostic, and a retry can write
// files even when the process eventually exits with the same error.
function terminalFailure(request: unknown, input: unknown, output: TerminalCommandResult & { modelOutputOmitted?: boolean }) {
  const command = request as TerminalInput | undefined;
  const binding = command?.binding;
  if (!command?.command || command.runInBackground || command.interactive || output.background || !output.finishedAt
    || !binding?.revision || !binding.sessionId || !binding.cwd || !binding.grantId
    || binding.sessionId !== output.id || binding.cwd !== output.cwd
    || binding.grantId !== output.grantId || command.grantId !== output.grantId) return;
  const { id: _id, startedAt: _start, finishedAt: _end, log, ...receipt } = output;
  const { id: _logId, expiresAt: _expires, ...details } = log ?? {};
  const value = log ? { ...receipt, log: details } : receipt;
  const { status, shell, exitCode, stdout, stderr, fileChanges } = receipt;
  const complete = status === "failed" && Number.isInteger(exitCode) && exitCode !== 0
    && typeof stdout === "string" && typeof stderr === "string" && receipt.truncated === false
    && !output.modelOutputOmitted && (!log || log.complete === true)
    && fileChanges?.complete === true && Array.isArray(fileChanges.files) && fileChanges.files.length === 0;
  const { binding: target } = input as Partial<TerminalInput>;
  return { input, value, evidence: [target, shell, status, exitCode, stdout, stderr], advisoryOnly: !complete };
}

// Only compare across inputs where the receipt identifies the evidence.
// A different file, a next page, a write or an opaque extension result may
// represent real work even when its visible text is unchanged.
function evidence(call: ToolStep["toolCalls"][number], output: unknown) {
  if (!output || typeof output !== "object") return;
  const record = output as Record<string, unknown>;
  const input = call.input as Record<string, unknown> | undefined;
  if (record.notRun === true || typeof record.skipped === "string") {
    const { query: _query, ...reason } = record;
    return reason;
  }
  switch (call.toolName) {
    case "webSearch":
    case "searchKnowledge": {
      if (!Array.isArray(record.results)) return;
      const { query: _query, ...result } = record;
      return result;
    }
    case "searchProjectFiles":
      if (input?.literal && !input.cursor && record.status === "not-found" && !record.nextCursor) {
        const { literal: _literal, limit: _limit, ...scope } = input;
        return [scope, record];
      }
      break;
    case "readConversationHistory":
      if (input?.query && record.found === false && record.moreMayExist === false) return record;
      break;
    case "findExtensionTools":
      if (input?.query && Array.isArray(record.loaded) && !record.loaded.length && Array.isArray(record.tools) && !record.tools.length) return record;
      break;
    case "findExternalProjectFiles":
      if (record.status === "not-found") return record;
      break;
    case "analyzeReport":
      // A different expression can yield the same observations. Compare
      // the full receipt, including scope, source examples and verification.
      // Only identical calls can trigger the hard stop.
      if (record.status === "done" && record.id && !record.error && !record.skipped
        && (record.scope && typeof record.answer === "string" || record.answer === null && typeof record.note === "string")) return record;
      break;
    case "checkSubagents":
      // Until the report exists a search only returns the live snapshot.
      if (record.status === "running" && record.id) return record;
      if (input?.search && !input.searchOffset && record.more === false && Array.isArray(record.matches)) return record;
      break;
    case "readTerminalLog": {
      if (!record.complete || record.nextLine || !Array.isArray(record.lines) || record.lines.length) return;
      const { search: _search, ...result } = record;
      return [input?.startLine, input?.startColumn, result];
    }
    case "checkTerminalCommand":
      if (record.status) return [input?.id, record];
      break;
  }
}

// A completed report is immutable. Count exact revisits even if other
// steps intervene, including repeated reads of a page that has more hits.
function reportRevisit(call: ToolStep["toolCalls"][number], output: unknown): 2 | 3 | undefined {
  if (call.invalid || (call.toolName !== "checkSubagents" && call.toolName !== "analyzeReport")) return;
  const result = output as Record<string, unknown> | undefined;
  const input = call.input as Record<string, unknown> | undefined;
  if (result?.status !== "done" || !result.id || result.id !== input?.id || result.skipped || result.notRun === true) return;
  if (result.error && !(call.toolName === "checkSubagents" && typeof input?.search === "string"
    && Array.isArray(result.matches) && result.matches.length && reportWithHeldActions(result))) return;
  if (call.toolName === "analyzeReport") {
    if (!result.scope || typeof result.answer !== "string") return;
    const verification = result.verification as { matches?: boolean } | undefined;
    return verification?.matches === true && input?.verify === result.answer ? 2 : 3;
  }
  if ((Array.isArray(result.matches) && result.matches.length)
    || (typeof result.report === "string" && result.report.length)
    || (typeof result.fragment === "string" && result.fragment.length)) return 3;
}

function project(call: ToolStep["toolCalls"][number], output: unknown, failed: boolean) {
  const input = call.invalid ? call.input : operationInput(call.toolName, call.input);
  if (failed) {
    // A process can change files before its output stream throws. Only a
    // schema rejection establishes that the command never started.
    if (!call.invalid && call.toolName === "runTerminalCommand") {
      const target = (input as Partial<TerminalInput> | undefined)?.binding;
      return { input, value: output, evidence: [target, output], advisoryOnly: true };
    }
    // For invalid calls the SDK stringifies the whole input in tool-error.
    // Compare the underlying schema issues without losing the exact receipt.
    if (call.invalid) {
      let cause = call.error;
      for (let depth = 0; depth < 4 && cause instanceof Error; depth++) {
        if ("issues" in cause && Array.isArray(cause.issues) && cause.issues.length) {
          return { input, value: output, evidence: { issues: cause.issues } };
        }
        cause = cause.cause;
      }
    }
    return { input, value: output, evidence: output };
  }
  if (breaksCycle(call, output)) return;
  if (call.toolName === "runTerminalCommand" && output && typeof output === "object" && "status" in output
    && output.status !== "skipped") {
    if (output.status !== "failed" && output.status !== "timed-out") return;
    return terminalFailure(call.input, input, output as TerminalCommandResult);
  }
  const value = receiptValue(call.toolName, output);
  return { input, value, evidence: evidence(call, value), revisitAfter: reportRevisit(call, value) };
}

const notes = {
  revisit: "The same report calls returned the same evidence again. Check the source, scope and calculation against the request. If they suffice, answer now. Otherwise target the missing evidence. Continue a search with its nextSearchOffset for the same report and query, or start a new query without an offset.",
  replan: "Different tool inputs keep returning the same evidence or error. Change approach if this is not advancing the task. Check the source, scope or prerequisites. Continue useful exploration and verification, or explain the blocker.",
  terminal: "Terminal requests keep meeting the same obstacle. Check whether the command ran, inspect the full log when available and verify actual effects before retrying. Change approach if blocked, or explain what is missing.",
  warn: "The same tool calls and results repeated three times. Change approach or report the blocker instead of repeating these calls.",
  calculation: "The same tool calls and results repeated three times. If visible evidence covers the request, answer now. Change approach only for unsupported parts or explain the blocker.",
  finish: "The same tool calls and results repeated four times without progress. Finish now with the verified findings and remaining blocker. Do not claim unverified success.",
};

/** Bind to the private SDK registry of one chat or task agent. */
export function createModelProgress(tools?: ToolSet) {
  const progress = new ToolProgress(project);
  let finalAnswerOnly = false;
  return {
    tools,
    get finalAnswerOnly() { return finalAnswerOnly; },
    beforeStep(previous?: ToolStep, preceding?: readonly ToolStep[]): ModelMessage[] {
      // Restore history without reissuing old advice or enforcing an old decision.
      if (preceding) for (const step of preceding) progress.observe(step);
      const decision = progress.observe(previous);
      if (decision === "replan" && previous?.toolCalls.some(call => call.toolName === "runTerminalCommand")) {
        return [{ role: "user", content: notes.terminal }];
      }
      if (decision === "warn" && previous?.toolCalls.length === 1) {
        const call = previous.toolCalls[0];
        if (call.toolName === "analyzeReport" && reportRevisit(call, previous.toolResults[0]?.output)) {
          return [{ role: "user", content: notes.calculation }];
        }
      }
      if (decision === "finish") {
        finalAnswerOnly = true;
        // A provider can ignore toolChoice. Also remove executable entries
        // before the SDK receives any calls from the final request.
        if (tools) for (const id of Object.keys(tools)) delete tools[id];
      }
      return decision ? [{ role: "user", content: notes[decision] }] : [];
    },
  };
}
