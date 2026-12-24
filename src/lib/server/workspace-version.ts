import type { Prisma } from "@prisma/client";
import { db } from "@/db";
import { t } from "@/lib/locale";
import { ApiError } from "./api-error";

// Local installation metadata, deliberately excluded from portable backups.
// Even restoring the same archive twice creates two distinct safety backups.
const id = "local.restore";
export async function workspaceVersion() {
  const row = await db.workspacePreference.findUnique({ where: { id } });
  if (!row) return "original";
  if (typeof row.settings !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(row.settings)) throw new Error("Invalid workspace restore marker");
  return row.settings;
}

export async function recordWorkspaceVersion(tx: Prisma.TransactionClient, settings: string) {
  await tx.workspacePreference.upsert({ where: { id }, create: { id, settings }, update: { settings } });
}

// Check after admission to the data operation, so a restore cannot slip
// between the version check and a new conversation or a queued submission.
export async function checkWorkspaceVersion(request: Request) {
  const expected = request.headers.get("X-RiA-Workspace");
  if (expected !== null && expected !== await workspaceVersion()) {
    throw new ApiError({ code: "CONFLICT", message: t("lib.server.workspaceRestored") });
  }
}

type Listener = (result: { safetyBackupId: string; cleanupFailed: boolean }) => void;
const listeners = (globalThis as { riaRestores?: Set<Listener> }).riaRestores ??= new Set<Listener>();
export function onWorkspaceRestored(listener: Listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function announceWorkspaceRestored(result: Parameters<Listener>[0]) {
  for (const listener of listeners) {
    try { listener(result); }
    catch { console.error("workspace.restore.notify.failed"); }
  }
}
