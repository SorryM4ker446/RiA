import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { autoReviewSchema } from "@/lib/approvals/auto-review-schema";
import { commitFile } from "@/lib/checkpoints/commit";
import { matchesFileRecoveryMetadata, readFileRecoveryMetadata, type FileRecoveryMetadata } from "@/lib/checkpoints/file-metadata";
import { prepareEditCheckpoint } from "@/lib/checkpoints/record";
import { sha256 } from "@/lib/checkpoints/store";
import { withFileWriteLocks } from "@/lib/local-files/file-writes";
import { readScopedProjectInstructions } from "@/lib/local-files/project-instructions";
import { isSameOrInside, projectRelativeName } from "@/lib/local-files/safe-path";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import type { TerminalFileChange } from "@/lib/terminal/schema";
import { runProjectChanges } from "./changes";
import { unifiedDiff } from "./edits";
import { externalFileWorkspace } from "./external";
import { externalFileEntry, externalFileId, filePathKey } from "./external-target";
import { PROJECT_FILE_LIMITS, publishEditConflict, readBoundVersion } from "./service";

const absolute = z.string().min(1).max(4000).describe("Absolute path including the filename.");
const instructions = z.string().regex(/^[a-f0-9]{16}$/).optional();
const fields = {
  operation: z.enum(["create", "copy", "rename", "move", "delete"]),
  path: absolute, destination: absolute.optional(),
  content: z.string().max(PROJECT_FILE_LIMITS.editCharacters).refine(text => !text.includes("\0") && !/[\uD800-\uDFFF]/u.test(text)).optional(),
  reason: z.string().trim().min(1).max(500),
  instructionsVersion: instructions, destinationInstructionsVersion: instructions,
};
const bindingSchema = z.strictObject({
  scope: z.literal("single-file"), requestHash: z.string(),
  absolutePath: absolute, parent: z.string(), version: z.string().nullable(),
  destination: absolute.optional(), destinationParent: z.string().optional(),
  bytes: z.number().int().nonnegative(), diff: z.string().optional(),
  workspaceId: z.string().nullable(), workspaceRevision: z.string().nullable(),
  sourceWorkspace: z.boolean(), destinationWorkspace: z.boolean(),
});
const valid = ({ operation, content, destination, destinationInstructionsVersion }: {
  operation: string; content?: string; destination?: string; destinationInstructionsVersion?: string;
}) => (operation === "create") === (content !== undefined)
  && ["copy", "move", "rename"].includes(operation) === (destination !== undefined)
  && (destination !== undefined || destinationInstructionsVersion === undefined);

export const externalOrganizeModelInput = z.strictObject(fields).refine(valid);
export const externalOrganizeInput = z.strictObject({ ...fields, binding: bindingSchema.optional(), autoReview: autoReviewSchema.optional() }).refine(valid);
type Input = z.infer<typeof externalOrganizeInput>;
type Entry = Awaited<ReturnType<typeof externalFileEntry>>;
type Workspace = Awaited<ReturnType<typeof externalFileWorkspace>>;
type Owner = { chatId: string; runId: string; toolCallId?: string; recordProgress: (output: unknown) => Promise<void> };
type ChangedFile = TerminalFileChange & { grantId: string; cwd: string; external: true; workspaceId: string | null };

const changed = () => new ApiError({ code: "CONFLICT", message: t("server.projectChange.targetChanged") });
const metadataUnavailable = () => new ApiError({ code: "FORBIDDEN", message: t("server.projectChange.metadataUnavailable") });

type Rules = { path: string; hash: string }[];
async function checkRules(workspace: Workspace, entry: Entry, version?: string, signal?: AbortSignal, approved?: Rules | null) {
  if (!workspace || !isSameOrInside(entry.absolute, workspace.path)) {
    if (version !== undefined) throw changed();
    return null;
  }
  const directory = path.posix.dirname(projectRelativeName(workspace.path, entry.absolute));
  const scoped = await readScopedProjectInstructions({ id: workspace.id, realPath: workspace.path }, directory, signal);
  // A published or removed AGENTS.md changes its own scope. Its bytes and
  // identity are checked separately. Other rules must still match approval.
  const others = (scoped?.files ?? []).filter(file => filePathKey(path.join(workspace.path, file.path)) !== filePathKey(entry.absolute))
    .map(({ path, hash }) => ({ path, hash }));
  if (approved ? !isDeepStrictEqual(others, approved) : scoped?.instructionsVersion !== version) {
    throw new ApiError({ code: "CONFLICT", message: t("server.projectBrowse.instructionsChanged"), details: { directory } });
  }
  return others;
}

// Resolve the two endpoints independently. No source content or metadata
// snapshot is read until the user approves this specific operation.
async function plan(input: Input, chatId: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const workspace = await externalFileWorkspace(chatId);
  const source = await externalFileEntry(input.path, input.operation === "create");
  const destination = input.destination ? await externalFileEntry(input.destination, true) : null;
  if (destination && filePathKey(source.absolute) === filePathKey(destination.absolute)) throw changed();
  if (input.operation === "rename" && source.parent !== destination?.parent) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.projectChange.renameDirectory") });
  }
  const sourceRules = await checkRules(workspace, source, input.instructionsVersion, signal);
  const destinationRules = destination && await checkRules(workspace, destination, input.destinationInstructionsVersion, signal);
  const sourceWorkspace = !!sourceRules, destinationWorkspace = !!destinationRules;
  if (sourceWorkspace && (!destination || destinationWorkspace)) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.externalFile.useWorkspace") });
  }
  if (source.mode !== null && !(source.mode & 0o222) && input.operation !== "copy") throw metadataUnavailable();
  if (input.content && input.content.length > PROJECT_FILE_LIMITS.diffCharacters) {
    throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.projectChange.previewTooLarge") });
  }
  const creation = input.content === undefined ? null : unifiedDiff(source.name, null, input.content, [], PROJECT_FILE_LIMITS.diffCharacters);
  if (creation?.truncated) throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.projectChange.previewTooLarge") });
  // The original workspace is descriptive only for a wholly external operation.
  const context = input.binding && !sourceWorkspace && !destinationWorkspace ? input.binding :
    { workspaceId: workspace?.id ?? null, workspaceRevision: workspace?.revision ?? null };
  const binding: z.infer<typeof bindingSchema> = {
    scope: "single-file", workspaceId: context.workspaceId, workspaceRevision: context.workspaceRevision,
    sourceWorkspace, destinationWorkspace, absolutePath: source.absolute, parent: source.parent, version: source.identity,
    ...(destination ? { destination: destination.absolute, destinationParent: destination.parent } : {}),
    bytes: input.content === undefined ? source.bytes : Buffer.byteLength(input.content),
    ...(creation ? { diff: creation.diff } : {}),
    requestHash: sha256(Buffer.from(JSON.stringify([chatId, { ...input, binding: undefined, autoReview: undefined }, context.workspaceId, context.workspaceRevision]))),
  };
  if (input.binding && !isDeepStrictEqual(binding, input.binding)) throw changed();
  return { source, destination, workspace, binding, sourceRules, destinationRules };
}

export async function prepareExternalOrganizeApproval(raw: unknown, chatId: string) {
  const input = externalOrganizeInput.parse(raw);
  return { ...input, binding: (await plan(input, chatId)).binding };
}

export async function applyExternalOrganize(raw: Input, owner: Owner, signal?: AbortSignal) {
  const input = externalOrganizeInput.parse(raw);
  if (!input.binding || !owner.chatId || !owner.runId || !owner.recordProgress) throw changed();
  const { source, destination, workspace, binding, sourceRules, destinationRules } = await plan(input, owner.chatId, signal);
  const moving = input.operation === "rename" || input.operation === "move";
  const moveId = moving ? randomUUID() : undefined;
  const create = input.operation === "create";
  const target = create ? source : destination;
  const scope = { workspaceId: workspace?.id ?? null };
  const scoped = (entry: Entry) => entry === source ? binding.sourceWorkspace : binding.destinationWorkspace;
  const ref = (entry: Entry) => ({ grantId: externalFileId(entry.absolute), cwd: entry.root, path: entry.name,
    workspaceId: scoped(entry) ? scope.workspaceId : null, external: true as const });

  const verify = async (entry: Entry, version: string | null) => {
    signal?.throwIfAborted();
    const current = await externalFileWorkspace(owner.chatId);
    const file = await externalFileEntry(entry.absolute, version === null);
    if (file.parent !== entry.parent || file.identity !== version || file.absolute !== entry.absolute) throw changed();
    const rules = entry === source ? input.instructionsVersion : input.destinationInstructionsVersion;
    const approved = entry === source ? sourceRules : destinationRules;
    const inside = !!await checkRules(current, entry, rules, signal, version !== entry.identity ? approved : undefined);
    if (inside !== scoped(entry) || (inside && (current?.id !== binding.workspaceId || current?.revision !== binding.workspaceRevision))) throw changed();
  };

  async function execute() {
    // Both paths are locked now. Re-read the binding even after waiting on a different writer.
    await plan(input, owner.chatId, signal);
    const bytes = create ? Buffer.from(input.content!) : await readBoundVersion(source.absolute, source.identity!, signal, changed);
    const metadata = create ? undefined : await readFileRecoveryMetadata(source.absolute).catch(() => { throw metadataUnavailable(); });
    const hash = sha256(bytes), stats = { bytes: bytes.byteLength };
    let copiedVersion: string | undefined;
    const verifyCopy = async (entry: Entry, version?: string) => {
      if (!version) throw changed();
      await verify(entry, version);
      if (metadata && !await matchesFileRecoveryMetadata(entry.absolute, metadata)) throw changed();
      if (sha256(await readBoundVersion(entry.absolute, version, signal, changed)) !== hash) throw changed();
    };
    const checkpoint = (entry: Entry, before: FileRecoveryMetadata | null, after: FileRecoveryMetadata | null) => {
      const { grantId, workspaceId } = ref(entry);
      return prepareEditCheckpoint({ chatId: owner.chatId, runId: owner.runId, source: "external-organize", grantId, root: entry.root },
        { path: entry.name, before: before ? bytes : null, after: after ? bytes : null, metadata: { before, after },
          organization: { parent: entry.parent, workspaceId, ...(moveId ? { moveId } : {}),
            ...(moveId && after ? { moveSource: source.absolute, moveSourceParent: source.parent,
              moveSourceWorkspaceId: binding.sourceWorkspace ? scope.workspaceId : null } : {}) } });
    };
    const finish = async (entry: Entry, result: Awaited<ReturnType<typeof commitFile>>, record: () => Promise<boolean>) => {
      if (result.status !== "done") throw publishEditConflict({ path: entry.absolute, readTool: "readExternalProjectFile" }, result);
      try {
        if (!await record()) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("server.projectChange.restored") });
      } catch (error) {
        if (!await result.revert().catch(() => false)) throw new ApiError({ code: "CONFLICT", message: t("server.projectChange.unverified") });
        throw error;
      }
      await result.finish();
    };

    const write = (entry: Entry) => ({ path: entry.absolute, action: "write" as const, apply: async (): Promise<ChangedFile[]> => {
      const verifyNew = async () => {
        if (metadata) {
          await verify(source, source.identity);
          if (!await matchesFileRecoveryMetadata(source.absolute, metadata)) throw changed();
        }
        await verify(entry, null);
      };
      await verifyNew();
      const result = await commitFile(entry.absolute, null, {
        hash, metadata, write: async temporary => {
          // On Windows, setting up the private staging directory crosses a process boundary.
          await verify(entry, null);
          await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
          return true;
        },
      }, { signal, verifyBeforePublish: verifyNew }).catch(error => {
        if (metadata && (error as NodeJS.ErrnoException).code === "EACCES") throw metadataUnavailable();
        throw error;
      });
      await finish(entry, result, async () => {
        copiedVersion = result.status === "done" ? result.publishedVersion : undefined;
        await verifyCopy(entry, copiedVersion);
        const after = metadata ?? await readFileRecoveryMetadata(entry.absolute).catch(() => { throw metadataUnavailable(); });
        using saved = await checkpoint(entry, null, after);
        return await saved.record(copiedVersion) === "tracked";
      });
      return [{ ...ref(entry), kind: "created", before: null, after: stats }];
    } });
    const remove = { path: source.absolute, action: "remove" as const, apply: async (): Promise<ChangedFile[]> => {
      using saved = await checkpoint(source, metadata!, null);
      if (saved.snapshotFailure) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("server.projectChange.snapshotRequired") });
      const result = await commitFile(source.absolute, hash, null, { signal, fileVersion: source.identity!, respectReadOnly: true,
        expectedMetadata: metadata, verifyBeforeClaim: async () => {
          await verify(source, source.identity);
          if (destination) await verifyCopy(destination, copiedVersion);
        },
      });
      await finish(source, result, async () => {
        await verify(source, null);
        if (destination) await verifyCopy(destination, copiedVersion);
        return await saved.record(undefined, source.identity!) === "tracked";
      });
      return [{ ...ref(source), kind: "deleted", before: stats, after: null }];
    } };
    return runProjectChanges<typeof scope, ChangedFile>(scope, [
      ...(target ? [write(target)] : []), ...(moving || !target ? [remove] : []),
    ], owner, signal);
  }

  return withFileWriteLocks(destination ? [source.absolute, destination.absolute] : [source.absolute], execute, signal);
}
