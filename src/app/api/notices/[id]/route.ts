import { protectDataOperation } from "@/lib/server/data-operations";
import { NextRequest } from "next/server";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { deleteNotice, markNoticeRead } from "@/lib/scheduler/notices";
import { identifierSchema } from "@/lib/server/request-schemas";
import { ApiError, createApiErrorResponse } from "@/lib/server/api-error";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { t } from "@/lib/locale";
type Params = { params: Promise<{ id: string }> };

// Older clients send no precondition. A supplied version must match the
// occurrence that is still stored, even when the notification ID is reused.
async function changeNotice(req: NextRequest, id: string, change: typeof markNoticeRead | typeof deleteNotice) {
  const tag = req.headers.get("If-Match");
  const version = tag === null ? undefined : new Date(tag.slice(1, -1));
  if (version && (!Number.isFinite(version.getTime()) || JSON.stringify(version) !== tag)) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.request.invalidBody") });
  }
  const data = await change(id, version);
  const headers = { "Cache-Control": "no-store" };
  return data ? Response.json({ data }, { headers }) : new Response(null, { status: 412, headers });
}

export const PATCH = protectDataOperation(async (req: NextRequest, context: Params) => {
  try {
    await requireLocalWorkspace(req);
    // Writes are rate limited here as they are on the schedule and backup
    // routes, so one client cannot rewrite notice state in a tight loop.
    enforceRateLimit("reminders");
    const { id } = await context.params;
    if (!identifierSchema.safeParse(id).success) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.request.invalidId") });
    return await changeNotice(req, id, markNoticeRead);
  } catch (error) {
    return createApiErrorResponse(error, t("api.notices.updateFailed"));
  }
});

export const DELETE = protectDataOperation(async (req: NextRequest, context: Params) => {
  try {
    await requireLocalWorkspace(req);
    enforceRateLimit("reminders");
    const { id } = await context.params;
    if (!identifierSchema.safeParse(id).success) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.request.invalidId") });
    return await changeNotice(req, id, deleteNotice);
  } catch (error) {
    return createApiErrorResponse(error, t("api.notices.updateFailed"));
  }
});
