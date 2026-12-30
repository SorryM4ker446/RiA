import { projectAccess, projectReadAccess } from "./file-access";
import { jsonSchema, zodSchema } from "ai";
import { applyProjectEdit, bindProjectEdit, readProjectFileForChat, verifyProjectEditApproval } from "@/lib/project-files/service";
import { singleEditFields, editProjectFileInputSchema, type EditProjectFileInput } from "@/lib/project-files/inputs/file";
import { listProjectDirectory, searchProjectFiles } from "@/lib/project-files/discovery";
import { sourceName, navigateProjectCode } from "@/lib/project-files/navigation";
import { implementBuiltin } from "./implement";

export const listProjectDirectoryTool = implementBuiltin("listProjectDirectory", {
  access: (_, root) => projectAccess(root, false),
  execute: ({ input, signal, verifyWorkspaceTarget, directoryScope }) =>
    listProjectDirectory(input, { signal, verifyWorkspace: verifyWorkspaceTarget, directoryScope }),
});

export const searchProjectFilesTool = implementBuiltin("searchProjectFiles", {
  access: (_, root) => projectAccess(root, false),
  execute: ({ input, chatId, signal, verifyWorkspaceTarget, directoryScope }) =>
    searchProjectFiles(input, { chatId, signal, verifyWorkspace: verifyWorkspaceTarget, directoryScope }),
});

export const navigateProjectCodeTool = implementBuiltin("navigateProjectCode", {
  access: (_, root) => projectAccess(root, false),
  execute: ({ input, signal, verifyWorkspaceTarget }) => navigateProjectCode(input, signal, verifyWorkspaceTarget),
});

export const readProjectFileTool = implementBuiltin("readProjectFile", {
  access: projectReadAccess,
  execute: ({ input, signal, localFileImages, localImageId, verifyWorkspaceTarget, directoryScope }) => readProjectFileForChat(input,
    localFileImages, verifyWorkspaceTarget, signal, localImageId, directoryScope),
});

// The model never supplies a binding; the server computes it from the file.
const modelEditSchema = singleEditFields.omit({ binding: true });

export const editProjectFileTool = implementBuiltin("editProjectFile", {
  // An invalid edit has no trusted physical target. Its lexical name alone
  // cannot rule out a later read of the same file through a directory link.
  access: (input, root) => projectAccess(root, true, input.binding ? [input.path, input.binding.path] : undefined),
  modelInputSchema: jsonSchema<EditProjectFileInput>(() => zodSchema(modelEditSchema).jsonSchema, { validate: async value => {
    const parsed = editProjectFileInputSchema.safeParse(value);
    // Binding here means an edit that cannot apply is reported to the model
    // immediately, and the approval shows the diff that will be written.
    return parsed.success ? { success: true, value: await bindProjectEdit(parsed.data, { preserveStale: true }) } : { success: false, error: parsed.error };
  } }),
  verifyApproval: (input, { authorizeFolder }) => verifyProjectEditApproval(input, authorizeFolder),
  bindForApproval: async input => { await bindProjectEdit(input, { preserveStale: true }); },
  execute: async ({ input, signal, chatId, runId, verifyWorkspaceTarget }) => {
    const result = await applyProjectEdit(input, signal, { chatId, runId, verifyWorkspaceTarget });
    if (!sourceName.test(result.path)) return result;
    if (input.deferDiagnostics) return { ...result, diagnostics: { deferred: true } };
    // Diagnostics must never turn a committed write into a retryable failure.
    try {
      const report = await navigateProjectCode({ grantId: input.grantId, path: result.path, expectedHash: result.hash,
        operation: "diagnostics" }, signal, verifyWorkspaceTarget);
      return { ...result, diagnostics: { items: report.items.slice(0, 10), partial: report.partial || report.truncated || report.items.length > 10, version: report.version } };
    } catch {
      return { ...result, diagnostics: { unavailable: true } };
    }
  },
});
