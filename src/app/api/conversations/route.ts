import { protectDataOperation } from "@/lib/server/data-operations";
import { readJsonBody } from "@/lib/server/request-body";
import { NextRequest } from "next/server";
import { z } from "zod";
import { currentWorkspaceId, requireLocalWorkspace } from "@/lib/local/workspace";
import { truncateTitle } from "@/lib/ai/ui-message";
import { createApiErrorResponse, normalizeApiError } from "@/lib/server/api-error";
import { createChat } from "@/lib/chat/store";
import { listConversations } from "@/lib/conversations/query";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { assistantIdSchema, templateLocaleSchema } from "@/lib/assistants/schema";
import { chatModelPreferencesSchema } from "@/lib/chat/model-preferences";

const createConversationSchema = z.strictObject({
  id: z.string().trim().min(1).max(200).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  // A title the page made from the first message, which a model-written one may replace; any other given title is a name.
  titleSource: z.literal("auto").optional(),
  assistantTemplateId: assistantIdSchema.optional(),
  templateLocale: templateLocaleSchema.optional(),
  modelPreferences: chatModelPreferencesSchema.optional(),
  workspaceGrantId: z.string().trim().min(1).max(200).optional(),
});

async function GETHandler(req: NextRequest) {
  try {
    await requireLocalWorkspace(req);

    if (req.nextUrl.searchParams.get("q")) enforceRateLimit("conversationSearch");
    return Response.json(await listConversations(req.nextUrl.searchParams));
  } catch (error) {
    console.error("/api/conversations GET error", normalizeApiError(error).code);
    return createApiErrorResponse(error, "Failed to fetch conversations");
  }
}

async function POSTHandler(req: NextRequest) {
  try {
    await requireLocalWorkspace(req);
    const parsed = createConversationSchema.safeParse(await readJsonBody(req));

    if (!parsed.success) {
      throw parsed.error;
    }

    const conversation = await createChat({
      chatId: parsed.data.id,
      assistantTemplateId: parsed.data.assistantTemplateId,
      templateLocale: parsed.data.templateLocale,
      modelPreferences: parsed.data.modelPreferences,
      workspaceGrantId: parsed.data.workspaceGrantId,
      ...(parsed.data.title ? { title: truncateTitle(parsed.data.title) } : {}),
      titleSource: !parsed.data.title || parsed.data.titleSource === "auto" ? "auto" : "manual",
    });

    return Response.json({ data: conversation }, { status: 201 });
  } catch (error) {
    console.error("/api/conversations POST error", normalizeApiError(error).code);
    return createApiErrorResponse(error, "Failed to create conversation");
  }
}

export const GET = protectDataOperation(GETHandler);
export const POST = protectDataOperation(POSTHandler);
