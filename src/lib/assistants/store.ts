import { db } from "@/db";
import { ApiError } from "@/lib/server/api-error";
import { modelForCall, readPreferences } from "@/lib/models/preferences";
import { modelRefKey, savedLibraryModel } from "@/lib/models/preferences-schema";
import { resolveToolListing } from "@/tools/directory";
import { assistantConfigSchema, isDefaultAssistantId, type AssistantConfig, type AssistantTemplate, type AssistantSnapshot } from "./schema";
import { DEFAULT_ASSISTANTS } from "./defaults";
import type { Prisma } from "@prisma/client";

import { t } from "@/lib/locale";
const CUSTOM_TEMPLATE_LIMIT = 50;
const defaultOrder = DEFAULT_ASSISTANTS.map(template => template.id);

/** The defaults first, in their usual order, then the user's own templates, newest first. */
export async function listAssistants(): Promise<AssistantTemplate[]> {
  const rows = await db.assistantTemplate.findMany({ orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: CUSTOM_TEMPLATE_LIMIT + defaultOrder.length });
  const templates = rows.map(row => ({ id: row.id, revision: row.revision, builtin: isDefaultAssistantId(row.id), config: assistantConfigSchema.parse(row.config) }));
  const rank = (template: AssistantTemplate) => template.builtin ? defaultOrder.indexOf(template.id) : defaultOrder.length;
  return templates.map((template, index) => ({ template, index })).sort((a, b) => rank(a.template) - rank(b.template) || a.index - b.index).map(entry => entry.template);
}
export async function resolveAssistant(id: string, tx: Prisma.TransactionClient = db): Promise<AssistantSnapshot> {
  const row = await tx.assistantTemplate.findUnique({ where: { id } });
  if (!row) throw new ApiError({ code: "NOT_FOUND", message: t("errors.assistantTemplateDoesNotExistOrWasDeleted") });
  const config = assistantConfigSchema.parse(row.config);
  if (config.model && !modelForCall(await readPreferences(tx), "chat", config.model)) throw new ApiError({ code: "CONFIGURATION_ERROR", message: t("errors.theTemplateSAssignedModelWasRemovedUpdate") });
  return { ...config, templateId: row.id, templateRevision: row.revision };
}
export async function saveAssistant(input: AssistantConfig, id?: string, revision?: number) {
  const config = assistantConfigSchema.parse(input);
  if ((await Promise.all(config.tools.map(resolveToolListing))).some(tool => !tool)) throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.theTemplateContainsUnsupportedTools") });
  return db.$transaction(async tx => {
    const row = id ? await tx.assistantTemplate.findUnique({ where: { id } }) : null;
    if (id && !row) throw new ApiError({ code: "NOT_FOUND", message: t("errors.assistantTemplateDoesNotExistOrWasDeleted") });
    if (config.model) {
      const previous = row && assistantConfigSchema.parse(row.config).model;
      const lookup = previous && modelRefKey(previous) === modelRefKey(config.model) ? savedLibraryModel : modelForCall;
      if (!lookup(await readPreferences(tx), "chat", config.model)) throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.onlyChatModelsAlreadyInYourLibraryCan") });
    }
    if (id) {
      const changed = await tx.assistantTemplate.updateMany({ where: { id, revision }, data: { config, revision: { increment: 1 } } });
      if (!changed.count) throw new ApiError({ code: "CONFLICT", message: t("errors.theTemplateWasChangedByAnotherOperationRefresh") });
      return tx.assistantTemplate.findUniqueOrThrow({ where: { id } });
    }
    // The defaults do not use up room for the user's own templates.
    if (await tx.assistantTemplate.count({ where: { NOT: { id: { startsWith: "builtin_" } } } }) >= CUSTOM_TEMPLATE_LIMIT) throw new ApiError({ code: "CONFLICT", message: t("errors.upTo50CustomAssistantTemplatesCanBe") });
    return tx.assistantTemplate.create({ data: { config } });
  });
}
/**
 * Restores missing defaults at their current shipped revision.
 */
export async function restoreDefaultAssistants() {
  return db.$transaction(async tx => {
    const present = new Set((await tx.assistantTemplate.findMany({ where: { id: { in: defaultOrder } }, select: { id: true } })).map(row => row.id));
    const missing = DEFAULT_ASSISTANTS.filter(template => !present.has(template.id));
    for (const template of missing) await tx.assistantTemplate.create({ data: { id: template.id, config: template.config, revision: template.revision } });
    return missing.map(template => template.id);
  });
}
