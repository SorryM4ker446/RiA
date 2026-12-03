import { protectDataOperation } from "@/lib/server/data-operations";
import { NextRequest } from "next/server";
import { db } from "@/db";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { deleteDocument, editDocument, getDocument, reindexDocument } from "@/lib/documents/store";
import { scheduleDocumentIndexing } from "@/lib/documents/auto-index";
import { clearDocumentOcr } from "@/lib/documents/ocr/runner";
import { DOCUMENT_LIMITS, documentEditSchema, documentIdSchema } from "@/lib/documents/types";
import { ApiError, createApiErrorResponse } from "@/lib/server/api-error";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { readEmptyBody, readJsonBody } from "@/lib/server/request-body";
import { t, tf } from "@/lib/locale";

type Context = { params: Promise<{ id: string }> };
async function GETHandler(req: NextRequest, context: Context) {
  try {
    await requireLocalWorkspace(req);const id = documentIdSchema.parse((await context.params).id);
    return Response.json({ data: await getDocument(id) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return createApiErrorResponse(error, t("api.documents.readFailed")); }
}
async function POSTHandler(req: NextRequest, context: Context) {
  try {
    await requireLocalWorkspace(req); enforceRateLimit("documents");
    const id = documentIdSchema.parse((await context.params).id);
    await readEmptyBody(req);
    const data = await reindexDocument(id);
    scheduleDocumentIndexing();
    return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return createApiErrorResponse(error, t("api.documents.reindexFailed")); }
}
async function PATCHHandler(req: NextRequest, context: Context) {
  try {
    await requireLocalWorkspace(req); enforceRateLimit("documents");
    const id = documentIdSchema.parse((await context.params).id);
    // A JSON string can take up to six bytes per character plus the page delimiters.
    const input = documentEditSchema.parse(await readJsonBody(req, 6 * DOCUMENT_LIMITS.characters + 64 * 1024));
    await editDocument(id, input);
    scheduleDocumentIndexing();
    return Response.json({ data: await getDocument(id) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return createApiErrorResponse(error, t("documents.saveEditFailed")); }
}
async function DELETEHandler(req: NextRequest, context: Context) {
  try {
    await requireLocalWorkspace(req);const id = documentIdSchema.parse((await context.params).id);
    await readEmptyBody(req);
    // A synced folder is the source of its documents: one deleted here would come back with the next scan.
    const owner = await db.knowledgeFolderFile.findFirst({ where: { documentId: id }, select: { folder: { select: { label: true } } } });
    if (owner) throw new ApiError({ code: "CONFLICT", message: tf("server.knowledgeFolders.documentOwned", { folder: owner.folder.label }) });
    await deleteDocument(id);
    await clearDocumentOcr(id);
    return Response.json({ data: { id } }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return createApiErrorResponse(error, t("api.documents.deleteFailed")); }
}

export const GET = protectDataOperation(GETHandler);
export const POST = protectDataOperation(POSTHandler);
export const PATCH = protectDataOperation(PATCHHandler);
export const DELETE = protectDataOperation(DELETEHandler);
