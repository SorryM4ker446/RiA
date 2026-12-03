import { mediaUrl } from "@/lib/media/message-codec";
import { conversationImageIds, type ConversationImageScope } from "@/lib/media/conversation-images";
import { resolveImageInputs } from "@/lib/media/messages";
import { openMediaAsset } from "@/lib/media/storage";
import { ApiError } from "@/lib/server/api-error";
import type { ToolApprovalRefusal } from "@/tools/types";
import type { GenerateImageInput } from "./generate-image";

const missingOriginal = "No picture was made. Ask the user to identify or attach the original image before editing it.";

export async function checkImageEdit(input: GenerateImageInput, chatId?: string | null, scope?: ConversationImageScope) {
  const refs = [...new Set(input.referenceImages ?? [])];
  if (!refs.length) return input.operation === "edit" ? missingOriginal : null;
  if (!chatId || (await conversationImageIds(chatId, refs, scope)).size !== refs.length) return "No picture was made. One or more reference images are unavailable in this conversation. Ask the user to select or attach the original again.";
  try {
    const assets = await resolveImageInputs(refs.map(id => ({ url: mediaUrl(id) })));
    for (const asset of assets) {
      const handle = await openMediaAsset(asset);
      await handle.close();
    }
  }
  catch { return "No picture was made. The references exceed the image input limits or can no longer be read. Ask the user to select a valid reference."; }
  try { await (await import("@/lib/media/generation")).generationModels("image", true); }
  catch { return "No picture was made. Check that the selected image model or its fallback can accept reference images."; }
  return null;
}

/** Preflight the selected IDs before review. Execution validates those same IDs again. */
export async function bindImageEdit(input: GenerateImageInput, chatId?: string | null, scope?: ConversationImageScope): Promise<ToolApprovalRefusal | void> {
  if (input.operation === undefined || (input.operation === "create" && input.referenceImages?.length)) {
    return { output: {
      skipped: "operationRequired",
      note: "No picture was made. Specify create for a new picture from text or edit with the selected reference IDs. Ask the user if the intended operation or references are unclear.",
    } };
  }
  if (input.referenceImages?.length) input.referenceImages = [...new Set(input.referenceImages)];
  const issue = await checkImageEdit(input, chatId, scope);
  if (issue && input.referenceImages?.length) return { error: new ApiError({ code: "VALIDATION_ERROR", message: issue }) };
  if (issue) return { output: { skipped: "referenceRequired", note: issue } };
}
