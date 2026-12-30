import { fileListPreview } from "@/lib/project-files/inputs/file";
import { moreMatchesLine, unresolvedLine } from "./inspect-command";
import { TERMINAL_LIMITS, type TerminalCommandResult } from "./schema";

/*
 * What the model is sent of a command's output: all of it when it is short,
 * otherwise the beginning and the end of each stream within
 * TERMINAL_LIMITS.modelOutputBytes, with a line where the rest was left out that
 * says how to read it (the log, which is kept for any output this long). The
 * result itself, as the card, the execution record and approvals use it, is
 * unchanged. Like Codex, which sends the model a short head and tail of a
 * command's output, and Claude Code, which caps a shell result and reads more on
 * request.
 */

type Streams = {
  stdout?: unknown; stderr?: unknown; newStdout?: unknown; newStderr?: unknown;
  log?: { id?: unknown } | null; truncated?: boolean; omittedBytes?: number; modelOutputOmitted?: boolean;
};

/** The first `bytes` of text, without splitting a character. */
function head(text: string, bytes: number) {
  const buffer = Buffer.from(text);
  if (buffer.length <= bytes) return text;
  let end = bytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8");
}
/** The last `bytes` of text, without splitting a character. */
function tail(text: string, bytes: number) {
  const buffer = Buffer.from(text);
  if (buffer.length <= bytes) return text;
  let start = buffer.length - bytes;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString("utf8");
}

function excerpt(text: string, budget: number, logId: string | null) {
  const size = Buffer.byteLength(text);
  if (size <= budget) return text;
  const start = head(text, Math.floor(budget * 0.75)), end = tail(text, budget - Buffer.byteLength(start));
  const left = size - Buffer.byteLength(start) - Buffer.byteLength(end);
  const where = logId ? `; read them with readTerminalLog (logId ${logId}), and search it before concluding something was not printed` : "";
  return `${start}\n… [${left} bytes of this output are not shown here${where}] …\n${end}`;
}

export function isTerminalOutputTool(name: string) {
  return name === "runTerminalCommand" || name === "checkTerminalCommand" || name === "stopTerminalCommand";
}

/** Old records can still contain verdicts inferred from the text they captured. */
export function stripLegacyTerminalFields(output: unknown) {
  if (!output || typeof output !== "object" || Array.isArray(output)) return output;
  if (!("testSummary" in output || "buildSummary" in output || "outputReportsFailure" in output || "environment" in output)) return output;
  const { testSummary: _test, buildSummary: _build, outputReportsFailure: _failure, environment: _environment, ...result } = output as Record<string, unknown>;
  return result;
}

// Only omit a verbatim copy of the discovery rows. Unexpected diagnostics,
// incomplete captures and older receipts with different output stay readable.
function inspectionForModel(result: Partial<TerminalCommandResult>) {
  const { stdout, toolResolution, ...receipt } = result;
  if (result.status !== "completed" || result.exitCode !== 0 || result.truncated || !stdout || typeof stdout !== "string"
    || !toolResolution || typeof toolResolution !== "object") return result;
  const batch = "tools" in toolResolution;
  const tools = batch ? toolResolution.tools : [toolResolution];
  if (!Array.isArray(tools) || !tools.length) return result;
  const lines = [];
  for (const tool of tools) {
    if (typeof tool?.name !== "string" || !Array.isArray(tool.shadowed)) return result;
    if (batch) lines.push(`[${tool.name}]`);
    if (tool.selected === null) lines.push(unresolvedLine);
    else for (const match of [tool.selected, ...tool.shadowed]) {
      if (typeof match?.kind !== "string" || typeof match.command !== "string"
        || (match.target !== undefined && typeof match.target !== "string")) return result;
      lines.push(`${match.kind}|${match.command}|${match.target ?? ""}`);
    }
    if (tool.moreMatches) lines.push(moreMatchesLine);
  }
  const duplicate = stdout.trimEnd().replaceAll("\r\n", "\n") === lines.join("\n");
  if (batch && Buffer.byteLength(JSON.stringify(toolResolution)) > TERMINAL_LIMITS.modelOutputBytes) {
    // Keep each first match before spending the whole preview on alternatives.
    const summary = { ...toolResolution, tools: tools.map(tool => ({
      ...tool, shadowed: [], moreMatches: tool.moreMatches || tool.shadowed.length > 0,
    })) };
    if (duplicate && Buffer.byteLength(JSON.stringify(summary)) <= TERMINAL_LIMITS.modelOutputBytes) {
      return { ...receipt, toolResolution: summary, modelOutputOmitted: true };
    }
    return { ...receipt, stdout, modelOutputOmitted: true };
  }
  return duplicate ? { ...receipt, toolResolution } : result;
}

/** The command result as the model reads it. */
export function terminalResultForModel(output: unknown) {
  const raw = stripLegacyTerminalFields(output);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  let captured = "toolResolution" in raw && "stdout" in raw && !("newStdout" in raw)
    ? inspectionForModel(raw as Partial<TerminalCommandResult>) : raw;
  if ("deliverables" in captured && Array.isArray(captured.deliverables) && captured.deliverables.every(path => typeof path === "string")) {
    const { paths, omitted } = fileListPreview(captured.deliverables);
    if (omitted) captured = { ...captured, deliverables: paths, omittedDeliverables: omitted };
  }
  const changes = (captured as { fileChanges?: { complete?: unknown; files?: unknown } }).fileChanges;
  const binary = changes?.complete === true && Array.isArray(changes.files) && changes.files.some(file =>
    file?.after?.lines === undefined && file?.after?.bytes > 0 && typeof file.after.hash === "string");
  const result = binary ? { ...captured, fileCheckHint: [
    "If a binary here is a deliverable, check it before reporting it ready. Keep validation within the user's write limits.",
    "For a format readProjectFile cannot inspect, use runTerminalCommand again with both command (the validation script) and verifyFile (the workspace-relative path string).",
    "Test the contents, fail on errors, then print exactly one SHA-256 digest line for those bytes, e.g. (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash. Confirm fileCheck.status is matched.",
  ].join(" ") } : captured;
  const view = result as Streams;
  const update = "newStdout" in view;
  const outField = update ? "newStdout" : "stdout", errField = update ? "newStderr" : "stderr";
  const stdout = view[outField], stderr = view[errField];
  const out = typeof stdout === "string" ? stdout : "", err = typeof stderr === "string" ? stderr : "";
  const outBytes = Buffer.byteLength(out), errBytes = Buffer.byteLength(err), budget = TERMINAL_LIMITS.modelOutputBytes;
  const lost = view.modelOutputOmitted || (update ? Boolean(view.omittedBytes) : view.truncated);
  if (outBytes + errBytes <= budget) return lost ? { ...result, modelOutputOmitted: true } : result;
  // Shared between the streams by size, so a short error stream is shown whole beside a long log.
  const errBudget = Math.min(errBytes, Math.max(Math.floor(budget * errBytes / (outBytes + errBytes)), Math.min(errBytes, 2048)));
  const logId = typeof view.log?.id === "string" ? view.log.id : null;
  return { ...result, [outField]: excerpt(out, budget - errBudget, logId), [errField]: excerpt(err, errBudget, logId), modelOutputOmitted: true };
}

export const terminalModelOutput = ({ output }: { output: unknown }) => ({ type: "json" as const, value: terminalResultForModel(output) as never });
