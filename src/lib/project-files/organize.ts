import { lstat, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { autoReviewSchema } from "@/lib/approvals/auto-review-schema";
import { commitFile } from "@/lib/checkpoints/commit";
import { matchesFileRecoveryMetadata, readFileRecoveryMetadata, type FileRecoveryMetadata } from "@/lib/checkpoints/file-metadata";
import { prepareEditCheckpoint } from "@/lib/checkpoints/record";
import { sha256 } from "@/lib/checkpoints/store";
import { withFileWriteLock } from "@/lib/local-files/file-writes";
import { LocalFileRefused } from "@/lib/local-files/limits";
import { readScopedProjectInstructions } from "@/lib/local-files/project-instructions";
import { projectRelativeName, resolveProjectFile } from "@/lib/local-files/safe-path";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { terminalGrant } from "@/lib/terminal/runtime";
import { runProjectChanges, type ChangeOwner } from "./changes";
import { projectGrantId, projectPath, publishEditConflict, readBoundVersion } from "./service";

const operation = z.enum(["mkdir", "copy", "rename", "move", "delete"]);
const fields = {
  grantId: projectGrantId, operation, path: projectPath, destination: projectPath.optional(),
  instructionsVersion: z.string().regex(/^[a-f0-9]{16}$/).optional(),
  destinationInstructionsVersion: z.string().regex(/^[a-f0-9]{16}$/).optional(),
};
const usesDestination = (kind: z.infer<typeof operation>) => kind === "copy" || kind === "move" || kind === "rename";
const valid = (value: { operation: z.infer<typeof operation>; destination?: string }) => usesDestination(value.operation) === (value.destination !== undefined);
const bindingSchema = z.strictObject({
  cwd: z.string(), revision: z.string(), path: z.string(), destination: z.string().optional(), parent: z.string(),
  destinationParent: z.string().optional(), version: z.string().optional(), bytes: z.number(), contentHash: z.string().optional(),
  metadataVersion: z.string().optional(),
  instructions: z.string().nullable(), destinationInstructions: z.string().nullable(),
});
export const modelOrganize = z.strictObject(fields).refine(valid, "Supply a destination for copy, move and rename.");
export const organizeInput = z.strictObject({ ...fields, binding: bindingSchema.optional(), autoReview: autoReviewSchema.optional() })
  .refine(valid, "Supply a destination for copy, move and rename.");
type Input = z.infer<typeof organizeInput>;
type Grant = Awaited<ReturnType<typeof terminalGrant>>;
const changed = () => new ApiError({ code: "CONFLICT", message: t("server.projectChange.targetChanged") });
const exists = () => new ApiError({ code: "CONFLICT", message: t("server.projectChange.nameExists") });
const metadataUnavailable = () => new ApiError({ code: "FORBIDDEN", message: t("server.projectChange.metadataUnavailable") });
const identity = async (absolute: string) => {
  const info = await lstat(absolute, { bigint: true });
  if (!info.isDirectory()) throw changed();
  return `${info.dev}:${info.ino}`;
};

async function target(grant: Grant, name: string, create: boolean) {
  const relative = projectRelativeName(grant.realPath, name);
  if (!relative) throw changed();
  const file = await resolveProjectFile(grant, name, create ? "write" : "read").catch(error => {
    if (create && error instanceof LocalFileRefused && (error.reason === "not-a-file" || error.reason === "too-large")) throw exists();
    throw error;
  });
  if (create && file.expectedIdentity) throw exists();
  if (file.relativePath !== relative) throw changed();
  return { ...file, parent: await identity(path.dirname(file.absolutePath)) };
}

async function rules(grant: Grant, name: string, expected: string | null, signal?: AbortSignal) {
  const directory = path.posix.dirname(name);
  const scoped = await readScopedProjectInstructions(grant, directory, signal);
  if ((scoped?.instructionsVersion ?? null) !== expected) {
    throw new ApiError({ code: "CONFLICT", message: t("server.projectBrowse.instructionsChanged"), details: { directory } });
  }
}

async function sourceMetadata(absolutePath: string, deleting: boolean) {
  if (deleting && !((await lstat(absolutePath)).mode & 0o222)) throw metadataUnavailable();
  return readFileRecoveryMetadata(absolutePath).catch(() => { throw metadataUnavailable(); });
}

async function plan(input: Input, signal?: AbortSignal) {
  const grant = await terminalGrant(input.grantId);
  const makeDirectory = input.operation === "mkdir";
  const source = await target(grant, input.path, makeDirectory);
  const destination = input.destination === undefined ? null : await target(grant, input.destination, true);
  if (input.operation === "rename" && path.dirname(destination!.absolutePath) !== path.dirname(source.absolutePath)) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.projectChange.renameDirectory") });
  }
  const instructions = input.instructionsVersion ?? null;
  const destinationInstructions = input.destinationInstructionsVersion ?? (destination && destination.parent === source.parent ? instructions : null);
  await rules(grant, source.relativePath, instructions, signal);
  if (destination) await rules(grant, destination.relativePath, destinationInstructions, signal);
  const metadata = makeDirectory ? null : await sourceMetadata(source.absolutePath, input.operation !== "copy");
  const bytes = makeDirectory ? null : await readBoundVersion(source.absolutePath, source.expectedIdentity!, signal, changed);
  const binding = { cwd: grant.realPath, revision: grant.updatedAt.toISOString(), path: source.relativePath, parent: source.parent,
    ...(destination ? { destination: destination.relativePath, destinationParent: destination.parent } : {}),
    ...(source.expectedIdentity ? { version: source.expectedIdentity } : {}), bytes: bytes?.byteLength ?? 0,
    ...(bytes ? { contentHash: sha256(bytes) } : {}), ...(metadata ? { metadataVersion: sha256(Buffer.from(JSON.stringify(metadata))) } : {}),
    instructions, destinationInstructions };
  if (input.binding && !isDeepStrictEqual(input.binding, binding)) throw changed();
  return { grant, source, destination, bytes, metadata, binding };
}

export async function bindOrganize(raw: unknown) {
  const input = organizeInput.parse(raw);
  return { ...input, binding: (await plan(input)).binding };
}

export async function verifyOrganize(input: Input, authorize?: (grantId: string) => Promise<unknown>) {
  if (!input.binding) throw changed();
  await authorize?.(input.grantId);
  await plan(input);
}

export async function applyOrganize(input: Input, owner: ChangeOwner, signal?: AbortSignal) {
  if (!input.binding) throw changed();
  const { grant, source, destination, bytes, metadata, binding } = await plan(input, signal);
  const verifyGrant = async () => {
    await owner.verifyWorkspaceTarget?.();
    const current = await terminalGrant(grant.id);
    if (current.realPath !== grant.realPath || current.updatedAt.toISOString() !== binding.revision) throw changed();
    signal?.throwIfAborted();
  };
  const verifyEntry = async (entry: typeof source, creating: boolean, instructions: string | null) => {
    await verifyGrant();
    const current = await target(grant, entry.relativePath, creating);
    if (current.absolutePath !== entry.absolutePath || current.parent !== entry.parent || current.expectedIdentity !== entry.expectedIdentity) throw changed();
    await rules(grant, entry.relativePath, instructions, signal);
  };
  const stats = { bytes: bytes?.byteLength ?? 0 };
  const scope = { grantId: grant.id, cwd: grant.realPath };
  if (input.operation === "mkdir") return runProjectChanges(scope, [{ path: source.relativePath, apply: () => withFileWriteLock(source.absolutePath, async () => {
    await verifyEntry(source, true, binding.instructions);
    await mkdir(source.absolutePath);
    return [];
  }) }], owner, signal);
  const fileBytes = bytes!, hash = binding.contentHash!, fileMetadata = metadata!;
  let copiedVersion: string | undefined;
  const checkpoint = (entry: typeof source, before: Buffer | null, after: Buffer | null, saved: { before: FileRecoveryMetadata | null; after: FileRecoveryMetadata | null }) => prepareEditCheckpoint(
    { chatId: owner.chatId!, runId: owner.runId, grantId: grant.id, root: grant.realPath, source: "organize" },
    { path: entry.relativePath, before, after, metadata: saved });
  const finish = async (name: string, result: Awaited<ReturnType<typeof commitFile>>, saved: Awaited<ReturnType<typeof checkpoint>>) => {
    if (result.status !== "done") throw publishEditConflict({ path: name, readTool: "readProjectFile" }, result);
    if (await saved.record() !== "tracked") {
      const restored = await result.revert().catch(() => false);
      throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t(restored ? "server.projectChange.restored" : "server.projectChange.unverified") });
    }
    await result.finish();
  };
  const copy = (entry: typeof source) => ({ path: entry.relativePath, apply: () => withFileWriteLock(entry.absolutePath, async () => {
    const saved = await checkpoint(entry, null, fileBytes, { before: null, after: fileMetadata });
    const verify = async () => {
      await verifyEntry(source, false, binding.instructions);
      await verifyEntry(entry, true, binding.destinationInstructions);
      if (!await matchesFileRecoveryMetadata(source.absolutePath, fileMetadata)) throw changed();
    };
    const result = await commitFile(entry.absolutePath, null, { hash, metadata: fileMetadata, write: async temporary => {
      await verify();
      await writeFile(temporary, fileBytes, { flag: "wx" });
      return true;
    } }, { signal, verifyBeforePublish: verify });
    await finish(entry.relativePath, result, saved);
    if (input.operation !== "copy") copiedVersion = (await target(grant, entry.relativePath, false)).expectedIdentity;
    return [{ path: entry.relativePath, kind: "created" as const, before: null, after: stats }];
  }) });
  const remove = { path: source.relativePath, apply: () => withFileWriteLock(source.absolutePath, async () => {
    const saved = await checkpoint(source, fileBytes, null, { before: fileMetadata, after: null });
    if (saved.snapshotFailure) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("server.projectChange.snapshotRequired") });
    const result = await commitFile(source.absolutePath, hash, null, { signal, fileVersion: source.expectedIdentity, respectReadOnly: true,
      expectedMetadata: fileMetadata,
      verifyBeforeClaim: async () => {
        await verifyEntry(source, false, binding.instructions);
        if (destination) {
          const copied = await target(grant, destination.relativePath, false);
          if (!copiedVersion || copied.parent !== destination.parent || copied.expectedIdentity !== copiedVersion ||
              !await matchesFileRecoveryMetadata(copied.absolutePath, fileMetadata) ||
              sha256(await readBoundVersion(copied.absolutePath, copiedVersion, signal, changed)) !== hash) throw changed();
        }
      },
    });
    await finish(source.relativePath, result, saved);
    return [{ path: source.relativePath, kind: "deleted" as const, before: stats, after: null }];
  }) };
  return runProjectChanges(scope, destination ? input.operation === "copy" ? [copy(destination)] : [copy(destination), remove] : [remove], owner, signal);
}
