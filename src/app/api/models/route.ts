import { NextRequest } from "next/server";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { createApiErrorResponse } from "@/lib/server/api-error";
import { readJsonBody } from "@/lib/server/request-body";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { protectDataOperation } from "@/lib/server/data-operations";
import { getModelPreferences, INHERITED_QUEUE_REVIEW_ID, writeModelPreferences } from "@/lib/models/preferences";
import { isModelModeAvailable, modelAccessIssue, savedLibraryModel } from "@/lib/models/preferences-schema";
import { scheduleDocumentIndexing } from "@/lib/documents/auto-index";
import { readCachedCatalogs } from "@/lib/models/catalog";
import { describeProviders, resolveLibraryAvailability } from "@/lib/models/availability";
import { db } from "@/db";
import { t } from "@/lib/locale";

export const GET = protectDataOperation(async (req: NextRequest) => {
  try {
    await requireLocalWorkspace(req);
    if (req.nextUrl.searchParams.get("view") === "chat-default") {
      const settings = await getModelPreferences();
      // A retired connection keeps its saved reference. Quick ask must wait
      // for an explicit replacement even if another connection lists that ID.
      const current = savedLibraryModel(settings, "chat", settings.chat.model);
      const rejected = modelAccessIssue(current, "chat");
      const hasModel = !!current && !rejected;
      const canChoose = !hasModel && settings.library.some(item => isModelModeAvailable(item, "chat"));
      return Response.json({ data: { hasModel, ...(canChoose && { canChoose }),
        ...(current && rejected && { rejected, model: current.name }) } }, { headers: { "Cache-Control": "private, no-store" } });
    }
    // Availability reads the stored snapshots only. A page load must not turn
    // into a live request to a provider: an unread category reports "not
    // checked", and the catalog endpoint is the one that fetches.
    // Historical HTTP errors have no credential identity and stay in usage history.
    const [settings, catalogs] = await Promise.all([getModelPreferences(), readCachedCatalogs()]);
    // The first read above may itself have committed this migration.
    const review = await db.workspacePreference.findUnique({ where: { id: INHERITED_QUEUE_REVIEW_ID } });
    return Response.json({ data: settings, availability: resolveLibraryAvailability(settings, catalogs), providers: describeProviders(),
      ...(review?.settings === true && { reviewInheritedQueue: true }),
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return createApiErrorResponse(error, t("api.models.settingsReadFailed")); }
});

function write(mode: "replace" | "patch") {
  return protectDataOperation(async (req: NextRequest) => {
    try {
      await requireLocalWorkspace(req);
      enforceRateLimit("modelSettings");
      const { data, index } = await writeModelPreferences(await readJsonBody(req, 128 * 1024), mode);
      if (index) scheduleDocumentIndexing();
      return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
    } catch (error) { return createApiErrorResponse(error, t("api.models.settingsSaveFailed")); }
  });
}

export const PUT = write("replace");
export const PATCH = write("patch");
