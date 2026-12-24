import path from "node:path";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { terminalGrant } from "@/lib/terminal/runtime";
import { resolveProjectDirectory } from "./safe-path";
import type { ConversationWorkspace } from "./workspace";

/** One delegation's read root. The conversation keeps its original grant. */
export type DelegatedDirectory = Readonly<{
  grantId: string;
  grantRevision: string;
  absolutePath: string;
  relativePath: string;
  identity: string;
}>;

const unavailable = () => new ApiError({ code: "FORBIDDEN", message: t("server.terminal.workingDirectoryUnavailable") });

export async function resolveDelegatedDirectory(workspace: ConversationWorkspace, directory: string): Promise<DelegatedDirectory> {
  const relative = directory.trim().replaceAll("\\", "/");
  if (!relative || relative === "." || path.isAbsolute(relative)) throw unavailable();
  const grant = await terminalGrant(workspace.id);
  if (grant.realPath !== workspace.path) throw unavailable();
  const target = await resolveProjectDirectory(grant, relative).catch(() => { throw unavailable(); });
  // A link may lead to a different workspace subtree. Require the parent
  // to delegate that directory by its own name.
  if (target.relativePath === "." || path.relative(path.resolve(grant.realPath, relative), target.absolutePath)) throw unavailable();
  return Object.freeze({ grantId: grant.id, grantRevision: grant.updatedAt.toISOString(),
    absolutePath: target.absolutePath, relativePath: target.relativePath, identity: target.identity });
}

export async function verifyDelegatedDirectory(scope: DelegatedDirectory) {
  const grant = await terminalGrant(scope.grantId);
  if (grant.updatedAt.toISOString() !== scope.grantRevision) throw unavailable();
  const target = await resolveProjectDirectory(grant, scope.relativePath).catch(() => { throw unavailable(); });
  // Ordinary edits change the directory version. Only its identity and
  // location need to stay fixed throughout a delegation.
  if (target.relativePath === "." || target.absolutePath !== scope.absolutePath || target.identity !== scope.identity) throw unavailable();
  return { ...grant, path: target.absolutePath, realPath: target.absolutePath, label: path.basename(target.absolutePath) };
}
