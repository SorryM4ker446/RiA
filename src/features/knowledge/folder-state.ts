export type KnowledgeFolder = {
  id: string; label: string; path: string; collection: string | null; status: "pending" | "synced" | "missing" | "failed"; error: string | null;
  lastSyncedAt: string | null; syncing: boolean; documents: number; failed: number; skipped: number;
  problems: Array<{ relativePath: string; status: string; error: string | null }>;
};

type Scan = Pick<KnowledgeFolder, "id" | "status" | "syncing" | "lastSyncedAt" | "documents">;

// The first read can see the pending database row just before the queue drains.
export const scanPending = (folder: Scan) => folder.syncing || folder.status === "pending";

/** Compare two committed lists. A first scan can finish between reads. */
export function folderDocumentsChanged(previous: readonly Scan[], next: readonly Scan[]) {
  const before = new Map(previous.map(folder => [folder.id, folder]));
  for (const folder of next) {
    const prior = before.get(folder.id);
    before.delete(folder.id);
    if (scanPending(folder)) continue;
    if (!prior || scanPending(prior) || prior.lastSyncedAt !== folder.lastSyncedAt || prior.documents !== folder.documents) return true;
  }
  return before.size > 0; // Removed folders can also release their documents for editing.
}
