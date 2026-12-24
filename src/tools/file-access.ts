import path from "node:path";
import type { ToolAccess } from "@/lib/agent/tool-schedule";
import { filePathKey } from "@/lib/project-files/external-target";
import { projectRelativeName, resolveProjectFile } from "@/lib/local-files/safe-path";
import { requireConversationWorkspace } from "@/lib/local-files/workspace";
import type { DelegatedDirectory } from "@/lib/local-files/delegated-directory";
import { projectGrant } from "@/lib/project-files/service";

function fileAccess(write: boolean, files: string[]): ToolAccess {
  // A directory instruction change affects operations on its descendants.
  const paths = files.map(filePathKey).map(file =>
    write && path.basename(file).toLowerCase() === "agents.md" ? path.dirname(file) : file);
  return { write, paths: paths.length > 1 ? [...new Set(paths)] : paths };
}

/** File operations may use relative or absolute spelling, or a different
 * grant for the same folder. Resolve names against the selected workspace,
 * never the process cwd. The actual tools revalidate targets and versions. */
export function projectAccess(root: string | undefined, write: boolean, names: string[] = []): ToolAccess {
  if (!root) return write ? "exclusive" : { resource: "unbound-file", write };
  const workspace = { write, paths: [filePathKey(root)], scopeOnly: true };
  if (!names.length) return workspace;
  try {
    return fileAccess(write, names.map(name => path.resolve(root, projectRelativeName(root, name))));
  } catch {
    // Let normal validation report a missing or invalid path.
    return workspace;
  }
}

export function projectReadAccess(input: { grantId: string; path: string }, root?: string, chatId?: string | null, directoryScope?: DelegatedDirectory): ToolAccess {
  if (!root || !input.grantId) return projectAccess(root, false);
  const paths = [filePathKey(root)];
  return { write: false, paths, async resolvePaths() {
    await requireConversationWorkspace(chatId, input.grantId);
    const grant = await projectGrant(input.grantId, directoryScope);
    if (grant.realPath !== root) return paths;
    // Resolve metadata only. A preceding call may still be creating the
    // leaf. Unresolved targets keep the directory scope until execution.
    const target = await resolveProjectFile(grant, input.path, "write").catch(() => null);
    if (!target) return paths;
    const name = filePathKey(path.resolve(root, projectRelativeName(root, input.path)));
    const physical = filePathKey(target.absolutePath);
    return name === physical ? [name] : [name, physical];
  } };
}

export function externalAccess(write: boolean, binding?: { absolutePath: string; destination?: string }): ToolAccess {
  if (!binding?.absolutePath) return write ? "exclusive" : { resource: "unbound-file", write };
  const paths = [binding.absolutePath];
  if (binding.destination) paths.push(binding.destination);
  return fileAccess(write, paths);
}
