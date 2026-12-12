import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import {
  editApprovedExternalFile, externalEditInput, externalEditModelInput,
  externalReadInput, externalReadModelInput, readApprovedExternalFileForChat,
} from "@/lib/project-files/external";
import { z } from "zod";
import type { ToolDescriptor } from "./types";
import { externalDiscoveryInput, findExternalProjectFiles } from "@/lib/project-files/external-discovery";
import { EXTERNAL_FILE_DISCOVERY } from "./terminal-companions";

const surface = { category: "workspace", user: null, template: { follows: "runTerminalCommand" } } as const;
const approval = { modeSupport: ["chat"] as ["chat"], surface, requiresApproval: true as const };

export const findExternalProjectFilesTool: ToolDescriptor<z.infer<typeof externalDiscoveryInput>, Awaited<ReturnType<typeof findExternalProjectFiles>>> = {
  id: EXTERNAL_FILE_DISCOVERY, displayName: t("ui.chat.externalFile.find"), description: t("tools.findExternalProjectFiles.description"),
  modelDescription: "With or without a workspace, locate a local file named in the current user's request, for example 桌面上的会议纪要. Pass its literal filename or distinctive fragment. Searches names only in Desktop, Documents and Downloads, or the exact directory path the user supplied. Use this before asking for an absolute path. For found, use its exact path with readExternalProjectFile. For ambiguous, ask the user to choose by showing the distinguishing parent folders, and wait for the choice before requesting file access. Use askUser when available. If the user skips the question, leave the candidates alone. For incomplete or not-found, ask for a more specific location or filename. Do not scan other drives with the terminal to get around these limits.",
  modeSupport: ["chat"], surface, inputSchema: externalDiscoveryInput,
  execute: ({ input, chatId, userText, signal }) => findExternalProjectFiles(input, chatId, userText?.at(-1) ?? "", signal),
};

export const readExternalProjectFileTool: ToolDescriptor<z.infer<typeof externalReadInput>, Awaited<ReturnType<typeof readApprovedExternalFileForChat>>> = {
  ...approval,
  id: "readExternalProjectFile", displayName: t("ui.chat.externalFile.readLocal"),
  description: t("tools.readExternalProjectFile.description"),
  modelDescription: "Request approval to read one existing local file by absolute path when no workspace is selected or the file is outside it. For text, request the relevant lines. Continue at nextLine, or for a long line use startLine, the returned nextColumn as startColumn, and the same expectedHash. Use findExternalProjectFiles when the user gave only a name or location. Explain why in the user's language. PNG, JPEG, WebP and GIF send actual pixels (first frame for animation) to a vision-capable model; describe only pixels included in the result. PDF and DOCX return bounded excerpts; use the returned next range for a subsequent read and cite the source path and PDF page where relevant. For a text edit, pass the returned hash, readRunId and readCallId to editExternalProjectFile for separate approval. Never use PowerShell to bypass a file approval. Respect denial; a denied result does not contain the file.",
  inputSchema: externalReadInput,
  modelInputSchema: externalReadModelInput,
  execute: ({ input, chatId, runId, toolCallId, signal, localFileImages, localImageId }) => {
    if (!chatId || !runId || !toolCallId) throw new ApiError({ code: "FORBIDDEN", message: t("server.approval.decisionRequired") });
    return readApprovedExternalFileForChat(input, { chatId, runId, toolCallId }, localFileImages, signal, localImageId);
  },
};

export const editExternalProjectFileTool: ToolDescriptor<z.infer<typeof externalEditInput>, Awaited<ReturnType<typeof editApprovedExternalFile>>> = {
  ...approval,
  id: "editExternalProjectFile", displayName: t("ui.chat.externalFile.editLocal"),
  description: t("tools.editExternalProjectFile.description"),
  modelDescription: "Propose an exact change to one existing local text file when no workspace is selected or the file is outside it. Read it with readExternalProjectFile first. Pass the exact absolute path, readRunId, readCallId, and the approved read’s hash as expectedHash, plus edits or replacement content. Explain the change in the user's language. The user always reviews the diff before writing. Continue the original task after the result.",
  inputSchema: externalEditInput,
  modelInputSchema: externalEditModelInput,
  execute: ({ input, chatId, runId, signal }) => {
    if (!chatId || !runId) throw new ApiError({ code: "FORBIDDEN", message: t("server.approval.decisionRequired") });
    return editApprovedExternalFile(input, { chatId, runId }, signal);
  },
};
