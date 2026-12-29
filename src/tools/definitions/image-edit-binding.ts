import { mediaUrl } from "@/lib/media/message-codec";
import { conversationImageIds, type ConversationImageScope } from "@/lib/media/conversation-images";
import { resolveImageInputs } from "@/lib/media/messages";
import { openMediaAsset } from "@/lib/media/storage";
import { ApiError } from "@/lib/server/api-error";
import type { ToolApprovalRefusal } from "@/tools/types";
import type { GenerateImageInput } from "./generate-image";
import { latestRecordedImages, loadRecordedImage, matchNamedLocalImages, recordedImageSource } from "@/lib/project-files/image-reference";
import { MEDIA_LIMITS } from "@/lib/media/limits-constants";

const missingOriginal = "No picture was made. Ask the user to identify or attach the original image before editing it.";

export async function checkImageEdit(input: GenerateImageInput, chatId?: string | null, scope?: ConversationImageScope, request?: string) {
  const refs = [...new Set(input.referenceImages ?? [])];
  const local = [...new Set(input.localImageReferences ?? [])];
  if (!refs.length && !local.length) return input.operation === "edit" ? missingOriginal : null;
  if (!chatId || (local.length && input.operation !== "edit") || refs.length + local.length > MEDIA_LIMITS.referenceCount
    || (await conversationImageIds(chatId, refs, scope)).size !== refs.length) return "No picture was made. One or more reference images are unavailable in this conversation. Ask the user to select or attach the original again.";
  try {
    const assets = await resolveImageInputs(refs.map(id => ({ url: mediaUrl(id) })));
    for (const asset of assets) {
      const handle = await openMediaAsset(asset);
      await handle.close();
    }
    if (local.length) {
      const originals = await Promise.all(local.map(id => recordedImageSource(chatId, id, scope)));
      const bytes = [...assets, ...originals.map(image => image.receipt)].reduce((total, image) => total + image.byteSize, 0);
      if (bytes > MEDIA_LIMITS.referenceBytes) return "No picture was made. The selected references exceed the image input budget.";
      const recent = await latestRecordedImages(chatId, new Date(), scope);
      const allowed = new Set(matchNamedLocalImages([...originals.map(image => image.receipt), ...recent.map(image => image.receipt)], request ?? "")
        .map(image => image.imageId));
      if (!local.every(id => allowed.has(id))) return "No picture was made. Ask the user to identify the local original by exact path.";
    }
  }
  catch { return "No picture was made. The references exceed the image input limits or can no longer be read. Ask the user to select a valid reference."; }
  try { await (await import("@/lib/media/generation")).imageGenerationModels(refs.length + local.length); }
  catch { return "No picture was made. Check that the selected image model or its fallback can accept reference images."; }
  return null;
}

/** Preflight the selected IDs before review. Execution validates those same IDs again. */
export async function bindImageEdit(input: GenerateImageInput, chatId?: string | null, scope?: ConversationImageScope, request?: string): Promise<ToolApprovalRefusal | void> {
  if (input.operation === undefined || (input.operation === "create" && (input.referenceImages?.length || input.localImageReferences?.length))) {
    return { output: {
      skipped: "operationRequired",
      note: "No picture was made. Specify create for a new picture from text or edit with the selected reference IDs. Ask the user if the intended operation or references are unclear.",
    } };
  }
  if (input.operation === "create") {
    try { await (await import("@/lib/media/generation")).imageGenerationModels(0); }
    catch (error) {
      if (error instanceof ApiError) return { error };
      throw error;
    }
    return;
  }
  if (input.referenceImages?.length) input.referenceImages = [...new Set(input.referenceImages)];
  if (input.localImageReferences?.length) input.localImageReferences = [...new Set(input.localImageReferences)];
  const issue = await checkImageEdit(input, chatId, scope, request);
  if (issue && (input.referenceImages?.length || input.localImageReferences?.length)) return { error: new ApiError({ code: "VALIDATION_ERROR", message: issue }) };
  if (issue) return { output: { skipped: "referenceRequired", note: issue } };
}

export async function loadLocalEditReferences(input: GenerateImageInput, chatId: string, scope?: ConversationImageScope, signal?: AbortSignal) {
  const images = [];
  for (const id of new Set(input.localImageReferences)) images.push(await loadRecordedImage(chatId, id, scope, signal));
  return images;
}
