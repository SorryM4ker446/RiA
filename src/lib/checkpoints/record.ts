import { db } from "@/db";
import { CHECKPOINT_LIMITS, putBlob, sha256 } from "./store";
import { pruneCheckpointsSoon } from "./prune";

/*
 * Checkpoints describe writes performed by the file tools and keep the bytes
 * they actually replaced. A terminal snapshot only observes the folder.
 */

type Owner = { chatId: string; runId?: string | null; grantId: string; root: string; source?: "external-edit" };

/** An edit by the file tool, from the content it replaced. Call before writing; the returned function records it once written. */
export async function prepareEditCheckpoint(owner: Owner, change: { path: string; before: Buffer | null; after: Buffer }) {
  const beforeHash = change.before ? sha256(change.before) : null;
  const kept = change.before && change.before.byteLength <= CHECKPOINT_LIMITS.fileBytes
    ? await putBlob(change.before, beforeHash!).then(() => true, () => false) : !change.before;
  if (!kept && owner.source === "external-edit") throw new Error("Could not preserve the previous file version.");
  return async () => {
    try {
      await db.fileCheckpoint.create({ data: {
        chatId: owner.chatId, runId: owner.runId ?? null, grantId: owner.grantId, root: owner.root, path: change.path, source: owner.source ?? "edit",
        kind: change.before ? "modified" : "created", beforeHash, afterHash: sha256(change.after),
        beforeBytes: change.before?.byteLength ?? null, afterBytes: change.after.byteLength,
        restorable: kept, reason: kept ? null : "not-kept",
      } });
      pruneCheckpointsSoon();
    } catch (error) {
      if (owner.source === "external-edit") throw error;
      console.error("checkpoints.record.failed", error instanceof Error ? error.message : error);
    }
  };
}
