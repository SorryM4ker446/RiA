import type { NextRequest } from "next/server";
import { scheduleDocumentIndexing } from "@/lib/documents/auto-index";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { t } from "@/lib/locale";
import { embeddingRebuildSchema, prepareEmbeddingRebuild } from "@/lib/models/embedding-space";
import { createApiErrorResponse } from "@/lib/server/api-error";
import { protectDataOperation } from "@/lib/server/data-operations";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { readJsonBody } from "@/lib/server/request-body";

export const POST = protectDataOperation(async (req: NextRequest) => {
  try {
    await requireLocalWorkspace(req);
    enforceRateLimit("documentEmbeddings");
    const input = embeddingRebuildSchema.parse(await readJsonBody(req, 4096));
    await prepareEmbeddingRebuild(input, req.signal);
    scheduleDocumentIndexing();
    return Response.json({ scheduled: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return createApiErrorResponse(error, t("server.fallback.embeddings"));
  }
});
