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
import { externalFileId, externalFileTarget, filePathKey, verifyExternalCheckpointPath } from "./external-target";
import { editModeMessage, singleEditMode, editProjectFileFields, planProjectTextEdit, publishEditConflict, readBoundVersion, readProjectFileInputSchema, readProjectText, textColumnFields } from "./service";
import { changedEdit, type EditSource } from "./edits";
import { checkDocumentRead, documentReadFields, localContentFormats, localFileContentKind, readLocalFileContent, type LocalFileImages } from "./content";

const absolutePath = z.string().min(1).max(4000).describe("Absolute path of the one local text file.");
const reason = z.string().trim().min(1).max(500).describe("Why the user's current task needs this file.");
const targetBinding = z.strictObject({ absolutePath, identity: z.string().min(1).max(200),
  workspaceId: z.string().nullable(), workspaceRevision: z.iso.datetime().nullable(),
  scope: z.literal("single-file").optional(), requestHash: z.string().regex(/^[0-9a-f]{64}$/).optional() });
const readBinding = targetBinding.extend({ contentKind: localContentFormats.optional() });
const editBinding = targetBinding.extend({ diff: z.string(), added: z.number(), removed: z.number(), afterHash: z.string() });
const readFields = readProjectFileInputSchema.omit({ grantId: true }).extend({
  path: absolutePath.describe("Absolute path of one local file."), reason, ...documentReadFields, ...textColumnFields,
});
const editFields = editProjectFileFields.omit({ grantId: true, binding: true }).extend({
  path: absolutePath, reason, readRunId: z.string().min(1).max(200), readCallId: z.string().min(1).max(200),
  expectedHash: z.string().regex(/^[0-9a-f]{16}$/),
});
export const externalReadInput = readFields.extend({ binding: readBinding.optional() });
export const externalEditInput = editFields.extend({ binding: editBinding.optional() })
  .refine(singleEditMode, editModeMessage);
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
// The persisted tool call owns the decision. Bind the parsed request too, so a
// resumed call cannot expand the approved range or substitute another edit.
const requestHash = (chatId: string, input: ReadInput | EditInput) =>
  createHash("sha256").update(JSON.stringify([chatId, { ...input, binding: undefined }])).digest("hex");
const bindingFor = (target: Awaited<ReturnType<typeof targetFor>>, input: ReadInput | EditInput, chatId: string) => ({
  absolutePath: target.absolute, identity: target.identity, workspaceId: target.workspaceId, workspaceRevision: target.workspaceRevision,
  scope: "single-file" as const, requestHash: requestHash(chatId, input),
});
function requireBinding(target: Awaited<ReturnType<typeof targetFor>>, input: ReadInput | EditInput, chatId: string, onChanged = changed) {
  const { binding } = input;
  if (!binding || binding.absolutePath !== target.absolute || binding.identity !== target.identity) throw onChanged();
  if ("startLine" in input && input.binding?.contentKind !== (localFileContentKind(target.absolute) ?? undefined)) throw onChanged();
  if (binding.scope === "single-file") {
    if (binding.requestHash !== requestHash(chatId, input)) throw onChanged();
    return;
  }
  // Old pending decisions were tied to a particular workspace revision.
  if (binding.requestHash || binding.workspaceId !== target.workspaceId || binding.workspaceRevision !== target.workspaceRevision ||
    (!binding.workspaceId && !localFileContentKind(input.path))) throw onChanged();
}

const externalEditSource = (path: string): EditSource => ({ path, readTool: "readExternalProjectFile" });
const externalEditChanged = (path: string) => changedEdit(externalEditSource(path), "server.externalFile.changed");

export async function externalFileWorkspace(chatId: string) {
  const workspace = await conversationWorkspace(chatId);
  if (workspace) {
    const grant = await terminalGrant(workspace.id);
    return { id: grant.id, path: grant.realPath, revision: grant.updatedAt.toISOString() };
  }
  if (!await db.chat.findUnique({ where: { id: chatId }, select: { id: true } })) {
    throw new ApiError({ code: "FORBIDDEN", message: t("server.externalFile.unavailable") });
  }
  return null;
}

function externalScope(workspace: Awaited<ReturnType<typeof externalFileWorkspace>>, absolute: string) {
  if (workspace && isSameOrInside(absolute, workspace.path)) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.externalFile.useWorkspace") });
  }
  return { workspaceId: workspace?.id ?? null, workspaceRevision: workspace?.revision ?? null };
}

async function targetFor(chatId: string, name: string, reportReadErrors = false) {
  const workspace = await externalFileWorkspace(chatId);
  const target = await externalFileTarget(name, { reportReadErrors });
  return { ...target, ...externalScope(workspace, target.absolute) };
}

async function editPlan(input: EditInput, chatId: string, target: Target, signal?: AbortSignal) {
  // Only a successful read recorded by this conversation permits
  // reading the original text again to prepare an edit preview.
  const read = await db.agentStep.findFirst({ where: {
    runId: input.readRunId, toolCallId: input.readCallId, toolName: "readExternalProjectFile",
    state: "done", run: { chatId },
  }, select: { output: true } });
  const prior = read?.output as { fileProof?: unknown; encoding?: string } | null;
  const previousProof = prior?.fileProof;
  if (prior?.encoding && (input.encoding ? input.encoding !== prior.encoding :
    !["utf-8", "utf-16le", "utf-16be"].includes(prior.encoding))) throw referenceRequired();
  if (typeof previousProof !== "string") throw referenceRequired();
  if (previousProof !== proof(target, input.expectedHash)) {
    throw changedEdit(externalEditSource(target.absolute), "server.editRecovery.externalReadStale");
  }
  if (!(target.mode & 0o222)) throw locked();
  const plan = await planProjectTextEdit(input, asTextTarget(target), externalEditSource(target.absolute), signal);
  if ((await externalFileTarget(input.path)).identity !== target.identity) throw externalEditChanged(target.absolute);
  return plan;
}

export async function prepareExternalFileApproval(id: string, raw: unknown, chatId: string) {
  if (id === "readExternalProjectFile") {
    const input = externalReadInput.parse(raw);
    const format = localFileContentKind(input.path);
    checkDocumentRead(format, input);
    if (format && (input.notebook || input.encoding || input.startColumn !== undefined || input.expectedHash !== undefined)) {
      throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.localContent.invalidRange") });
    }
    const target = await targetFor(chatId, input.path, true);
    if (input.binding) requireBinding(target, input, chatId);
    return { ...input, binding: input.binding ?? { ...bindingFor(target, input, chatId), ...(format ? { contentKind: format } : {}) } };
  }
  const input = externalEditInput.parse(raw);
  const target = await targetFor(chatId, input.path);
  if (input.binding) requireBinding(target, input, chatId, () => externalEditChanged(target.absolute));
  const plan = await editPlan(input, chatId, target);
  const binding = { ...(input.binding ?? bindingFor(target, input, chatId)), afterHash: plan.afterHash,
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
  requireBinding(target, input, owner.chatId);
  const result = await readProjectText(asTextTarget(target), input, signal, externalEditSource(target.absolute));
  requireBinding(await targetFor(owner.chatId, input.path), input, owner.chatId);
  return { fileProof: proof(target, result.hash), readRunId: owner.runId, readCallId: owner.toolCallId, ...result, path: target.absolute };
}

export async function readApprovedExternalFileForChat(input: ReadInput, owner: ReadOwner, images?: LocalFileImages, signal?: AbortSignal, imageId?: string) {
  const format = localFileContentKind(input.path);
  if (!format) return readApprovedExternalFile(input, owner, signal);
  const target = await targetFor(owner.chatId, input.path, true);
  requireBinding(target, input, owner.chatId);
  const result = await readLocalFileContent(format, {
    path: target.absolute,
    version: target.identity,
    imageId,
    read: () => readBoundVersion(target.absolute, target.identity, signal),
    verify: async () => requireBinding(await targetFor(owner.chatId, input.path, true), input, owner.chatId),
  }, input, images, signal);
  return { ...result, ...(result.kind === "local-file-image" ? { grantId: target.workspaceId, grantRevision: target.workspaceRevision } : {}) };
}

export async function editApprovedExternalFile(input: EditInput, owner: { chatId: string; runId: string }, signal?: AbortSignal) {
  const target = await targetFor(owner.chatId, input.path);
  return withFileWriteLock(target.absolute, async () => {
    const onChanged = () => externalEditChanged(target.absolute);
    signal?.throwIfAborted();
    requireBinding(target, input, owner.chatId, onChanged);
    const plan = await editPlan(input, owner.chatId, target, signal);
    if (!plan.before || plan.afterHash !== input.binding?.afterHash || plan.diff !== input.binding.diff) throw onChanged();
    const grantId = externalFileId(target.absolute);
    using recorded = await prepareEditCheckpoint({ ...owner, grantId, root: target.root, source: "external-edit" },
      { path: target.name, before: plan.before, after: plan.after });
    const values = { path: target.absolute };
    if (recorded.snapshotFailure) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: tf("server.editRecovery.externalSnapshotUnavailable", values),
      messageEn: tf("server.editRecovery.externalSnapshotUnavailable", values, "en-US") });
    const commit = await commitFile(target.absolute, sha256(plan.before), {
      hash: sha256(plan.after),
      write: async temporary => {
        await writeFile(temporary, plan.after, { flag: "wx", mode: 0o600 });
        if (process.platform !== "win32") await chmod(temporary, target.mode);
        signal?.throwIfAborted();
        return true;
      },
    }, { fileId: target.fileId, fileVersion: target.identity, respectReadOnly: true, preserveWindowsMetadata: true, signal,
      verifyBeforeClaim: async () => requireBinding(await targetFor(owner.chatId, input.path), input, owner.chatId, onChanged),
      verifyBeforePublish: async () => {
        await verifyExternalCheckpointPath(target.root, target.name, grantId);
        const workspace = await externalFileWorkspace(owner.chatId);
        requireBinding({ ...target, ...externalScope(workspace, target.absolute) }, input, owner.chatId, onChanged);
      },
    }).catch((error: NodeJS.ErrnoException) => {
      if (["EPERM", "EBUSY", "EACCES"].includes(error.code ?? "")) throw locked();
      throw error;
    });
    if (commit.status !== "done") throw publishEditConflict(externalEditSource(target.absolute), commit);
    const recovery = await recorded.record(commit.publishedVersion, target.identity);
    if (recovery !== "tracked") {
      const restored = await commit.revert().catch(() => false);
      const key = restored ? "server.editRecovery.externalRestored" : "server.editRecovery.externalRestoreUnverified";
      throw new ApiError({ code: restored ? "SERVICE_UNAVAILABLE" : "CONFLICT", message: tf(key, values), messageEn: tf(key, values, "en-US"),
        details: { path: target.absolute, recovery, restored } });
    }
    await commit.finish();
    return { grantId, workspaceId: target.workspaceId, cwd: target.root, path: target.name, absolutePath: target.absolute, diff: plan.diff,
      hash: plan.afterHash, added: plan.added, removed: plan.removed, recovery,
      fileChanges: { complete: true, files: [{ path: target.name, kind: "modified" as const, before: plan.beforeStats,
        after: { bytes: plan.after.byteLength, lines: plan.afterLines } }] } };
  }, signal);
}
