import { lstat, mkdir, opendir, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { autoReviewSchema } from "@/lib/approvals/auto-review-schema";
import { commitFile } from "@/lib/checkpoints/commit";
import { matchesFileRecoveryMetadata, readFileRecoveryMetadata, type FileRecoveryMetadata } from "@/lib/checkpoints/file-metadata";
import { prepareEditCheckpoint } from "@/lib/checkpoints/record";
import { sha256 } from "@/lib/checkpoints/store";
import { withFileWriteLock } from "@/lib/local-files/file-writes";
import { LOCAL_FILE_LIMITS, LocalFileRefused } from "@/lib/local-files/limits";
import { readScopedProjectInstructions } from "@/lib/local-files/project-instructions";
import { projectRelativeName, resolveProjectDirectory, resolveProjectFile } from "@/lib/local-files/safe-path";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { terminalGrant } from "@/lib/terminal/runtime";
import { runProjectChanges, type ChangeOwner } from "./changes";
import { projectGrantId, projectPath, publishEditConflict, readBoundVersion } from "./service";

const operation = z.enum(["mkdir", "copy", "rename", "move", "delete"]);
const item = {
  operation, path: projectPath, destination: projectPath.optional(),
  instructionsVersion: z.string().regex(/^[a-f0-9]{16}$/).optional(),
  destinationInstructionsVersion: z.string().regex(/^[a-f0-9]{16}$/).optional(),
  recursive: z.boolean().optional(), overwrite: z.boolean().optional(),
};
const actionSchema = z.strictObject(item);
type Item = z.infer<typeof actionSchema>;
const valid = (value: Item) => {
  const usesDestination = ["copy", "move", "rename"].includes(value.operation);
  return usesDestination === (value.destination !== undefined) &&
    !(value.recursive && value.operation === "mkdir") &&
    !(value.overwrite && (value.recursive || !usesDestination));
};
const fields = { grantId: projectGrantId, ...item, additional: z.array(actionSchema.refine(valid)).min(1).max(7).optional() };
const entrySchema = z.strictObject({
  operation, directory: z.boolean(), path: z.string(), destination: z.string().optional(),
  parent: z.string(), destinationParent: z.string().optional(), version: z.string().optional(),
  bytes: z.number(), contentHash: z.string().optional(), metadataVersion: z.string().optional(),
  replaces: z.strictObject({ bytes: z.number(), hash: z.string(), version: z.string(), metadataVersion: z.string() }).optional(),
  instructions: z.string().nullable(), destinationInstructions: z.string().nullable(),
});
const MAX_ENTRIES = 48;
const bindingSchema = z.strictObject({
  cwd: z.string(), revision: z.string(), path: z.string(), destination: z.string().optional(), bytes: z.number(),
  entries: z.array(entrySchema).min(1).max(MAX_ENTRIES),
});
// Keep in-flight single-file approvals readable across an upgrade. The old
// binding cannot authorize a batch, a tree or a replacement.
const previousBinding = entrySchema.omit({ operation: true, directory: true, replaces: true })
  .extend({ cwd: z.string(), revision: z.string(), entries: z.undefined().optional() });
export const modelOrganize = z.strictObject(fields).refine(valid);
export const organizeInput = z.strictObject({ ...fields, binding: z.union([bindingSchema, previousBinding]).optional(), autoReview: autoReviewSchema.optional() }).refine(valid);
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

async function target(grant: Grant, name: string, create: boolean, overwrite = false) {
  const relative = projectRelativeName(grant.realPath, name);
  if (!relative) throw changed();
  const file = await resolveProjectFile(grant, name, create ? "write" : "read").catch(error => {
    if (create && error instanceof LocalFileRefused && (error.reason === "not-a-file" || error.reason === "too-large")) throw exists();
    throw error;
  });
  if (create && !overwrite && file.expectedIdentity) throw exists();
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

const invalidTree = () => new ApiError({ code: "VALIDATION_ERROR", message: t("server.projectChange.invalidTree") });
const tooLarge = () => new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.projectChange.treeLimit") });
const metadataVersion = (attributes: FileRecoveryMetadata) => sha256(Buffer.from(JSON.stringify(attributes)));
const parentOf = path.posix.dirname;
const key = (name: string) => process.platform === "win32" ? name.toLowerCase() : name;
type Entry = z.infer<typeof entrySchema>;
type Target = Awaited<ReturnType<typeof target>>;
type Prepared = { source: Target; destination: Target | null; binding: Entry; bytes: Buffer | null;
  metadata: FileRecoveryMetadata | null; before: Buffer | null; beforeMetadata: FileRecoveryMetadata | null };

async function sourceDirectory(grant: Grant, name: string): Promise<Target> {
  const directory = await resolveProjectDirectory(grant, name);
  if (directory.relativePath !== name || name === ".") throw changed();
  return { absolutePath: directory.absolutePath, relativePath: name, expectedIdentity: directory.identity,
    byteSize: 0, isFile: false, isDirectory: true, parent: await identity(path.dirname(directory.absolutePath)) };
}

// Bound the manifest while walking. Unsupported entries stop the entire proposal
// before writing. Never skip a hidden or linked member and then remove its parent.
async function plan(input: Input, signal?: AbortSignal) {
  const grant = await terminalGrant(input.grantId);
  const paths = new Set<string>();
  const entries: Prepared[] = [];
  let total = 0;
  const reserve = (raw: string) => {
    const relative = projectRelativeName(grant.realPath, raw);
    const normal = key(relative);
    if (!normal || [...paths].some(p => p === normal || normal.startsWith(p + "/") || p.startsWith(normal + "/"))) throw invalidTree();
    paths.add(normal);
    return relative;
  };
  const visit = async (request: Item, name: string, dest: string | undefined, depth: number): Promise<void> => {
    signal?.throwIfAborted();
    if (entries.length >= MAX_ENTRIES || depth > LOCAL_FILE_LIMITS.depth) throw tooLarge();
    const make = request.operation === "mkdir";
    const directory = !!request.recursive;
    const source = directory ? await sourceDirectory(grant, name) : await target(grant, name, make);
    // A child destination is inside a folder this same plan must create.
    // Bind its parent identity to the mkdir result, never to a later lookup.
    const destination: Target | null = !dest ? null : !depth ? await target(grant, dest, true, request.overwrite)
      : { relativePath: dest, absolutePath: path.join(grant.realPath, dest), byteSize: 0, isFile: !directory, isDirectory: directory, parent: "" };
    if (request.operation === "rename" && !depth && parentOf(dest!) !== parentOf(name)) {
      throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.projectChange.renameDirectory") });
    }
    const instructions = request.instructionsVersion ?? null;
    const destinationInstructions = request.destinationInstructionsVersion ?? (destination?.parent === source.parent ? instructions : null);
    await rules(grant, name, instructions, signal);
    if (destination && !depth) await rules(grant, destination.relativePath, destinationInstructions, signal);
    total += source.byteSize + (destination?.byteSize ?? 0);
    if (total > 32 * 1024 * 1024) throw tooLarge();
    const metadata = make || directory ? null : await sourceMetadata(source.absolutePath, request.operation !== "copy");
    const bytes = metadata ? await readBoundVersion(source.absolutePath, source.expectedIdentity!, signal, changed) : null;
    const beforeMetadata = destination?.expectedIdentity ? await sourceMetadata(destination.absolutePath, true) : null;
    const before = destination?.expectedIdentity ? await readBoundVersion(destination.absolutePath, destination.expectedIdentity, signal, changed) : null;
    const binding: Entry = { operation: request.operation, directory, path: name, parent: source.parent,
      ...(destination ? { destination: destination.relativePath, destinationParent: destination.parent } : {}),
      ...(source.expectedIdentity ? { version: source.expectedIdentity } : {}), bytes: bytes?.byteLength ?? 0,
      ...(bytes ? { contentHash: sha256(bytes) } : {}), ...(metadata ? { metadataVersion: metadataVersion(metadata) } : {}),
      ...(before && beforeMetadata ? { replaces: { version: destination!.expectedIdentity!, hash: sha256(before),
        metadataVersion: metadataVersion(beforeMetadata), bytes: before.byteLength } } : {}),
      instructions, destinationInstructions };
    entries.push({ source, destination, binding, bytes, metadata, before, beforeMetadata });
    if (!directory) return;
    const children: { name: string; isDirectory: boolean }[] = [];
    if ((await sourceDirectory(grant, name)).expectedIdentity !== source.expectedIdentity) throw changed();
    for await (const child of await opendir(source.absolutePath)) {
      signal?.throwIfAborted();
      if (entries.length + children.length >= MAX_ENTRIES) throw tooLarge();
      if ((!child.isDirectory() && !child.isFile()) || child.name.toLowerCase() === "agents.md") throw invalidTree();
      children.push({ name: child.name, isDirectory: child.isDirectory() });
    }
    const childRequest = { ...request, destinationInstructionsVersion: destinationInstructions ?? undefined };
    for (const child of children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const childPath = (folder: string) => {
        const relative = folder + "/" + child.name;
        if (projectRelativeName(grant.realPath, relative) !== relative) throw invalidTree();
        return relative;
      };
      await visit({ ...childRequest, recursive: child.isDirectory }, childPath(name), dest ? childPath(dest) : undefined, depth + 1);
    }
  };
  for (const request of [input, ...input.additional ?? []]) {
    await visit(request, reserve(request.path), request.destination === undefined ? undefined : reserve(request.destination), 0);
  }
  const first = entries[0].binding;
  const binding = { cwd: grant.realPath, revision: grant.updatedAt.toISOString(), path: first.path,
    ...(first.destination ? { destination: first.destination } : {}), bytes: total, entries: entries.map(entry => entry.binding) };
  if (JSON.stringify(binding).length > 120_000) throw tooLarge();
  if (input.binding && !input.binding.entries) {
    if (entries.length !== 1 || first.directory || input.overwrite || first.replaces ||
      !isDeepStrictEqual({ ...input.binding, operation: input.operation, directory: false },
        { ...first, cwd: binding.cwd, revision: binding.revision })) throw changed();
  } else if (input.binding && !isDeepStrictEqual(input.binding, binding)) throw changed();
  return { grant, entries, binding };
}

export async function bindOrganize(raw: unknown) {
  const input = organizeInput.parse(raw);
  return { ...input, binding: (await plan(input)).binding };
}

export async function verifyOrganize(input: Input, authorize?: (grantId: string) => Promise<unknown>, signal?: AbortSignal) {
  if (!input.binding) throw changed();
  await authorize?.(input.grantId);
  await plan(input, signal);
}

export async function applyOrganize(input: Input, owner: ChangeOwner, signal?: AbortSignal) {
  if (!input.binding) throw changed();
  await owner.verifyWorkspaceTarget?.();
  const { grant, entries, binding: manifest } = await plan(input, signal);
  const folders = new Map<string, string>();
  const parentId = (entry: Target) => entry.parent || folders.get(parentOf(entry.relativePath));
  const verifyGrant = async () => {
    await owner.verifyWorkspaceTarget?.();
    const current = await terminalGrant(grant.id);
    if (current.realPath !== grant.realPath || current.updatedAt.toISOString() !== manifest.revision) throw changed();
    signal?.throwIfAborted();
  };
  const verifyEntry = async (entry: Target, instructions: string | null, claimed = false) => {
    await verifyGrant();
    const creating = claimed || !entry.expectedIdentity;
    const current = entry.isDirectory && !creating
      ? await sourceDirectory(grant, entry.relativePath) : await target(grant, entry.relativePath, creating);
    if (current.absolutePath !== entry.absolutePath || current.parent !== parentId(entry) ||
        (!claimed && current.expectedIdentity !== entry.expectedIdentity)) throw changed();
    await rules(grant, entry.relativePath, instructions, signal);
    signal?.throwIfAborted();
  };
  const scope = { grantId: grant.id, cwd: grant.realPath };
  const steps: Parameters<typeof runProjectChanges>[1] = [];
  const removals: typeof steps = [], emptyFolders: typeof steps = [];
  for (const { source, destination, bytes, metadata, before, beforeMetadata, binding } of entries) {
    if (binding.directory || binding.operation === "mkdir") {
      const entry = destination ?? source;
      if (destination || binding.operation === "mkdir") steps.push({ path: entry.relativePath, action: "mkdir",
        apply: () => withFileWriteLock(entry.absolutePath, async () => {
          if (destination) await verifyEntry(source, binding.instructions);
          await verifyEntry(entry, destination ? binding.destinationInstructions : binding.instructions);
          await mkdir(entry.absolutePath);
          folders.set(entry.relativePath, await identity(entry.absolutePath));
          return [];
        }) });
      if (binding.directory && binding.operation !== "copy") emptyFolders.unshift({ path: source.relativePath, action: "rmdir",
        apply: () => withFileWriteLock(source.absolutePath, async () => {
          if (destination) {
            await rules(grant, destination.relativePath, binding.destinationInstructions, signal);
            if ((await sourceDirectory(grant, destination.relativePath)).expectedIdentity !== folders.get(destination.relativePath)) throw changed();
          }
          await verifyEntry(source, binding.instructions);
          // Non-recursive by design. A new file must stop cleanup.
          await rmdir(source.absolutePath);
          return [];
        }) });
      continue;
    }
    const stats = { bytes: binding.bytes };
    const fileBytes = bytes!, hash = binding.contentHash!, fileMetadata = metadata!;
    let copiedVersion: string | undefined;
    const checkpoint = (entry: Target, before: Buffer | null, after: Buffer | null, saved: { before: FileRecoveryMetadata | null; after: FileRecoveryMetadata | null }) => prepareEditCheckpoint(
      { chatId: owner.chatId!, runId: owner.runId, grantId: grant.id, root: grant.realPath, source: "organize" },
      { path: entry.relativePath, before, after, metadata: saved });
    const finish = async (name: string, result: Awaited<ReturnType<typeof commitFile>>, saved: Awaited<ReturnType<typeof checkpoint>>) => {
      if (result.status !== "done") throw publishEditConflict({ path: name, readTool: "readProjectFile" }, result);
      if (await saved.record() !== "tracked") {
        const restored = await result.revert().catch(() => false);
        throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t(restored ? "server.projectChange.restored" : "server.projectChange.unverified") });
      }
      await result.finish();
      return result.publishedVersion;
    };
    // Overwriting preserves the existing destination's permissions.
    const publishedMetadata = beforeMetadata ?? fileMetadata;
    if (destination) steps.push({ path: destination.relativePath, action: "write", apply: () => withFileWriteLock(destination.absolutePath, async () => {
      const saved = await checkpoint(destination, before, fileBytes, { before: beforeMetadata, after: publishedMetadata });
      if (saved.snapshotFailure) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("server.projectChange.snapshotRequired") });
      const verify = async (claimed = false) => {
        await verifyEntry(source, binding.instructions);
        await verifyEntry(destination, binding.destinationInstructions, claimed);
        if (!await matchesFileRecoveryMetadata(source.absolutePath, fileMetadata)) throw changed();
      };
      await verify();
      const result = await commitFile(destination.absolutePath, binding.replaces?.hash ?? null, { hash, metadata: publishedMetadata,
        write: async temporary => {
          await verify();
          await writeFile(temporary, fileBytes, { flag: "wx" });
          return true;
        } }, { signal, fileVersion: destination.expectedIdentity, respectReadOnly: true,
        expectedMetadata: beforeMetadata ?? undefined, verifyBeforeClaim: verify, verifyBeforePublish: () => verify(true) });
      copiedVersion = await finish(destination.relativePath, result, saved);
      return [{ path: destination.relativePath, kind: before ? "modified" as const : "created" as const,
        before: before ? { bytes: before.length } : null, after: stats }];
    }) });
    if (binding.operation !== "copy") removals.push({ path: source.relativePath, action: "remove", apply: () => withFileWriteLock(source.absolutePath, async () => {
      const saved = await checkpoint(source, fileBytes, null, { before: fileMetadata, after: null });
      if (saved.snapshotFailure) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("server.projectChange.snapshotRequired") });
      const result = await commitFile(source.absolutePath, hash, null, { signal, fileVersion: source.expectedIdentity, respectReadOnly: true,
        expectedMetadata: fileMetadata,
        verifyBeforeClaim: async () => {
          await verifyEntry(source, binding.instructions);
          if (destination) {
            await rules(grant, destination.relativePath, binding.destinationInstructions, signal);
            const copied = await target(grant, destination.relativePath, false);
            if (!copiedVersion || copied.parent !== parentId(destination) || copied.expectedIdentity !== copiedVersion ||
                !await matchesFileRecoveryMetadata(copied.absolutePath, publishedMetadata) ||
                sha256(await readBoundVersion(copied.absolutePath, copiedVersion, signal, changed)) !== hash) throw changed();
          }
        },
      });
      await finish(source.relativePath, result, saved);
      return [{ path: source.relativePath, kind: "deleted" as const, before: stats, after: null }];
    }) });
  }
  return runProjectChanges(scope, [...steps, ...removals, ...emptyFolders], owner, signal);
}
