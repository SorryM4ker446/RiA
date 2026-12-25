import { createHash } from "node:crypto";
import { Ajv } from "ajv";
import { z } from "zod";
import { ApiError } from "@/lib/server/api-error";

import { externalInputSchema, externalToolIdPattern, type ExternalInput } from "./tool-input";
export { externalToolIdPattern, extensionIdSchema, bindingSchema, externalInputSchema, type ExternalInput } from "./tool-input";
import { t } from "@/lib/locale";
/**
 * Tools past what a request can carry in full are loaded on demand (src/tools/deferred.ts), so how many a
 * connection offers and how many are enabled is bounded only by the list of names that stands in for them.
 * Always-loaded tools are sent with every request, so they keep the count every model takes.
 */
export const EXTENSION_LIMITS = { connections: 20, tools: 256, enabledTools: 256, alwaysLoadTools: 32, schemaBytes: 16_384, responseBytes: 524_288, outputBytes: 32_768, timeoutMs: 20_000 } as const;
const ajv = new Ajv({ strict: false, allErrors: false, validateFormats: false, ownProperties: true, code: { optimize: false }, loopRequired: 20, loopEnum: 20 });

export function validateToolSchema(value: unknown) {
  const walk = (node: unknown, depth: number) => {
    if (depth > 16) throw new Error("Schema too deep");
    if (!node || typeof node !== "object") return;
    for (const [key, child] of Object.entries(node)) {
      if (["$ref", "$dynamicRef", "$recursiveRef", "pattern", "patternProperties"].includes(key)) throw new Error("Unsupported schema keyword");
      walk(child, depth + 1);
    }
  };
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || (value as { type?: unknown }).type !== "object") throw new Error();
    if (Buffer.byteLength(JSON.stringify(value)) > EXTENSION_LIMITS.schemaBytes) throw new Error();
    walk(value, 0);
    const validate = ajv.compile(value);
    ajv.removeSchema(value);
    return validate;
  } catch {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.toolParametersRequireAValidJSONSchemaObject") });
  }
}

export const inputSchemaSchema = z.record(z.string(), z.json()).superRefine((value, ctx) => {
  try { validateToolSchema(value); } catch { ctx.addIssue({ code: "custom", message: t("server.extension.unsupportedToolSchema") }); }
});
const endpoint = z.string().trim().max(2048).refine(value => {
  try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash && !url.search; } catch { return false; }
}, "Use an HTTP(S) URL without credentials, a query string or a fragment");
export const extensionConfigSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("mcp-http"), url: endpoint }),
  z.strictObject({ type: z.literal("mcp-stdio"), command: z.string().trim().min(1).max(2000), args: z.array(z.string().max(2000)).max(32).default([]), cwd: z.string().trim().min(1).max(2000), processPermission: z.literal(true) }),
  z.strictObject({ type: z.literal("http"), url: endpoint, method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]), description: z.string().trim().min(1).max(2000), inputSchema: inputSchemaSchema }),
]);
export type ExtensionConfig = z.infer<typeof extensionConfigSchema>;
export const credentialSchema = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/), z.string().min(1).max(4096)).refine(value => Object.keys(value).length <= 20);
export const saveExtensionSchema = z.strictObject({ name: z.string().trim().min(1).max(80), config: extensionConfigSchema, credentials: credentialSchema.optional(), clearCredentials: z.boolean().optional(), revision: z.number().int().positive().optional() });
export type SaveExtension = z.infer<typeof saveExtensionSchema>;
// `alwaysLoad`: sent to the model in full even when extension tools are loaded on demand.
export const extensionToolSchema = z.strictObject({ name: z.string().min(1).max(200), description: z.string().max(2000), inputSchema: inputSchemaSchema, enabled: z.boolean().default(false), alwaysLoad: z.boolean().default(false) });
export const extensionToolsSchema = z.array(extensionToolSchema).max(EXTENSION_LIMITS.tools).refine(tools => new Set(tools.map(tool => tool.name)).size === tools.length);
export type ExtensionTool = z.infer<typeof extensionToolSchema>;

/** Live calls also have to match the installed definition. Saved transcripts
 * use the stable envelope alone, including after a connection is removed. */
export function extensionCallSchema(definition: ExtensionTool) {
  const validate = validateToolSchema(definition.inputSchema);
  return externalInputSchema.superRefine((input, ctx) => {
    if (!validate(input.arguments)) ctx.addIssue({ code: "custom", path: ["arguments"], message: "Arguments do not match the extension tool schema" });
  });
}

export function matchesExtensionBinding(input: ExternalInput, connection: { id: string; revision: number }) {
  return input.binding?.extensionId === connection.id && input.binding.revision === connection.revision;
}

export const activationSchema = z.strictObject({ revision: z.number().int().positive(), enabled: z.boolean(), tools: z.array(z.string().min(1).max(200)).max(EXTENSION_LIMITS.tools), alwaysLoad: z.array(z.string().min(1).max(200)).max(EXTENSION_LIMITS.tools).optional() });
/** Which tools always load. A preference about what each request sends, not about what may run, so it leaves the revision alone. */
export const toolLoadingSchema = z.strictObject({ revision: z.number().int().positive(), alwaysLoad: z.array(z.string().min(1).max(200)).max(EXTENSION_LIMITS.tools) });
// Provider function names stay below 64 characters. The connection identity is
// reversible so resolving one tool never loads every connection's schemas.
export const externalToolId = (extensionId: string, name: string) => `ext${extensionId.replaceAll("-", "")}${createHash("sha256").update(name).digest("hex").slice(0, 24)}`;
export function extensionIdFromTool(id: string) {
  if (!externalToolIdPattern.test(id)) return null;
  const value = id.slice(3, 35);
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}
