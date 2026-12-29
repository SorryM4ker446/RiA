import { NextRequest } from "next/server";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { createApiErrorResponse } from "@/lib/server/api-error";
import { readJsonBody } from "@/lib/server/request-body";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { protectDataOperation } from "@/lib/server/data-operations";
import { getCatalogs } from "@/lib/models/catalog";
import { describeProviders } from "@/lib/models/availability";
import { libraryModes, providerIdSchema } from "@/lib/models/preferences-schema";
import { z } from "zod";
import { t } from "@/lib/locale";

const query = z.strictObject({ mode: z.enum(libraryModes).optional(), providerId: providerIdSchema.optional() });

export const GET = protectDataOperation(async (req: NextRequest) => {
  try {
    await requireLocalWorkspace(req); enforceRateLimit("modelCatalog");
    const params = query.parse(Object.fromEntries(req.nextUrl.searchParams));
    const catalogs = await getCatalogs(false, params);
    return Response.json({ catalogs, providers: describeProviders() }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return createApiErrorResponse(error, t("api.models.catalogReadFailed")); }
});

export const POST = protectDataOperation(async (req: NextRequest) => {
  try {
    await requireLocalWorkspace(req); enforceRateLimit("modelCatalog");
    const body = query.parse(await readJsonBody(req, 1024));
    const catalogs = await getCatalogs(true, body);
    return Response.json({ catalogs, providers: describeProviders() }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return createApiErrorResponse(error, t("api.models.catalogRefreshFailed")); }
});
