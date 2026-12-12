import { z } from "zod";

export const workspaceReferenceLimit = 4;
export const workspaceReferenceSchema = z.strictObject({
  path: z.string().min(1).max(4000),
  kind: z.enum(["file", "directory"]),
  grantId: z.string().min(1).max(200),
  revision: z.iso.datetime(),
  version: z.string().min(1).max(200).optional(),
});
export const workspaceReferencesSchema = z.array(workspaceReferenceSchema).max(workspaceReferenceLimit);
export type WorkspaceReference = z.infer<typeof workspaceReferenceSchema>;
export const workspaceReferenceText = (path: string) => `@${JSON.stringify(path)}`;

export function readWorkspaceReferences(metadata: unknown, text?: string) {
  const refs = workspaceReferencesSchema.safeParse((metadata as { workspaceReferences?: unknown } | null)?.workspaceReferences).data;
  return text === undefined ? refs : refs?.filter(ref => text.includes(workspaceReferenceText(ref.path)));
}
