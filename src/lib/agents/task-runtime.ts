import { delegatedTools, type DelegationRequest, type ParentCapabilities } from "@/lib/agent/delegation";
import { ToolSchedule } from "@/lib/agent/tool-schedule";
import type { ReviewHistory } from "@/lib/approvals/auto-review-schema";
import type { RestartHistory } from "@/lib/chat/restart-evidence";
import type { CompactionAllowance } from "@/lib/chat/compaction-allowance";
import { resolveDelegatedDirectory, verifyDelegatedDirectory } from "@/lib/local-files/delegated-directory";
import { readProjectInstructions } from "@/lib/local-files/project-instructions";
import { conversationWorkspace } from "@/lib/local-files/workspace";
import { t } from "@/lib/locale";
import type { ModelRef } from "@/lib/models/preferences-schema";
import { ApiError } from "@/lib/server/api-error";
import { projectAccess } from "@/tools/file-access";
import { templateAllowsTool } from "@/tools/template-access";
import { db } from "@/db";
import { readAssistantSnapshot } from "@/lib/assistants/schema";
import type { TaskContextInput, TaskContextMode, TaskContextRecord } from "./context-info";

export type TaskRequest = DelegationRequest & TaskContextInput & {
  modelRef: ModelRef; toolIds?: string[]; documentCollections?: string[];
  parentToolCallId: string; userText: readonly string[];
  parentCapabilities?: ParentCapabilities;
  reviewHistory?: ReviewHistory;
  restartHistory?: RestartHistory;
  unattended?: boolean;
  scheduled?: boolean;
  compactionAllowance?: CompactionAllowance;
};

export type TaskLifetime = {
  onContext?: (info: TaskContextRecord) => Promise<void>;
  signal?: AbortSignal; subagentId?: string;
  onStep?: (tool: string) => void;
  onToolCount?: (count: number) => void;
};
export type Delegation = Awaited<ReturnType<typeof prepareDelegation>>;
type ScopeReader = Pick<typeof db, "chat" | "knowledgeDocument">;

/** Bind once per invocation, before looking up history or publishing a running task. */
export async function prepareDelegation(request: DelegationRequest & {
  chatId?: string | null; parentCapabilities?: ParentCapabilities;
  context?: TaskContextMode; documentCollections?: string[]; toolIds?: string[];
}) {
  const { chatId, parentCapabilities: parent, directory, access = "read-only" } = request;
  const allows = delegatedTools(request, parent);
  const selected = await conversationWorkspace(chatId);
  const grantId = selected?.id ?? null;
  const changed = () => new ApiError({ code: "FORBIDDEN", message: t("server.workspace.notCurrent") });
  if (parent && parent.grantId !== grantId) throw changed();
  if (directory !== undefined && access !== "read-only") {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.subagent.directoryReadOnly") });
  }
  if (directory !== undefined && parent && !parent.canReadDirectory) {
    throw new ApiError({ code: "FORBIDDEN", message: t("server.subagent.toolUnavailable") });
  }
  if (directory !== undefined && !selected) throw new ApiError({ code: "FORBIDDEN", message: t("server.workspace.notChosen") });
  if (request.tools?.length && parent && !parent.hasAction(allows)) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.subagent.noMatchingTools") });
  }
  const directoryScope = selected && directory !== undefined ? await resolveDelegatedDirectory(selected, directory) : undefined;
  const workspace = selected && directoryScope
    ? { ...selected, label: directoryScope.relativePath, path: directoryScope.absolutePath } : selected;
  const inherited = request.context === "summary" || request.context === "fork";
  const collections = new Set(request.documentCollections ?? []);
  const documents = new Map<string, string | null>();
  // A tool result already belongs to the child's history. Never let a later
  // read make an older result look current, even within a parallel batch.
  function recordDocument(id: string, hash?: string) {
    const previous = documents.get(id);
    documents.set(id, !hash || (previous !== undefined && previous !== hash) ? null : hash);
  }
  async function eligibleDocuments(ids: string[], client: ScopeReader = db) {
    if (!ids.length) return new Map<string, string>();
    const rows = await client.knowledgeDocument.findMany({ where: { id: { in: ids } }, select: { id: true, contentHash: true, collection: true } });
    return new Map(rows.filter(row => !collections.size || collections.has(row.collection ?? "")).map(row => [row.id, row.contentHash]));
  }
  async function bindDocuments(sources: { documentId: string; contentHash: string }[]) {
    const allowed = await eligibleDocuments([...new Set(sources.map(source => source.documentId))]);
    for (const { documentId, contentHash } of sources) {
      if (allowed.get(documentId) === contentHash) recordDocument(documentId, contentHash);
    }
    // The full history is for revocation checks. A projection may only use
    // versions confirmed by this lookup and consistent with earlier reads.
    for (const [id, hash] of allowed) if (documents.get(id) !== hash) allowed.delete(id);
    return allowed;
  }
  // A later check (including failure delivery) must not revive a delegation
  // that already lost access while one of its tools was running.
  let revoked: ApiError | undefined;
  async function checkPermission(check: () => Promise<unknown>) {
    if (revoked) throw revoked;
    try { await check(); }
    catch (error) {
      if (error instanceof ApiError && (error.code === "FORBIDDEN" || error.code === "CONFLICT")) revoked ??= error;
      throw error;
    }
    // Another tool may have observed revocation while this lookup was pending.
    if (revoked) throw revoked;
  }
  const scope = {
    verifyTarget: directoryScope ? () => checkPermission(() => verifyDelegatedDirectory(directoryScope)) : undefined,
    verifyStoredAccess: (client: ScopeReader) => checkPermission(() => checkStoredAccess(client)),
  };
  async function verifyWorkspace() {
    await scope.verifyTarget?.();
    await scope.verifyStoredAccess(db);
  }
  async function checkStoredAccess(client: ScopeReader) {
    const current = await conversationWorkspace(chatId, client);
    if (current?.id !== selected?.id || current?.path !== selected?.path) throw changed();
    // The live parent can lose authority even when a child starts from a
    // brief or a previous report. Only recheck tools actually delegated.
    if (chatId && (parent || inherited)) {
      const chat = await client.chat.findUnique({ where: { id: chatId }, select: { assistantConfig: true } });
      if (!chat) throw changed();
      const template = readAssistantSnapshot(chat.assistantConfig);
      if (parent && template && (!templateAllowsTool(template.tools, "runSubagent")
        || parent.hasAction(tool => allows(tool) && !templateAllowsTool(template.tools, tool.id)))) throw changed();
      const currentCollections = new Set(template?.collections ?? []);
      if (collections.size !== currentCollections.size || [...collections].some(id => !currentCollections.has(id))) throw changed();
    }
    if (documents.size) {
      // A parallel tool can add a source while this lookup is in flight.
      const ids = [...documents.keys()];
      const visible = await eligibleDocuments(ids, client);
      for (const id of ids) {
        if (!visible.has(id)) throw new ApiError({ code: "FORBIDDEN", message: t("errors.documentIsMissingOrOutsideTheCurrentAssistant") });
        if (visible.get(id) !== documents.get(id)) throw new ApiError({ code: "CONFLICT", message: t("lib.documents.modifiedOrDeleted") });
      }
    }
  }
  async function readInstructions(signal?: AbortSignal) {
    if (!workspace) return null;
    // Join earlier workspace writes only for the instruction read. Never hold
    // a file reservation while waiting for the model or its tool calls.
    const schedule = new ToolSchedule();
    const read = schedule.plan(undefined, projectAccess(workspace.path, false, ["AGENTS.md"]));
    return schedule.run(read, signal, async () => {
      await verifyWorkspace();
      return readProjectInstructions(workspace);
    }, () => true);
  }
  return { access, allows, workspace, directoryScope, scope, verifyWorkspace, readInstructions, bindDocuments, recordDocument };
}
