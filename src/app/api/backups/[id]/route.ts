import { announceWorkspaceRestored } from "@/lib/server/workspace-version";
import { NextRequest } from "next/server";
import { Readable } from "node:stream";
import { z } from "zod";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { ApiError, createApiErrorResponse } from "@/lib/server/api-error";
import { readJsonBody } from "@/lib/server/request-body";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { exclusiveWorkspaceRequest, protectDataOperation } from "@/lib/server/data-operations";
import { inspectAccountBackup } from "@/lib/backups/archive";
import { archiveExtension, openBackup, removeBackupFile } from "@/lib/backups/files";
import { restoreAccountBackup } from "@/lib/backups/restore";
import { t } from "@/lib/locale";
type Context = { params: Promise<{ id: string }> };
export const GET = protectDataOperation(async (req: NextRequest, context: Context) => {
  try {
    await requireLocalWorkspace(req);
    const { id } = await context.params;
    if (req.nextUrl.searchParams.getAll("download").length > 1) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.request.duplicateQuery") });
    z.strictObject({ download: z.literal("1").optional() }).parse(Object.fromEntries(req.nextUrl.searchParams));
    if (!req.nextUrl.searchParams.has("download")) return Response.json({ data: await inspectAccountBackup(id) }, { headers: { "Cache-Control": "private, no-store" } });
    // A download keeps the archive's own extension, so a pre-rename archive
    // is still named for what it contains.
    const extension = await archiveExtension(id);
    const file = await openBackup(id, extension);
    return new Response(Readable.toWeb(file.createReadStream()) as ReadableStream<Uint8Array>, { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${id}.${extension}"`, "Content-Length": String((await file.stat()).size), "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return createApiErrorResponse(error, t("api.backups.readFailed")); }
});
export async function POST(req: NextRequest, context: Context) {
  try {
    await requireLocalWorkspace(req);
    enforceRateLimit("backups");
    z.strictObject({ confirm: z.literal(true) }).parse(await readJsonBody(req, 16 * 1024));
    const data = await exclusiveWorkspaceRequest(req, async () => {
      return restoreAccountBackup((await context.params).id, req.signal);
    });
    announceWorkspaceRestored(data);
    return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return createApiErrorResponse(error, t("api.backups.restoreFailed")); }
}
export async function DELETE(req: NextRequest, context: Context) {
  try {
    await requireLocalWorkspace(req);
    enforceRateLimit("backups");
    await exclusiveWorkspaceRequest(req, async () => {
      await removeBackupFile((await context.params).id);
    });
    return Response.json({ data: { deleted: true } });
  } catch (error) { return createApiErrorResponse(error, t("api.backups.deleteFailed")); }
}
