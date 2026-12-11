import { jsonSchema, zodSchema } from "ai";
import { approvalGate } from "./approval";
import {
  applyProjectEdit, bindProjectEdit, editProjectFileFields, editProjectFileInputSchema, readProjectFileForChat, readProjectFileToolInput,
  type EditProjectFileInput, type ProjectEditResult,
} from "@/lib/project-files/service";
import { t } from "@/lib/locale";
import { listProjectDirectory, listProjectDirectoryInput, searchProjectFiles, searchProjectFilesInput } from "@/lib/project-files/discovery";
import type { z } from "zod";
import type { ToolDescriptor } from "./types";

export const listProjectDirectoryTool: ToolDescriptor<z.infer<typeof listProjectDirectoryInput>, Awaited<ReturnType<typeof listProjectDirectory>>> = {
  id: "listProjectDirectory",
  displayName: t("tools.listProjectDirectory.name"),
  description: t("tools.listProjectDirectory.description"),
  modelDescription: "List one level of the conversation workspace, from its root or a specified subdirectory. Paths are workspace-relative or absolute inside it. Returns relative paths and file, directory, or link types. Continue with nextOffset and expectedVersion from the page. Treat a truncated page as incomplete. Follow returned AGENTS.md for that directory only, with closer files taking precedence. Use searchProjectFiles to find names or text across directories.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: { follows: "readProjectFile" } },
  inputSchema: listProjectDirectoryInput,
  execute: ({ input, signal, verifyWorkspaceTarget }) => listProjectDirectory(input, { signal, verifyWorkspace: verifyWorkspaceTarget }),
};

export const searchProjectFilesTool: ToolDescriptor<z.infer<typeof searchProjectFilesInput>, Awaited<ReturnType<typeof searchProjectFiles>>> = {
  id: "searchProjectFiles",
  displayName: t("tools.searchProjectFiles.name"),
  description: t("tools.searchProjectFiles.description"),
  modelDescription: "Find files by basename pattern or extension, or search for literal single-line UTF-8 text in the conversation workspace. Narrow by directory, file name or extension. Paths are workspace-relative or absolute inside it. Content matches include a relative path, 1-based line and UTF-16 column, a bounded snippet and hash. If identically named files could be different targets, use the user's specified directory or ask which applies before editing. A truncated or incomplete search cannot rule out other matches. Read the target and copy exact text with readProjectFile before editing.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: { follows: "readProjectFile" } },
  inputSchema: searchProjectFilesInput,
  execute: ({ input, signal, verifyWorkspaceTarget }) => searchProjectFiles(input, { signal, verifyWorkspace: verifyWorkspaceTarget }),
};

export const readProjectFileTool: ToolDescriptor<z.infer<typeof readProjectFileToolInput>, Awaited<ReturnType<typeof readProjectFileForChat>>> = {
  id: "readProjectFile",
  displayName: t("ui.tools.projectFileRead.name"),
  description: t("ui.tools.projectFileRead.description"),
  modelDescription: "Read a file in the chosen workspace using a relative path or an absolute path inside it. Use this to inspect a PNG, JPEG, WebP or GIF as an actual picture (first frame for animation), or to extract searchable PDF or DOCX text. For documents, use the returned next range to continue; cite the source path and PDF page where relevant. For images, describe only pixels actually included in the result. Use a vision-capable model for images. For UTF-8 text, searchProjectFiles can locate a symbol first. Read matching lines, and for a long line pass startLine, startColumn and expectedHash from the match or the previous slice. With startColumn, read one line and follow nextColumn for more of it. The returned hash is required by editProjectFile. Do not infer what is absent from a partial excerpt. For paths outside the workspace use readExternalProjectFile when offered.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: "selectable" },
  inputSchema: readProjectFileToolInput,
  execute: ({ input, signal, localFileImages, localImageId, verifyWorkspaceTarget }) => readProjectFileForChat(input,
    localFileImages, verifyWorkspaceTarget, signal, localImageId),
};

// The model never supplies a binding; the server computes it from the file.
const modelEditSchema = editProjectFileFields.omit({ binding: true });

export const editProjectFileTool: ToolDescriptor<EditProjectFileInput, ProjectEditResult> = {
  id: "editProjectFile",
  displayName: "编辑项目文件",
  description: "精确修改或新建文件，改动可以先给你过目。",
  modelDescription: "Change a UTF-8 text file in the workspace folder by exact replacement, or create one. Prefer this to PowerShell for editing source code, configuration and documents. First read the file with readProjectFile and pass its hash as expectedHash. If the target directory has scoped AGENTS.md, read its instructions and pass the returned instructionsVersion. Each edit's oldText must match the current file exactly once (copy it with indentation and line breaks, without the line-number prefix); set replaceAll to change every occurrence. All edits are located in the file as read, must not overlap, and are applied together or not at all. Use content instead of edits to create a new file (omit expectedHash) or rewrite a whole file. The file keeps its line endings and BOM. The conversation's approval rule decides whether the user approves the shown diff first: under ask they do; under acceptEdits, auto and full the edit is written directly. For a conflict, re-read the reported path and line ranges before recomputing the edit. A successful result confirms the write; if recovery is present and is not tracked, tell the user the edit was saved and which recovery step failed. Do not repeat a successful write to address a recovery warning. Use editProjectFiles for related changes in several files and organizeProjectFile for supported file operations, when available. Use runTerminalCommand to run, build or test.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: "selectable" },
  ...approvalGate("edit"),
  inputSchema: editProjectFileInputSchema,
  modelInputSchema: jsonSchema<EditProjectFileInput>(() => zodSchema(modelEditSchema).jsonSchema, { validate: async value => {
    const parsed = editProjectFileInputSchema.safeParse(value);
    // Binding here means an edit that cannot apply is reported to the model
    // immediately, and the approval shows the diff that will be written.
    return parsed.success ? { success: true, value: await bindProjectEdit(parsed.data, { preserveStale: true }) } : { success: false, error: parsed.error };
  } }),
  bindForApproval: async input => { await bindProjectEdit(input, { preserveStale: true }); },
  execute: async ({ input, signal, chatId, runId, verifyWorkspaceTarget }) => applyProjectEdit(input, signal, { chatId, runId, verifyWorkspaceTarget }),
};
