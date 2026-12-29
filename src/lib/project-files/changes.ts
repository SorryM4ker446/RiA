import { z } from "zod";
import type { TerminalFileChange } from "@/lib/terminal/schema";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";

export const changeOutcomeSchema = z.enum(["written", "not-run", "needs-check"]);
export const projectChangeItemsSchema = z.array(z.object({
  path: z.string(), outcome: changeOutcomeSchema, detail: z.string().optional(),
  action: z.enum(["mkdir", "rmdir", "write", "remove"]).optional(),
}));
export type ProjectChangeItems = z.infer<typeof projectChangeItemsSchema>;
export type SnapshotFailure = "too-large" | "snapshot-failed";
export type EditRecovery = "tracked" | SnapshotFailure | "record-failed";

export type ChangeOwner = {
  chatId?: string | null;
  runId?: string | null;
  verifyWorkspaceTarget?: () => Promise<void>;
  recordProgress?: (output: unknown) => Promise<void>;
};

export type ProjectChangeResult<Scope extends object = { grantId: string; cwd: string }, File extends TerminalFileChange = TerminalFileChange> = Scope & {
  runId: string;
  startedAt: string;
  status: "done" | "partial" | "cancelled";
  items: ProjectChangeItems;
  fileChanges: { complete: boolean; files: File[] };
};

/** Record the uncertain item before acting. Completed file checkpoints remain available if the process stops. */
export async function runProjectChanges<Scope extends object, File extends TerminalFileChange = TerminalFileChange>(scope: Scope, changes: {
  path: string; action: ProjectChangeItems[number]["action"]; apply: () => Promise<NoInfer<File>[]>;
}[], owner: ChangeOwner, signal?: AbortSignal): Promise<ProjectChangeResult<Scope, File>> {
  if (!owner.chatId || !owner.runId || !owner.recordProgress) {
    throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("server.projectChange.snapshotRequired") });
  }
  const { runId } = owner;
  // A snapshot finished before this point predates every write in the batch.
  const startedAt = new Date().toISOString();
  const items: ProjectChangeItems = changes.map(({ path, action }) => ({ path, action, outcome: "not-run" }));
  const files: File[] = [];
  const report = (status: ProjectChangeResult["status"]): ProjectChangeResult<Scope, File> => ({ ...scope, runId, startedAt, status, items, fileChanges: {
    complete: items.every(item => item.outcome !== "needs-check"), files,
  } });
  for (const [index, change] of changes.entries()) {
    if (signal?.aborted) return report("cancelled");
    const item = items[index];
    item.outcome = "needs-check";
    await owner.recordProgress(report("partial"));
    try {
      await owner.verifyWorkspaceTarget?.();
      signal?.throwIfAborted();
      files.push(...await change.apply());
      item.outcome = "written";
    } catch (error) {
      item.detail = error instanceof ApiError ? error.message : t("server.projectChange.unverified");
      const result = report(signal?.aborted ? "cancelled" : "partial");
      await owner.recordProgress(result);
      return result;
    }
    await owner.recordProgress(report("partial"));
  }
  return report("done");
}
