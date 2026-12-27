import type { ModelMessage, ToolResultPart } from "ai";
import { ASSET_ID_PATTERN, mediaUrl } from "@/lib/media/message-codec";
import { ApiError, failComponentLoad } from "@/lib/server/api-error";
import type { ConversationImageScope } from "@/lib/media/conversation-images";
import type { GenerateImageInput } from "./image-input";
export type { GenerateImageInput } from "./image-input";

export type GenerateImageOutput = {
  mediaId: string;
  mediaType: string;
  model: string;
  prompt: string;
  referenceImages: string[];
  aspectRatio?: string;
  note: string;
};

/** Checks the current turn's model-facing tool results, after image attachment was attempted. */
export function hasUnseenGeneratedImage(messages: ModelMessage[]) {
  const latestUser = messages.map(message => message.role).lastIndexOf("user");
  return messages.slice(latestUser + 1).some(message => message.role === "tool" && message.content.some(part => {
    if (part.type !== "tool-result" || part.toolName !== "generateImage" || part.output.type !== "json") return false;
    const value = part.output.value;
    return value !== null && typeof value === "object" && !Array.isArray(value)
      && value.status === "generated" && value.imageAttached === false;
  }));
}

/** Runs one generation for the conversation, through the same service the image mode uses. */
export async function runGenerateImage(input: GenerateImageInput, context: { chatId?: string | null; signal?: AbortSignal; background?: boolean; beforeSubmit?: () => Promise<void>; imageScope?: ConversationImageScope; request?: string }): Promise<GenerateImageOutput | { skipped: "referenceRequired"; note: string }> {
  context.signal?.throwIfAborted();
  // Rendering a saved image receipt does not require the generation service.
  const [{ generateStoredMedia }, { checkImageEdit, loadLocalEditReferences }] = await Promise.all([
    import("@/lib/media/generation"),
    import("./image-edit-binding"),
  ]).catch(failComponentLoad);
  context.signal?.throwIfAborted();
  const referenceImages = [...new Set(input.referenceImages ?? [])];
  const issue = await checkImageEdit(input, context.chatId, context.imageScope, context.request);
  if (issue && (referenceImages.length || input.localImageReferences?.length)) throw new ApiError({ code: "VALIDATION_ERROR", message: issue });
  if (issue) return { skipped: "referenceRequired", note: issue };
  const result = await generateStoredMedia("image", {
    prompt: input.prompt,
    ...(context.chatId ? { chatId: context.chatId } : {}),
    inputImages: referenceImages.map(id => ({ url: mediaUrl(id) })),
    ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
  }, context.signal ?? new AbortController().signal, { background: context.background, beforeSubmit: context.beforeSubmit,
    ...(context.chatId && input.localImageReferences?.length ? { loadLocalImages: () => loadLocalEditReferences(input, context.chatId!, context.imageScope, context.signal) } : {}) });
  context.imageScope?.generated.add(result.asset.assetId);
  return {
    mediaId: result.asset.assetId, mediaType: result.asset.mediaType, model: result.modelId, prompt: input.prompt, referenceImages,
    ...(input.localImageReferences?.length ? { localImageReferences: input.localImageReferences } : {}),
    ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
    note: "The picture is shown to the user in the conversation.",
  };
}

/** Earlier image calls are represented by a receipt in model history. */
export function generatedImageReceipt(output: unknown) {
  const value = output as Partial<GenerateImageOutput> | null;
  if (!value || typeof value.mediaId !== "string" || !ASSET_ID_PATTERN.test(value.mediaId)) {
    return null;
  }
  return {
    mediaId: value.mediaId, status: "generated", imageAttached: false,
    note: "The image pixels were not included with this result. You cannot verify the contents from this receipt.",
  };
}

/** The prompt stays in the stored record. The model receives the generation outcome and any pixels sent with it. */
export async function generatedImageForModel(output: unknown, supportsImageInput = false): Promise<ToolResultPart["output"]> {
  const receipt = generatedImageReceipt(output);
  if (!receipt) return { type: "json", value: (output ?? null) as never };
  const { mediaId, status } = receipt;
  const withoutImage = { type: "json" as const, value: receipt };
  if (!supportsImageInput) return withoutImage;
  try {
    const { getMediaAsset, readMediaAsset } = await import("@/lib/media/storage");
    const asset = await getMediaAsset(mediaId);
    const bytes = await readMediaAsset(asset);
    return { type: "content" as const, value: [
      { type: "text" as const, text: JSON.stringify({ mediaId, status, imageAttached: true }) },
      { type: "image-data" as const, data: bytes.toString("base64"), mediaType: asset.mediaType },
    ] };
  } catch {
    return withoutImage;
  }
}
