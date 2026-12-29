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
 * and text reads use paths relative to the workspace, even in a nested cwd.
 * Preserve resolved entry names: a Windows directory may be case-sensitive. */
export function workspaceFileKey(root: string | undefined, path: string) {
  const absolute = root && !/^(?:[a-z]:[\\/]|[\\/])/i.test(path) ? `${root.replace(/[\\/]+$/, "")}/${path}` : path;
  return /^[a-z]:[\\/]/i.test(absolute) ? absolute[0].toUpperCase() + absolute.slice(1).replaceAll("\\", "/") : absolute;
}

const kind = (before: EditedFile["before"], after: EditedFile["after"]) =>
  !before ? "created" : !after ? "deleted" : "modified";

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => value && typeof value === "object" ? value as Fields : {};
type EditStart = { grantId: string; revision: string; startedAt: number };

/** Older exits may omit the launch time. A contradictory interval cannot
 * establish the order of two versions. */
export function terminalSnapshotTime(output: Fields) {
  const end = typeof output.finishedAt === "string" ? Date.parse(output.finishedAt) : NaN;
  if (output.startedAt === undefined) return end;
  return typeof output.startedAt === "string" && Date.parse(output.startedAt) <= end ? end : NaN;
}

/** The server's write binding identifies the authorized workspace even on
 * a resumed turn. Only a completed snapshot strictly before this lower
 * bound can be known to precede the edit. */
export function workspaceEditStart(input: unknown, output: Fields, file: Fields): EditStart | undefined {
  const request = fields(input), binding = fields(request.binding);
  const startedAt = typeof output.startedAt === "string" ? Date.parse(output.startedAt) : NaN;
  if (!Number.isFinite(startedAt)) return;
  if ("workspaceId" in file) {
    const grantId = file.workspaceId, revision = binding.workspaceRevision;
    if (typeof grantId === "string" && grantId === output.workspaceId && grantId === binding.workspaceId &&
      typeof revision === "string") return { grantId, revision, startedAt };
    return;
  }
  const grantId = output.grantId;
  const target = Array.isArray(binding.files) ? fields(binding.files.find(item => fields(item).path === file.path)) : binding;
  if (typeof grantId === "string" && grantId === request.grantId && typeof output.cwd === "string" && output.cwd === target.cwd &&
    (target.grantId === undefined || (target.grantId === grantId && target.path === file.path)) && typeof target.revision === "string") {
    return { grantId, revision: target.revision, startedAt };
  }
}

/** Merge observations from this reply without carrying a second persisted list. */
export function collectEditedFiles(parts: readonly unknown[]): { files: EditedFile[]; complete: boolean } {
  const files = new Map<string, { first: number; last: number; edit?: EditStart; file: EditedFile }>();
  const observedCommands = new Set<string>();
  let complete = true;
  for (const value of parts) {
    if (!value || typeof value !== "object") continue;
    const part = value as { type?: unknown; state?: unknown; input?: unknown; output?: Fields };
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
    const time = terminal ? terminalSnapshotTime(part.output) : NaN;
    const revision = part.output.grantRevision ?? fields(fields(part.input).binding).revision;
    for (const change of parsed.data.files) {
      const grantId = "grantId" in change ? change.grantId : sharedGrant;
      const cwd = "cwd" in change ? change.cwd : root;
      if (typeof grantId !== "string" || typeof cwd !== "string") continue;
      const key = workspaceFileKey(cwd, change.path);
      const entry = files.get(key);
      // Checks can arrive out of order. An earlier exit can supply the
      // original version but must never replace a later write or deletion.
      const earlier = entry?.edit && time < entry.edit.startedAt && entry.edit.grantId === grantId && entry.edit.revision === revision;
      if (entry && (earlier || time < entry.last)) {
        if (time < entry.first) {
          entry.first = time;
          entry.file.before = change.before;
          entry.file.kind = kind(change.before, entry.file.after);
          if (earlier && !Number.isFinite(entry.last)) entry.file.observed = true;
        }
        continue;
      }
      // A create followed by a delete only keeps its ordering information.
      // A new file at the same path has its own recovery and origin flags.
      const previous = entry && (entry.file.before || entry.file.after) ? entry.file : undefined;
      const before = previous ? previous.before : change.before;
      files.delete(key);
      const external = organize || part.type === "tool-editExternalProjectFile" || previous?.external;
      const standalone = organize ? part.output.workspaceId === null || ("workspaceId" in change && change.workspaceId !== null)
        : part.type === "tool-editExternalProjectFile" ? part.output.workspaceId === null : previous?.standalone;
      const observed = terminal || previous?.observed;
      const recoveryWarning = !terminal && (recovery === "record-failed" || recovery === "snapshot-failed" || recovery === "too-large")
        ? recovery : previous?.recoveryWarning;
      const edit = terminal ? undefined : workspaceEditStart(part.input, part.output, change);
      files.set(key, { first: entry?.first ?? edit?.startedAt ?? time, last: Number.isNaN(time) ? entry?.last ?? NaN : time, edit, file: {
        path: change.path, after: change.after, before, kind: kind(before, change.after), grantId, cwd,
        ...(external ? { external: true } : {}), ...(standalone ? { standalone: true } : {}), ...(observed ? { observed: true } : {}), ...(recoveryWarning ? { recoveryWarning } : {}),
      } });
    }
  }
  return { files: [...files.values()].map(entry => entry.file).filter(file => file.before || file.after).reverse(), complete };
}
