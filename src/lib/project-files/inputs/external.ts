import { z } from "zod";
import { autoReviewSchema } from "@/lib/approvals/auto-review-schema";
import {
  documentReadFields, editModeMessage, editProjectFileFields, localContentFormats, PROJECT_FILE_LIMITS,
  readProjectFileInputSchema, singleEditMode, textColumnFields,
} from "./file";

export const places = ["desktop", "documents", "downloads"] as const;
export const externalDiscoveryModelInput = z.strictObject({
  name: z.string().trim().min(2).max(180).describe("A filename or distinctive literal fragment in the user's message. Keep its original language and omit glob characters."),
  location: z.enum(places).optional().describe("One common folder to confirm with the user. Supply exactly one of location or directory."),
  directory: z.string().trim().max(4000).optional().describe("Exact absolute local directory supplied by the user, instead of location."),
});
// Old completed searches may omit both fields. Only a new request needs a scope.
export const externalDiscoveryInput = externalDiscoveryModelInput.extend({
  binding: z.strictObject({ rootId: z.string().regex(/^file-[a-f0-9]{64}$/) }).optional(),
});

const absolutePath = z.string().min(1).max(4000).describe("Absolute path of the one local text file.");
const reason = z.string().trim().min(1).max(500).describe("Why the user's current task needs this file.");
const targetBinding = z.strictObject({ absolutePath, identity: z.string().min(1).max(200),
  workspaceId: z.string().nullable(), workspaceRevision: z.iso.datetime().nullable(),
  scope: z.literal("single-file").optional(), requestHash: z.string().regex(/^[0-9a-f]{64}$/).optional() });
const readBinding = targetBinding.extend({ contentKind: localContentFormats.optional() });
export const editBinding = targetBinding.extend({ diff: z.string(), added: z.number(), removed: z.number(), afterHash: z.string() });
const readFields = readProjectFileInputSchema.omit({ grantId: true }).extend({
  path: absolutePath.describe("Absolute path of one local file."), reason, ...documentReadFields, ...textColumnFields,
});
const editFields = editProjectFileFields.omit({ grantId: true, binding: true }).extend({
  path: absolutePath, reason, readRunId: z.string().min(1).max(200), readCallId: z.string().min(1).max(200),
  expectedHash: z.string().regex(/^[0-9a-f]{16}$/),
});
export const externalReadInput = readFields.extend({ binding: readBinding.optional() });
export const externalEditInput = editFields.extend({ binding: editBinding.optional() })
  .refine(singleEditMode, editModeMessage);
export const externalReadModelInput = readFields;
export const externalEditModelInput = editFields;

const operationPath = z.string().min(1).max(4000).describe("Absolute path including the filename.");
const instructions = z.string().regex(/^[a-f0-9]{16}$/).optional();
const organizeFields = {
  operation: z.enum(["create", "copy", "rename", "move", "delete"]),
  path: operationPath, destination: operationPath.optional(),
  content: z.string().max(PROJECT_FILE_LIMITS.editCharacters).refine(text => !text.includes("\0") && !/[\uD800-\uDFFF]/u.test(text)).optional(),
  reason: z.string().trim().min(1).max(500),
  instructionsVersion: instructions, destinationInstructionsVersion: instructions,
};
const organizeBinding = z.strictObject({
  scope: z.literal("single-file"), requestHash: z.string(),
  absolutePath: operationPath, parent: z.string(), version: z.string().nullable(),
  destination: operationPath.optional(), destinationParent: z.string().optional(),
  bytes: z.number().int().nonnegative(), diff: z.string().optional(),
  workspaceId: z.string().nullable(), workspaceRevision: z.string().nullable(),
  sourceWorkspace: z.boolean(), destinationWorkspace: z.boolean(),
});
const validOperation = ({ operation, content, destination, destinationInstructionsVersion }: {
  operation: string; content?: string; destination?: string; destinationInstructionsVersion?: string;
}) => (operation === "create") === (content !== undefined)
  && ["copy", "move", "rename"].includes(operation) === (destination !== undefined)
  && (destination !== undefined || destinationInstructionsVersion === undefined);

export const externalOrganizeModelInput = z.strictObject(organizeFields).refine(validOperation);
export const externalOrganizeInput = z.strictObject({ ...organizeFields, binding: organizeBinding.optional(), autoReview: autoReviewSchema.optional() }).refine(validOperation);
