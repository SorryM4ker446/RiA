import { chmod, lstat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readWindowsFileMetadata, restoreWindowsFileSecurity } from "@/lib/local-files/windows-file-security";

const metadata = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("windows"), rules: z.string().min(1), label: z.string() }),
  z.object({ kind: z.literal("posix"), mode: z.number().int().min(0).max(0o777) }),
]);
export type FileRecoveryMetadata = z.infer<typeof metadata>;
const permissions = z.object({ before: metadata.nullable(), after: metadata.nullable() });
// Text edits have separate version endpoints. Older checkpoints only have content hashes.
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const partialEdit = z.object({
  group: hash, removed: z.array(z.number().int().min(0).max(99)).max(100),
  version: z.string().min(1), hash, clean: z.boolean(),
});
const textVersions = z.object({ beforeVersion: z.string().min(1).nullable(), afterVersion: z.string().min(1),
  partial: partialEdit.optional() });
export const organization = z.object({ parent: z.string().min(1), moveId: z.uuid().optional(), moveSource: z.string().min(1).optional(),
  moveSourceParent: z.string().min(1).optional(), moveSourceWorkspaceId: z.string().min(1).nullable().optional(), workspaceId: z.string().min(1).nullable() });
export const checkpointMetadata = permissions.extend({
  move: organization.pick({ moveSource: true, moveSourceParent: true }).extend({ moveId: z.uuid() }).optional(),
});
export const organizedVersions = permissions.extend({
  organization, beforeVersion: z.string().min(1).nullable(), afterVersion: z.string().min(1).nullable(),
}).refine(v => v.before && v.beforeVersion && !v.after && !v.afterVersion || !v.before && !v.beforeVersion && v.after && v.afterVersion);
// Preserve the permission snapshots and parent binding when updating version links.
export const editVersions = z.union([organizedVersions, textVersions.strict()]);

// Moving an original aside and back during rollback changes ctime. Persist the
// device, inode, size and mtime part of fileVersionIdentity alongside the hash.
// The final commit still checks the entire version, including current ctime.
export const recoveryVersion = (version: string) => version.slice(0, version.lastIndexOf(":"));

/** The file attributes that can be restored alongside a content checkpoint. */
export async function readFileRecoveryMetadata(absolute: string): Promise<FileRecoveryMetadata> {
  if (process.platform === "win32") {
    const { rules, label, streams } = await readWindowsFileMetadata(absolute);
    if (streams.length) throw new Error("The checkpoint cannot retain named data streams.");
    return { kind: "windows", rules, label };
  }
  const { mode } = await lstat(absolute);
  if (mode & 0o7000) throw new Error("The checkpoint cannot retain special permission bits.");
  return { kind: "posix", mode: mode & 0o777 };
}

export async function matchesFileRecoveryMetadata(absolute: string, expected: FileRecoveryMetadata) {
  return readFileRecoveryMetadata(absolute).then(current => isDeepStrictEqual(current, expected), () => false);
}

export async function applyFileRecoveryMetadata(absolute: string, saved: FileRecoveryMetadata) {
  if (saved.kind === "windows" && process.platform === "win32") await restoreWindowsFileSecurity(absolute, saved);
  else if (saved.kind === "posix" && process.platform !== "win32") await chmod(absolute, saved.mode);
  else throw new Error("The file attributes were captured on a different platform.");
}
