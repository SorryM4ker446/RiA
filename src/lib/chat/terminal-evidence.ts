import { isTerminalOutputTool, terminalResultForModel } from "@/lib/terminal/model-output";
import { terminalBuildSummarySchema, terminalFileChangesSchema, terminalLogReferenceSchema, terminalTestSummarySchema, type TerminalFileChanges, type TerminalLogReference } from "@/lib/terminal/schema";

type Page = { totalLines: number; totalBytes: number; ranges: [number, number][] };
type Output = { id?: unknown; grantId?: unknown; status?: unknown; exitCode?: unknown; finishedAt?: unknown; fileChanges?: unknown; log?: unknown; modelOutputOmitted?: boolean; testSummary?: unknown; buildSummary?: unknown; outputReportsFailure?: boolean };
type Artifact = { grantId: string; path: string; hash: string; bytes: number };
type CommandEvidence = { log: TerminalLogReference | null; reportedFailure: boolean; artifact?: Artifact; finishedAt?: number };
type FileResult = { grantId?: unknown; path?: unknown; hash?: unknown; bytes?: unknown; startLine?: unknown; totalLines?: unknown; nextLine?: unknown; lines?: unknown };

/** A search returns leads. Only complete, gap-free reads establish that all saved output was available for review. */
export function createTerminalEvidenceReview() {
  const commands = new Map<string, CommandEvidence>();
  const pages = new Map<string, Page>();
  const matches = new Map<string, Set<string>>();
  const visibleLines = new Map<string, string[]>();
  const visibleSummaries = new Set<string>();
  const visibleArtifacts = new Set<string>();
  const reviewedArtifacts = new Set<string>();
  const changedArtifacts = new Set<string>();

  function invalidateArtifact(grantId: unknown, path: unknown, hash: unknown, changedAt?: number) {
    for (const [id, { artifact, finishedAt }] of commands) {
      if (changedAt !== undefined && finishedAt !== undefined && changedAt < finishedAt) continue;
      if (artifact && artifact.grantId === grantId && artifact.path === path && artifact.hash !== hash) changedArtifacts.add(id);
    }
  }

  function observe(tool: string, output: unknown, visible = true) {
    if (!output || typeof output !== "object") return;
    if (isTerminalOutputTool(tool)) {
      const result = terminalResultForModel(output) as Output;
      const changes = terminalFileChangesSchema.safeParse(result.fileChanges).data;
      const finishedAt = typeof result.finishedAt === "string" ? Date.parse(result.finishedAt) : NaN;
      // Checking a completed background command can return an older file snapshot.
      if (changes) for (const file of changes.files) invalidateArtifact(result.grantId, file.path, file.after?.hash, finishedAt);
      if (typeof result.id !== "string" || result.status !== "completed" || result.exitCode !== 0) return;
      const previous = commands.get(result.id);
      const reportedFailure = result.outputReportsFailure === true;
      if (!result.modelOutputOmitted && !reportedFailure && !previous) return;
      const log = terminalLogReferenceSchema.safeParse(result.log);
      commands.set(result.id, {
        log: log.success && log.data.id === result.id ? log.data : previous?.log ?? null,
        reportedFailure: Boolean(previous?.reportedFailure || reportedFailure),
        artifact: outputArtifact(result.grantId, changes) ?? previous?.artifact,
        finishedAt: Number.isFinite(finishedAt) ? finishedAt : previous?.finishedAt,
      });
    } else if (tool === "editProjectFile" || tool === "readProjectFile") {
      const file = output as FileResult;
      invalidateArtifact(file.grantId, file.path, file.hash);
    } else if (tool === "readTerminalLog") {
      observeLog(output, visible);
      return;
    }
    if (visible) observeVisible(tool, output);
  }

  function outputArtifact(grantId: unknown, changes: TerminalFileChanges | undefined): Artifact | undefined {
    if (typeof grantId !== "string" || !changes?.complete || changes.files.length !== 1) return;
    const { path, after } = changes.files[0];
    if (after?.hash) return { grantId, path, hash: after.hash, bytes: after.bytes };
  }

  function observeVisible(tool: string, output: unknown) {
    if (!output || typeof output !== "object") return;
    if (isTerminalOutputTool(tool)) {
      const result = output as Output;
      if (typeof result.id !== "string" || result.status !== "completed" || result.exitCode !== 0) return;
      if (terminalTestSummarySchema.safeParse(result.testSummary).success || terminalBuildSummarySchema.safeParse(result.buildSummary).success) visibleSummaries.add(result.id);
      const artifact = commands.get(result.id)?.artifact;
      if (artifact) {
        const visible = outputArtifact(result.grantId, terminalFileChangesSchema.safeParse(result.fileChanges).data);
        if (visible && visible.grantId === artifact.grantId && visible.path === artifact.path &&
          visible.hash === artifact.hash && visible.bytes === artifact.bytes) visibleArtifacts.add(result.id);
      }
    } else if (tool === "readProjectFile") {
      const file = output as FileResult;
      if (file.startLine !== 1 || file.nextLine !== null || !Array.isArray(file.lines) || file.lines.length !== file.totalLines ||
        !file.lines.every((line, i) => line?.line === i + 1 && !line.truncated && typeof line.text === "string")) return;
      for (const [id, { artifact }] of commands) {
        if (visibleArtifacts.has(id) && artifact && artifact.grantId === file.grantId && artifact.path === file.path &&
          artifact.hash === file.hash && artifact.bytes === file.bytes) reviewedArtifacts.add(id);
      }
    } else if (tool === "readTerminalLog") observeLog(output, true);
  }

  function observeLog(output: object, visible: boolean) {
    const result = output as { logId?: unknown; stream?: unknown; totalLines?: unknown; totalBytes?: unknown; complete?: unknown; search?: unknown; lines?: unknown;
      modelOutputOmitted?: boolean };
    if (typeof result.logId !== "string" || (result.stream !== "stdout" && result.stream !== "stderr") ||
      typeof result.totalLines !== "number" || typeof result.totalBytes !== "number" || !Array.isArray(result.lines)) return;
    const log = commands.get(result.logId)?.log;
    if (!log) return;
    const lines = result.lines as { line: number; text: string; truncated?: boolean }[];
    const key = `${result.logId}/${result.stream}`;
    if (result.search) {
      const saved = matches.get(result.logId) ?? new Set<string>();
      for (const line of lines) {
        if (saved.size >= 4) break;
        if (line && Number.isInteger(line.line) && typeof line.text === "string") saved.add(`${result.stream}:${line.line} ${line.text.slice(0, 240)}`);
      }
      if (saved.size) matches.set(result.logId, saved);
    }
    if (!visible || result.search) return;
    if (result.totalBytes === log[`${result.stream}Bytes`]) {
      const selected = lines.filter(line => line && Number.isInteger(line.line) && typeof line.text === "string" && line.text.trim() && !line.truncated);
      if (selected.length) visibleLines.set(result.logId, selected.slice(-4).map(line => `${result.stream}:${line.line} ${line.text.slice(0, 240)}`));
    }
    if (result.complete !== true || result.modelOutputOmitted) return;
    const first = lines[0]?.line;
    const last = first + lines.length - 1;
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first || last > result.totalLines ||
      lines.some((line, i) => !line || line.truncated || line.line !== first + i || typeof line.text !== "string")) return;
    const previous = pages.get(key);
    const ranges: [number, number][] = previous?.totalBytes === result.totalBytes && previous.totalLines === result.totalLines ? previous.ranges : [];
    const next: [number, number] = [first, last];
    const merged: [number, number][] = [];
    for (const [start, end] of [...ranges, next].sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    pages.set(key, { totalLines: result.totalLines, totalBytes: result.totalBytes, ranges: merged });
  }

  function reviewed(log: TerminalLogReference | null) {
    return log?.complete === true && (["stdout", "stderr"] as const).every(stream => {
      const bytes = log[`${stream}Bytes`];
      if (bytes === 0) return true;
      const page = pages.get(`${log.id}/${stream}`);
      return page?.totalBytes === bytes && page.ranges[0]?.[0] === 1 && page.ranges[0][1] === page.totalLines;
    });
  }

  function pending() {
    return [...commands].flatMap(([id, { log, reportedFailure }]) => {
      if (!reportedFailure && (visibleSummaries.has(id) || (reviewedArtifacts.has(id) && !changedArtifacts.has(id)) || reviewed(log))) return [];
      return [{ id, reportedFailure, hasCompleteLog: log?.complete === true, matchedLines: [...(matches.get(id) ?? visibleLines.get(id) ?? [])] }];
    });
  }
  function clearVisibleCoverage() {
    pages.clear();
    visibleLines.clear();
    visibleSummaries.clear();
    visibleArtifacts.clear();
    reviewedArtifacts.clear();
  }
  return { observe, observeVisible, pending, clearVisibleCoverage, hasCommands: () => commands.size > 0 };
}
