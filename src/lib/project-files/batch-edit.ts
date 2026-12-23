import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { editSize } from "./edits";
import { editModeMessage, singleEditMode, applyProjectEdit, bindProjectEdit, editProjectFileFields, projectEditBindingSchema, projectGrantId } from "./service";
import { runProjectChanges, type ChangeOwner } from "./changes";

const limit = 8;
const target = editProjectFileFields.omit({ grantId: true, binding: true })
  .refine(singleEditMode, editModeMessage);
const fields = { grantId: projectGrantId, changes: z.array(target).min(2).max(limit) };
const withinBudget = ({ changes }: { changes: z.infer<typeof target>[] }) => changes.reduce((sum, file) => sum
  + (file.cells?.reduce((n, cell) => n + cell.source.length, 0) ?? 0)
  + (file.content?.length ?? 0) + (file.edits?.reduce((size, edit) => size + editSize(edit), 0) ?? 0), 0) <= 1_000_000;
const budgetMessage = "The combined edit contents exceed one million characters.";
export const modelBatchEdit = z.strictObject(fields).refine(withinBudget, budgetMessage);
export const batchEditInput = z.strictObject({ ...fields, binding: z.strictObject({
  cwd: z.string(), files: z.array(projectEditBindingSchema).min(2).max(limit), diff: z.string().max(120_000),
}).optional() }).refine(withinBudget, budgetMessage);
type Input = z.infer<typeof batchEditInput>;

const changed = () => new ApiError({ code: "CONFLICT", message: t("server.projectChange.batchChanged") });
export async function verifyBatchEdit(input: Input, authorize?: (grantId: string) => Promise<unknown>, signal?: AbortSignal) {
  if (!input.binding) throw changed();
  await authorize?.(input.grantId);
  await bindBatchEdit(input, signal);
}

export async function bindBatchEdit(raw: unknown, signal?: AbortSignal) {
  const parsed = batchEditInput.parse(raw);
  const files = [];
  const paths = new Set<string>();
  for (const change of parsed.changes) {
    signal?.throwIfAborted();
    const { binding } = await bindProjectEdit({ ...change, grantId: parsed.grantId });
    const key = process.platform === "win32" ? binding.path.toLowerCase() : binding.path;
    if (paths.has(key)) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.projectChange.duplicate") });
    paths.add(key);
    files.push(binding);
  }
  const diff = files.map(file => file.diff).join("\n");
  if (diff.length > 120_000 || files.some(file => file.diff.includes("\n… [diff truncated:"))) {
    throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.projectChange.previewTooLarge") });
  }
  const binding = { cwd: files[0].cwd, files, diff };
  if (parsed.binding && !isDeepStrictEqual(parsed.binding, binding)) throw changed();
  return { ...parsed, binding };
}

export async function applyBatchEdit(input: Input, owner: ChangeOwner, signal?: AbortSignal) {
  await verifyBatchEdit(input, owner.verifyWorkspaceTarget, signal);
  const binding = input.binding!;
  return runProjectChanges({ grantId: input.grantId, cwd: binding.cwd }, binding.files.map((file, index) => ({
    path: file.path, action: "write",
    apply: async () => {
      const saved = await applyProjectEdit({ ...input.changes[index], path: file.path, grantId: input.grantId, binding: file }, signal,
        { ...owner, requireRecovery: true });
      return saved.fileChanges.files.map(change => ({ ...change, after: { ...change.after, hash: saved.hash } }));
    },
  })), owner, signal);
}
