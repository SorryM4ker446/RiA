import { projectAccess, projectReadAccess } from "./file-access";
import { jsonSchema, zodSchema } from "ai";
import { approvalGate } from "./approval";
import {
  applyProjectEdit, bindProjectEdit, editProjectFileFields, editProjectFileInputSchema, readProjectFileForChat, readProjectFileToolInput,
  type EditProjectFileInput, type ProjectEditResult,
} from "@/lib/project-files/service";
import { t } from "@/lib/locale";
import { listProjectDirectory, listProjectDirectoryInput, searchProjectFiles, searchProjectFilesInput } from "@/lib/project-files/discovery";
import { sourceName, navigateProjectCode, navigateProjectCodeInput } from "@/lib/project-files/navigation";
import type { z } from "zod";
import type { ToolDescriptor } from "./types";

export const listProjectDirectoryTool: ToolDescriptor<z.infer<typeof listProjectDirectoryInput>, Awaited<ReturnType<typeof listProjectDirectory>>> = {
  id: "listProjectDirectory",
  access: (_, root) => projectAccess(root, false),
  displayName: t("tools.listProjectDirectory.name"),
  description: t("tools.listProjectDirectory.description"),
  modelDescription: "List one level of the conversation workspace, from its root or a specified subdirectory. Paths are workspace-relative or absolute inside it. Returns relative paths and file, directory, or link types. Continue with nextOffset and expectedVersion from the page. Treat a truncated page as incomplete. Follow returned AGENTS.md for that directory only, with closer files taking precedence. Use searchProjectFiles to find names or text across directories.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: { follows: "readProjectFile" } },
  inputSchema: listProjectDirectoryInput,
  execute: ({ input, signal, verifyWorkspaceTarget, directoryScope }) =>
    listProjectDirectory(input, { signal, verifyWorkspace: verifyWorkspaceTarget, directoryScope }),
};

export const searchProjectFilesTool: ToolDescriptor<z.infer<typeof searchProjectFilesInput>, Awaited<ReturnType<typeof searchProjectFiles>>> = {
  id: "searchProjectFiles",
  access: (_, root) => projectAccess(root, false),
  displayName: t("tools.searchProjectFiles.name"),
  description: t("tools.searchProjectFiles.description"),
  modelDescription: "Find workspace files by name, extension or path, or search UTF-8 and BOM-marked UTF-16 text. Use literal for exact text by default. Set regex to true to interpret literal as a single-line ripgrep pattern. Narrow the search before reading with includeGlob and excludeGlob relative to directory (e.g. src/**/*.ts excluding **/*.test.ts). All filters apply together. The directory can be workspace-relative or absolute inside the workspace. Content matches include a relative path, 1-based line and UTF-16 column, a bounded snippet and hash. To cover the whole search, follow nextCursor with only the cursor and the same grantId (optionally limit), even when a page has no matches. A final incomplete result means some entries could not be searched. If identically named files could be different targets, use the user's specified directory or ask which applies before editing. Read the target and copy exact text with readProjectFile before editing.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: { follows: "readProjectFile" } },
  inputSchema: searchProjectFilesInput,
  execute: ({ input, chatId, signal, verifyWorkspaceTarget, directoryScope }) =>
    searchProjectFiles(input, { chatId, signal, verifyWorkspace: verifyWorkspaceTarget, directoryScope }),
};

export const navigateProjectCodeTool: ToolDescriptor<z.infer<typeof navigateProjectCodeInput>, Awaited<ReturnType<typeof navigateProjectCode>>> = {
  id: "navigateProjectCode",
  access: (_, root) => projectAccess(root, false),
  displayName: t("tools.navigateProjectCode.name"),
  description: t("tools.navigateProjectCode.description"),
  modelDescription: "Resolve a TypeScript or JavaScript symbol (including JSX, TSX, CJS, MJS, CTS, MTS) in the current workspace. Imported package declarations are indexed within limits. For definition or references, pass the path and a position on the identifier using 1-based line and UTF-16 column. Use searchProjectFiles to locate a symbol by text, then pass the match's hash as expectedHash. For diagnostics, pass the target file without a position. Request fresh diagnostics after relevant changes. Results cover a bounded workspace snapshot with imported root node_modules declarations only. Missing dependencies can affect diagnostics. Treat partial or truncated results as incomplete. If analysis is unavailable, use searchProjectFiles and readProjectFile to inspect source. Read a file before editing it.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: { follows: "readProjectFile" } },
  inputSchema: navigateProjectCodeInput,
  execute: ({ input, signal, verifyWorkspaceTarget }) => navigateProjectCode(input, signal, verifyWorkspaceTarget),
};

export const readProjectFileTool: ToolDescriptor<z.infer<typeof readProjectFileToolInput>, Awaited<ReturnType<typeof readProjectFileForChat>>> = {
  id: "readProjectFile",
  access: projectReadAccess,
  displayName: t("ui.tools.projectFileRead.name"),
  description: t("ui.tools.projectFileRead.description"),
  modelDescription: "Read a file in the chosen workspace by relative or absolute path. For Jupyter .ipynb, request notebook with startCell and count. For ambiguous text use encoding and repeat it on edit. PNG, JPEG, WebP and GIF return pictures (first frame for animation). Pass svgView: image to render a static SVG with simple embedded styles. Omit it to inspect source if rendering is unsupported. Distinguish source text from visible content. PDFs default to embedded text. Set pdfView to image for a chart or layout, or ocr for recognized text on a scan, and choose one page with startPage. OCR results may have errors; cite the path and page and distinguish OCR from embedded text. Use returned next ranges to continue document text. Describe only pixels included in the result. Use table for XLSX worksheet ranges or structured CSV, at most 40 rows and 20 columns per call. CSV rows are records: a quoted field can span several physical lines. Cite returned cell addresses for tables. Omit table for raw CSV text. For XLSX, value is stored data. Use display for formatted dates, amounts or percentages. A null display means unsupported formatting. Formula caches can be missing or stale. Use table.recalculate for internal numeric formulas and cite calculation separately from value and display. Text supports UTF-8, UTF-16 and explicit legacy encodings. Use searchProjectFiles for exact source locations. For a long text line pass startLine, startColumn and expectedHash, and follow nextColumn for more. Pass the returned hash to editProjectFile. Respect partial output and use readExternalProjectFile for files outside the workspace when offered.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: "selectable" },
  inputSchema: readProjectFileToolInput,
  execute: ({ input, signal, localFileImages, localImageId, verifyWorkspaceTarget, directoryScope }) => readProjectFileForChat(input,
    localFileImages, verifyWorkspaceTarget, signal, localImageId, directoryScope),
};

// The model never supplies a binding; the server computes it from the file.
const modelEditSchema = editProjectFileFields.omit({ binding: true });

export const editProjectFileTool: ToolDescriptor<EditProjectFileInput, ProjectEditResult> = {
  id: "editProjectFile",
  // An invalid edit has no trusted physical target. Its lexical name alone
  // cannot rule out a later read of the same file through a directory link.
  access: (input, root) => projectAccess(root, true, input.binding ? [input.path, input.binding.path] : undefined),
  displayName: "编辑项目文件",
  description: "精确修改或新建文件，改动可以先给你过目。",
  modelDescription: "Change a text file (UTF-8, UTF-16 or explicit legacy encoding; use cells for Notebook source changes) in the workspace by exact replacement, or create a UTF-8 file. Prefer this to PowerShell for editing source code, configuration and documents. First read the file with readProjectFile and pass its hash as expectedHash. If the target directory has scoped AGENTS.md, read its instructions and pass the returned instructionsVersion. Without context, each edit's oldText must match the current file exactly once (copy it with indentation and line breaks, without the line-number prefix); set replaceAll to change every occurrence. For context patches, each edit can specify exact adjacent contextBefore and/or contextAfter that stays unchanged. Use empty oldText to insert at a unique anchor. Match all edits against the same original and do not combine context with replaceAll. To format an existing JS/TS file, pass format: typescript with expectedHash instead of edits or content. Re-read after changes. All edits are located in the file as read, must not overlap, and are applied together or not at all. Use content instead of edits to create a new file (omit expectedHash) or rewrite a whole file. Existing files keep their encoding, line endings and BOM. The conversation's approval rule decides whether the user approves the shown diff first: under ask they do; under acceptEdits, auto and full the edit is written directly. For a conflict, re-read the reported path and line ranges before recomputing the edit. A successful result confirms the write; if recovery is present and is not tracked, tell the user the edit was saved and which recovery step failed. Do not repeat a successful write to address a recovery warning. Use editProjectFiles for related changes in several files and organizeProjectFile for supported file operations, when available. Use runTerminalCommand to run, build or test.",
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
  execute: async ({ input, signal, chatId, runId, verifyWorkspaceTarget }) => {
    const result = await applyProjectEdit(input, signal, { chatId, runId, verifyWorkspaceTarget });
    if (!sourceName.test(result.path)) return result;
    // Diagnostics must never turn a committed write into a retryable failure.
    try {
      const report = await navigateProjectCode({ grantId: input.grantId, path: result.path, expectedHash: result.hash,
        operation: "diagnostics" }, signal, verifyWorkspaceTarget);
      return { ...result, diagnostics: { items: report.items.slice(0, 10), partial: report.partial || report.truncated || report.items.length > 10, version: report.version } };
    } catch {
      return { ...result, diagnostics: { unavailable: true } };
    }
  },
};
