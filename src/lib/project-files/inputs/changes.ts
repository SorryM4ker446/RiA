import { z } from "zod";
import { autoReviewSchema } from "@/lib/approvals/auto-review-schema";
import { editModeMessage, editProjectFileFields, editSize, projectEditBindingSchema, projectGrantId, projectPath, singleEditMode } from "./file";

const batchLimit = 8;
const batchTarget = editProjectFileFields.omit({ grantId: true, binding: true })
  .refine(singleEditMode, editModeMessage);
const batchFields = { grantId: projectGrantId, changes: z.array(batchTarget).min(2).max(batchLimit) };
const withinBudget = ({ changes }: { changes: z.infer<typeof batchTarget>[] }) => changes.reduce((sum, file) => sum
  + (file.cells?.reduce((n, cell) => n + cell.source.length, 0) ?? 0)
  + (file.content?.length ?? 0) + (file.edits?.reduce((size, edit) => size + editSize(edit), 0) ?? 0), 0) <= 1_000_000;
const budgetMessage = "The combined edit contents exceed one million characters.";
export const modelBatchEdit = z.strictObject(batchFields).refine(withinBudget, budgetMessage);
export const batchEditInput = z.strictObject({ ...batchFields, binding: z.strictObject({
  cwd: z.string(), files: z.array(projectEditBindingSchema).min(2).max(batchLimit), diff: z.string().max(120_000),
}).optional() }).refine(withinBudget, budgetMessage);

const operation = z.enum(["mkdir", "copy", "rename", "move", "delete"]);
const item = {
  operation, path: projectPath, destination: projectPath.optional(),
  instructionsVersion: z.string().regex(/^[a-f0-9]{16}$/).optional(),
  destinationInstructionsVersion: z.string().regex(/^[a-f0-9]{16}$/).optional(),
  recursive: z.boolean().optional(), overwrite: z.boolean().optional(),
};
const actionSchema = z.strictObject(item);
export type OrganizeItem = z.infer<typeof actionSchema>;
const validOperation = (value: OrganizeItem) => {
  const usesDestination = ["copy", "move", "rename"].includes(value.operation);
  return usesDestination === (value.destination !== undefined) &&
    !(value.recursive && value.operation === "mkdir") &&
    !(value.overwrite && (value.recursive || !usesDestination));
};
const organizeFields = { grantId: projectGrantId, ...item, additional: z.array(actionSchema.refine(validOperation)).min(1).max(7).optional() };
const entrySchema = z.strictObject({
  operation, directory: z.boolean(), path: z.string(), destination: z.string().optional(),
  parent: z.string(), destinationParent: z.string().optional(), version: z.string().optional(),
  bytes: z.number(), contentHash: z.string().optional(), metadataVersion: z.string().optional(),
  replaces: z.strictObject({ bytes: z.number(), hash: z.string(), version: z.string(), metadataVersion: z.string() }).optional(),
  instructions: z.string().nullable(), destinationInstructions: z.string().nullable(),
});
export type OrganizeEntry = z.infer<typeof entrySchema>;
export const MAX_ENTRIES = 48;
const bindingSchema = z.strictObject({
  cwd: z.string(), revision: z.string(), path: z.string(), destination: z.string().optional(), bytes: z.number(),
  entries: z.array(entrySchema).min(1).max(MAX_ENTRIES),
});
// Keep in-flight single-file approvals readable across an upgrade. The old
// binding cannot authorize a batch, a tree or a replacement.
const previousBinding = entrySchema.omit({ operation: true, directory: true, replaces: true })
  .extend({ cwd: z.string(), revision: z.string(), entries: z.undefined().optional() });
export const modelOrganize = z.strictObject(organizeFields).refine(validOperation);
export const organizeInput = z.strictObject({ ...organizeFields, binding: z.union([bindingSchema, previousBinding]).optional(), autoReview: autoReviewSchema.optional() }).refine(validOperation);
