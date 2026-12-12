import { db } from "@/db";
import { CHECKPOINT_LIMITS, putBlob, sha256 } from "./store";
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

/** An edit by the file tool, from the content it replaced. Call before writing; the returned function records it once written. */
export async function prepareEditCheckpoint(owner: Owner, change: { path: string; before: Buffer | null; after: Buffer | null;
  organization?: z.infer<typeof organization>; metadata?: { before: FileRecoveryMetadata | null; after: FileRecoveryMetadata | null } }) {
  const beforeHash = change.before ? sha256(change.before) : null;
  let snapshotFailure: SnapshotFailure | null = null;
  if (change.before && beforeHash) {
    if (change.before.byteLength > CHECKPOINT_LIMITS.fileBytes) snapshotFailure = "too-large";
    else snapshotFailure = await putBlob(change.before, beforeHash).then(() => null, () => "snapshot-failed" as const);
  }
  const record = async (afterVersion?: string, beforeVersion?: string): Promise<EditRecovery> => {
    if (owner.source === "external-edit" && (!afterVersion || !beforeVersion)) return "record-failed";
    try {
      const versions = { beforeVersion: beforeVersion ? recoveryVersion(beforeVersion) : null,
        afterVersion: afterVersion ? recoveryVersion(afterVersion) : null };
      const fileMetadata = owner.source === "external-organize"
        ? organizedVersions.parse({ ...change.metadata, organization: change.organization, ...versions })
        : change.metadata ?? (afterVersion ? versions : undefined);
      if (owner.source === "external-organize" && (!!change.before !== !!beforeVersion || !!change.after !== !!afterVersion)) return "record-failed";
      await db.fileCheckpoint.create({ data: {
        chatId: owner.chatId, runId: owner.runId ?? null, grantId: owner.grantId, root: owner.root, path: change.path, source: owner.source ?? "edit",
        kind: !change.before ? "created" : change.after ? "modified" : "deleted", beforeHash, afterHash: change.after ? sha256(change.after) : null,
        beforeBytes: change.before?.byteLength ?? null, afterBytes: change.after?.byteLength ?? null,
        fileMetadata,
        restorable: snapshotFailure === null, reason: snapshotFailure,
      } });
    } catch (error) {
      console.error("checkpoints.record.failed", error instanceof Error ? error.message : error);
      return "record-failed";
    }
    pruneCheckpointsSoon();
    return snapshotFailure ?? "tracked";
  };
  return { snapshotFailure, record };
}
