import { z } from "zod";

export const recordedLocalImageId = z.string().regex(/^local-[a-z0-9]{1,64}$/);
export const localImageReceiptSchema = z.object({
  kind: z.literal("local-file-image"),
  imageId: recordedLocalImageId,
  path: z.string().min(1).max(4000),
  version: z.string().min(1).max(200),
  grantId: z.string().nullable(),
  grantRevision: z.iso.datetime().nullable(),
  format: z.enum(["png", "jpeg", "webp", "gif"]),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  byteSize: z.number().int().positive(),
  frame: z.enum(["still", "first"]),
});
export type LocalImageReceipt = z.infer<typeof localImageReceiptSchema>;
