import { z } from "zod";
import { MEDIA_LIMITS } from "@/lib/media/limits-constants";
import { ASSET_ID_PATTERN } from "@/lib/media/message-codec";
import { imageAspectRatioSchema } from "@/lib/media/generation-recipe";
import { autoReviewSchema } from "@/lib/approvals/auto-review-schema";
import { recordedLocalImageId } from "@/lib/project-files/image-receipt";

/*
 * Making a picture from the conversation. The chat model writes the whole
 * description, since the image model sees nothing else, and names the
 * pictures to build on by their media ids, which the conversation shows next
 * to every image it holds. The picture is stored like any other generated
 * image and shown in the answer; the call's result says where it is.
 */

export const GENERATE_IMAGE_DESCRIPTION = "Make a picture with the user's image model when the user wants a picture created or changed. For a new picture (e.g. draw a cat in a spacesuit), use operation create. For a change or another picture based on an existing image (e.g. now make the background night), use operation edit and pass the actual media ids in referenceImages. If the user named a local original, read it with the applicable file tool and pass the returned imageId in localImageReferences. Do not select among same-named local references without an exact path. Interpret the user's full request, including exclusions, attachment order, filenames, visual descriptions and references to earlier pictures. Use readConversationHistory with imageIds when you need to inspect earlier pictures. If the target is unclear or unavailable, ask the user to identify or attach it before calling. Never start a new picture to substitute for a missing edit reference. For visual questions, inspect saved media with readConversationHistory or local images with the applicable file tool. Write a complete description for the image model, which sees only the prompt and the chosen references. Each call can cost money and follows the conversation's approval rule. The result gives the new picture's media id. The picture is shown in the conversation. A generation receipt confirms the picture was made; visual inspection requires the pixels of the result.";

const generateImageFields = z.strictObject({
  prompt: z.string().trim().min(1).max(4000).describe("The complete description for the image model, with everything from the conversation it needs."),
  operation: z.enum(["create", "edit"]).optional().describe("Edit for any request to change or build on an existing image. Create for a new image from text."),
  referenceImages: z.array(z.string().regex(ASSET_ID_PATTERN, "a media id shown in the conversation")).max(MEDIA_LIMITS.referenceCount).optional()
    .describe(`Media ids of pictures to change or build on, at most ${MEDIA_LIMITS.referenceCount}.`),
  localImageReferences: z.array(recordedLocalImageId).max(MEDIA_LIMITS.referenceCount).optional()
    .describe("Local imageIds from successful reads. Use only for originals explicitly identified in the user's current request."),
  aspectRatio: imageAspectRatioSchema.optional().describe("Width to height, such as 16:9, 1:1 or 9:16. Leave it out for the model's default."),
});
/** What the model writes; the review's verdict is added by this server only. */
export const generateImageModelFields = generateImageFields.required({ operation: true });
/** A call as it is run and stored: with the review's verdict when one was given, which a resumed approval carries back. */
export const generateImageInput = generateImageFields.extend({ autoReview: autoReviewSchema.optional() });
export type GenerateImageInput = z.infer<typeof generateImageInput>;
