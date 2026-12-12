import { db } from "@/db";
import { CHECKPOINT_LIMITS, listBlobs, removeBlob, storeLimit } from "./store";

/*
 * Keeps the checkpoint store within its limit (the user's, else 2 GiB): rows
 * older than the retention go, then unreferenced content. Over the limit,
 * discard the least recently needed versions.
 * Runs at start-up and shortly after new checkpoints, one pass at a time.
 */

/** Content written this recently may still be waiting for its checkpoint row. */
const GRACE_MS = 10 * 60_000;
const DELAY_MS = 60_000;

type State = { timer?: ReturnType<typeof setTimeout>; running?: Promise<void> };
const state = () => ((globalThis as { __riaCheckpointPrune?: State }).__riaCheckpointPrune ??= {});

export function pruneCheckpointsSoon() {
  const current = state();
  if (current.timer) return;
  current.timer = setTimeout(() => { current.timer = undefined; void pruneCheckpoints().catch(() => console.error("checkpoints.prune.failed")); }, DELAY_MS);
  current.timer.unref?.();
}

export function pruneCheckpoints(now = Date.now()): Promise<void> {
  const current = state();
  current.running ??= prune(now).finally(() => { current.running = undefined; });
  return current.running;
}

async function prune(now: number) {
  await db.fileCheckpoint.deleteMany({ where: { createdAt: { lt: new Date(now - CHECKPOINT_LIMITS.retentionMs) } } });
  // Retain referenced legacy content through the usual retention window too.
  const neededAt = new Map<string, number>();
  // Content git gives back needs no copy.
  const rows = await db.fileCheckpoint.findMany({ where: { undoneAt: null, restorable: true, beforeHash: { not: null }, beforeGitOid: null }, select: { beforeHash: true, createdAt: true } });
  for (const row of rows) neededAt.set(row.beforeHash!, Math.max(neededAt.get(row.beforeHash!) ?? 0, row.createdAt.getTime()));
  const endpoints = await db.fileCheckpoint.findMany({ where: { source: { in: ["edit", "external-edit"] }, kind: "modified",
    undoneAt: null, restorable: true, afterHash: { not: null }, beforeBytes: { lte: CHECKPOINT_LIMITS.hunkBytes },
    afterBytes: { lte: CHECKPOINT_LIMITS.hunkBytes } }, select: { afterHash: true, createdAt: true } });
  for (const row of endpoints) neededAt.set(row.afterHash!, Math.max(neededAt.get(row.afterHash!) ?? 0, row.createdAt.getTime()));
  // An undone change keeps what the undo replaced, so it can be redone.
  const undone = await db.fileCheckpoint.findMany({ where: { undoneAt: { not: null }, afterHash: { not: null } }, select: { afterHash: true, undoneAt: true } });
  for (const row of undone) neededAt.set(row.afterHash!, Math.max(neededAt.get(row.afterHash!) ?? 0, row.undoneAt!.getTime()));
  const kept: { hash: string; bytes: number; needed: number; referenced: boolean }[] = [];
  for (const blob of await listBlobs()) {
    const needed = neededAt.get(blob.hash);
    if (needed === undefined && blob.modified < now - GRACE_MS) await removeBlob(blob.hash);
    else kept.push({ ...blob, needed: needed ?? now, referenced: needed !== undefined });
  }
  const limit = await storeLimit();
  let total = kept.reduce((sum, blob) => sum + blob.bytes, 0);
  const dropped = new Set<string>();
  if (total > limit) {
    for (const blob of kept.sort((a, b) => Number(a.referenced) - Number(b.referenced) || a.needed - b.needed)) {
      if (total <= limit) break;
      await removeBlob(blob.hash);
      dropped.add(blob.hash);
      total -= blob.bytes;
    }
  }
  if (!dropped.size) return;
  const hashes = [...dropped];
  for (let index = 0; index < hashes.length; index += 500) {
    await db.fileCheckpoint.updateMany({ where: { beforeHash: { in: hashes.slice(index, index + 500) }, beforeGitOid: null, restorable: true }, data: { restorable: false, reason: "expired" } });
  }
}

/** A folder's access ended: what was kept for undoing changes in it goes. */
export async function forgetCheckpointsForGrant(grantId: string) {
  await db.fileCheckpoint.deleteMany({ where: { grantId } });
  pruneCheckpointsSoon();
}
