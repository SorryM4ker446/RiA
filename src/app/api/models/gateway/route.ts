import { NextRequest } from "next/server";
import { z } from "zod";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { createApiErrorResponse } from "@/lib/server/api-error";
import { readJsonBody } from "@/lib/server/request-body";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { protectDataOperation } from "@/lib/server/data-operations";
import { gatewayCatalog, resolveGatewayDraft } from "@/lib/models/providers/gateway";
import { checkGateway } from "@/lib/models/providers/gateway-checks";
import { openAIChatCapabilities } from "@/lib/models/providers/openai";
import { supportsOpenAIEmbedding, supportsOpenAIImage } from "@/lib/models/providers/openai-media";
import { CatalogFetchError } from "@/lib/models/providers/types";
import { describeProviderStatus, providerStatusOf, insufficientQuota } from "@/lib/models/provider-errors";
import { setupServerProxy } from "@/lib/server/proxy";
import { t } from "@/lib/locale";
import { modelProviders, providerIds, supportsDirectProbe, type GatewayDraft } from "../../../../../electron/model-providers";

const request = z.strictObject({
  action: z.enum(["catalog", "test", "image", "edit", "embedding"]),
  providerId: z.enum(providerIds.filter(supportsDirectProbe)).optional(),
  draft: z.custom<GatewayDraft>(row => !!row && typeof row === "object" && !Array.isArray(row)),
});

function reply(payload: object, status = 200) {
  return Response.json(payload, { status, headers: { "Cache-Control": "private, no-store" } });
}

export const POST = protectDataOperation(async (req: NextRequest) => {
  let body;
  try {
    await requireLocalWorkspace(req);
    enforceRateLimit("modelCatalog");
    if (process.env.APP_RUNTIME !== "desktop" && process.env.APP_RUNTIME !== "test") return reply({}, 403);
    body = request.parse(await readJsonBody(req, 16 * 1024));
  } catch (error) { return createApiErrorResponse(error, t("settings.gateway.failed")); }

  const { draft, action, providerId } = body;
  const invalid = () => reply({ error: t("settings.gateway.failed") }, 400);
  const official = providerId && modelProviders[providerId];
  if (official && (draft.id || draft.baseURL !== official.baseURL || draft.protocol !== official.protocol)) return invalid();
  const mode = action === "image" || action === "edit" ? "image" : action === "embedding" ? "embedding" : "chat";
  if (official && action !== "catalog" && !official.modes.some(value => value === mode)) return invalid();
  const connection = resolveGatewayDraft(official ? { ...draft, apiKey: draft.apiKey || process.env[official.apiKeyEnv]?.trim() } : draft);
  if (!connection) return invalid();
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(action === "catalog" ? 15000 : 120000)]);
  try {
    setupServerProxy();
    if (action === "catalog") {
      const { models } = await gatewayCatalog(connection, signal);
      const ids = models.map(model => model.modelId);
      if (providerId === "openai") return reply({
        models: ids.filter(openAIChatCapabilities), imageModels: ids.filter(supportsOpenAIImage),
        embeddingModels: ids.filter(supportsOpenAIEmbedding),
      });
      return reply({ models: ids });
    }
    const id = action === "test" ? connection.modelId : action === "embedding" ? connection.embeddingModelId : connection.imageModelId;
    if (!id) return invalid();
    if (providerId === "openai") {
      const supported = action === "test" ? openAIChatCapabilities(id)
        : action === "embedding" ? supportsOpenAIEmbedding(id) : supportsOpenAIImage(id);
      if (!supported) return reply({ error: t("settings.gateway.unsupportedModel") });
    }
    return reply(await checkGateway(connection, id, action, signal, providerId));
  } catch (error) {
    // Upstream errors can include a request, credentials or a private URL.
    if (error instanceof CatalogFetchError) {
      if (error.reason === "unauthorized") return reply({ error: t("lib.models.catalogUnauthorized") });
      if (error.detail === "429") return reply({ error: describeProviderStatus(429, connection.name).message });
      return reply({ error: t("lib.models.catalogReadFailed") });
    }
    const status = insufficientQuota(error) ? 402 : providerStatusOf(error);
    return reply({ error: status ? describeProviderStatus(status, connection.name).message : t("settings.gateway.failed") });
  }
});
