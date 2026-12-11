import { z } from "zod";
import type { TerminalFileChange } from "@/lib/terminal/schema";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";

export const changeOutcomeSchema = z.enum(["written", "not-run", "needs-check"]);
export const projectChangeItemsSchema = z.array(z.object({ path: z.string(), outcome: changeOutcomeSchema, detail: z.string().optional() }));
export type ProjectChangeItems = z.infer<typeof projectChangeItemsSchema>;

export type ChangeOwner = {
  chatId?: string | null;
  runId?: string | null;
  verifyWorkspaceTarget?: () => Promise<void>;
  recordProgress?: (output: unknown) => Promise<void>;
};

export type ProjectChangeResult = {
  grantId: string;
  cwd: string;
  runId: string;
  status: "done" | "partial" | "cancelled";
  items: ProjectChangeItems;
  fileChanges: { complete: boolean; files: TerminalFileChange[] };
};

/** Record the uncertain item before acting. Completed file checkpoints remain available if the process stops. */
export async function runProjectChanges(scope: { grantId: string; cwd: string }, changes: {
  path: string; apply: () => Promise<TerminalFileChange[]>;
}[], owner: ChangeOwner, signal?: AbortSignal): Promise<ProjectChangeResult> {
  if (!owner.chatId || !owner.runId || !owner.recordProgress) {
    throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("server.projectChange.snapshotRequired") });
  }
  const { runId } = owner;
  const items: ProjectChangeItems = changes.map(change => ({ path: change.path, outcome: "not-run" }));
  const files: TerminalFileChange[] = [];
  const report = (status: ProjectChangeResult["status"]): ProjectChangeResult => ({ ...scope, runId, status, items, fileChanges: {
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
