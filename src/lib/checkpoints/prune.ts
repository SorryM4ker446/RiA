import { db } from "@/db";
import { deferMaintenance, runBackgroundDataOperation } from "@/lib/server/data-operations";
import { CHECKPOINT_LIMITS, listBlobs, pruneUnpinned, removeBlob, storeLimit } from "./store";

/*
 * Keeps the checkpoint store within its limit (the user's, else 2 GiB): rows
 * older than the retention go, then unreferenced content. Over the limit,
 * discard the least recently needed versions.
 * Runs at start-up and shortly after new checkpoints, one pass at a time.
 */

/** Avoid immediately removing recently unused versions. Active publications are pinned independently. */
const GRACE_MS = 10 * 60_000;
const DELAY_MS = 60_000;

type State = { timer?: ReturnType<typeof setTimeout>; running?: Promise<void> };
const state = () => ((globalThis as { __riaCheckpointPrune?: State }).__riaCheckpointPrune ??= {});

function startPruning() {
  void pruneCheckpoints().catch(() => console.error("checkpoints.prune.failed"));
}

export function pruneCheckpointsSoon() {
  const current = state();
  if (current.timer) return;
  current.timer = setTimeout(() => { current.timer = undefined; startPruning(); }, DELAY_MS);
  current.timer.unref?.();
}

export function pruneCheckpoints(now = Date.now()): Promise<void> {
  // Coalesce timer firings during a backup and rescan the workspace after release.
  if (deferMaintenance(startPruning)) return Promise.resolve();
  const current = state();
  current.running ??= runBackgroundDataOperation(() => prune(now), { kind: "checkpoints" })
    .finally(() => { current.running = undefined; });
  return current.running;
}

async function references(hashes?: string[]) {
  const matching = hashes ? { in: hashes } : { not: null };
  // Retain referenced legacy content through the usual retention window too.
  const neededAt = new Map<string, number>();
  // Content git gives back needs no copy.
  const rows = await db.fileCheckpoint.findMany({ where: { undoneAt: null, restorable: true, beforeHash: matching, beforeGitOid: null }, select: { beforeHash: true, createdAt: true } });
  for (const row of rows) neededAt.set(row.beforeHash!, Math.max(neededAt.get(row.beforeHash!) ?? 0, row.createdAt.getTime()));
  const endpoints = await db.fileCheckpoint.findMany({ where: { source: { in: ["edit", "external-edit"] }, kind: "modified",
    undoneAt: null, restorable: true, afterHash: matching, beforeBytes: { lte: CHECKPOINT_LIMITS.hunkBytes },
    afterBytes: { lte: CHECKPOINT_LIMITS.hunkBytes } }, select: { afterHash: true, createdAt: true } });
  for (const row of endpoints) neededAt.set(row.afterHash!, Math.max(neededAt.get(row.afterHash!) ?? 0, row.createdAt.getTime()));
  // An undone change keeps what the undo replaced, so it can be redone.
  const undone = await db.fileCheckpoint.findMany({ where: { undoneAt: { not: null }, afterHash: matching }, select: { afterHash: true, undoneAt: true } });
  for (const row of undone) neededAt.set(row.afterHash!, Math.max(neededAt.get(row.afterHash!) ?? 0, row.undoneAt!.getTime()));
  return neededAt;
}

async function prune(now: number) {
  await db.fileCheckpoint.deleteMany({ where: { createdAt: { lt: new Date(now - CHECKPOINT_LIMITS.retentionMs) } } });
  const neededAt = await references();
  const blobs = await listBlobs(true);
  const limit = await storeLimit();
  let total = blobs.reduce((sum, blob) => sum + blob.bytes, 0);
  // listBlobs is oldest first. Always consider orphans before evicting referenced content.
  const candidates = blobs.sort((a, b) => (neededAt.get(a.hash) ?? -1) - (neededAt.get(b.hash) ?? -1));
  const orphan = (blob: typeof blobs[number]) => !neededAt.has(blob.hash) && blob.modified < now - GRACE_MS;
  for (let index = 0; index < candidates.length; index += 250) {
    if (total <= limit && !orphan(candidates[index])) break;
    const batch = candidates.slice(index, index + 250);
    await pruneUnpinned(batch.map(blob => blob.hash), async hashes => {
      const current = await references(hashes);
      const available = new Set(hashes);
      const drop: string[] = [];
      for (const blob of batch) {
        if (total <= limit && !orphan(blob)) break;
        if (!available.has(blob.hash) || current.get(blob.hash) !== neededAt.get(blob.hash)) continue;
        drop.push(blob.hash);
        total -= blob.bytes;
      }
      if (!drop.length) return;
      // Mark expiry first. A failed DB write must never leave a live row pointing at discarded content.
      await db.fileCheckpoint.updateMany({ where: { beforeHash: { in: drop }, beforeGitOid: null, restorable: true },
        data: { restorable: false, reason: "expired" } });
      for (const hash of drop) await removeBlob(hash);
    });
  }
}

/** A folder's access ended: what was kept for undoing changes in it goes. */
export async function forgetCheckpointsForGrant(grantId: string) {
  await db.fileCheckpoint.deleteMany({ where: { grantId } });
  pruneCheckpointsSoon();
}
