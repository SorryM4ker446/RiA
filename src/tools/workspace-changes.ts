import { projectAccess } from "./file-access";
import { jsonSchema, zodSchema } from "ai";
import { applyBatchEdit, bindBatchEdit, verifyBatchEdit } from "@/lib/project-files/batch-edit";
import { applyOrganize, bindOrganize, verifyOrganize } from "@/lib/project-files/organize";
import { batchEditInput, modelBatchEdit, modelOrganize, organizeInput } from "@/lib/project-files/inputs";
import { readProjectDiff } from "@/lib/project-files/project-diff";
import { implementBuiltin } from "./implement";

export const readProjectDiffTool = implementBuiltin("readProjectDiff", {
  access: (_, root) => projectAccess(root, false),
  execute: ({ input, chatId, runId, signal, verifyWorkspaceTarget }) => readProjectDiff(input, { chatId, runId, signal, verifyWorkspaceTarget }),
});

export const editProjectFilesTool = implementBuiltin("editProjectFiles", {
  access: (input, root) => projectAccess(root, true, input.binding
    ? [...input.changes.map(change => change.path), ...input.binding.files.map(file => file.path)]
    : undefined),
  modelInputSchema: jsonSchema(() => zodSchema(modelBatchEdit).jsonSchema, { validate: async raw => {
    const parsed = batchEditInput.safeParse(raw);
    return parsed.success ? { success: true, value: await bindBatchEdit(parsed.data) } : { success: false, error: parsed.error };
  } }),
  verifyApproval: (input, { authorizeFolder, signal }) => verifyBatchEdit(batchEditInput.parse(input), authorizeFolder, signal),
  execute: ({ input, ...owner }) => applyBatchEdit(input, owner, owner.signal),
});

export const organizeProjectFileTool = implementBuiltin("organizeProjectFile", {
  access: (input, root) => projectAccess(root, true, [input, ...(input.additional ?? [])]
    .flatMap(change => change.destination ? [change.path, change.destination] : [change.path])),
  reviewAction: input => ({ kind: "organize", operation: input.operation, cwd: input.binding?.cwd ?? "",
    path: input.binding?.path ?? input.path, destination: input.binding?.destination ?? input.destination,
    entries: input.binding?.entries?.map(({ operation, path, destination, directory, replaces }) =>
      ({ operation, path, destination, directory, overwrite: !!replaces })) }),
  modelInputSchema: jsonSchema(() => zodSchema(modelOrganize).jsonSchema, { validate: async raw => {
    const parsed = organizeInput.safeParse(raw);
    return parsed.success ? { success: true, value: await bindOrganize(parsed.data) } : { success: false, error: parsed.error };
  } }),
  verifyApproval: (input, { authorizeFolder, signal }) => verifyOrganize(organizeInput.parse(input), authorizeFolder, signal),
  execute: ({ input, ...owner }) => applyOrganize(input, owner, owner.signal),
});
