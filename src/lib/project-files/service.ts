import { chmod, open, stat, writeFile } from "node:fs/promises";
import { posix } from "node:path";
import { readScopedProjectInstructions } from "@/lib/local-files/project-instructions";
import { verifyDelegatedDirectory, type DelegatedDirectory } from "@/lib/local-files/delegated-directory";
import { z } from "zod";
import { withFileWriteLock } from "@/lib/local-files/file-writes";
import { LOCAL_FILE_LIMITS, LocalFileRefused } from "@/lib/local-files/limits";
import { fileVersionIdentity, resolveProjectFile } from "@/lib/local-files/safe-path";
import { ApiError } from "@/lib/server/api-error";
import { terminalGrant } from "@/lib/terminal/runtime";
import { prepareEditCheckpoint } from "@/lib/checkpoints/record";
import { commitFile, type CommitResult } from "@/lib/checkpoints/commit";
import { sha256 } from "@/lib/checkpoints/store";
import { applyEdits, changedEdit, editConflict, editSize, matchText, replacementRegion, unifiedDiff, validEdit, type EditSource, type Region } from "./edits";
import { formatProjectText } from "./format";
import { cellEdits, notebookRange, readCells, replaceCells } from "./notebook";
import { contentHash, decodeProjectText, encodeProjectText, lineCount, toWorking, type ProjectText } from "./text";
import { externalFileTarget } from "./external-target";
import { t } from "@/lib/locale";
import { checkDocumentRead, documentReadFields, localFileContentKind, readLocalFileContent, type LocalFileImages } from "./content";
import { isSvgPath } from "./svg-image";
import { readTable, tableFormat, tableRange } from "./table";

/**
 * Line-addressed reads and exact text edits for terminal-enabled folders.
 *
 * Both follow the folder's terminal permission and approval mode. An edit is
 * planned from the file as it is now, bound to that content's hash and the
 * resulting content's hash, and written only if both still hold: a file that
 * changed after the model read it, or after the user approved the diff, is
 * refused rather than merged.
 */
export const PROJECT_FILE_LIMITS = {
  readLines: 2000,
  defaultLines: 400,
  readBytes: 64 * 1024,
  lineCharacters: 2000,
  edits: 50,
  editCharacters: 1_000_000,
  diffCharacters: 60_000,
} as const;

const hashSchema = z.string().regex(/^[0-9a-f]{16}$/);
export const projectGrantId = z.string().min(1).max(200).describe("ID of the conversation's granted workspace.");
export const projectPath = z.string().min(1).max(2000).describe("Path relative to the workspace, or an absolute path inside it.");

const encodingField = z.enum(["utf-8", "utf-16le", "utf-16be", "gbk", "windows-1252", "shift_jis"]).optional()
  .describe("Explicit text encoding for ambiguous or legacy files. Repeat on edit. BOM must match.");
export const readProjectFileInputSchema = z.strictObject({
  grantId: projectGrantId,
  path: projectPath,
  startLine: z.number().int().min(1).default(1).describe("First 1-based line to return."),
  lineCount: z.number().int().min(1).max(PROJECT_FILE_LIMITS.readLines).default(PROJECT_FILE_LIMITS.defaultLines),
});
export type ReadProjectFileInput = z.infer<typeof readProjectFileInputSchema>;

export const projectEditBindingSchema = z.strictObject({
  grantId: z.string().min(1), revision: z.string().min(1), cwd: z.string().min(1), path: z.string().min(1),
  beforeHash: hashSchema.nullable(), afterHash: hashSchema,
  diff: z.string(), added: z.number().int().nonnegative(), removed: z.number().int().nonnegative(), created: z.boolean(),
  instructionsVersion: hashSchema.nullable().optional(),
  fileVersion: z.string().max(200).nullable().optional(),
  /** Set when the file no longer matches what was proposed; execution refuses. */
  stale: z.boolean().optional(),
});
export type ProjectEditBinding = z.infer<typeof projectEditBindingSchema>;

export const editProjectFileFields = z.strictObject({
  grantId: projectGrantId,
  path: projectPath,
  expectedHash: hashSchema.optional().describe("Hash returned by readProjectFile for this file. Required when the file exists; omit to create a new file."),
  edits: z.array(z.strictObject({
    oldText: z.string().describe("Exact text to replace. Empty only for insertion with unique surrounding context."),
    newText: z.string().describe("Replacement text; empty deletes oldText."),
    contextBefore: z.string().min(1).optional().describe("Exact unchanged text immediately before oldText, including whitespace."),
    contextAfter: z.string().min(1).optional().describe("Exact unchanged text immediately after oldText, including whitespace."),
    replaceAll: z.boolean().optional().describe("Replace every occurrence instead of requiring exactly one."),
  }).refine(validEdit, "Use unique context for insertions. Do not combine context with replaceAll.")).min(1).max(PROJECT_FILE_LIMITS.edits).optional(),
  encoding: encodingField,
  cells: cellEdits.optional().describe("Replace source in existing .ipynb cells by 1-based cell number. Keep metadata and saved outputs, which may be stale."),
  format: z.literal("typescript").optional().describe("Format an existing JS or TS file with the bundled formatter (two spaces). Use alone with expectedHash."),
  content: z.string().optional().describe("Complete file content, to create a new file or rewrite an existing one."),
  instructionsVersion: hashSchema.optional().describe("When the target directory has scoped AGENTS.md instructions, use the version returned with them by listProjectDirectory or readProjectFile."),
  binding: projectEditBindingSchema.optional(),
});
export const singleEditMode = (input: { edits?: unknown; content?: string; format?: string; cells?: unknown }) =>
  [input.edits, input.content, input.format, input.cells].filter(value => value !== undefined).length === 1;
export const editModeMessage = "Provide either edits or content, or format or cells alone.";
export const editProjectFileInputSchema = editProjectFileFields.refine(singleEditMode, editModeMessage);
export type EditProjectFileInput = z.infer<typeof editProjectFileInputSchema>;

const refuse = (message: string) => new ApiError({ code: "CONFLICT", message });
const invalid = (message: string) => new ApiError({ code: "VALIDATION_ERROR", message });

/** File tools are a way of using terminal access, so they require exactly that. */
export async function projectGrant(grantId: string, directoryScope?: DelegatedDirectory) {
  if (directoryScope) {
    if (directoryScope.grantId !== grantId) throw new ApiError({ code: "FORBIDDEN", message: t("server.workspace.notCurrent") });
    return verifyDelegatedDirectory(directoryScope);
  }
  return terminalGrant(grantId);
}

export async function readBoundVersion(absolutePath: string, identity: string, signal?: AbortSignal,
  changed: () => Error = () => refuse(t("server.externalFile.changed"))) {
  signal?.throwIfAborted();
  const file = await open(absolutePath, "r").catch(() => { throw changed(); });
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.nlink > 1 || fileVersionIdentity(info) !== identity || info.size > LOCAL_FILE_LIMITS.fileBytes) throw changed();
    const bytes = Buffer.alloc(Number(info.size));
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw changed();
      offset += bytesRead;
    }
    if (fileVersionIdentity(await file.stat({ bigint: true })) !== identity) throw changed();
    return bytes;
  } finally { await file.close(); }
}

async function readCurrent(absolutePath: string, expectedIdentity?: string, signal?: AbortSignal, changed?: () => ApiError, encoding?: ProjectText["encoding"]) {
  if (!expectedIdentity) return null;
  const bytes = await readBoundVersion(absolutePath, expectedIdentity, signal, changed);
  return { bytes, hash: contentHash(bytes), file: decodeProjectText(bytes, encoding) };
}

/** When a file was last modified, in milliseconds. */
export async function projectFileModifiedAt(input: { grantId: string; path: string }, signal?: AbortSignal) {
  const grant = await projectGrant(input.grantId);
  const target = await resolveProjectFile(grant, input.path, "read");
  signal?.throwIfAborted();
  return (await stat(target.absolutePath)).mtimeMs;
}

export async function readProjectFile(input: ReadProjectFileInput & TextColumns, signal?: AbortSignal, verifyWorkspace?: () => Promise<void>,
  directoryScope?: DelegatedDirectory) {
  const grant = await projectGrant(input.grantId, directoryScope);
  const target = await resolveProjectFile(grant, input.path, "read");
  const instructions = await readScopedProjectInstructions(grant, posix.dirname(target.relativePath), signal);
  const output = await readProjectText(target, input, signal);
  await verifyWorkspace?.();
  await recheckProjectGrant(grant, directoryScope);
  signal?.throwIfAborted();
  return { grantId: grant.id, ...output, ...(instructions ? { instructions } : {}) };
}

export async function recheckProjectGrant(grant: Awaited<ReturnType<typeof terminalGrant>>, directoryScope?: DelegatedDirectory) {
  const current = await projectGrant(grant.id, directoryScope);
  if (current.realPath !== grant.realPath || current.updatedAt.getTime() !== grant.updatedAt.getTime()) throw refuse(t("server.terminal.folderChanged"));
}

export const textColumnFields = {
  encoding: encodingField,
  notebook: notebookRange.optional().describe("Read .ipynb sources by 1-based cell range. Outputs are counted, never executed."),
  startColumn: z.number().int().min(1).max(LOCAL_FILE_LIMITS.fileBytes + 1).optional().describe("Read only startLine from this 1-based UTF-16 column. Use a search result column or a line's nextColumn."),
  expectedHash: hashSchema.optional().describe("Hash from the search or previous read. Refuses if the file changed."),
};
type TextColumns = { startColumn?: number; expectedHash?: string; encoding?: ProjectText["encoding"]; notebook?: z.infer<typeof notebookRange> };
export const readProjectFileToolInput = readProjectFileInputSchema.extend({ ...documentReadFields, ...textColumnFields,
  pdfView: z.enum(["image", "ocr"]).optional().describe("Render one PDF page as a picture or read a scanned page with OCR. Choose startPage (default 1). Omit pdfView for embedded text."),
  svgView: z.literal("image").optional().describe("Render a static SVG as a picture. Omit svgView to read the SVG source."),
  table: tableRange.optional().describe("Read a bounded CSV or XLSX range as cells. XLSX defaults to the first sheet and range A1:L20. CSV defaults to raw text when table is omitted."),
});

export async function readProjectFileForChat(input: z.infer<typeof readProjectFileToolInput>, images?: LocalFileImages,
  verifyWorkspace?: () => Promise<void>, signal?: AbortSignal, imageId?: string, directoryScope?: DelegatedDirectory) {
  const formatFor = (name: string) => input.svgView && isSvgPath(name) ? "svg" as const : localFileContentKind(name);
  const format = formatFor(input.path);
  const structured = tableFormat(input.path, input.table !== undefined);
  if (input.table && !structured) throw invalid(t("server.localContent.invalidTableRange"));
  checkDocumentRead(format, input);
  if (!format && !structured) return readProjectFile(input, signal, verifyWorkspace, directoryScope);
  if (input.notebook || input.encoding || input.startColumn !== undefined || input.expectedHash !== undefined) throw invalid(t("server.localContent.invalidRange"));
  const grant = await projectGrant(input.grantId, directoryScope);
  const resolve = async () => {
    await verifyWorkspace?.();
    const currentGrant = await projectGrant(input.grantId, directoryScope);
    if (currentGrant.realPath !== grant.realPath || currentGrant.updatedAt.getTime() !== grant.updatedAt.getTime()) {
      throw refuse(t("server.externalFile.changed"));
    }
    const target = await resolveProjectFile(currentGrant, input.path, "read");
    return externalFileTarget(target.absolutePath, { reportReadErrors: true });
  };
  const target = await resolve();
  if (formatFor(target.absolute) !== format || tableFormat(target.absolute, input.table !== undefined) !== structured) {
    throw new ApiError({ code: "UNSUPPORTED_MEDIA_TYPE", message: t("server.media.unsupportedType") });
  }
  const relative = await resolveProjectFile(grant, target.absolute, "read");
  const instructions = await readScopedProjectInstructions(grant, posix.dirname(relative.relativePath), signal);
  const source = {
    path: target.absolute,
    version: target.identity,
    imageId,
    read: () => readBoundVersion(target.absolute, target.identity, signal),
    verify: async () => {
      const current = await resolve();
      if (current.absolute !== target.absolute || current.identity !== target.identity) throw refuse(t("server.externalFile.changed"));
    },
  };
  if (structured) {
    const output = await readTable(await source.read(), structured, input.table ?? tableRange.parse({}), signal);
    await source.verify();
    signal?.throwIfAborted();
    return { ...output, path: relative.relativePath, grantId: grant.id, ...(instructions ? { instructions } : {}) };
  }
  const output = await readLocalFileContent(format!, source, input, images, signal);
  return { ...output, grantId: grant.id, ...(output.kind === "local-file-image" ? { grantRevision: grant.updatedAt.toISOString() } : {}),
    ...(instructions ? { instructions } : {}) };
}

export async function readProjectText(target: Pick<Awaited<ReturnType<typeof resolveProjectFile>>, "absolutePath" | "relativePath" | "expectedIdentity">,
  input: Pick<ReadProjectFileInput, "startLine" | "lineCount"> & TextColumns, signal?: AbortSignal,
  source: EditSource = { path: target.relativePath, readTool: "readProjectFile" }) {
  signal?.throwIfAborted();
  const current = await readCurrent(target.absolutePath, target.expectedIdentity, signal, () => changedEdit(source, "server.projectBrowse.fileChanged"), input.encoding);
  if (!current) throw new LocalFileRefused("not-found", "That file does not exist.");
  if (input.expectedHash && input.expectedHash !== current.hash) {
    throw changedEdit(source, "server.editConflict.versionChanged", { values: { hash: current.hash } });
  }
  const textContent = current.file.text;
  if (input.notebook && (input.startColumn !== undefined || input.startLine !== 1)) throw invalid(t("server.localContent.invalidRange"));
  const notebook = input.notebook ? readCells(target.relativePath, textContent, input.notebook) : undefined;
  const all = textContent.split("\n");
  const totalLines = textContent ? all.length - (textContent.endsWith("\n") ? 1 : 0) : 0;
  const lines: { line: number; text: string; truncated?: true; startColumn?: number; nextColumn?: number }[] = [];
  let bytes = 0, nextLine: number | null = null;
  const column = input.startColumn === undefined ? 0 : input.startColumn - 1;
  for (let index = input.startLine - 1; !notebook && index < totalLines; index++) {
    if (input.startColumn !== undefined && lines.length) break;
    if (lines.length >= input.lineCount) { nextLine = index + 1; break; }
    signal?.throwIfAborted();
    const raw = all[index];
    // An end-of-line regex match addresses the empty suffix after the last character.
    if (column > raw.length) break;
    // Do not split a surrogate pair between slices.
    const start = /[\uDC00-\uDFFF]/.test(raw.charAt(column)) ? Math.max(0, column - 1) : column;
    let end = Math.min(raw.length, start + PROJECT_FILE_LIMITS.lineCharacters);
    if (/[\uDC00-\uDFFF]/.test(raw.charAt(end))) end--;
    const text = raw.slice(start, end);
    bytes += Buffer.byteLength(text) + 1;
    if (bytes > PROJECT_FILE_LIMITS.readBytes && lines.length) { nextLine = index + 1; break; }
    lines.push({ line: index + 1, text,
      ...(input.startColumn !== undefined || end < raw.length ? { startColumn: start + 1 } : {}),
      ...(end < raw.length ? { truncated: true as const, nextColumn: end + 1 } : {}) });
  }
  return { ...(notebook ? { notebook } : {}), path: target.relativePath, hash: current.hash, bytes: current.bytes.byteLength, totalLines, eol: current.file.eol,
    bom: current.file.bom, encoding: current.file.encoding, startLine: input.startLine, lines, nextLine, status: notebook || lines.length ? "ok" as const : totalLines ? "out-of-range" as const : "empty" as const };
}

type Plan = { target: Awaited<ReturnType<typeof resolveProjectFile>>; beforeHash: string | null; before: Buffer | null; after: Buffer; afterHash: string; diff: string; added: number; removed: number; created: boolean; beforeStats: { bytes: number; lines: number } | null; afterLines: number };

function editTargetRefusal(input: EditProjectFileInput, error: unknown) {
  if (!input.binding || !(error instanceof LocalFileRefused)) return error;
  const key = error.reason === "not-text" ? "server.editConflict.targetNotText"
    : error.reason === "too-large" ? "server.localContent.fileTooLarge"
    : error.reason === "not-found" ? "server.localContent.notFound" : "server.editConflict.targetUnavailable";
  return editConflict({ path: input.binding.path, readTool: "readProjectFile" }, "target-changed", key);
}

async function resolveEditTarget(input: EditProjectFileInput, grant: { realPath: string }, relativePath = input.path) {
  return resolveProjectFile(grant, relativePath, "write").catch(error => { throw editTargetRefusal(input, error); });
}

/** The edit as it would apply to the file now. Throws, with what to do next, when it cannot. */
async function planEdit(input: EditProjectFileInput, grant: { realPath: string }, signal?: AbortSignal): Promise<Plan> {
  const target = await resolveEditTarget(input, grant);
  return planProjectTextEdit(input, target, undefined, signal).catch(error => { throw editTargetRefusal(input, error); });
}

export async function planProjectTextEdit(input: Pick<EditProjectFileInput, "expectedHash" | "edits" | "content" | "format" | "encoding" | "cells">,
  target: Awaited<ReturnType<typeof resolveProjectFile>>,
  source: EditSource = { path: target.relativePath, readTool: "readProjectFile" }, signal?: AbortSignal): Promise<Plan> {
  const size = (input.cells ?? []).reduce((n,c) => n + c.source.length, 0) + (input.content?.length ?? 0) + (input.edits ?? []).reduce((sum, edit) => sum + editSize(edit), 0);
  if (size > PROJECT_FILE_LIMITS.editCharacters) throw invalid("This edit is larger than file tools accept; split it or use the terminal.");
  const current = await readCurrent(target.absolutePath, target.expectedIdentity, signal,
    () => changedEdit(source, "server.editConflict.previewChanged"), input.encoding);
  if (current && !input.expectedHash) throw editConflict(source, "target-changed", "server.editConflict.alreadyExists");
  if (!current && input.expectedHash) throw editConflict(source, "target-changed", "server.localContent.notFound");
  if (current && input.expectedHash !== current.hash) {
    const oldText = input.edits?.[0] && matchText(input.edits[0]);
    throw changedEdit(source, "server.editConflict.versionChanged", { values: { hash: current.hash }, text: current.file.text,
      oldText: oldText === undefined ? undefined : toWorking(oldText, current.file.eol) });
  }
  if (!current && (input.edits || input.format || input.cells || input.encoding)) throw refuse(`${target.relativePath} does not exist. Use content to create it.`);
  let next: ProjectText, regions: Region[];
  if (current && input.cells) {
    const applied = replaceCells(target.relativePath, current.file.text, input.cells);
    next = { ...current.file, text: applied.text };
    regions = applied.regions;
  } else if (current && input.format) {
    if (current.file.text.length > PROJECT_FILE_LIMITS.editCharacters) throw invalid(t("server.format.limit"));
    const applied = await formatProjectText(target.relativePath, current.file, signal);
    next = { ...current.file, text: applied.text };
    regions = applied.regions;
  } else if (current && input.edits) {
    const normalize = (text: string) => toWorking(text, current.file.eol);
    const edits = input.edits.map(edit => ({ ...edit, oldText: normalize(edit.oldText), newText: normalize(edit.newText),
      contextBefore: edit.contextBefore && normalize(edit.contextBefore), contextAfter: edit.contextAfter && normalize(edit.contextAfter) }));
    const applied = applyEdits(current.file.text, edits, source);
    next = { ...current.file, text: applied.text };
    regions = applied.regions;
  } else {
    // An existing file keeps its own line endings and BOM; a new file is written exactly as given.
    const text = current ? toWorking(input.content!, current.file.eol) : input.content!;
    next = current ? { ...current.file, text } : { text, eol: "mixed", bom: false, encoding: "utf-8" };
    regions = current ? [replacementRegion(current.file.text, text)] : [];
  }
  if (next.text.includes("\0") || /[\uD800-\uDFFF]/u.test(next.text)) throw invalid("The edit contains a NUL or an unpaired UTF-16 surrogate. Provide valid Unicode text.");
  if (current && next.text === current.file.text) throw invalid("This edit makes no change to the file.");
  const after = encodeProjectText(next);
  if (after.byteLength > LOCAL_FILE_LIMITS.fileBytes) throw invalid("The edited file would be larger than file tools accept; use the terminal.");
  const { diff, added, removed, truncated } = unifiedDiff(target.relativePath, current ? current.file.text : null, next.text, regions, PROJECT_FILE_LIMITS.diffCharacters);
  // A single-file grant is specific to the changes the user can review.
  if (truncated && (source.readTool === "readExternalProjectFile" || input.format || input.cells || input.encoding || input.edits?.some(e => e.contextBefore || e.contextAfter))) {
    throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.projectChange.previewTooLarge") });
  }
  return { target, beforeHash: current?.hash ?? null, before: current?.bytes ?? null, after, afterHash: contentHash(after), diff, added, removed, created: !current,
    beforeStats: current ? { bytes: current.bytes.byteLength, lines: lineCount(current.file.text) } : null, afterLines: lineCount(next.text) };
}

/**
 * Bind an edit before it is shown for approval. The preview is always computed
 * here from the file on disk; a binding carried in the input is kept only to
 * remember what was approved, so a resumed approval for content that has since
 * changed is marked stale instead of being re-approved silently.
 */
export async function bindProjectEdit(input: unknown, { preserveStale = false }: { preserveStale?: boolean } = {}) {
  const parsed = editProjectFileInputSchema.parse(input);
  const grant = await projectGrant(parsed.grantId);
  const previous = parsed.binding;
  let instructionsVersion: string | null;
  let plan: Plan;
  try {
    const target = await resolveEditTarget(parsed, grant);
    const scoped = await readScopedProjectInstructions(grant, posix.dirname(target.relativePath));
    instructionsVersion = scoped?.instructionsVersion ?? null;
    if (!previous && scoped && parsed.instructionsVersion !== instructionsVersion) {
      throw new ApiError({ code: "CONFLICT", message: t("server.projectBrowse.instructionsChanged"), details: { directory: scoped.directory } });
    }
    if (previous && (previous.instructionsVersion ?? null) !== instructionsVersion) throw refuse(t("server.projectBrowse.instructionsChanged"));
    plan = await planProjectTextEdit(parsed, target).catch(error => { throw editTargetRefusal(parsed, error); });
  } catch (error) {
    // A resume can race with a save after preflight. Keep the old preview so
    // execution can report the conflict against it without writing anything.
    if (!preserveStale || !previous || !(error instanceof ApiError) || error.code !== "CONFLICT") throw error;
    const bound = { ...parsed, binding: { ...previous, stale: true } };
    Object.assign(input as object, bound);
    return bound;
  }
  const current: ProjectEditBinding = { grantId: grant.id, revision: grant.updatedAt.toISOString(), cwd: grant.realPath, path: plan.target.relativePath,
    beforeHash: plan.beforeHash, afterHash: plan.afterHash, diff: plan.diff, added: plan.added, removed: plan.removed, created: plan.created,
    fileVersion: plan.target.expectedIdentity ?? null,
    ...(instructionsVersion ? { instructionsVersion } : {}) };
  const stale = previous && (previous.stale || previous.grantId !== current.grantId || previous.revision !== current.revision || previous.cwd !== current.cwd
    || previous.path !== current.path || previous.beforeHash !== current.beforeHash || previous.afterHash !== current.afterHash
    || (previous.fileVersion !== undefined && previous.fileVersion !== current.fileVersion));
  const binding = stale ? { ...previous, stale: true } : current;
  Object.assign(input as object, { ...parsed, binding });
  return { ...parsed, binding };
}

export async function verifyProjectEditApproval(raw: unknown, authorize: (grantId: string) => Promise<unknown>) {
  const input = editProjectFileInputSchema.parse(raw);
  if (!input.binding) throw refuse("This edit was not prepared for execution; propose it again.");
  await authorize(input.grantId);
  const { binding } = await bindProjectEdit(input);
  if (binding.stale) throw staleEdit(binding);
}

function staleEdit(binding: ProjectEditBinding) {
  return changedEdit({ path: binding.path, readTool: "readProjectFile" }, "server.editConflict.previewChanged");
}

export function publishEditConflict(source: EditSource, result: Exclude<CommitResult, { status: "done" }>) {
  const retained = result.status === "changed" && result.retainedOriginal;
  return retained ? editConflict(source, "target-changed", "server.editConflict.originalRetained", { values: { path: retained } })
    : editConflict(source, "target-changed", "server.editConflict.publishChanged");
}

/** owner: the conversation and run the edit belongs to, so it can be undone from there. */
export async function applyProjectEdit(input: EditProjectFileInput, signal?: AbortSignal, owner?: {
  chatId?: string | null; runId?: string | null; verifyWorkspaceTarget?: () => Promise<void>; requireRecovery?: boolean;
}) {
  const binding = input.binding;
  if (!binding) throw refuse("This edit was not prepared for execution; propose it again.");
  const source: EditSource = { path: binding.path, readTool: "readProjectFile" };
  const grant = await projectGrant(input.grantId);
  const verifyGrant = (current: typeof grant) => {
    if (current.id !== binding.grantId || current.realPath !== binding.cwd || current.updatedAt.toISOString() !== binding.revision) {
      if (binding.stale) throw staleEdit(binding);
      throw refuse("The folder's terminal permission changed; propose the edit again.");
    }
  };
  verifyGrant(grant);
  const target = await resolveEditTarget(input, grant);
  const verifyInstructions = async () => {
    const scoped = await readScopedProjectInstructions(grant, posix.dirname(target.relativePath), signal);
    if ((scoped?.instructionsVersion ?? null) !== (binding.instructionsVersion ?? null)) throw refuse(t("server.projectBrowse.instructionsChanged"));
  };
  return withFileWriteLock(target.absolutePath, async () => {
    signal?.throwIfAborted();
    await verifyInstructions();
    const plan = await planEdit(input, grant, signal);
    if (binding.stale) throw staleEdit(binding);
    if (plan.beforeHash !== binding.beforeHash || plan.afterHash !== binding.afterHash || plan.target.relativePath !== binding.path || plan.target.absolutePath !== target.absolutePath
      || (binding.fileVersion !== undefined && binding.fileVersion !== (plan.target.expectedIdentity ?? null))) {
      throw staleEdit(binding);
    }
    signal?.throwIfAborted();
    using recorded = owner?.chatId
      ? await prepareEditCheckpoint({ chatId: owner.chatId, runId: owner.runId, grantId: grant.id, root: grant.realPath }, { path: plan.target.relativePath, before: plan.before, after: plan.after })
      : null;
    const requireRecovery = owner?.requireRecovery || input.format || input.cells || input.encoding;
    if (requireRecovery && (!recorded || recorded.snapshotFailure)) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("server.projectChange.snapshotRequired") });
    const { absolutePath } = plan.target;
    const commit = await commitFile(absolutePath, plan.before ? sha256(plan.before) : null, {
      hash: sha256(plan.after),
      write: async temporary => {
        const mode = process.platform === "win32" || plan.created ? undefined : (await stat(absolutePath)).mode;
        await writeFile(temporary, plan.after, { flag: "wx" });
        if (mode !== undefined) await chmod(temporary, mode);
        await owner?.verifyWorkspaceTarget?.();
        if ((await resolveEditTarget(input, grant)).absolutePath !== absolutePath) {
          throw editConflict(source, "target-changed", "server.editConflict.publishChanged");
        }
        return true;
      },
    }, { signal, fileVersion: binding.fileVersion ?? undefined, respectReadOnly: process.platform === "win32", preserveWindowsMetadata: true,
      verifyBeforeClaim: verifyInstructions, verifyBeforePublish: async () => {
      await owner?.verifyWorkspaceTarget?.();
      verifyGrant(await projectGrant(input.grantId));
      const current = await resolveEditTarget(input, grant, plan.target.relativePath);
      if (current.absolutePath !== absolutePath) throw editConflict(source, "target-changed", "server.editConflict.publishChanged");
      if (posix.basename(binding.path).toLowerCase() !== "agents.md") await verifyInstructions();
    } }).catch((error: NodeJS.ErrnoException) => {
      if (["EPERM", "EBUSY", "EACCES"].includes(error.code ?? "")) throw refuse(`${source.path} is locked or read-only. Check its permissions or close programs using it.`);
      throw error;
    });
    if (commit.status !== "done") throw publishEditConflict(source, commit);
    const recovery = await recorded?.record(commit.publishedVersion, plan.target.expectedIdentity);
    if (requireRecovery && recovery !== "tracked") {
      const restored = await commit.revert().catch(() => false);
      throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t(restored ? "server.projectChange.restored" : "server.projectChange.unverified"),
        details: { unverified: !restored } });
    }
    await commit.finish();
    return {
      grantId: grant.id, cwd: grant.realPath, path: plan.target.relativePath, created: plan.created,
      beforeHash: plan.beforeHash, hash: plan.afterHash, added: plan.added, removed: plan.removed, diff: plan.diff,
      ...(recovery ? { recovery } : {}),
      fileChanges: { complete: true, files: [{ path: plan.target.relativePath, kind: plan.created ? "created" as const : "modified" as const,
        before: plan.beforeStats, after: { bytes: plan.after.byteLength, lines: plan.afterLines } }] },
    };
  }, signal);
}
export type ProjectEditResult = Awaited<ReturnType<typeof applyProjectEdit>>;
