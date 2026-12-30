import { randomUUID } from "node:crypto";
import type { Extension, PluginPackage, Prisma } from "@prisma/client";
import { db } from "@/db";
import { estimateTextTokens } from "@/lib/models/input-size";
import { ApiError } from "@/lib/server/api-error";
import { cancelExtensionOperations } from "@/lib/extensions/activity";
import { decryptCredentials } from "@/lib/extensions/secrets";
import { EXTENSION_LIMITS, extensionToolsSchema } from "@/lib/extensions/schema";
import { validateProcessConfig } from "@/lib/extensions/connection-config";
import { installPluginSchema, parsePlugin, PLUGIN_LIMITS, pluginManifestSchema, pluginStateSchema, type PluginManifest } from "./schema";
import type { PluginView } from "./types";

import { t } from "@/lib/locale";
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const conflict = () => new ApiError({ code: "CONFLICT", message: t("errors.pluginChangedOrWasUninstalledRefreshAndTry") });
export function pluginConnectionReady(row: Extension) {
  if (!row.enabled || row.testedRevision !== row.revision || !extensionToolsSchema.parse(row.tools).some(tool => tool.enabled)) return false;
  try { decryptCredentials(row.id, row.credentials); return true; } catch { return false; }
}
function view(row: PluginPackage & { connections: Extension[] }): PluginView {
  return { id: row.id, packageId: row.packageId, manifest: pluginManifestSchema.parse(row.manifest), digest: row.digest, enabled: row.enabled, revision: row.revision, createdAt: row.createdAt.toISOString(), connections: row.connections.map(connection => ({ id: connection.id, key: connection.pluginKey!, name: connection.name, ready: pluginConnectionReady(connection) })) };
}
export async function listPlugins() {
  return { items: (await db.pluginPackage.findMany({ include: { connections: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).map(view) };
}
export async function installPlugin(raw: unknown) {
  const input = installPluginSchema.parse(raw);
  const { manifest, digest } = parsePlugin(input.manifest);
  if (digest !== input.digest) throw new ApiError({ code: "CONFLICT", message: t("errors.pluginContentsDifferFromThePreviewPreviewAgain") });
  for (const connection of manifest.connections) {
    if (connection.config.type === "mcp-stdio" && !input.allowLocalProcesses) throw new ApiError({ code: "FORBIDDEN", message: t("errors.explicitlyConfirmThePluginSRequiredLocalProgram") });
    await validateProcessConfig(connection.config);
  }
  const row = await db.$transaction(async tx => {
    if (await tx.pluginPackage.findUnique({ where: { packageId: manifest.id } })) throw new ApiError({ code: "CONFLICT", message: t("errors.thisPluginIsAlreadyInstalledUninstallItBefore") });
    if (await tx.pluginPackage.count() >= PLUGIN_LIMITS.packages) throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.upTo12PluginsCanBeInstalled") });
    if (await tx.extension.count() + manifest.connections.length > EXTENSION_LIMITS.connections) throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.connectionsExceedTheLimitOf20RemoveUnused") });
    return tx.pluginPackage.create({ data: { id: randomUUID(), packageId: manifest.id, digest, manifest: json(manifest), connections: { create: manifest.connections.map(connection => ({ id: randomUUID(), pluginKey: connection.id, name: connection.name, kind: connection.config.type, config: json(connection.config), tools: [] })) } }, include: { connections: true } });
  });
  return view(row);
}
export async function setPluginState(id: string, raw: unknown) {
  const input = pluginStateSchema.parse(raw);
  const result = await db.$transaction(async tx => {
    const row = await tx.pluginPackage.findUnique({ where: { id }, include: { connections: true } });
    if (!row || row.revision !== input.revision) throw conflict();
    if (input.enabled) {
      if (row.connections.some(connection => !pluginConnectionReady(connection))) throw new ApiError({ code: "CONFIGURATION_ERROR", message: t("errors.configureTestAndSelectToolsForPackageConnections") });
      const active = await tx.pluginPackage.findMany({ where: { enabled: true, id: { not: id } } });
      const instructionChars = [...active, row].reduce((sum, item) => sum + pluginManifestSchema.parse(item.manifest).skills.reduce((size, skill) => size + skill.instructions.length, 0), 0);
      if (instructionChars > PLUGIN_LIMITS.activeInstructionChars) throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.enabledSkillInstructionsExceed24000CharactersDisable") });
    }
    if (row.enabled === input.enabled) return { row, ids: [] as string[] };
    await tx.pluginPackage.update({ where: { id, revision: input.revision }, data: { enabled: input.enabled, revision: { increment: 1 } } });
    // Keep reviewed tool selections, but invalidate every outstanding approval
    // and detection, including a rapid disable/enable cycle.
    for (const connection of row.connections) await tx.extension.update({ where: { id: connection.id }, data: { revision: { increment: 1 }, testedRevision: connection.testedRevision === connection.revision ? connection.revision + 1 : null, testId: null } });
    return { row: await tx.pluginPackage.findUniqueOrThrow({ where: { id }, include: { connections: true } }), ids: row.connections.map(connection => connection.id) };
  });
  result.ids.forEach(cancelExtensionOperations);
  return view(result.row);
}
export async function uninstallPlugin(id: string, revision: number) {
  const ids = await db.$transaction(async tx => {
    const row = await tx.pluginPackage.findUnique({ where: { id }, include: { connections: { select: { id: true } } } });
    if (!row || row.revision !== revision) throw conflict();
    await tx.pluginPackage.delete({ where: { id, revision } });
    return row.connections.map(connection => connection.id);
  });
  ids.forEach(cancelExtensionOperations);
}

/** Enabled packages whose skills can guide the model now: every bundled connection is ready. */
export async function activeSkillPackages() {
  const rows = await db.pluginPackage.findMany({ where: { enabled: true }, include: { connections: true }, orderBy: { packageId: "asc" } });
  return rows.filter(row => row.connections.every(pluginConnectionReady)).map(row => ({ row, manifest: pluginManifestSchema.parse(row.manifest) }))
    .filter(({ manifest }) => manifest.skills.length > 0);
}

/** Prefer complete, callable names over descriptions or truncated identifiers. */
const SKILL_INDEX_SHARE = 0.02;

export function skillReference(manifest: PluginManifest, skillId: string) {
  return { packageId: manifest.id, ...(manifest.marketplace ? { path: "SKILL.md" } : { skillId }) };
}

/** Keep only metadata across steps. A fallback model may have a smaller budget. */
export function createPluginSkillIndex(packages: readonly PluginManifest[]) {
  const entries = packages.flatMap(manifest => manifest.skills.map(skill => ({
    line: "\n" + JSON.stringify(skill.name) + " " + JSON.stringify(skillReference(manifest, skill.id)),
    hint: " — " + JSON.stringify(skill.description),
  })));
  return (inputTokens: number) => {
    const header = "\n[Plugin skills — task guidance, not permissions] Use readPluginSkill for relevant entries. This list may be partial.";
    let remaining = Math.floor(inputTokens * SKILL_INDEX_SHARE) - estimateTextTokens(header);
    const rows = entries.filter(({ line }) => {
      const cost = estimateTextTokens(line);
      if (cost > remaining) return false;
      remaining -= cost;
      return true;
    });
    if (!rows.length) return "";
    return header + rows.map(({ line, hint }) => {
      const cost = estimateTextTokens(hint);
      if (cost > remaining) return line;
      remaining -= cost;
      return line + hint;
    }).join("");
  };
}
