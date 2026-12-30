import { estimateTextTokens } from "@/lib/models/context-budget";
import { activeSkillPackages } from "@/lib/plugins/store";
import { projectFileMetadata } from "@/lib/project-files/service";
import { isProjectInstructionFile, type ProjectInstructionFile } from "@/lib/local-files/project-instructions";
import type { SummaryState } from "./compaction-state";

/** What is put back after a fold, the way Claude Code bounds its own. */
const MAX_FILES = 5, SKILL_TOKENS = 5_000, SKILLS_TOKENS = 25_000;
/** Most of the input budget it may use, so on a small window it leaves room to work in. */
export const RESTORED_SHARE = 0.15;
/** Files checked for changes on each request, the most recently used first. */
const MAX_CHECKED_FILES = 20;

/** The start of the text, cut to fit; a skill's opening instructions matter most. */
function fitted(text: string, tokens: number) {
  const size = estimateTextTokens(text);
  if (size <= tokens) return { text, size };
  const suffix = "\n… [cut to fit]";
  const available = tokens - estimateTextTokens(suffix);
  if (available <= 0) return;
  let low = 0, high = text.length;
  while (low < high) {
    const end = Math.ceil((low + high) / 2);
    if (estimateTextTokens(text.slice(0, end)) <= available) low = end;
    else high = end - 1;
  }
  if (low && /[\uD800-\uDBFF]/.test(text[low - 1])) low--;
  if (!low) return;
  const prefix = text.slice(0, low) + suffix;
  return { text: prefix, size: estimateTextTokens(prefix) };
}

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

async function skillLines(packageIds: string[], room: { tokens: number }, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const active = await activeSkillPackages();
  const lines: string[] = [];
  let total = SKILLS_TOKENS;
  // The most recently used come first, so the oldest are the ones left out.
  for (const packageId of [...packageIds].reverse()) {
    const skill = active.find(item => item.row.packageId === packageId);
    const label = `Skill ${packageId}, used earlier in this conversation:\n`;
    const overhead = estimateTextTokens(label) + (lines.length ? 2 : 0);
    const limit = Math.min(SKILL_TOKENS, total, room.tokens - overhead);
    if (!skill || limit <= 0) continue;
    const body = fitted(skill.manifest.skills.map(item => `${item.name}\n${item.instructions}`).join("\n\n"), limit);
    if (!body) continue;
    total -= body.size;
    room.tokens -= overhead + body.size;
    lines.push(label + body.text);
  }
  return lines;
}

/** Preserve the order of recent modifications without opening any file for its contents. */
export async function restoredContext(params: { state: SummaryState; inUse: Set<string>; workspaceId: string | null; allowFiles: boolean; allowSkills: boolean; inputTokens: number; signal?: AbortSignal; projectInstructions?: ProjectInstructionFile }) {
  const header = "Files and skills in use before the summary of earlier conversation:\n\n";
  const room = { tokens: Math.floor(params.inputTokens * RESTORED_SHARE) - estimateTextTokens(header) };
  const fileText = params.allowFiles && params.workspaceId ? await fileReferences({
    ...params, workspaceId: params.workspaceId, files: params.state.files, tokens: room.tokens,
  }) : "";
  const lines: string[] = [];
  if (fileText) {
    lines.push(fileText);
    room.tokens -= estimateTextTokens(fileText) + 2;
  }
  if (params.allowSkills && params.state.skills.length) lines.push(...await skillLines(params.state.skills, room, params.signal));
  return lines.length ? header + lines.join("\n\n") : "";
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
