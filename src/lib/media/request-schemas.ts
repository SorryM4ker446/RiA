import { z } from "zod";
import { IMAGE_MEDIA_TYPES, MEDIA_LIMITS } from "./limits";
import { imageAspectRatioSchema } from "./generation-recipe";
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
  aspectRatio: imageAspectRatioSchema.optional(),
}).refine((body) => Boolean(body.prompt || body.inputImages.length), "prompt or inputImages is required");

export const videoRequestSchema = z.strictObject({
  chatId: z.string().min(1).max(200).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  prompt: z.string().trim().max(4000).default(""),
  model: modelRefSchema.optional(),
  aspectRatio: z.enum(["16:9", "9:16", "1:1"]).default("16:9"),
  duration: z.number().int().min(1).max(60).optional(), fps: z.number().int().min(1).max(120).optional(),
  inputImage: imageReference.optional(),
}).refine((body) => Boolean(body.prompt || body.inputImage), "prompt or inputImage is required");
