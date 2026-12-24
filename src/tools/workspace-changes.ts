import { projectAccess } from "./file-access";
import { jsonSchema, zodSchema } from "ai";
import { t } from "@/lib/locale";
import { applyBatchEdit, batchEditInput, bindBatchEdit, modelBatchEdit } from "@/lib/project-files/batch-edit";
import { applyOrganize, bindOrganize, modelOrganize, organizeInput } from "@/lib/project-files/organize";
import { projectDiffInput, readProjectDiff } from "@/lib/project-files/project-diff";
import type { ProjectChangeResult } from "@/lib/project-files/changes";
import type { z } from "zod";
import { approvalGate } from "./approval";
import type { ToolDescriptor } from "./types";

export const readProjectDiffTool: ToolDescriptor<z.infer<typeof projectDiffInput>, Awaited<ReturnType<typeof readProjectDiff>>> = {
  id: "readProjectDiff", displayName: t("tools.readProjectDiff.name"), description: t("tools.readProjectDiff.description"),
  access: (_, root) => projectAccess(root, false),
  modelDescription: "Review changes in the current authorized workspace. For workspace scope, see Git's HEAD tree and index versus the working files, with staged, unstaged and untracked entries. Specify a file path to review its diffs. Workspace results include user changes; do not attribute them to RiA. Run scope reports only recorded tool writes in this conversation, defaults to the current run and works without Git. If a later approval started another run, pass the runId from the editProjectFiles or organizeProjectFile result to review those writes. A missing or unchecked result is not evidence of no changes. This tool only reads.",
  modeSupport: ["chat"], surface: { category: "workspace", user: null, template: { follows: "readProjectFile" } },
  inputSchema: projectDiffInput,
  execute: ({ input, chatId, runId, signal, verifyWorkspaceTarget }) => readProjectDiff(input, { chatId, runId, signal, verifyWorkspaceTarget }),
};

export const editProjectFilesTool: ToolDescriptor<z.infer<typeof batchEditInput>, ProjectChangeResult> = {
  id: "editProjectFiles", displayName: t("tools.editProjectFiles.name"), description: t("tools.editProjectFiles.description"),
  access: (input, root) => projectAccess(root, true, input.binding
    ? [...input.changes.map(change => change.path), ...input.binding.files.map(file => file.path)]
    : undefined),
  modelDescription: "Preview and apply one related change across 2 to 8 text files or notebook cells in the current workspace, such as code and its test. Supply the same exact replacements, context patches or format option, read hashes, and directory instructions versions as editProjectFile. All targets are checked before any write. Writes proceed in the given order and are tracked individually. After a conflict, cancel or uncertain item, inspect the results and the current file versions before proposing another edit. Never repeat a written item. The conversation approval rule applies.",
  ...approvalGate("edit"),
  modeSupport: ["chat"], surface: { category: "workspace", user: null, template: { follows: "editProjectFile" } },
  inputSchema: batchEditInput,
  modelInputSchema: jsonSchema(() => zodSchema(modelBatchEdit).jsonSchema, { validate: async raw => {
    const parsed = batchEditInput.safeParse(raw);
    return parsed.success ? { success: true, value: await bindBatchEdit(parsed.data) } : { success: false, error: parsed.error };
  } }),
  execute: ({ input, ...owner }) => applyBatchEdit(input, owner, owner.signal),
};

export const organizeProjectFileTool: ToolDescriptor<z.infer<typeof organizeInput>, ProjectChangeResult> = {
  id: "organizeProjectFile", displayName: t("tools.organizeProjectFile.name"), description: t("tools.organizeProjectFile.description"),
  access: (input, root) => projectAccess(root, true, [input, ...(input.additional ?? [])]
    .flatMap(change => change.destination ? [change.path, change.destination] : [change.path])),
  modelDescription: "Create a directory or copy, rename, move or delete a file in the current workspace. The conversation's terminal approval rule applies. Include up to seven independent operations in additional. Use disjoint paths. Set recursive=true to act on an entire directory tree (up to 48 total entries, depth 8, 32 MiB combined; no links, protected entries or nested AGENTS.md). Undo restores files only, not empty folders or folder attributes. Parents must exist. Destinations must be absent unless the user explicitly requests overwriting an existing regular file with another file; then set overwrite=true on that operation. Rename stays in the same directory. Move verifies the copied file before deleting the original. Use the applicable AGENTS.md versions from a directory listing. After any incomplete outcome check the remaining files before proposing the next action. Do not bypass a refusal with the terminal.",
  modeSupport: ["chat"], surface: { category: "workspace", user: null, template: "selectable" },
  ...approvalGate("command"),
  reviewAction: input => ({ kind: "organize", operation: input.operation, cwd: input.binding?.cwd ?? "",
    path: input.binding?.path ?? input.path, destination: input.binding?.destination ?? input.destination,
    entries: input.binding?.entries?.map(({ operation, path, destination, directory, replaces }) =>
      ({ operation, path, destination, directory, overwrite: !!replaces })) }),
  inputSchema: organizeInput,
  modelInputSchema: jsonSchema(() => zodSchema(modelOrganize).jsonSchema, { validate: async raw => {
    const parsed = organizeInput.safeParse(raw);
    return parsed.success ? { success: true, value: await bindOrganize(parsed.data) } : { success: false, error: parsed.error };
  } }),
  execute: ({ input, ...owner }) => applyOrganize(input, owner, owner.signal),
};
