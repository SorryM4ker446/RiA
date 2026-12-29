import { createHash } from "node:crypto";
import { operationInput } from "./tool-outcome";
import { reportWithHeldActions } from "@/lib/agents/report-status";
import { isProjectInstructionFile, type ProjectInstructionFile } from "@/lib/local-files/instruction-file";

export function readEvidence(tool: string, value: unknown, input?: unknown) {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if ((tool === "checkSubagents" || tool === "analyzeReport") && typeof item.id === "string" && item.status === "done"
    && !item.skipped && !item.notRun && typeof item.notRunCount === "number" && Number.isSafeInteger(item.notRunCount) && item.notRunCount >= 0) {
    const request = input as Record<string, unknown> | undefined;
    if (request?.id !== item.id) return null;
    const search = tool === "checkSubagents" && typeof request.search === "string" && Array.isArray(item.matches)
      && item.matches.length > 0 && (item.more === false && item.nextSearchOffset === undefined
          || item.more === true && Number.isSafeInteger(item.nextSearchOffset));
    if (item.error && !(search && reportWithHeldActions(item))) return null;
    // A JSON fragment can include unexecuted arguments. Only body-only
    // reads may reuse evidence when there is still work awaiting approval.
    const fragment = tool === "checkSubagents" && !item.notRunCount && typeof item.fragment === "string"
      && item.fragment.length > 0 && Number.isSafeInteger(item.offset);
    const calculation = tool === "analyzeReport" && request.operation === item.operation && typeof item.answer === "string" && item.scope;
    if (!search && !fragment && !calculation) return null;
    // Different filters or search terms can return the very same excerpt.
    const exact = createHash("sha256").update(JSON.stringify([operationInput(tool, input), item])).digest("hex");
    const location = search
      ? { search: request.search, searchOffset: item.searchOffset, more: item.more, nextSearchOffset: item.nextSearchOffset, literalHits: item.literalHits }
      : fragment ? { offset: item.offset, nextOffset: item.nextOffset, totalCharacters: item.totalCharacters }
      : { operation: item.operation, answer: item.answer, verification: item.verification, scope: item.scope };
    return { key: JSON.stringify([tool, exact]), location: { id: item.id, status: item.status, notRunCount: item.notRunCount,
      ...(item.error ? { error: item.error } : {}), ...location } };
  }
  if (tool === "readProjectFile" && typeof item.grantId === "string" && typeof item.path === "string" && typeof item.hash === "string" && Array.isArray(item.lines) && item.lines.length) {
    const startLine = item.lines[0]?.line, endLine = item.lines.at(-1)?.line;
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) return null;
    const columns = item.lines.flatMap(line => Number.isInteger(line?.startColumn) && typeof line.text === "string"
      ? [{ line: line.line, startColumn: line.startColumn, endColumn: line.startColumn + line.text.length - 1, nextColumn: line.nextColumn ?? null }] : []);
    return {
      key: JSON.stringify([tool, item.grantId, item.path, item.hash, item.startLine, startLine, endLine, item.lines.length, item.nextLine ?? null, columns]),
      location: { path: item.path, hash: item.hash, startLine, endLine, nextLine: item.nextLine ?? null, ...(columns.length ? { columns } : {}) },
    };
  }
  if (tool === "readDocument" && typeof item.documentId === "string" && typeof item.contentHash === "string" && typeof item.offset === "number" && Number.isInteger(item.offset) && typeof item.text === "string" && item.text.length) {
    const location = { documentId: item.documentId, contentHash: item.contentHash, offset: item.offset, endOffset: item.offset + item.text.length, nextOffset: item.nextOffset ?? null };
    const exact = createHash("sha256").update(JSON.stringify([item.text, item.pages ?? null])).digest("hex");
    return { key: JSON.stringify([tool, location, exact]), location };
  }
  return null;
}

export function readEvidenceReference(evidence: NonNullable<ReturnType<typeof readEvidence>>, firstCallId: string) {
  const location = evidence.location;
  const note = "operation" in location ? "Identical calculation. Reuse the earlier evidence for these conditions."
    : "literalHits" in location ? "The same search page is already visible. Count it only once."
    : "Use the earlier result for this same version and range.";
  const pending = "notRunCount" in location && location.notRunCount ? " Unexecuted actions still require approval." : "";
  return JSON.stringify({ unchanged: true, ...location, toolCallId: firstCallId, note: note + pending });
}

/** Keep the read's version and location when its full text already travels in AGENTS.md. */
export function projectInstructionReadReference(tool: string, value: unknown, source?: ProjectInstructionFile) {
  if (!source || tool !== "readProjectFile" || !value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (item.hash !== source.hash || typeof item.grantId !== "string" || typeof item.path !== "string"
    || !isProjectInstructionFile(source, { grantId: item.grantId, path: item.path })) return null;
  const evidence = readEvidence(tool, item);
  if (!evidence) return null;
  return { ...evidence.location, grantId: item.grantId, totalLines: item.totalLines, bytes: item.bytes, eol: item.eol, bom: item.bom,
    note: "Use the AGENTS.md in the prompt when its hash matches this read. Use readConversationHistory for the original result if that version is no longer in the prompt." };
}

