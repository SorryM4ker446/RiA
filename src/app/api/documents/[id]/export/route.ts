import { z } from "zod";
import { NextRequest } from "next/server";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { protectDataOperation } from "@/lib/server/data-operations";
import { createApiErrorResponse, ApiError } from "@/lib/server/api-error";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { documentIdSchema } from "@/lib/documents/types";
import { exportDocument, exportResponse, loadProcessorDocument } from "@/lib/document-processor/service";
import { exportFormatSchema, targetLocaleSchema } from "@/lib/document-processor/schema";

import { t } from "@/lib/locale";
export const GET = protectDataOperation(async (req: NextRequest, context: { params: Promise<{ id: string }> }) => {
  try {
    await requireLocalWorkspace(req); enforceRateLimit("documentExport");
    const query = req.nextUrl.searchParams;
    if ([...query.keys()].some(key => !["format", "version", "targetLocale"].includes(key) || query.getAll(key).length !== 1)) throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.invalidDocumentExportParameters") });
    const format = exportFormatSchema.parse(query.get("format"));
    const targetLocale = targetLocaleSchema.optional().parse(query.get("targetLocale") ?? undefined);
    const version = z.string().regex(/^[a-f0-9]{64}$/).parse(query.get("version"));
    const document = await loadProcessorDocument(documentIdSchema.parse((await context.params).id), { version });
    return exportResponse(await exportDocument({ filename: document.filename, content: document.content, syntax: document.syntax, format, targetLocale }, req.signal));
  } catch (error) { return createApiErrorResponse(error, t("ui.knowledge.document-viewer.documentExportFailed")); }
});
