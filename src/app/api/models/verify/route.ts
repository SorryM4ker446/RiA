import type { NextRequest } from "next/server";
import { z } from "zod";
import { resumeVerifiedEmbedding } from "@/lib/documents/auto-index";
import { t } from "@/lib/locale";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { libraryModes, modelRefSchema } from "@/lib/models/preferences-schema";
import { describeProviderFailure, providerNameOf } from "@/lib/models/provider-errors";
import { verifyModel } from "@/lib/models/verification";
import { createApiErrorResponse } from "@/lib/server/api-error";
import { protectDataOperation } from "@/lib/server/data-operations";
import { setupServerProxy } from "@/lib/server/proxy";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { readJsonBody } from "@/lib/server/request-body";

const request = z.strictObject({ model: modelRefSchema, mode: z.enum(libraryModes) });

export const POST = protectDataOperation(async (req: NextRequest) => {
  try {
    await requireLocalWorkspace(req);
    enforceRateLimit("modelCatalog");
    const { model, mode } = request.parse(await readJsonBody(req, 2048));
    setupServerProxy();
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(120_000)]);
    let credential;
    try { credential = await verifyModel(model, mode, signal); }
    catch (error) { throw describeProviderFailure(error, providerNameOf(model.providerId)); }
    if (mode === "embedding") await resumeVerifiedEmbedding(model, credential, signal);
    return Response.json({ data: { passed: true } }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return createApiErrorResponse(error, t("models.access.inconclusive")); }
});
