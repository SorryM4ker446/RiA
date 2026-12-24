import { externalAccess } from "./file-access";
import { approvalGate } from "./approval";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import {
  editApprovedExternalFile, externalEditInput, externalEditModelInput,
  externalReadInput, externalReadModelInput, readApprovedExternalFileForChat,
} from "@/lib/project-files/external";
import { applyExternalOrganize, externalOrganizeInput, externalOrganizeModelInput } from "@/lib/project-files/external-organize";
import { z } from "zod";
import type { ToolDescriptor } from "./types";
import { discoveryRoots, externalDiscoveryInput, findExternalProjectFiles } from "@/lib/project-files/external-discovery";
import { filePathKey } from "@/lib/project-files/external-target";
import { EXTERNAL_FILE_DISCOVERY } from "./terminal-companions";

const surface = { category: "workspace", user: null, template: { follows: "runTerminalCommand" } } as const;

export const findExternalProjectFilesTool: ToolDescriptor<z.infer<typeof externalDiscoveryInput>, Awaited<ReturnType<typeof findExternalProjectFiles>>> = {
  access: input => ({ write: false, paths: discoveryRoots(input).map(filePathKey) }),
  id: EXTERNAL_FILE_DISCOVERY, displayName: t("ui.chat.externalFile.find"), description: t("tools.findExternalProjectFiles.description"),
  modelDescription: "With or without a workspace, locate a local file named in the current user's request, for example 桌面上的会议纪要. Pass its literal filename or distinctive fragment. Searches names only in Desktop, Documents and Downloads, or the exact directory path the user supplied. Use this before asking for an absolute path. For found, use its exact path with readExternalProjectFile. For ambiguous, ask the user to choose by showing the distinguishing parent folders, and wait for the choice before requesting file access. Use askUser when available. If the user skips the question, leave the candidates alone. For incomplete or not-found, ask for a more specific location or filename. Do not scan other drives with the terminal to get around these limits.",
  modeSupport: ["chat"], surface, inputSchema: externalDiscoveryInput,
  execute: ({ input, chatId, userText, signal }) => findExternalProjectFiles(input, chatId, userText?.at(-1) ?? "", signal),
};

export const readExternalProjectFileTool: ToolDescriptor<z.infer<typeof externalReadInput>, Awaited<ReturnType<typeof readApprovedExternalFileForChat>>> = {
  surface, modeSupport: ["chat"],
  id: "readExternalProjectFile", displayName: t("ui.chat.externalFile.readLocal"),
  access: input => externalAccess(false, input.binding),
  description: t("tools.readExternalProjectFile.description"),
  modelDescription: "Read one existing local file needed for the user’s request by absolute path when no workspace is selected or the file is outside it. For text, request the relevant lines. Continue at nextLine, or for a long line use startLine, the returned nextColumn as startColumn, and the same expectedHash. Use findExternalProjectFiles when the user gave only a name or location. Explain why in the user's language. PNG, JPEG, WebP and GIF send actual pixels (first frame for animation) to a vision-capable model; describe only pixels included in the result. PDF and DOCX return bounded excerpts; use the returned next range for a subsequent read and cite the source path and PDF page where relevant. For a text edit, pass the returned hash, readRunId and readCallId to editExternalProjectFile. Do not use PowerShell to bypass file access restrictions.",
  inputSchema: externalReadInput,
  modelInputSchema: externalReadModelInput,
  execute: ({ input, chatId, runId, toolCallId, signal, localFileImages, localImageId }) => {
    if (!chatId || !runId || !toolCallId) throw new ApiError({ code: "FORBIDDEN", message: t("server.approval.decisionRequired") });
    return readApprovedExternalFileForChat(input, { chatId, runId, toolCallId }, localFileImages, signal, localImageId);
  },
};

export const organizeExternalProjectFileTool: ToolDescriptor<z.infer<typeof externalOrganizeInput>, Awaited<ReturnType<typeof applyExternalOrganize>>> = {
  surface, modeSupport: ["chat"],
  ...approvalGate("command"),
  reviewAction: input => ({
    kind: "organize", operation: input.operation, path: input.binding?.absolutePath ?? input.path,
    destination: input.binding?.destination ?? input.destination, content: input.content,
  }),
  id: "organizeExternalProjectFile", displayName: t("tools.organizeExternalProjectFile.name"),
  access: input => externalAccess(true, input.binding),
  description: t("tools.organizeExternalProjectFile.description"),
  modelDescription: "The conversation’s command approval rule applies. Create a UTF-8 file (path and content), copy, rename, move or recoverably delete a regular file when there is no workspace or at least one endpoint is outside it. Explain why in the user's language. Use exact absolute paths. For copy, move or rename supply the full destination filename in an existing directory. Rename stays in the same directory. Never overwrite or create directories. Resolve ambiguous names with the user first. For an endpoint inside the workspace, check its parent with listProjectDirectory and pass instructionsVersion or destinationInstructionsVersion when returned. For operations entirely in the workspace use its dedicated tools. A move can leave both files if verification fails. Inspect each result before continuing and never repeat a completed step or bypass a denial.",
  inputSchema: externalOrganizeInput,
  modelInputSchema: externalOrganizeModelInput,
  execute: ({ input, chatId, runId, toolCallId, recordProgress, signal }) => {
    if (!chatId || !runId || !toolCallId || !recordProgress) throw new ApiError({ code: "FORBIDDEN", message: t("server.approval.decisionRequired") });
    return applyExternalOrganize(input, { chatId, runId, toolCallId, recordProgress }, signal);
  },
};

export const editExternalProjectFileTool: ToolDescriptor<z.infer<typeof externalEditInput>, Awaited<ReturnType<typeof editApprovedExternalFile>>> = {
  surface, modeSupport: ["chat"],
  ...approvalGate("edit"),
  id: "editExternalProjectFile", displayName: t("ui.chat.externalFile.editLocal"),
  access: input => externalAccess(true, input.binding),
  description: t("tools.editExternalProjectFile.description"),
  modelDescription: "Propose an exact change to one existing local text file when no workspace is selected or the file is outside it. Read it with readExternalProjectFile first. Pass the exact absolute path, readRunId, readCallId, and the returned hash as expectedHash, plus edits, replacement content, notebook cells or format. Repeat any explicit read encoding. For context patches, each edit can specify exact adjacent contextBefore and/or contextAfter that stays unchanged. Use empty oldText to insert at a unique anchor. Match all edits against the same original and do not combine context with replaceAll. To format an existing JS/TS file, pass format: typescript with expectedHash instead of edits or content. Re-read after changes. Explain the change in the user's language. The conversation’s file edit rule applies. Only Ask waits for diff approval. Continue the original task after the result.",
  inputSchema: externalEditInput,
  modelInputSchema: externalEditModelInput,
  execute: ({ input, chatId, runId, signal }) => {
    if (!chatId || !runId) throw new ApiError({ code: "FORBIDDEN", message: t("server.approval.decisionRequired") });
    return editApprovedExternalFile(input, { chatId, runId }, signal);
  },
};
