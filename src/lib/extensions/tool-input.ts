import { z } from "zod";
import { autoReviewSchema } from "@/lib/approvals/auto-review-schema";

// Saved calls keep their envelope even when the connection no longer exists.
export const externalToolIdPattern = /^ext[a-f0-9]{56}$/;
export const extensionIdSchema = z.string().uuid();
export const bindingSchema = z.strictObject({ extensionId: extensionIdSchema, revision: z.number().int().positive() });
export const externalInputSchema = z.strictObject({ arguments: z.record(z.string(), z.json()), binding: bindingSchema.optional(), autoReview: autoReviewSchema.optional() });
export type ExternalInput = z.infer<typeof externalInputSchema>;
