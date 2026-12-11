import { createHash } from "node:crypto";
import { chmod, writeFile } from "node:fs/promises";
import { z } from "zod";
import { db } from "@/db";
import { commitFile } from "@/lib/checkpoints/commit";
import { prepareEditCheckpoint } from "@/lib/checkpoints/record";
import { sha256 } from "@/lib/checkpoints/store";
import { withFileWriteLock } from "@/lib/local-files/file-writes";
import { isSameOrInside } from "@/lib/local-files/safe-path";
import { conversationWorkspace } from "@/lib/local-files/workspace";
import { ApiError } from "@/lib/server/api-error";
import { t, tf } from "@/lib/locale";
import { terminalGrant } from "@/lib/terminal/runtime";
import { externalFileId, externalFileTarget, filePathKey } from "./external-target";
import { editProjectFileFields, planProjectTextEdit, publishEditConflict, readBoundVersion, readProjectFileInputSchema, readProjectText } from "./service";
import { changedEdit, type EditSource } from "./edits";
import { checkDocumentRead, documentReadFields, localContentFormats, localFileContentKind, readLocalFileContent, type LocalFileImages } from "./content";

const absolutePath = z.string().min(1).max(4000).describe("Absolute path of the one local text file.");
const reason = z.string().trim().min(1).max(500).describe("Why the user's current task needs this file.");
const targetBinding = z.strictObject({ absolutePath, identity: z.string().min(1).max(200), workspaceId: z.string(), workspaceRevision: z.iso.datetime() });
const readBinding = targetBinding.extend({ workspaceId: z.string().nullable(), workspaceRevision: z.iso.datetime().nullable(),
  contentKind: localContentFormats.optional() });
const editBinding = targetBinding.extend({ diff: z.string(), added: z.number(), removed: z.number(), afterHash: z.string() });
const readFields = readProjectFileInputSchema.omit({ grantId: true }).extend({ path: absolutePath.describe("Absolute path of one local file."), reason, ...documentReadFields });
const editFields = editProjectFileFields.omit({ grantId: true, binding: true }).extend({
  path: absolutePath, reason, readRunId: z.string().min(1).max(200), readCallId: z.string().min(1).max(200),
  expectedHash: z.string().regex(/^[0-9a-f]{16}$/),
});
export const externalReadInput = readFields.extend({ binding: readBinding.optional() });
export const externalEditInput = editFields.extend({ binding: editBinding.optional() })
  .refine(input => (input.edits === undefined) !== (input.content === undefined), "Provide either edits or content.");
export const externalReadModelInput = readFields;
export const externalEditModelInput = editFields;
type ReadInput = z.infer<typeof externalReadInput>;
type EditInput = z.infer<typeof externalEditInput>;
type Target = Awaited<ReturnType<typeof externalFileTarget>>;

const changed = () => new ApiError({ code: "CONFLICT", message: t("server.externalFile.changed") });
const referenceRequired = () => new ApiError({ code: "FORBIDDEN", message: t("server.externalFile.readFirst") });
const locked = () => new ApiError({ code: "FORBIDDEN", message: t("server.externalFile.locked") });
const asTextTarget = (target: Target) => ({ absolutePath: target.absolute, relativePath: target.name, byteSize: 0, isFile: true, isDirectory: false, expectedIdentity: target.identity });
const proof = (target: Target, hash: string) => createHash("sha256")
  .update(JSON.stringify([filePathKey(target.absolute), target.identity, hash])).digest("hex");
const bindingFor = (target: Awaited<ReturnType<typeof targetFor>>) => ({ absolutePath: target.absolute, identity: target.identity,
  workspaceId: target.workspaceId, workspaceRevision: target.workspaceRevision });
function requireBinding(target: Awaited<ReturnType<typeof targetFor>>, binding?: z.infer<typeof readBinding>, onChanged = changed) {
  if (!binding || binding.absolutePath !== target.absolute || binding.identity !== target.identity ||
    binding.workspaceId !== target.workspaceId || binding.workspaceRevision !== target.workspaceRevision) throw onChanged();
}

const externalEditSource = (path: string): EditSource => ({ path, readTool: "readExternalProjectFile" });
const externalEditChanged = (path: string) => changedEdit(externalEditSource(path), "server.externalFile.changed");

async function targetFor(chatId: string, name: string, readMedia = false) {
  const workspace = await conversationWorkspace(chatId);
  if (!workspace && !readMedia) throw new ApiError({ code: "FORBIDDEN", message: t("server.workspace.notChosen") });
  if (!workspace && !await db.chat.findUnique({ where: { id: chatId }, select: { id: true } })) {
    throw new ApiError({ code: "FORBIDDEN", message: t("server.externalFile.unavailable") });
  }
  const grant = workspace ? await terminalGrant(workspace.id) : null;
  const target = await externalFileTarget(name, { reportReadErrors: readMedia });
  if (workspace && isSameOrInside(target.absolute, workspace.path)) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.externalFile.useWorkspace") });
  }
  return { ...target, workspaceId: grant?.id ?? null, workspaceRevision: grant?.updatedAt.toISOString() ?? null };
}

async function editPlan(input: EditInput, chatId: string, target: Target) {
  // Only a successful approved read recorded by this conversation permits
  // reading the original text again to prepare an edit preview.
  const read = await db.agentStep.findFirst({ where: {
    runId: input.readRunId, toolCallId: input.readCallId, toolName: "readExternalProjectFile",
    state: "done", run: { chatId },
  }, select: { output: true } });
  const previousProof = (read?.output as { fileProof?: unknown } | null)?.fileProof;
  if (typeof previousProof !== "string") throw referenceRequired();
  if (previousProof !== proof(target, input.expectedHash)) {
    throw changedEdit(externalEditSource(target.absolute), "server.editRecovery.externalReadStale");
  }
  if (!(target.mode & 0o222)) throw locked();
  const plan = await planProjectTextEdit(input, asTextTarget(target), externalEditSource(target.absolute));
  if ((await externalFileTarget(input.path)).identity !== target.identity) throw externalEditChanged(target.absolute);
  return plan;
}

export async function prepareExternalFileApproval(id: string, raw: unknown, chatId: string) {
  if (id === "readExternalProjectFile") {
    const input = externalReadInput.parse(raw);
    const format = localFileContentKind(input.path);
    checkDocumentRead(format, input);
    const target = await targetFor(chatId, input.path, !!format);
    if (input.binding) requireBinding(target, input.binding);
    return { ...input, binding: { ...bindingFor(target), ...(format ? { contentKind: format } : {}) } };
  }
  const input = externalEditInput.parse(raw);
  const target = await targetFor(chatId, input.path);
  if (input.binding) requireBinding(target, input.binding, () => externalEditChanged(target.absolute));
  const plan = await editPlan(input, chatId, target);
  const binding = { ...bindingFor(target), afterHash: plan.afterHash,
    diff: plan.diff, added: plan.added, removed: plan.removed };
  if (input.binding && JSON.stringify(input.binding) !== JSON.stringify(editBinding.parse(binding))) throw externalEditChanged(target.absolute);
  return { ...input, binding };
}

export async function verifyExternalFileApproval(id: string, raw: unknown, chatId: string) {
  if (!(raw as { binding?: unknown } | null)?.binding) throw referenceRequired();
  await prepareExternalFileApproval(id, raw, chatId);
}

type ReadOwner = { chatId: string; runId: string; toolCallId: string };

export async function readApprovedExternalFile(input: ReadInput, owner: ReadOwner, signal?: AbortSignal) {
  const target = await targetFor(owner.chatId, input.path);
  requireBinding(target, input.binding);
  const result = await readProjectText(asTextTarget(target), input, signal, externalEditSource(target.absolute));
  requireBinding(await targetFor(owner.chatId, input.path), input.binding);
  return { path: target.absolute, hash: result.hash, fileProof: proof(target, result.hash),
    readRunId: owner.runId, readCallId: owner.toolCallId, lines: result.lines, totalLines: result.totalLines, nextLine: result.nextLine, startLine: result.startLine };
}

export async function readApprovedExternalFileForChat(input: ReadInput, owner: ReadOwner, images?: LocalFileImages, signal?: AbortSignal, imageId?: string) {
  const format = localFileContentKind(input.path);
  if (!format) return readApprovedExternalFile(input, owner, signal);
  const target = await targetFor(owner.chatId, input.path, true);
  requireBinding(target, input.binding);
  const result = await readLocalFileContent(format, {
    path: target.absolute,
    version: target.identity,
    imageId,
    read: () => readBoundVersion(target.absolute, target.identity, signal),
    verify: async () => requireBinding(await targetFor(owner.chatId, input.path, true), input.binding),
  }, input, images, signal);
  return { ...result, ...(result.kind === "local-file-image" ? { grantId: target.workspaceId, grantRevision: target.workspaceRevision } : {}) };
}

export async function editApprovedExternalFile(input: EditInput, owner: { chatId: string; runId: string }, signal?: AbortSignal) {
  const target = await targetFor(owner.chatId, input.path);
  return withFileWriteLock(target.absolute, async () => {
    const onChanged = () => externalEditChanged(target.absolute);
    requireBinding(target, input.binding, onChanged);
    const plan = await editPlan(input, owner.chatId, target);
    if (!plan.before || plan.afterHash !== input.binding?.afterHash || plan.diff !== input.binding.diff) throw onChanged();
    const grantId = externalFileId(target.absolute);
    const recorded = await prepareEditCheckpoint({ ...owner, grantId, root: target.root, source: "external-edit" },
      { path: target.name, before: plan.before, after: plan.after });
    const values = { path: target.absolute };
    if (recorded.snapshotFailure) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: tf("server.editRecovery.externalSnapshotUnavailable", values),
      messageEn: tf("server.editRecovery.externalSnapshotUnavailable", values, "en-US") });
    const commit = await commitFile(target.absolute, sha256(plan.before), {
      hash: sha256(plan.after),
      write: async temporary => {
        await writeFile(temporary, plan.after, { flag: "wx" });
        if (process.platform !== "win32") await chmod(temporary, target.mode);
        signal?.throwIfAborted();
        requireBinding(await targetFor(owner.chatId, input.path), input.binding, onChanged);
        return true;
      },
    }, { fileId: target.fileId, respectReadOnly: true, preserveWindowsMetadata: true, signal }).catch((error: NodeJS.ErrnoException) => {
      if (["EPERM", "EBUSY", "EACCES"].includes(error.code ?? "")) throw locked();
      throw error;
    });
    if (commit.status !== "done") throw publishEditConflict(externalEditSource(target.absolute), commit);
    const recovery = await recorded.record();
    if (recovery !== "tracked") {
      const restored = await commit.revert().catch(() => false);
      const key = restored ? "server.editRecovery.externalRestored" : "server.editRecovery.externalRestoreUnverified";
      throw new ApiError({ code: restored ? "SERVICE_UNAVAILABLE" : "CONFLICT", message: tf(key, values), messageEn: tf(key, values, "en-US"),
        details: { path: target.absolute, recovery, restored } });
    }
    await commit.finish();
    return { grantId, cwd: target.root, path: target.name, absolutePath: target.absolute, diff: plan.diff,
      hash: plan.afterHash, added: plan.added, removed: plan.removed, recovery,
      fileChanges: { complete: true, files: [{ path: target.name, kind: "modified" as const, before: plan.beforeStats,
        after: { bytes: plan.after.byteLength, lines: plan.afterLines } }] } };
  });
}
