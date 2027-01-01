import { z } from "zod";
import { openAIImageOptions, supportsOpenAIImageOptions, type OpenAIImageOptions } from "@/lib/media/generation-recipe";
import { MEDIA_LIMITS } from "@/lib/media/limits";
import type { ModelRef } from "@/lib/models/preferences-schema";
import type { UploadableFilePart } from "./page-utils";

// A detached mask is still a mask, even if removing the original has moved
// it into the first slot. Only an explicit choice can turn it into a reference.
export const imageEditSchema = openAIImageOptions.omit({ maskIndex: true }).extend({
  modelId: z.string().min(1),
  mask: z.strictObject({ index: z.number().int().nonnegative(), original: z.string() }).optional(),
});
export type ImageEdit = z.infer<typeof imageEditSchema> | null;

export function imageEditFor(modelId: string, attachments: UploadableFilePart[], { maskIndex, quality, outputFormat, aspectRatio }: OpenAIImageOptions) {
  if (maskIndex === undefined && !quality && !outputFormat && !aspectRatio) return undefined;
  return imageEditSchema.parse({ quality, outputFormat, aspectRatio, modelId,
    ...(maskIndex !== undefined && { mask: { index: maskIndex, original: attachments[0].url } }),
  });
}

export function adjustImageEdit(edit: ImageEdit, before: UploadableFilePart[], after: UploadableFilePart[]) {
  if (!edit) return after.length ? null : undefined;
  if (!edit.mask) return edit;
  const index = after.indexOf(before[edit.mask.index]);
  if (index < 0) return imageEditFor(edit.modelId, after, edit);
  const original = before[0] === after[0] ? edit.mask.original : "";
  return { ...edit, mask: { index, original } };
}

export function imageDraftSelection(edit: ImageEdit | undefined, attachments: UploadableFilePart[], model: ModelRef | null) {
  const modelId = supportsOpenAIImageOptions(model) ? model.modelId : undefined;
  const mask = edit?.mask;
  const blocked = edit === null || !!mask && (modelId !== edit?.modelId || mask.index < 1 || mask.index >= MEDIA_LIMITS.referenceCount
    || !mask.original || mask.original !== attachments[0]?.url || attachments[mask.index]?.mediaType !== "image/png");
  const options: OpenAIImageOptions | undefined = modelId && !blocked
    ? edit && modelId === edit.modelId ? {
      quality: edit.quality, outputFormat: edit.outputFormat, aspectRatio: edit.aspectRatio, maskIndex: mask?.index,
    } : {} : undefined;
  return { options, blocked };
}
