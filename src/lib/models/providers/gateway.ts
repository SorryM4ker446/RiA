import { createMessagesModel } from "./anthropic";
import { chatCompletionResponse, withChatFailures } from "./chat-failure";
import { chatReceipt, emptyUsage } from "./chat-usage";
import { createOpenAICompatible, type OpenAICompatibleProviderSettings } from "@ai-sdk/openai-compatible";
import type { LanguageModelV3Usage } from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";
import { z } from "zod";
import {
  gatewayDraft, gatewayModelId, type GatewayChecks, type GatewayDraft, type GatewayId,
} from "../../../../electron/model-providers";
import type { LibraryMode } from "../preferences-schema";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { fetchPagedCatalog } from "./catalog-http";
import { createResponsesModel } from "./openai";
import { openAIEmbedding, openAIImage } from "./openai-media";
import { CatalogFetchError, type CatalogModel, type ModelProvider } from "./types";

type Connection = GatewayDraft & { apiKey: string };
type Saved = Connection & { id: GatewayId; revision: string; checksById: ReadonlyMap<string, GatewayChecks> };

// A desktop service receives one immutable configuration per launch. Index it
// once so resolving each library entry doesn't reparse every connection.
let snapshot: { source: string; connections: ReadonlyMap<GatewayId, Saved> } | undefined;

export function configuredGateways(): ReadonlyMap<GatewayId, Saved> {
  const desktop = process.env.APP_RUNTIME === "desktop" || process.env.APP_RUNTIME === "test";
  const source = desktop && process.env.RIA_MODEL_GATEWAYS || "[]";
  if (snapshot?.source === source) return snapshot.connections;
  let values: unknown;
  try { values = JSON.parse(source); }
  catch { throw new Error("Invalid desktop model connections"); }
  const connections = new Map<GatewayId, Saved>();
  if (Array.isArray(values)) for (const value of values) {
    const row = gatewayDraft(value);
    if (!row?.id || !row.revision) continue;
    // A locked or unreadable desktop key must not erase the connection.
    // Keep its name and revision so the owner can test a replacement.
    const { id, apiKey = "", revision } = row;
    if (connections.has(id)) throw new Error("Duplicate desktop model connection");
    const checksById = new Map(row.modelChecks?.map(item => [item.modelId, item.checks]));
    connections.set(id, { ...row, id, apiKey, revision, checksById });
  }
  snapshot = { source, connections };
  return connections;
}

export function resolveGatewayDraft(value: GatewayDraft): Connection | null {
  const draft = gatewayDraft(value);
  if (!draft) return null;
  const saved = draft.id && configuredGateways().get(draft.id);
  if (draft.id && (!saved || saved.revision !== draft.revision)) return null;
  const apiKey = draft.apiKey || (saved && saved.baseURL === draft.baseURL && saved.protocol === draft.protocol && saved.apiKey);
  if (!apiKey) return null;
  if (saved && (saved.baseURL !== draft.baseURL || saved.protocol !== draft.protocol)) {
    delete draft.id;
    delete draft.revision;
  }
  return { ...draft, apiKey };
}

// Keep the native OpenAI request dialect for the model families that the
// OpenAI SDK treated as reasoning models before we added compatible deltas.
// A gateway's own IDs (including namespaced aliases) retain its defaults.
function chatRequestBody(body: Record<string, unknown>) {
  const id = String(body.model);
  const gpt = /^gpt-(\d+)(\.\d+)?(?:-(.+))?$/.exec(id);
  const reasoning = /^o\d+(?:-|$)/.test(id) || (gpt && Number(gpt[1]) >= 5 && (gpt[2] || !gpt[3]?.startsWith("chat")));
  const { max_tokens, messages, ...rest } = body;
  if (Array.isArray(messages)) for (const message of messages) {
    if (reasoning && message.role === "system") message.role = "developer";
    if (message.role !== "assistant" || !message.tool_calls) continue;
    // The compatible SDK has already serialized valid JSON. Keep the
    // validation error in the tool result but replay only argument objects.
    for (const call of message.tool_calls) {
      if (!call.function.arguments?.trimStart().startsWith("{")) call.function.arguments = "{}";
    }
  }
  return reasoning ? { ...rest, messages, max_completion_tokens: max_tokens } : body;
}

// The compatible SDK leaves cache writes in raw usage. OpenAI includes
// them in the prompt total alongside cache reads and fresh input.
const chatUsage: NonNullable<OpenAICompatibleProviderSettings["convertUsage"]> = usage => {
  const measured = chatReceipt({ usage }) ?? emptyUsage();
  return { ...measured, raw: (usage ?? undefined) as LanguageModelV3Usage["raw"] };
};

export function gatewayChatModel({ protocol, apiKey, baseURL }: Connection, id: string) {
  const options = {
    apiKey, baseURL,
    fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, { ...init, redirect: "error", cache: "no-store" }),
  };
  if (protocol === "responses") return createResponsesModel(id, apiKey, baseURL);
  if (protocol === "chat-completions") {
    const gateway = createOpenAICompatible({ ...options, name: "ria-gateway", includeUsage: true,
      supportsStructuredOutputs: true, transformRequestBody: chatRequestBody, convertUsage: chatUsage,
      fetch: async (input, init) => chatCompletionResponse(await options.fetch(input, init), "gateway") });
    return withChatFailures(gateway.chatModel(id), { protocol });
  }
  return wrapLanguageModel({ model: createMessagesModel(id, apiKey, baseURL), middleware: {
    specificationVersion: "v3",
    transformParams: async ({ params }) => ({ ...params, providerOptions: { anthropic: { toolStreaming: false } } }),
  } });
}

/** Model construction shared by an unsaved test and the saved connection.
 * Library membership and capability checks apply to saved calls separately. */
export function gatewayModels(connection: Connection) {
  return {
    createChatModel: (id: string) => gatewayChatModel(connection, id),
    createImageModel: (id: string) => openAIImage(connection, id),
    createEmbeddingModel: (id: string) => openAIEmbedding(connection, id),
  };
}

export function gatewayCatalog(connection: Connection, signal: AbortSignal) {
  const { baseURL, apiKey, protocol } = connection;
  return fetchPagedCatalog({
    url: new URL(baseURL + "/models"), apiKey, protocol, signal,
    page: z.object({ data: z.array(z.unknown()).max(10000), has_more: z.boolean().optional(), last_id: z.string().max(512).nullish() }),
    model(value) {
      const id = (value as { id?: unknown } | null)?.id;
      if (!gatewayModelId(id)) return null;
      return { modelId: id };
    },
  });
}

export function offersGatewayModel(connection: Saved | undefined, id: string, mode: LibraryMode) {
  if (!connection) return false;
  if (mode === "image") return connection.imageModelId === id;
  if (mode === "embedding") return connection.embeddingModelId === id;
  // A directory may also list image-only and embedding-only models. An
  // explicit chat ID or its own successful check establishes dual use.
  const checks = connection.checksById.get(id);
  return connection.modelId === id || !!(checks?.basic && checks.stream)
    || (connection.imageModelId !== id && connection.embeddingModelId !== id);
}

export function gatewayRow(connection: Saved, modelId: string, mode: LibraryMode): CatalogModel {
  const checks = mode === "chat" ? connection.checksById.get(modelId) : undefined;
  const supportsTools = Boolean(checks?.stream && checks.tools && checks.result);
  return {
    providerId: connection.id, modelId,
    name: (connection.name + " · " + modelId).slice(0, 240), description: "",
    modes: [mode], outputs: [mode === "chat" ? "text" : mode], providerSearch: false,
    supportsTools,
    supportsWebSearch: false,
    supportsToolImageInput: supportsTools && connection.protocol !== "chat-completions" && checks?.toolImage === true,
    supportsImageInput: mode === "image" ? connection.imageEditing === true : checks?.image === true,
    endpointImageInput: mode === "image" ? connection.imageEditing ?? null : null,
    contextLength: null, pricing: {},
  };
}

export function gatewayProvider(id: GatewayId, connection = configuredGateways().get(id)): ModelProvider {
  const offeredModes: LibraryMode[] = ["chat"];
  if (connection?.imageModelId) offeredModes.push("image");
  if (connection?.embeddingModelId) offeredModes.push("embedding");
  function manualModels(mode: LibraryMode) {
    if (!connection) return [];
    const model = mode === "chat" ? connection.modelId : mode === "image" ? connection.imageModelId : connection.embeddingModelId;
    const ids = new Set(model ? [model] : []);
    if (mode === "chat") for (const [id, checks] of connection.checksById) {
      if (checks.basic && checks.stream) ids.add(id);
    }
    return Array.from(ids, id => gatewayRow(connection, id, mode));
  }
  function configured() {
    if (!connection?.apiKey) throw new ApiError({ code: "CONFIGURATION_ERROR", message: t("lib.models.providerNotConfigured") });
    return connection;
  }
  function forCall(id: string, mode: LibraryMode) {
    const current = configured();
    if (!offersGatewayModel(current, id, mode)) throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.models.notInCatalog") });
    return gatewayModels(current);
  }
  // Keep references to a removed connection readable, without granting a new target its credentials.
  return {
    id, displayName: connection?.name ?? id, revision: connection?.revision,
    protocol: connection?.protocol ?? "responses", offeredModes, manualModels,
    isConfigured: () => !!connection?.apiKey, isTrustedModelId: gatewayModelId,
    async fetchCatalog(mode, signal) {
      const current = configured();
      const manual = manualModels(mode);
      if (mode !== "chat") {
        if (!manual.length) throw new CatalogFetchError("emptyCatalog");
        return { models: manual, invalidRows: 0 };
      }
      const rows = await gatewayCatalog(current, signal);
      const models = rows.models.filter(row => offersGatewayModel(current, row.modelId, "chat"))
        .map(row => gatewayRow(current, row.modelId, mode));
      const listed = new Set(models.map(row => row.modelId));
      models.unshift(...manual.filter(row => !listed.has(row.modelId)).map(row => ({ ...row, unlisted: true as const })));
      return { models, invalidRows: rows.invalidRows };
    },
    createChatModel: model => forCall(model, "chat").createChatModel(model),
    probeImageInput: async model => model === connection?.imageModelId ? connection?.imageEditing ?? null : null,
    createImageModel: model => forCall(model, "image").createImageModel(model),
    createEmbeddingModel: model => forCall(model, "embedding").createEmbeddingModel(model),
  };
}
