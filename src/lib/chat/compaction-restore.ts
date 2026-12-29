import { estimateTextTokens } from "@/lib/models/context-budget";
import { activeSkillPackages } from "@/lib/plugins/store";
import { projectFileModifiedAt, readProjectFile } from "@/lib/project-files/service";
import { isProjectInstructionFile, type ProjectInstructionFile } from "@/lib/local-files/project-instructions";
import type { SummaryState } from "./compaction-state";

/** What is put back after a fold, the way Claude Code bounds its own. */
const MAX_FILES = 5, FILE_TOKENS = 5_000, SKILL_TOKENS = 5_000, SKILLS_TOKENS = 25_000;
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

function namesFile(request: string, file: RestoredFile) {
  const path = file.path.replaceAll("\\", "/").replace(/[.*+?^{}$()|[\]\\]/g, "\\$&");
  return new RegExp("(?:^|[^\\p{L}\\p{N}_./-])(?<!\\b[a-z]:)(?:\\./)*" + path + "(?=$|[^\\p{L}\\p{N}_./-]|\\.(?:\\s|$))", "iu").test(request);
}

/** Most recently modified first, with last use breaking ties. */
async function selectFiles(files: RestoredFile[], signal?: AbortSignal) {
  const dated = await Promise.all(files.map(async (file, order) => {
    const modifiedAt = await projectFileModifiedAt(file, signal).catch(() => null);
    return modifiedAt === null ? null : { file, order, modifiedAt };
  }));
  signal?.throwIfAborted();
  return dated.filter(item => item !== null).sort((a, b) => b.modifiedAt - a.modifiedAt || b.order - a.order).slice(0, MAX_FILES).map(item => item.file);
}

async function fileLines(files: RestoredFile[], room: { tokens: number }, seen: RestoredFile[], options: { signal?: AbortSignal; asOf?: string; projectInstructions?: ProjectInstructionFile }) {
  const { signal, asOf = "as it was when this summary was written", projectInstructions } = options;
  const lines: string[] = [];
  for (const file of files) {
    try {
      const read = await readProjectFile({ grantId: file.grantId, path: file.path, startLine: 1, lineCount: 2000 }, signal);
      if (isProjectInstructionFile(projectInstructions, read)) continue;
      const content = read.lines.map(line => line.text).join("\n");
      const size = estimateTextTokens(content);
      const label = `File ${file.path} ${asOf}:\n`;
      const separator = lines.length ? 2 : 0;
      const required = size + estimateTextTokens(label) + separator;
      if (read.nextLine === null && size <= FILE_TOKENS && required <= room.tokens) {
        room.tokens -= required;
        seen.push({ ...file, hash: read.hash });
        lines.push(label + content);
      } else {
        const reference = `Referenced file: ${file.path} (too large to include; read it again if needed)`;
        const cost = estimateTextTokens(reference) + separator;
        if (cost > room.tokens) continue;
        room.tokens -= cost;
        lines.push(reference);
      }
    } catch (error) {
      signal?.throwIfAborted();
      // Moved, deleted, or the folder's access was withdrawn: nothing to put back.
      void error;
    }
  }
  return lines;
}

/** Recover explicitly referenced evidence when the summary call allowance is exhausted. */
export async function restoreReferencedFiles(params: { files: RestoredFile[]; workspaceId: string; request: string; inputTokens: number; signal?: AbortSignal; projectInstructions?: ProjectInstructionFile }) {
  const request = params.request.replaceAll("\\", "/");
  const files = params.files.filter(file => file.grantId === params.workspaceId && !isProjectInstructionFile(params.projectInstructions, file) && namesFile(request, file)).slice(-MAX_FILES).reverse();
  const lines = await fileLines(files, { tokens: Math.min(1000, Math.floor(params.inputTokens * RESTORED_SHARE)) }, [], {
    signal: params.signal, projectInstructions: params.projectInstructions, asOf: "as read for this request",
  });
  return lines.join("\n\n");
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

/**
 * Files and skills the model was working with before the summary, read once when it is
 * written and sent unchanged after that. A file still in the conversation is not repeated.
 * Also says which files it saw as they are now, which a later change is measured against.
 */
export async function restoredContext(params: { state: SummaryState; inUse: Set<string>; workspaceId: string | null; allowFiles: boolean; allowSkills: boolean; inputTokens: number; signal?: AbortSignal; projectInstructions?: ProjectInstructionFile }) {
  const header = "Files and skills in use before the summary of earlier conversation:\n\n";
  const room = { tokens: Math.floor(params.inputTokens * RESTORED_SHARE) - estimateTextTokens(header) };
  const seen: RestoredFile[] = [];
  const files = params.allowFiles ? params.state.files.filter(file => file.grantId === params.workspaceId && !params.inUse.has(file.path)
    && !isProjectInstructionFile(params.projectInstructions, file)) : [];
  const fileText = files.length ? await fileLines(await selectFiles(files, params.signal), room, seen, params) : [];
  if (fileText.length) room.tokens -= 2;
  const skillText = params.allowSkills && params.state.skills.length ? await skillLines(params.state.skills, room, params.signal) : [];
  const lines = [...fileText, ...skillText];
  return { text: lines.length ? header + lines.join("\n\n") : "", seen };
}

/**
 * Files the model saw that are no longer as it saw them, because something other than
 * its own edit changed them. Checking is a help: a file that cannot be read says nothing.
 */
export async function changedFiles(params: { seen: ReadonlyMap<string, string>; grantId: string; signal?: AbortSignal; projectInstructions?: ProjectInstructionFile }) {
  const checked = [...params.seen].filter(([path]) => !isProjectInstructionFile(params.projectInstructions, { grantId: params.grantId, path })).slice(-MAX_CHECKED_FILES);
  const changes = await Promise.all(checked.map(async ([path, hash]) => {
    try {
      const read = await readProjectFile({ grantId: params.grantId, path, startLine: 1, lineCount: 1 }, params.signal);
      return read.hash === hash ? null : `${path} (changed)`;
    } catch (error) {
      params.signal?.throwIfAborted();
      return (error as { reason?: unknown } | null)?.reason === "not-found" ? `${path} (no longer exists)` : null;
    }
  }));
  params.signal?.throwIfAborted();
  const lines = changes.filter(item => item !== null);
  return lines.length ? `Files that changed since you last saw them in this conversation; read one again before relying on what you saw:\n${lines.join("\n")}` : "";
}
