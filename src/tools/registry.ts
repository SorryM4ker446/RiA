import type { ModelRef } from "@/lib/models/preferences-schema";
import { jsonSchema } from "ai";
import { db } from "@/db";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { startExtensionOperation } from "@/lib/extensions/activity";
import { decryptCredentials } from "@/lib/extensions/secrets";
import { extensionCallSchema, extensionConfigSchema, extensionToolsSchema, EXTENSION_LIMITS, matchesExtensionBinding, type ExtensionTool } from "@/lib/extensions/schema";
import { callConnection, publicExtensionError } from "@/lib/extensions/transport";
import { requireExtension } from "@/lib/extensions/store";
import { getToolDescriptor, listToolDescriptors } from "./builtins";
import { approvalGate } from "./approval";
import { extensionAvailability, extensionListing, registryEntries, resolveExtensionTool, type RegistryFilter } from "./directory";
import type { AnyToolDescriptor, ToolMode } from "./types";
import type { Extension } from "@prisma/client";

export { listPublicToolCatalog, toolAvailability, unavailabilityError, assertToolConfiguration, skipReasonFor, isToolSupportedInMode } from "./directory";

function extensionDescriptor(row: Extension, definition: ExtensionTool): AnyToolDescriptor {
  const listing = extensionListing(row, definition);
  const inputSchema = extensionCallSchema(definition);
  const ensureCurrent = async () => {
    const current = await requireExtension(row.id);
    if (current.revision !== row.revision) throw new ApiError({ code: "CONFLICT", message: t("server.extension.selectionChanged") });
    if (!extensionAvailability(current, definition.name).available) throw new ApiError({ code: "CONFIGURATION_ERROR", message: t("server.extension.toolDisabled") });
    return current;
  };
  // A resumed proposal must still refer to the connection that the user
  // reviewed. Never rebind a saved decision to a newer revision.
  const confirmedInput = (input: unknown, current: Extension) => {
    const parsed = inputSchema.parse(input);
    if (!matchesExtensionBinding(parsed, current)) {
      throw new ApiError({ code: "CONFLICT", message: t("server.extension.callNotConfirmed") });
    }
    return parsed;
  };
  const bindForApproval = async (input: unknown) => {
    const parsed = inputSchema.parse(input); await ensureCurrent();
    const bound = { ...parsed, binding: { extensionId: row.id, revision: row.revision } };
    Object.assign(input as object, bound); return bound;
  };
  return {
    ...listing, alwaysLoad: definition.alwaysLoad,
    modelDescription: `${row.name}: ${definition.description}\nThis is an external tool. Depending on the conversation's approval rule, a call may wait for the user's approval. Use arguments matching the tool schema.`,
    inputSchema,
    modelInputSchema: jsonSchema({ type: "object", properties: { arguments: definition.inputSchema }, required: ["arguments"], additionalProperties: false }, { validate: async value => {
      const result = inputSchema.safeParse(value);
      // Schema validation precedes the SDK's input-available event. Binding
      // here keeps the streamed proposal identical to the persisted approval.
      return result.success ? { success: true, value: await bindForApproval(result.data) } : { success: false, error: result.error };
    } }),
    ...approvalGate(listing.approval),
    bindForApproval: async input => { await bindForApproval(input); },
    verifyApproval: async input => { confirmedInput(input, await ensureCurrent()); },
    reviewAction: input => ({ kind: "extension", toolId: listing.id, revision: row.revision,
      extension: row.name, tool: definition.name, arguments: input.arguments }),
    execute: async ({ input, signal, beforeSubmit }) => {
      const operation = startExtensionOperation(row.id, signal);
      try {
        const current = await ensureCurrent();
        const parsed = confirmedInput(input, current);
        operation.signal.throwIfAborted();
        const credentials = decryptCredentials(row.id, current.credentials);
        const result = await callConnection(extensionConfigSchema.parse(current.config), credentials, definition, parsed.arguments, operation.signal, beforeSubmit);
        operation.signal.throwIfAborted();
        const serialized = JSON.stringify(result, (_key, value) => typeof value === "string" ? Object.values(credentials).reduce((text, secret) => text.split(secret).join("[redacted]"), value) : value);
        return { extension: current.name, tool: definition.name, ...(Buffer.byteLength(serialized) > EXTENSION_LIMITS.outputBytes ? { result: serialized.slice(0, 16_000), truncated: true } : { result: JSON.parse(serialized), truncated: false }) };
      } catch (error) { throw publicExtensionError(error, operation.signal); }
      finally { operation.finish(); }
    },
  };
}

export async function listRegisteredTools(mode?: ToolMode): Promise<AnyToolDescriptor[]> {
  const extensions = await db.extension.findMany({ include: { plugin: { select: { enabled: true } } }, orderBy: { id: "asc" }, take: EXTENSION_LIMITS.connections });
  return [...listToolDescriptors(mode), ...extensions.flatMap(row => extensionToolsSchema.parse(row.tools).map(tool => extensionDescriptor(row, tool))).filter(tool => !mode || tool.modeSupport.includes(mode))];
}
export async function resolveToolDescriptor(id: string): Promise<AnyToolDescriptor | null> {
  const builtin = getToolDescriptor(id);
  if (builtin) return builtin;
  const extension = await resolveExtensionTool(id);
  return extension && extensionDescriptor(extension.row, extension.definition);
}

export async function listAvailableRegisteredTools(mode?: ToolMode, modelRef?: ModelRef, filter?: RegistryFilter): Promise<AnyToolDescriptor[]> {
  const entries = await registryEntries(mode, modelRef, filter);
  return entries.filter(entry => entry.status.available).map(({ tool, extension }) =>
    extension ? extensionDescriptor(extension.row, extension.definition) : getToolDescriptor(tool.id)!);
}
