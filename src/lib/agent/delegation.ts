import { EXTERNAL_FILE_DISCOVERY, EXTERNAL_FILE_TOOLS } from "@/tools/terminal-companions";

/** The caller may request less than the parent can do. Only the runtime supplies the parent. */
export type DelegationRequest = {
  access?: "read-only" | "inherit";
  tools?: readonly string[];
  directory?: string;
};

type ToolIdentity = { id: string; extensionId?: string; extensionRevision?: number };
export type ParentCapabilities = {
  readonly grantId: string | null;
  readonly canReadDirectory: boolean;
  includes(tool: ToolIdentity): boolean;
  hasAction(allows: (tool: ToolIdentity) => boolean): boolean;
};

/** Capture the eligible catalog before the harness chooses what fits this step. */
export function parentCapabilities(grantId: string | null, tools: readonly ToolIdentity[]): ParentCapabilities {
  const snapshot = new Map(tools.map(({ id, extensionId, extensionRevision }) => [id, { extensionId, extensionRevision }]));
  const canReadDirectory = tools.some(tool => !tool.extensionId && directoryReads.has(tool.id));
  return {
    grantId, canReadDirectory,
    includes({ id, extensionId, extensionRevision }) {
      const entry = snapshot.get(id);
      return !!entry && entry.extensionId === extensionId && entry.extensionRevision === extensionRevision;
    },
    hasAction(allows) {
      // Discovery alone has no catalog and is removed when building the child's tools.
      for (const [id, identity] of snapshot) {
        if (id !== "findExtensionTools" && allows({ id, ...identity })) return true;
      }
      return false;
    },
  };
}

const mainOnly = new Set([
  EXTERNAL_FILE_DISCOVERY, ...EXTERNAL_FILE_TOOLS,
  "askUser", "createTask", "readWorkspaceActivity", "updatePlan", "runSubagent", "checkSubagents", "analyzeReport",
  "extractMemory", "readConversationHistory", "generateImage",
]);

// Scheduling reads can still control a terminal or invoke arbitrary code. Admit
// audited operations explicitly. Directory views support only root-aware reads.
const directoryReads = new Set(["listProjectDirectory", "searchProjectFiles", "readProjectFile"]);
const readOnly = new Set([
  ...directoryReads, "navigateProjectCode", "readProjectDiff", "readDocument", "searchKnowledge",
  "webSearch", "readWebPage", "readPluginSkill", "findExtensionTools",
]);

export function delegatedTools(request: DelegationRequest, parent?: ParentCapabilities) {
  const exact = request.tools && new Set(request.tools);
  const allowed = request.directory !== undefined ? directoryReads : request.access === "inherit" ? null : readOnly;
  return (tool: ToolIdentity) => !mainOnly.has(tool.id)
    && (!parent || parent.includes(tool))
    && (!exact || exact.has(tool.id))
    && (!allowed || (!tool.extensionId && allowed.has(tool.id)));
}
