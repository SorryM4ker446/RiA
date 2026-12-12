import { terminalFileChangesSchema, type TerminalFileChange } from "./schema";
import { isTerminalOutputTool } from "./model-output";
import type { EditRecovery } from "@/lib/checkpoints/record";

type EditRecoveryWarning = Exclude<EditRecovery, "tracked">;
export type EditedFile = TerminalFileChange & { grantId: string; cwd: string; external?: true; standalone?: true; observed?: true; recoveryWarning?: EditRecoveryWarning };

/** Merge observations from this reply without carrying a second persisted list. */
export function collectEditedFiles(parts: readonly unknown[]): { files: EditedFile[]; complete: boolean } {
  const files = new Map<string, EditedFile>();
  let complete = true;
  for (const value of parts) {
    if (!value || typeof value !== "object") continue;
    const part = value as { type?: unknown; state?: unknown; output?: { workspaceId?: unknown; grantId?: unknown; cwd?: unknown; workspaceRoot?: unknown; fileChanges?: unknown; recovery?: unknown } };
    // Exact edits report their changes in the same shape as terminal commands.
    if (typeof part.type !== "string" || part.state !== "output-available" || !part.output) continue;
    const terminal = part.type.startsWith("tool-") && isTerminalOutputTool(part.type.slice(5));
    if (!terminal && !["tool-editProjectFile", "tool-editExternalProjectFile", "tool-editProjectFiles", "tool-organizeProjectFile"].includes(part.type)) continue;
    const { grantId, workspaceRoot, recovery } = part.output;
    const cwd = terminal && typeof workspaceRoot === "string" ? workspaceRoot : part.output.cwd;
    if (typeof grantId !== "string" || typeof cwd !== "string" || !part.output.fileChanges) continue;
    const parsed = terminalFileChangesSchema.safeParse(part.output.fileChanges);
    if (!parsed.success) { complete = false; continue; }
    complete &&= parsed.data.complete;
    for (const change of parsed.data.files) {
      const absolute = `${cwd.replace(/[\\/]+$/, "")}/${change.path}`;
      const key = /^[a-z]:[\\/]/i.test(absolute) ? absolute.replaceAll("\\", "/").toLowerCase() : absolute;
      const previous = files.get(key);
      const before = previous ? previous.before : change.before;
      files.delete(key);
      if (!before && !change.after) continue;
      const external = part.type === "tool-editExternalProjectFile" || previous?.external;
      const standalone = part.type === "tool-editExternalProjectFile" ? part.output.workspaceId === null : previous?.standalone;
      const observed = terminal || previous?.observed;
      const recoveryWarning = !terminal && (recovery === "record-failed" || recovery === "snapshot-failed" || recovery === "too-large")
        ? recovery : previous?.recoveryWarning;
      files.set(key, { ...change, before, kind: !before ? "created" : !change.after ? "deleted" : "modified", grantId, cwd,
        ...(external ? { external: true } : {}), ...(standalone ? { standalone: true } : {}), ...(observed ? { observed: true } : {}), ...(recoveryWarning ? { recoveryWarning } : {}) });
    }
  }
  return { files: [...files.values()].reverse(), complete };
}
