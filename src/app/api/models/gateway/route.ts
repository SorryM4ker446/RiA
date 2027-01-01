import { NextRequest } from "next/server";
import { z } from "zod";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { ApiError, createApiErrorResponse } from "@/lib/server/api-error";
import { readJsonBody } from "@/lib/server/request-body";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { protectDataOperation } from "@/lib/server/data-operations";
import { resolveGatewayDraft } from "@/lib/models/providers/gateway";
import { checkGateway, currentProbeProvider, probeCatalog } from "@/lib/models/connection-probe";
import { catalogAccess } from "@/lib/models/access";
import { CatalogFetchError } from "@/lib/models/providers/types";
import { describeProviderError, describeProviderStatus, providerStatusOf, insufficientQuota, providerAccessFailure } from "@/lib/models/provider-errors";
import { setupServerProxy } from "@/lib/server/proxy";
import { t } from "@/lib/locale";
import { modelProviders, normalizeProviderApiKey, providerIds, supportsDirectProbe, type GatewayDraft } from "../../../../../electron/model-providers";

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
  const key = official ? normalizeProviderApiKey(draft.apiKey) : undefined;
  if (key === null) return invalid();
  const connection = resolveGatewayDraft(official ? { ...draft, apiKey: key ?? process.env[official.apiKeyEnv]?.trim() } : draft);
  if (!connection) return invalid();
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(action === "catalog" ? 15000 : 120000)]);
  const saved = action === "catalog" && currentProbeProvider(connection, providerId);
  const recordRefusal = saved ? catalogAccess(saved) : undefined;
  try {
    setupServerProxy();
    if (action === "catalog") return reply(await probeCatalog(connection, signal, providerId));
    const id = action === "test" ? connection.modelId : action === "embedding" ? connection.embeddingModelId : connection.imageModelId;
    if (!id) return invalid();
    return reply(await checkGateway(connection, id, action, signal, providerId));
  } catch (error) {
    // Upstream errors can include a request, credentials or a private URL.
    if (error instanceof CatalogFetchError) {
      if (error.rejectedKey) await recordRefusal?.();
      if (error.reason === "unauthorized") return reply({ error: t("lib.models.catalogUnauthorized") });
      if (error.detail === "429") return reply({ error: describeProviderStatus(429, connection.name).message });
      return reply({ error: t("lib.models.catalogReadFailed") });
    }
    if (error instanceof ApiError) return reply({ error: error.message });
    if (providerAccessFailure(error)) return reply({ error: describeProviderError(error, connection.name).message });
    const status = insufficientQuota(error) ? 402 : providerStatusOf(error);
    return reply({ error: status ? describeProviderStatus(status, connection.name).message : t("settings.gateway.failed") });
  }
});
