import { z } from "zod";
import { terminalFileChangeSchema, terminalFileChangesSchema, type TerminalFileChange } from "./schema";
import { isTerminalOutputTool } from "./model-output";
import type { EditRecovery } from "@/lib/project-files/changes";

const localChanges = terminalFileChangesSchema.extend({
  files: z.array(terminalFileChangeSchema.extend({
    grantId: z.string().min(1), cwd: z.string().min(1), workspaceId: z.string().nullable(),
  })).max(2),
});

type EditRecoveryWarning = Exclude<EditRecovery, "tracked">;
export type EditedFile = TerminalFileChange & { grantId: string; cwd: string; external?: true; standalone?: true; observed?: true; recoveryWarning?: EditRecoveryWarning };

/** Receipts for documents and images use an absolute path. Terminal changes
 * and text reads use paths relative to the workspace, even in a nested cwd. */
export function workspaceFileKey(root: string | undefined, path: string) {
  const absolute = root && !/^(?:[a-z]:[\\/]|[\\/])/i.test(path) ? `${root.replace(/[\\/]+$/, "")}/${path}` : path;
  return /^[a-z]:[\\/]/i.test(absolute) ? absolute.replaceAll("\\", "/").toLowerCase() : absolute;
}

/** Merge observations from this reply without carrying a second persisted list. */
export function collectEditedFiles(parts: readonly unknown[]): { files: EditedFile[]; complete: boolean } {
  const files = new Map<string, EditedFile>();
  const observedCommands = new Set<string>();
  let complete = true;
  for (const value of parts) {
    if (!value || typeof value !== "object") continue;
    const part = value as { type?: unknown; state?: unknown; output?: { id?: unknown; status?: unknown; finishedAt?: unknown;
      workspaceId?: unknown; grantId?: unknown; cwd?: unknown; workspaceRoot?: unknown; fileChanges?: unknown; recovery?: unknown } };
    // Exact edits report their changes in the same shape as terminal commands.
    if (typeof part.type !== "string" || part.state !== "output-available" || !part.output) continue;
    const terminal = part.type.startsWith("tool-") && isTerminalOutputTool(part.type.slice(5));
    const organize = part.type === "tool-organizeExternalProjectFile";
    if (!terminal && !organize && !["tool-editProjectFile", "tool-editExternalProjectFile", "tool-editProjectFiles", "tool-organizeProjectFile"].includes(part.type)) continue;
    const { grantId: sharedGrant, workspaceRoot, recovery } = part.output;
    const root = terminal && typeof workspaceRoot === "string" ? workspaceRoot : part.output.cwd;
    if (!part.output.fileChanges) continue;
    // A later check or stop returns the same exit snapshot, even after
    // another operation has edited or removed the file.
    if (terminal && (part.output.status === "running" || part.output.finishedAt === null)) continue;
    const commandId = terminal && typeof part.output.id === "string" ? part.output.id : undefined;
    if (commandId && observedCommands.has(commandId)) continue;
    const parsed = organize ? localChanges.safeParse(part.output.fileChanges)
      : terminalFileChangesSchema.safeParse(part.output.fileChanges);
    if (!parsed.success) { complete = false; continue; }
    if (commandId) observedCommands.add(commandId);
    complete &&= parsed.data.complete;
    for (const change of parsed.data.files) {
      const grantId = "grantId" in change ? change.grantId : sharedGrant;
      const cwd = "cwd" in change ? change.cwd : root;
      if (typeof grantId !== "string" || typeof cwd !== "string") continue;
      const key = workspaceFileKey(cwd, change.path);
      const previous = files.get(key);
      const before = previous ? previous.before : change.before;
      files.delete(key);
      if (!before && !change.after) continue;
      const external = organize || part.type === "tool-editExternalProjectFile" || previous?.external;
      const standalone = organize ? part.output.workspaceId === null || ("workspaceId" in change && change.workspaceId !== null)
        : part.type === "tool-editExternalProjectFile" ? part.output.workspaceId === null : previous?.standalone;
      const observed = terminal || previous?.observed;
      const recoveryWarning = !terminal && (recovery === "record-failed" || recovery === "snapshot-failed" || recovery === "too-large")
        ? recovery : previous?.recoveryWarning;
      files.set(key, { path: change.path, after: change.after, before, kind: !before ? "created" : !change.after ? "deleted" : "modified", grantId, cwd,
        ...(external ? { external: true } : {}), ...(standalone ? { standalone: true } : {}), ...(observed ? { observed: true } : {}), ...(recoveryWarning ? { recoveryWarning } : {}) });
    }
  }
  return { files: [...files.values()].reverse(), complete };
}
