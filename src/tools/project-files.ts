import { jsonSchema, zodSchema } from "ai";
import { approvalGate } from "./approval";
import {
  applyProjectEdit, bindProjectEdit, editProjectFileFields, editProjectFileInputSchema, readProjectFileForChat, readProjectFileToolInput,
  type EditProjectFileInput, type ProjectEditResult,
} from "@/lib/project-files/service";
import { t } from "@/lib/locale";
import type { z } from "zod";
import type { ToolDescriptor } from "./types";

export const readProjectFileTool: ToolDescriptor<z.infer<typeof readProjectFileToolInput>, Awaited<ReturnType<typeof readProjectFileForChat>>> = {
  id: "readProjectFile",
  displayName: t("ui.tools.projectFileRead.name"),
  description: t("ui.tools.projectFileRead.description"),
  modelDescription: "Read a file in the chosen workspace by path relative to the folder. Use this to inspect a PNG or JPEG as an actual picture, or to extract searchable PDF or DOCX text. For documents, use the returned next range to continue; cite the source path and PDF page where relevant. For images, describe only pixels actually included in the result. Use a vision-capable model for images. UTF-8 text reads return numbered lines, totalLines, nextLine and the hash required by editProjectFile. Search for a symbol first and read the matching lines. Do not infer what is absent from a partial excerpt. This is read-only, including for images and documents. For paths outside the chosen workspace use readExternalProjectFile when offered.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: { follows: "runTerminalCommand" } },
  inputSchema: readProjectFileToolInput,
  execute: ({ input, signal, localFileImages, verifyWorkspaceTarget }) => readProjectFileForChat(input,
    localFileImages, verifyWorkspaceTarget, signal),
};

// The model never supplies a binding; the server computes it from the file.
const modelEditSchema = editProjectFileFields.omit({ binding: true });

export const editProjectFileTool: ToolDescriptor<EditProjectFileInput, ProjectEditResult> = {
  id: "editProjectFile",
  displayName: "编辑项目文件",
  description: "精确修改或新建文件，改动可以先给你过目。",
  modelDescription: "Change a UTF-8 text file in the workspace folder by exact replacement, or create one. Prefer this to PowerShell for editing source code, configuration and documents. First read the file with readProjectFile and pass its hash as expectedHash. Each edit's oldText must match the current file exactly once (copy it with indentation and line breaks, without the line-number prefix); set replaceAll to change every occurrence. All edits are located in the file as read, must not overlap, and are applied together or not at all. Use content instead of edits to create a new file (omit expectedHash) or rewrite a whole file. The file keeps its line endings and BOM. The conversation's approval rule decides whether the user approves the shown diff first: under ask they do; under acceptEdits, auto and full the edit is written directly. For a conflict, re-read the reported path and line ranges before recomputing the edit. A successful result confirms the write; if recovery is present and is not tracked, tell the user the edit was saved and which recovery step failed. Do not repeat a successful write to address a recovery warning. Use runTerminalCommand to run, build or test, and to rename, move or delete files.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: { follows: "runTerminalCommand" } },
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
