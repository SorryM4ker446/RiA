import type { ConversationWorkspace, WorkspaceGrant } from "./api-client";
import type { ChatSummary } from "./page-utils";

/** The first page reports occupancy across the whole history. Local edits can add a chat before the next read. */
export function sidebarWorkspaces(workspaces: ConversationWorkspace[], chats: ChatSummary[]) {
  const live = new Set(chats.filter(chat => !chat.archived).map(chat => chat.workspaceGrantId));
  return workspaces.filter(workspace => workspace.hasActiveConversations || live.has(workspace.id));
}

/** Show the directory only where the display label alone is ambiguous. */
export function workspacePathDetails(workspaces: WorkspaceGrant[]) {
  const groups = new Map<string, WorkspaceGrant[]>();
  const key = (label: string) => label.normalize("NFKC").toLowerCase();
  for (const workspace of workspaces) {
    const label = key(workspace.label);
    const group = groups.get(label);
    if (group) group.push(workspace);
    else groups.set(label, [workspace]);
  }
  const paths = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const captions = group.map(({ label, realPath }) => {
      const split = Math.max(realPath.lastIndexOf("/"), realPath.lastIndexOf("\\"));
      if (split < 0 || key(realPath.slice(split + 1)) !== key(label)) return realPath;
      const parent = realPath.slice(0, split);
      return !parent || parent.endsWith(":") ? realPath.slice(0, split + 1) : parent;
    });
    const uniqueCaptions = new Set(captions).size === captions.length;
    group.forEach(({ id, realPath }, index) => paths.set(id, uniqueCaptions ? captions[index] : realPath));
  }
  return paths;
}
