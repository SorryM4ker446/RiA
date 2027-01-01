import { createAnthropic } from "@ai-sdk/anthropic";
import { wrapLanguageModel } from "ai";
import { z } from "zod";
import { tf } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { modelProviders } from "../../../../electron/model-providers";
import { fetchPagedCatalog } from "./catalog-http";
import { messagesStreamError } from "./messages-failure";
import { anthropicToolHistory } from "./anthropic-replay";
import { checkEventStreamStart, withChatFailures } from "./chat-failure";
import { closestEffort } from "./reasoning-effort";
import { CatalogFetchError, type CatalogModel, type ModelProvider } from "./types";

const { apiKeyEnv, displayName, baseURL } = modelProviders.anthropic;
export { baseURL as anthropicBaseURL };
const apiKey = () => process.env[apiKeyEnv]?.trim();
const modelId = z.string().max(200).regex(/^[a-zA-Z0-9][\w.-]*$/);
const capability = z.object({ supported: z.boolean() });
const effortLevels = ["low", "medium", "high", "xhigh", "max"] as const;
const listedModel = z.object({
  type: z.literal("model"),
  id: modelId,
  display_name: z.string().trim().max(240).nullish(),
  lifecycle: z.enum(["active", "deprecated"]).optional(),
  max_input_tokens: z.number().int().nonnegative().nullish(),
  max_tokens: z.number().int().nonnegative().nullish(),
  capabilities: z.object({
    image_input: capability.optional(),
    server_tools: z.object({
      supported: z.boolean().optional(), web_search: capability.nullish(),
    }).nullish(),
    effort: capability.extend({
      low: capability.optional(), medium: capability.optional(), high: capability.optional(),
      xhigh: capability.optional(), max: capability.optional(),
    }).optional(),
    thinking: capability.extend({
      types: z.object({ disabled: capability.optional(), adaptive: capability.optional() }).optional(),
    }).optional(),
  }).nullish(),
});
const page = z.object({
  data: z.array(z.unknown()).max(1000),
  has_more: z.boolean(),
  last_id: modelId.nullish(),
});

// All current Claude models support client tools. The list reports image input
// and limits separately, and "server_tools" describes Anthropic-hosted tools.
// https://platform.claude.com/docs/en/models/overview
function chatModel(row: z.infer<typeof listedModel>): CatalogModel {
  const imageInput = row.capabilities?.image_input?.supported;
  const serverTools = row.capabilities?.server_tools;
  const search = serverTools?.supported === false ? false : serverTools?.web_search?.supported;
  const thinking = row.capabilities?.thinking;
  const canDisable = thinking?.types?.disabled?.supported;
  const adaptive = thinking?.types?.adaptive?.supported;
  const effort = row.capabilities?.effort;
  const efforts = effort?.supported ? effortLevels.filter(level => effort[level]?.supported) : [];
  return {
    providerId: "anthropic",
    modelId: row.id,
    name: row.display_name || row.id,
    description: "",
    modes: ["chat"],
    outputs: ["text"],
    supportsTools: true,
    supportsImageInput: imageInput === true,
    ...(imageInput !== undefined && { providerSupportsImageInput: imageInput }),
    endpointImageInput: null,
    providerSearch: false,
    ...(search !== undefined && { supportsWebSearch: search }),
    ...(thinking?.supported === false ? { reasoning: null }
      : canDisable !== undefined && { reasoning: {
        mandatory: !canDisable, ...(adaptive !== undefined && { adaptive }), ...(efforts.length ? { efforts } : {}),
      } }),
    contextLength: row.max_input_tokens || null,
    maxOutputTokens: row.max_tokens || null,
    pricing: {},
  };
}

export function createMessagesModel(id: string, key: string, address: string = baseURL) {
  const model = createAnthropic({
    apiKey: key, baseURL: address,
    fetch: async (input, init) => checkEventStreamStart(await fetch(input, { ...init, redirect: "error", cache: "no-store" }), "messages"),
  }).messages(id);
  return wrapLanguageModel({ model: withChatFailures(model, modelProviders.anthropic), middleware: {
    specificationVersion: "v3",
    async wrapStream({ doStream }) {
      try { return await doStream(); }
      catch (error) { throw messagesStreamError(error); }
    },
  } });
}

function fetchAnthropicCatalog(key: string, signal: AbortSignal) {
  return fetchPagedCatalog({
    url: new URL(`${baseURL}/models?limit=1000`), apiKey: key, protocol: modelProviders.anthropic.protocol, signal, page,
    model(value) {
      const row = listedModel.safeParse(value);
      return row.success ? chatModel(row.data) : null;
    },
  });
}

export const anthropicProvider = {
  id: "anthropic",
  displayName,
  protocol: modelProviders.anthropic.protocol,
  createToolHistory: anthropicToolHistory,
  offeredModes: modelProviders.anthropic.modes,
  isConfigured: () => Boolean(apiKey()),
  isTrustedModelId: value => modelId.safeParse(value).success,
  reasoningOptions(preference, model) {
    const capability = model?.reasoning;
    if (!capability) return;
    if (!preference.enabled) return capability.mandatory ? undefined : { anthropic: { thinking: { type: "disabled" } } };
    if (!preference.effort) return;
    // Effort alone does not enable thinking on opt-in models such as Sonnet 4.6.
    // Preserve the model default unless the user chose an explicit effort.
    const offered = capability.efforts?.filter(level => effortLevels.some(value => value === level));
    if (capability.adaptive || offered?.length) return { anthropic: {
      ...(capability.adaptive && { thinking: { type: "adaptive" } }),
      ...(offered?.length && { effort: closestEffort(preference.effort, offered) }),
    } };
  },
  async fetchCatalog(_mode, signal) {
    const key = apiKey();
    if (!key) throw new CatalogFetchError("unauthorized");
    return fetchAnthropicCatalog(key, signal);
  },
  createProbe: key => ({
    fetchCatalog: signal => fetchAnthropicCatalog(key, signal),
    supportsModel: (id, mode) => mode === "chat" && modelId.safeParse(id).success,
    createChatModel: id => createMessagesModel(id, key),
  }),
  createChatModel(id) {
    const key = apiKey();
    if (!key) throw new ApiError({ code: "CONFIGURATION_ERROR", message: tf("lib.chat.providerKeyMissing", { provider: displayName }), details: { fix: "apiKeys" } });
    return createMessagesModel(id, key);
  },
} satisfies ModelProvider;
