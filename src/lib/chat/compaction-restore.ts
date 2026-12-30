import { estimateTextTokens } from "@/lib/models/context-budget";
import { projectFileMetadata } from "@/lib/project-files/service";
import { isProjectInstructionFile, type ProjectInstructionFile } from "@/lib/local-files/project-instructions";
import type { SummaryState } from "./compaction-state";

/** What is put back after a fold, the way Claude Code bounds its own. */
const MAX_FILES = 5;
/** Most of the input budget it may use, so on a small window it leaves room to work in. */
export const RESTORED_SHARE = 0.15;
/** Files checked for changes on each request, the most recently used first. */
const MAX_CHECKED_FILES = 20;

type RestoredFile = SummaryState["files"][number];

/** A mention in ordinary prose is not a request to open a file. Only describe
 * existing evidence here, including when a summary stopped partway through. */
export async function fileReferences(params: { files: RestoredFile[]; workspaceId: string; tokens: number; signal?: AbortSignal; projectInstructions?: ProjectInstructionFile; inUse?: Set<string> }) {
  const files = params.files.filter(file => file.grantId === params.workspaceId && !params.inUse?.has(file.path)
    && !isProjectInstructionFile(params.projectInstructions, file)).slice(-MAX_CHECKED_FILES);
  const metadata = await projectFileMetadata(params.workspaceId, files.map(file => file.path), params.signal);
  const newest = files.flatMap((file, order) => {
    const current = metadata.get(file.path);
    return current ? [{ file, order, modifiedAt: current.modifiedAt }] : [];
  }).sort((a, b) => b.modifiedAt - a.modifiedAt || b.order - a.order);
  const header = "Historical workspace references only. The files may have changed. Use readProjectFile for current contents only if needed for the user's request.";
  let text = "";
  for (const { file: { path, hash } } of newest.slice(0, MAX_FILES)) {
    const next = (text || header) + "\n" + JSON.stringify({ path, previousHash: hash });
    if (estimateTextTokens(next) <= params.tokens) text = next;
  }
  return text;
}

/** Preserve the order of recent modifications without opening any file for its contents. */
export async function restoredContext(params: { state: SummaryState; inUse: Set<string>; workspaceId: string | null; allowFiles: boolean; inputTokens: number; signal?: AbortSignal; projectInstructions?: ProjectInstructionFile }) {
  if (!params.allowFiles || !params.workspaceId) return "";
  return fileReferences({
    ...params, workspaceId: params.workspaceId, files: params.state.files, tokens: Math.floor(params.inputTokens * RESTORED_SHARE),
  });
}

/** Check metadata only. Older observations have a content hash but no comparable metadata. */
export async function changedFiles(params: { seen: ReadonlyMap<string, { hash: string; version?: string }>; grantId: string; signal?: AbortSignal; projectInstructions?: ProjectInstructionFile }) {
  const checked = [...params.seen].filter(([path]) => !isProjectInstructionFile(params.projectInstructions, { grantId: params.grantId, path })).slice(-MAX_CHECKED_FILES);
  const metadata = await projectFileMetadata(params.grantId, checked.map(([path]) => path), params.signal);
  const lines: string[] = [];
  for (const [path, { version }] of checked) {
    const current = metadata.get(path);
    if (current === undefined) continue;
    if (!current) lines.push(path + " (no longer exists)");
    else if (!version || !current.version) lines.push(path + " (version unverified)");
    else if (current.version !== version) lines.push(path + " (changed)");
  }
  return lines.length ? `File metadata has changed or could not be verified. Read a file again only if the current request needs its contents.\n${lines.join("\n")}` : "";
}
