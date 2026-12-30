import { externalAccess } from "./file-access";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { editApprovedExternalFile, prepareExternalEdit, prepareExternalRead, readApprovedExternalFileForChat, verifyExternalFileApproval } from "@/lib/project-files/external";
import { applyExternalOrganize, prepareExternalOrganizeApproval } from "@/lib/project-files/external-organize";
import { externalEditModelInput, externalReadModelInput, externalOrganizeModelInput } from "@/lib/project-files/inputs";
import { bindDiscovery, discoveryRoot, externalDiscoveryInput, findExternalProjectFiles, verifyDiscovery } from "@/lib/project-files/external-discovery";
import { externalDiscoveryModelInput } from "@/lib/project-files/inputs/external";
import { filePathKey } from "@/lib/project-files/external-target";
import { EXTERNAL_FILE_DISCOVERY } from "./terminal-companions";
import { implementBuiltin } from "./implement";

export const findExternalProjectFilesTool = implementBuiltin(EXTERNAL_FILE_DISCOVERY, {
  modelInputSchema: externalDiscoveryModelInput,
  // The SDK also validates persisted proposals on resume. A binding identifies
  // the folder, while the claimed call is the only source of authorization.
  prepareModelInput: async raw => externalDiscoveryInput.parse(raw),
  access: input => {
    const root = discoveryRoot(input);
    return { write: false, paths: root ? [filePathKey(root)] : [] };
  },
  bindForApproval: async (input, context) => {
    try { bindDiscovery(input, context?.request ?? ""); }
    catch (error) {
      if (error instanceof ApiError) return { error };
      throw error;
    }
  },
  verifyApproval: async input => verifyDiscovery(input),
  execute: ({ input, chatId, userText, signal }) => findExternalProjectFiles(input, chatId, userText?.at(-1) ?? "", signal),
});

export const readExternalProjectFileTool = implementBuiltin("readExternalProjectFile", {
  access: input => externalAccess(false, input.binding),
  modelInputSchema: externalReadModelInput,
  prepareModelInput: (raw, { chatId, waitForWrites }) => prepareExternalRead(raw, chatId, path => waitForWrites(externalAccess(false, { absolutePath: path }))),
  verifyApproval: (input, { chatId }) => verifyExternalFileApproval("readExternalProjectFile", input, chatId),
  execute: ({ input, chatId, runId, toolCallId, signal, localFileImages, localImageId }) => {
    if (!chatId || !runId || !toolCallId) throw new ApiError({ code: "FORBIDDEN", message: t("server.approval.decisionRequired") });
    return readApprovedExternalFileForChat(input, { chatId, runId, toolCallId }, localFileImages, signal, localImageId);
  },
});

export const organizeExternalProjectFileTool = implementBuiltin("organizeExternalProjectFile", {
  reviewAction: input => ({
    kind: "organize", operation: input.operation, path: input.binding?.absolutePath ?? input.path,
    destination: input.binding?.destination ?? input.destination, content: input.content,
  }),
  access: input => externalAccess(true, input.binding),
  modelInputSchema: externalOrganizeModelInput,
  prepareModelInput: (raw, { chatId }) => prepareExternalOrganizeApproval(raw, chatId),
  verifyApproval: async (input, { chatId }) => {
    if (!(input as { binding?: unknown } | null)?.binding) throw new ApiError({ code: "FORBIDDEN", message: t("server.approval.decisionRequired") });
    await prepareExternalOrganizeApproval(input, chatId);
  },
  execute: ({ input, chatId, runId, toolCallId, recordProgress, beforeSubmit, signal }) => {
    if (!chatId || !runId || !toolCallId || !recordProgress) throw new ApiError({ code: "FORBIDDEN", message: t("server.approval.decisionRequired") });
    return applyExternalOrganize(input, { chatId, runId, toolCallId, recordProgress, beforeSubmit }, signal);
  },
});

export const editExternalProjectFileTool = implementBuiltin("editExternalProjectFile", {
  access: input => externalAccess(true, input.binding),
  modelInputSchema: externalEditModelInput,
  prepareModelInput: (raw, { chatId }) => prepareExternalEdit(raw, chatId),
  verifyApproval: (input, { chatId }) => verifyExternalFileApproval("editExternalProjectFile", input, chatId),
  execute: ({ input, chatId, runId, beforeSubmit, signal }) => {
    if (!chatId || !runId) throw new ApiError({ code: "FORBIDDEN", message: t("server.approval.decisionRequired") });
    return editApprovedExternalFile(input, { chatId, runId, beforeSubmit }, signal);
  },
});
