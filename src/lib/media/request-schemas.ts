import { z } from "zod";
import { IMAGE_MEDIA_TYPES, MEDIA_LIMITS } from "./limits";
import { imageAspectRatioSchema, openAIImageFields } from "./generation-recipe";
import { modelRefSchema } from "@/lib/models/preferences-schema";

export const imageReference = z.strictObject({
  url: z.string().max(200).regex(/^\/api\/media\/[a-zA-Z0-9_-]+$/),
  mediaType: z.enum(IMAGE_MEDIA_TYPES).optional(),
});

export const imageRequestSchema = z.strictObject({
  chatId: z.string().min(1).max(200).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  prompt: z.string().trim().max(4000).default(""),
  model: modelRefSchema.optional(),
  inputImages: z.array(imageReference).max(MEDIA_LIMITS.referenceCount).default([]),
  ...openAIImageFields,
  aspectRatio: imageAspectRatioSchema.optional(),
}).refine(body => body.maskIndex === undefined || body.maskIndex < body.inputImages.length, "mask requires a source image").refine((body) => Boolean(body.prompt || body.inputImages.length), "prompt or inputImages is required");
