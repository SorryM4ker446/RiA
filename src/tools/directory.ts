import { isModelModeAvailable, libraryModel, modelAccessIssue, savedLibraryModel, type ModelRef } from "@/lib/models/preferences-schema";
import type { Extension } from "@prisma/client";
import { db } from "@/db";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { getModelPreferences, modelInLibrary } from "@/lib/models/preferences";
import { getModelProvider } from "@/lib/models/providers";
import { imageModelUnavailable } from "@/lib/media/limits";
import { activeSkillPackages } from "@/lib/plugins/store";
import { settingsHref } from "@/lib/settings/sections";
import { terminalRuntimeAllowed } from "@/lib/terminal/schema";
import { localProcessConnectionsAllowed } from "@/lib/extensions/connection-config";
import { credentialEncryptionAvailable, decryptCredentials } from "@/lib/extensions/secrets";
import { extensionCallSchema, extensionToolsSchema, externalToolId, extensionIdFromTool, EXTENSION_LIMITS, matchesExtensionBinding, type ExtensionTool } from "@/lib/extensions/schema";
import { resolveSearchRoute, searchConfigured } from "./definitions/search-route";
import { builtinIds, builtinSpecs, getBuiltinSpec } from "./specs";
import { EXTERNAL_FILE_DISCOVERY, EXTERNAL_FILE_TOOLS, TERMINAL_COMPANION_TOOLS } from "./terminal-companions";
import type { AnyToolDescriptor, PublicToolCatalogItem, ToolAvailability, ToolAvailabilityReason, ToolMode, ToolSpec } from "./types";

const available: ToolAvailability = { available: true, reason: null, configEntry: null };
const unavailable = (reason: ToolAvailabilityReason): ToolAvailability => ({ available: false, reason, configEntry: settingsHref("extensions") });
type OwnedExtension = Extension & { plugin?: { enabled: boolean } | null };
function connectionAvailability(row: OwnedExtension): ToolAvailability {
  if (!row.enabled) return unavailable("disabled");
  if (row.pluginId && !row.plugin?.enabled) return unavailable("disabled");
  if (row.kind === "mcp-stdio" && !localProcessConnectionsAllowed()) return unavailable("disabled");
  if (row.testedRevision !== row.revision) return unavailable("notTested");
  if (row.credentials && !credentialEncryptionAvailable()) return unavailable("notConfigured");
  if (row.credentials) { try { decryptCredentials(row.id, row.credentials); } catch { return unavailable("notConfigured"); } }
  return available;
}

function toolStatus(connection: ToolAvailability, enabled: boolean): ToolAvailability {
  return connection.available && !enabled ? unavailable("toolDisabled") : connection;
}

export function extensionAvailability(row: OwnedExtension, name: string): ToolAvailability {
  const status = connectionAvailability(row);
  if (!status.available) return status;
  return toolStatus(status, extensionToolsSchema.parse(row.tools).some(tool => tool.name === name && tool.enabled));
}

async function activeGrant() {
  return db.directoryGrant.count({ where: { revokedAt: null } });
}

export async function builtinToolAvailability(toolId: string, modelRef?: ModelRef, hasGrant = activeGrant): Promise<ToolAvailability> {
  if (EXTERNAL_FILE_TOOLS.has(toolId) || toolId === EXTERNAL_FILE_DISCOVERY) {
    return terminalRuntimeAllowed() ? { available: true, reason: null, configEntry: null } : { available: false, reason: "notConfigured", configEntry: settingsHref("files") };
  }
  if (toolId === "runTerminalCommand" || TERMINAL_COMPANION_TOOLS.has(toolId)) {
    // A granted folder is one the model may work in, terminal included.
    const enabled = terminalRuntimeAllowed() && await hasGrant();
    return enabled ? { available: true, reason: null, configEntry: null } : { available: false, reason: "notConfigured", configEntry: settingsHref("files") };
  }
  if (toolId === "readPluginSkill") {
    // Any active skill can be loaded on demand, so the prompt only needs its index.
    return (await activeSkillPackages()).length ? { available: true, reason: null, configEntry: null } : { available: false, reason: "disabled", configEntry: settingsHref("extensions") };
  }
  if (toolId === "generateImage") {
    // The default image model, as the image mode uses it, from a provider with a key.
    const preferences = await getModelPreferences();
    const { model, fallback } = preferences.image;
    const primary = libraryModel(preferences, "image", model);
    const unavailable = (item: typeof primary) => item && imageModelUnavailable(item.imageConstraints, item.endpointImageInput);
    const candidate = unavailable(primary) ? libraryModel(preferences, "image", fallback) : primary;
    const ready = Boolean(candidate && !unavailable(candidate) && getModelProvider(candidate.providerId).isConfigured());
    return ready ? { available: true, reason: null, configEntry: null } : { available: false, reason: "notConfigured", configEntry: settingsHref("models") };
  }
  if (toolId === "webSearch") {
    // Only the unscoped catalog may advertise search based on credentials alone.
    const model = modelRef && savedLibraryModel(await getModelPreferences(), "chat", modelRef);
    if (modelRef ? !resolveSearchRoute(model) : !searchConfigured()) {
      const configured = modelRef && modelAccessIssue(model, "chat") !== "key" && getModelProvider(modelRef.providerId).isConfigured();
      return { available: false, reason: "notConfigured", configEntry: settingsHref(configured ? "models" : "services") };
    }
  }
  return available;
}

export async function resolveExtensionTool(id: string) {
  const connectionId = extensionIdFromTool(id);
  if (!connectionId) return null;
  const row = await db.extension.findUnique({ where: { id: connectionId }, include: { plugin: { select: { enabled: true } } } });
  const definition = row && extensionToolsSchema.parse(row.tools).find(tool => externalToolId(row.id, tool.name) === id);
  return row && definition ? { row, definition } : null;
}

/** Initial request validation reads one connection snapshot. The tool checks
 * its revision again before the batch is claimed and before contacting it. */
export async function isCurrentExtensionCall(id: string, input: unknown) {
  const found = await resolveExtensionTool(id);
  if (!found?.definition.enabled || !connectionAvailability(found.row).available) return false;
  const parsed = extensionCallSchema(found.definition).safeParse(input);
  return parsed.success && matchesExtensionBinding(parsed.data, found.row);
}

type Listing = Pick<ToolSpec, "displayName" | "description" | "modeSupport" | "surface" | "resultBudget" | "approval" | "requiresApproval">
  & { id: string; extensionId?: string; extensionName?: string; extensionRevision?: number };

export function extensionListing(row: Extension, definition: ExtensionTool) {
  return {
    id: externalToolId(row.id, definition.name), extensionId: row.id, extensionRevision: row.revision,
    displayName: `${row.name} · ${definition.name}`, description: definition.description,
    modeSupport: ["chat"], extensionName: row.name, approval: "external",
    surface: { category: "extension", user: { run: "model", hint: t("tools.extension.hint") }, template: "selectable" },
  } satisfies Listing;
}

/** Registration survives disabling a connection. It grants no permission to run it. */
export async function resolveToolListing(id: string): Promise<Listing | null> {
  const spec = getBuiltinSpec(id);
  if (spec) return { id, ...spec };
  const found = await resolveExtensionTool(id);
  return found && extensionListing(found.row, found.definition);
}

export async function toolAvailability(id: string, modelRef?: ModelRef): Promise<ToolAvailability> {
  if (getBuiltinSpec(id)) return builtinToolAvailability(id, modelRef);
  const found = await resolveExtensionTool(id);
  return found ? toolStatus(connectionAvailability(found.row), found.definition.enabled) : unavailable("disabled");
}

export function unavailabilityError(reason: ToolAvailabilityReason, toolId?: string): ApiError {
  return new ApiError({ code: "CONFIGURATION_ERROR", message: reason === "noDirectoryGranted" ? t("lib.tools.localFilesNotGranted") : reason === "notConfigured" ? (toolId && toolId !== "webSearch" ? t("server.extension.credentialsUnavailable") : t("lib.tools.webSearchNotConfigured")) : t("server.extension.notEnabled") });
}
export async function assertToolConfiguration(id: string) {
  const status = await toolAvailability(id);
  if (!status.available) throw unavailabilityError(status.reason ?? "notConfigured", id);
}
export async function isToolSupportedInMode(id: string, mode: ToolMode) { return (await resolveToolListing(id))?.modeSupport.includes(mode) ?? false; }
export async function skipReasonFor(id: string, error: unknown) {
  const status = await toolAvailability(id);
  if (!status.available) return status.reason ?? "notConfigured";
  if (error instanceof ApiError && ["TIMEOUT", "RATE_LIMITED", "UPSTREAM_FAILED", "SERVICE_UNAVAILABLE"].includes(error.code)) return "temporarilyUnavailable" as const;
  return null;
}

export async function listPublicToolCatalog(mode?: ToolMode, modelRef?: ModelRef): Promise<PublicToolCatalogItem[]> {
  const entries = await registryEntries(mode, modelRef);
  return [
    ...(!mode || mode === "chat" ? [await toolCallingEntry(modelRef)] : []),
    ...entries.map(({ tool, status }) => ({
      ...status, id: tool.id, displayName: tool.displayName, description: tool.description,
      modeSupport: tool.modeSupport, surface: tool.surface, requiresApproval: Boolean(tool.approval || tool.requiresApproval),
      resultBudget: tool.resultBudget, extensionId: tool.extensionId, extensionName: tool.extensionName,
    })),
  ];
}

/**
 * The model's ability to call tools at all, listed with what depends on it. It is
 * not a tool the model is handed, so it lives only in this catalog: everything the
 * model is actually offered comes from the registry below. The model is chosen per
 * conversation, so without one named this says whether any chat model can do it.
 */
async function toolCallingEntry(modelRef?: ModelRef): Promise<PublicToolCatalogItem> {
  const supported = modelRef
    ? (await modelInLibrary("chat", modelRef))?.supportsTools === true
    : (await getModelPreferences()).library.some(model => isModelModeAvailable(model, "chat") && model.supportsTools);
  return { id: "toolCalling", displayName: t("tools.toolCalling.displayName"), description: t("tools.toolCalling.description"), modeSupport: ["chat"],
    surface: { category: "context", user: null, template: "always" }, requiresApproval: false,
    ...(supported ? available : { available: false, reason: "notConfigured" as const, configEntry: settingsHref("models") }) };
}

export type RegistryFilter = {
  builtinsOnly: boolean;
  allows(tool: Pick<AnyToolDescriptor, "id" | "extensionId" | "extensionRevision">): boolean;
};

type RegistryEntry = { tool: Listing; status: ToolAvailability; extension?: { row: Extension; definition: ExtensionTool } };

/** Enumerate once per request. Never share permission checks across requests or with execution. */
export async function registryEntries(mode?: ToolMode, modelRef?: ModelRef, filter?: RegistryFilter): Promise<RegistryEntry[]> {
  const builtins = builtinIds(mode).filter(id => !filter || filter.allows({ id }));
  let grant: ReturnType<typeof activeGrant> | undefined;
  const hasGrant = () => (grant ??= activeGrant());
  const [statuses, rows] = await Promise.all([
    Promise.all(builtins.map(id => builtinToolAvailability(id, modelRef, hasGrant))),
    filter?.builtinsOnly || (mode && mode !== "chat") ? [] : db.extension.findMany({
      include: { plugin: { select: { enabled: true } } }, orderBy: { id: "asc" }, take: EXTENSION_LIMITS.connections,
    }),
  ]);
  const entries: RegistryEntry[] = builtins.map((id, index) => ({ tool: { id, ...builtinSpecs[id] }, status: statuses[index] }));
  for (const row of rows) {
    const definitions = extensionToolsSchema.parse(row.tools);
    let connection: ToolAvailability | undefined;
    for (const definition of definitions) {
      const tool = extensionListing(row, definition);
      if (filter && !filter.allows(tool)) continue;
      connection ??= connectionAvailability(row);
      entries.push({ tool, status: toolStatus(connection, definition.enabled), extension: { row, definition } });
    }
  }
  return entries;
}
