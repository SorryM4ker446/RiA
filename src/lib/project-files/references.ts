import { posix } from "node:path";
import { t } from "@/lib/locale";
import { resolveProjectDirectory, resolveProjectFile } from "@/lib/local-files/safe-path";
import { requireConversationWorkspace } from "@/lib/local-files/workspace";
import { terminalGrant } from "@/lib/terminal/runtime";
import { ApiError } from "@/lib/server/api-error";
import { listProjectDirectory, searchProjectFiles } from "./discovery";
import { createLocalFileImages, isLocalImage, localFileContentKind } from "./content";
import { readProjectFileForChat } from "./service";
import type { WorkspaceReference } from "./reference-schema";

const changed = () => new ApiError({ code: "CONFLICT", message: t("server.projectBrowse.referenceChanged") });

export async function bindWorkspaceReference(chatId: string, reference: WorkspaceReference) {
  await requireConversationWorkspace(chatId, reference.grantId);
  const grant = await terminalGrant(reference.grantId);
  if (grant.updatedAt.toISOString() !== reference.revision) throw changed();
  const target = reference.kind === "file" ? await resolveProjectFile(grant, reference.path, "read") : await resolveProjectDirectory(grant, reference.path);
  const version = "version" in target ? target.version : target.expectedIdentity;
  if (!version || (reference.version && version !== reference.version)) throw changed();
  return { ...reference, path: target.relativePath, version };
}

export async function findWorkspaceReferenceEntries(chatId: string, grantId: string, query: string, signal?: AbortSignal) {
  const verifyWorkspace = () => requireConversationWorkspace(chatId, grantId);
  await verifyWorkspace();
  const grant = await terminalGrant(grantId);
  const [prefix, directory] = [posix.basename(query), posix.dirname(query)];
  const endInSlash = query.endsWith("/");
  const folder = endInSlash ? query.replace(/\/+$/, "") || "." : directory;
  const filter = endInSlash ? "" : prefix.toLowerCase();
  const page = await listProjectDirectory({ grantId, directory: folder, limit: 24, offset: 0 }, {
    signal, verifyWorkspace, acceptEntry: (name, kind) => kind !== "link" && name.toLowerCase().includes(filter),
  });
  const entries = page.entries
    .map(entry => ({ path: entry.path, kind: entry.kind === "directory" ? "directory" as const : "file" as const }));
  if (query === "" || query === ".") entries.unshift({ path: ".", kind: "directory" });
  if (folder === "." && filter && !/[*?]/.test(filter) && entries.length < 12) {
    const search = await searchProjectFiles({ grantId, directory: ".", namePattern: `*${prefix}*`, limit: 12 }, { signal, verifyWorkspace, paginate: false });
    for (const match of search.matches) if (!entries.some(entry => entry.path === match.path)) entries.push({ path: match.path, kind: "file" });
  }
  return entries.slice(0, 24).map(entry => ({ ...entry, grantId, revision: grant.updatedAt.toISOString() }));
}

export async function readWorkspaceReference(chatId: string, reference: WorkspaceReference, supportsImages: boolean, signal?: AbortSignal) {
  const bound = await bindWorkspaceReference(chatId, reference);
  const verifyWorkspace = async () => { await bindWorkspaceReference(chatId, bound); };
  if (bound.kind === "directory") {
    const page = await listProjectDirectory({ grantId: bound.grantId, directory: bound.path, limit: 24, offset: 0, expectedVersion: bound.version }, { signal, verifyWorkspace });
    return { data: page };
  }
  const format = localFileContentKind(bound.path);
  if (isLocalImage(format) && !supportsImages) return { data: { path: bound.path, format, imageAttached: false, note: "This model cannot see images." } };
  const images = createLocalFileImages(() => supportsImages);
  const output = await readProjectFileForChat({ grantId: bound.grantId, path: bound.path, startLine: 1, lineCount: 30 }, images, verifyWorkspace, signal);
  if ("kind" in output && output.kind === "local-file-image") {
    const image = images.get(output.imageId);
    return { data: { path: bound.path, format, frame: output.frame, width: output.width, height: output.height, ...(output.instructions ? { instructions: output.instructions } : {}) }, image };
  }
  return { data: output };
}
