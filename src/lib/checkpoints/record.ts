import { db } from "@/db";
import { CHECKPOINT_LIMITS, pinBlobs, putBlob, sha256 } from "./store";
import { pruneCheckpointsSoon } from "./prune";
import type { z } from "zod";
import { recoveryVersion, organizedVersions, type organization, type FileRecoveryMetadata } from "./file-metadata";

/*
 * Checkpoints describe writes performed by the file tools and keep the bytes
 * they actually replaced. A terminal snapshot only observes the folder.
 */

type Owner = { chatId: string; runId?: string | null; grantId: string; root: string; source?: "external-edit" | "organize" | "external-organize" };
type SnapshotFailure = "too-large" | "snapshot-failed";
export type EditRecovery = "tracked" | SnapshotFailure | "record-failed";

/** Bind with `using` before writing. Recording or leaving the scope releases the reserved content. */
export async function prepareEditCheckpoint(owner: Owner, change: { path: string; before: Buffer | null; after: Buffer | null;
  organization?: z.infer<typeof organization>; metadata?: { before: FileRecoveryMetadata | null; after: FileRecoveryMetadata | null } }) {
  const beforeHash = change.before ? sha256(change.before) : null;
  const afterHash = change.after ? sha256(change.after) : null;
  const keepEndpoint = (!owner.source || owner.source === "external-edit") && change.before && change.after &&
    change.before.length <= CHECKPOINT_LIMITS.hunkBytes && change.after.length <= CHECKPOINT_LIMITS.hunkBytes;
  const reservation = await pinBlobs([beforeHash, keepEndpoint ? afterHash : null]);
  let snapshotFailure: SnapshotFailure | null = null;
  if (change.before && beforeHash) {
    if (change.before.byteLength > CHECKPOINT_LIMITS.fileBytes) snapshotFailure = "too-large";
    else snapshotFailure = await putBlob(change.before, beforeHash).then(() => null, () => "snapshot-failed" as const);
  }
  // Keep the edit endpoint for three-way comparison after a manual save.
  // Whole-file undo still works if this optional second snapshot cannot be kept.
  if (!snapshotFailure && keepEndpoint && change.after && afterHash) {
    await putBlob(change.after, afterHash).catch(() => console.warn("checkpoints.edit-endpoint.unavailable"));
  }
  let closed = false;
  const record = async (afterVersion?: string, beforeVersion?: string): Promise<EditRecovery> => {
    if (closed) return "record-failed";
    closed = true;
    try {
      if (owner.source === "external-edit" && (!afterVersion || !beforeVersion)) return "record-failed";
      const versions = { beforeVersion: beforeVersion ? recoveryVersion(beforeVersion) : null,
        afterVersion: afterVersion ? recoveryVersion(afterVersion) : null };
      const fileMetadata = owner.source === "external-organize"
        ? organizedVersions.parse({ ...change.metadata, organization: change.organization, ...versions })
        : change.metadata ?? (afterVersion ? versions : undefined);
      if (owner.source === "external-organize" && (!!change.before !== !!beforeVersion || !!change.after !== !!afterVersion)) return "record-failed";
      await db.fileCheckpoint.create({ data: {
        chatId: owner.chatId, runId: owner.runId ?? null, grantId: owner.grantId, root: owner.root, path: change.path, source: owner.source ?? "edit",
        kind: !change.before ? "created" : change.after ? "modified" : "deleted", beforeHash, afterHash,
        beforeBytes: change.before?.byteLength ?? null, afterBytes: change.after?.byteLength ?? null,
        fileMetadata,
        restorable: snapshotFailure === null, reason: snapshotFailure,
      } });
    } catch (error) {
      console.error("checkpoints.record.failed", error instanceof Error ? error.message : error);
      return "record-failed";
    } finally { reservation[Symbol.dispose](); }
    pruneCheckpointsSoon();
    return snapshotFailure ?? "tracked";
  };
  return { snapshotFailure, record, [Symbol.dispose]() {
    if (!closed) reservation[Symbol.dispose]();
    closed = true;
  } };
}
