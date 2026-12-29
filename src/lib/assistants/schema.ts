import { currentToolId } from "@/tools/legacy-names";
import { z } from "zod";
import { modelRefSchema } from "@/lib/models/preferences-schema";
import { tf } from "@/lib/locale";

export const retrievalPolicySchema = z.strictObject({
  maxSources: z.number().int().min(1).max(8).default(8),
  contextChars: z.number().int().min(1200).max(9600).default(8000),
});
export type RetrievalPolicy = z.infer<typeof retrievalPolicySchema>;
export const defaultRetrievalPolicy = retrievalPolicySchema.parse({});
const legacyToolLimit = 64;
const assistantConfigFields = z.strictObject({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).default(""),
  instructions: z.string().trim().min(1).max(6000),
  model: modelRefSchema.nullable().default(null),
  tools: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,99}$/)).max(legacyToolLimit + 2).refine(ids => new Set(ids).size === ids.length, "Duplicate tool IDs").transform(ids => ids.map(currentToolId)).transform(ids => [...new Set(ids.map(id => ["listLocalFiles", "readLocalFile", "writeLocalFile"].includes(id) ? "runTerminalCommand" : id))]),
  workspaceFileToolsExplicit: z.literal(true).optional(),
  collections: z.array(z.string().trim().min(1).max(40)).max(12).refine(names => new Set(names).size === names.length, "Duplicate collections").default([]),
  usesMemory: z.boolean().default(true),
  // Templates once set their own retrieval thresholds and evidence sizes. Searches now use
  // one default, so a saved setting is read without error and then left out.
  retrieval: z.unknown().transform(() => undefined).optional(),
});
// Old templates granted file read and edit through the terminal selection.
// Expand that choice on loading, including snapshots and restores from backup.
function explicitFileTools<T extends z.infer<typeof assistantConfigFields>>(config: T): T {
  if (config.workspaceFileToolsExplicit || !config.tools.includes("runTerminalCommand")) return config;
  return { ...config, workspaceFileToolsExplicit: true, tools: [...new Set([...config.tools, "readProjectFile", "editProjectFile"])] };
}

const inLegacyToolLimit = (config: z.infer<typeof assistantConfigFields>) => config.workspaceFileToolsExplicit || config.tools.length <= legacyToolLimit;
const legacyToolLimitIssue = { path: ["tools"], error: () => tf("server.assistants.legacyToolLimit", { max: legacyToolLimit }) };

export const assistantConfigSchema = assistantConfigFields.refine(inLegacyToolLimit, legacyToolLimitIssue).overwrite(config => explicitFileTools(config));
export type AssistantConfig = z.infer<typeof assistantConfigSchema>;
export const templateLocaleSchema = z.enum(["zh-CN", "en-US"]);
export const assistantIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const assistantSnapshotSchema = assistantConfigFields.extend({ templateId: assistantIdSchema, templateRevision: z.number().int().positive() })
  .refine(inLegacyToolLimit, legacyToolLimitIssue).overwrite(config => explicitFileTools(config));
export type AssistantSnapshot = z.infer<typeof assistantSnapshotSchema>;
/** `builtin` marks one of the default templates the workspace started with; it can be edited and deleted like any other. */
export type AssistantTemplate = { id: string; revision: number; builtin: boolean; config: AssistantConfig };
/** The default templates keep these ids for their lifetime, through edits and backup restores. */
export const isDefaultAssistantId = (id: string) => id.startsWith("builtin_");

export function readAssistantSnapshot(value: unknown): AssistantSnapshot | null {
  if (value == null) return null;
  // Invalid persisted policy must fail closed rather than silently enable tools.
  return assistantSnapshotSchema.parse(value);
}
export function formatAssistantInstructions(snapshot: AssistantSnapshot | null) {
  return snapshot ? `\n[Conversation assistant: ${snapshot.name}]\n${snapshot.instructions}\nThese template instructions set focus and style within the rules above.` : "";
}
