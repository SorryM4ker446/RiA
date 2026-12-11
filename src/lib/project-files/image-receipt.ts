import { z } from "zod";
import { DOCUMENT_LIMITS } from "@/lib/documents/types";

export const recordedLocalImageId = z.string().regex(/^local-[a-z0-9]{1,64}$/);
const imageReceipt = z.object({
  kind: z.literal("local-file-image"),
  imageId: recordedLocalImageId,
  path: z.string().min(1).max(4000),
  version: z.string().min(1).max(200),
  grantId: z.string().nullable(),
  grantRevision: z.iso.datetime().nullable(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  byteSize: z.number().int().positive(),
  frame: z.enum(["still", "first"]),
});
export const localImageReceiptSchema = z.discriminatedUnion("format", [
  imageReceipt.extend({ format: z.enum(["png", "jpeg", "webp", "gif", "svg"]) }),
  imageReceipt.extend({ format: z.literal("pdf"), frame: z.literal("still"), pageNumber: z.number().int().min(1).max(DOCUMENT_LIMITS.pages),
    totalPages: z.number().int().min(1).max(DOCUMENT_LIMITS.pages),
  }).refine(receipt => receipt.pageNumber <= receipt.totalPages),
]);
export type LocalImageReceipt = z.infer<typeof localImageReceiptSchema>;
