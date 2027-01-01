import { protectDataOperation } from "@/lib/server/data-operations";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { currentWorkspaceId, requireLocalWorkspace } from "@/lib/local/workspace";
import { ApiError, createApiErrorResponse, normalizeApiError } from "@/lib/server/api-error";
import { readJsonBody } from "@/lib/server/request-body";
import { identifierSchema } from "@/lib/server/identifier";
import { decodePersistedUserMessage } from "@/lib/ai/ui-message";
import { messageForDisplay, submittedMessageContent } from "@/lib/conversations/message-view";
import { migrateMessageMedia, prepareMessageMedia, replaceMessageMedia } from "@/lib/media/messages";
import { directMediaFailure } from "@/lib/media/message-codec";

import { assertEditableMessage, invalidateChatSummary, retireLaunches } from "@/lib/chat/store";
import { waitForSubmission } from "@/lib/chat/live-turns";

import { t } from "@/lib/locale";
const updateMessageSchema = z.strictObject({
  content: z.string().min(1).max(1_000_000).optional(),
  status: z.enum(["pending", "success", "error"]).optional(),
  expectedTailId: identifierSchema.optional(),
  expectedTextHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).refine((body) => body.content !== undefined || body.status !== undefined, "At least one field is required")
  .refine(body => !body.expectedTextHash || (body.content && body.expectedTailId), "Checking the original question requires an edit and a tail ID");

type Params = {
  params: Promise<{ id: string; messageId: string }>;
};

async function getScopedMessage(conversationId: string, messageId: string) {
  return db.message.findFirst({
    where: {
      chatId: conversationId,
      OR: [{ id: messageId }, { clientMessageId: messageId }],
    },
  });
}

async function GETHandler(req: NextRequest, context: Params) {
  try {
    await requireLocalWorkspace(req);const { id: conversationId, messageId } = await context.params;

    if (req.nextUrl.searchParams.get("submission") === "1") {
      await waitForSubmission(conversationId, messageId, req.signal);
      const saved = await db.message.findUnique({
        where: { chatId_clientMessageId: { chatId: conversationId, clientMessageId: messageId } },
        select: { role: true },
      });
      return Response.json({ data: saved?.role === "user" }, { headers: { "Cache-Control": "no-store" } });
    }
    const message = await getScopedMessage(conversationId, messageId);
    if (!message) {
      throw new ApiError({ code: "NOT_FOUND", message: t("server.message.notFound") });
    }

    return Response.json({ data: messageForDisplay(await migrateMessageMedia(message)) });
  } catch (error) {
    console.error("/api/conversations/[id]/messages/[messageId] GET error", normalizeApiError(error).code);
    return createApiErrorResponse(error, "Failed to fetch message");
  }
}

async function PATCHHandler(req: NextRequest, context: Params) {
  try {
    await requireLocalWorkspace(req);const { id: conversationId, messageId } = await context.params;
    const parsed = updateMessageSchema.safeParse(await readJsonBody(req));

    if (!parsed.success) {
      throw parsed.error;
    }

    const existing = await getScopedMessage(conversationId, messageId);
    if (!existing) {
      throw new ApiError({ code: "NOT_FOUND", message: t("server.message.notFound") });
    }

    const prepared = parsed.data.content ? await prepareMessageMedia(submittedMessageContent(existing.role, parsed.data.content)) : null;
    const result = await db.$transaction(async (tx) => {
      await invalidateChatSummary(tx, conversationId);
      // The composer edits the last question in place. A later turn means
      // this edit must be submitted separately to preserve its context.
      const { expectedTailId, expectedTextHash } = parsed.data;
      if (expectedTailId) {
        const orderBy = [{ createdAt: "desc" }, { id: "desc" }] as const;
        const tail = await tx.message.findFirst({ where: { chatId: conversationId }, orderBy: [...orderBy], select: { id: true, clientMessageId: true } });
        const lastUser = await tx.message.findFirst({ where: { chatId: conversationId, role: "user" }, orderBy: [...orderBy], select: { id: true, content: true } });
        if (lastUser?.id !== existing.id || lastUser.content !== existing.content || (tail?.clientMessageId?.trim() || tail?.id) !== expectedTailId) {
          throw new ApiError({ code: "CONFLICT", message: t("server.conversation.changed") });
        }
        // An in-place edit keeps both IDs. Compare what the editor opened,
        // including for questions stored with invocation or file metadata.
        if (expectedTextHash) {
          const question = decodePersistedUserMessage(lastUser.content);
          const text = (question?.text ?? lastUser.content).trim();
          if (question?.files.length || createHash("sha256").update(text).digest("hex") !== expectedTextHash) {
            throw new ApiError({ code: "CONFLICT", message: t("server.conversation.changed") });
          }
        }
      }
      if (prepared || (directMediaFailure(existing) && parsed.data.status !== existing.status)) await assertEditableMessage(tx, existing);
      const message = await tx.message.update({
        where: { id: existing.id, content: existing.content },
        data: {
          ...(prepared ? { content: prepared.content } : {}),
          ...(parsed.data.status ? { status: parsed.data.status } : {}),
        },
      });

      if (prepared) {
        await retireLaunches(tx, conversationId, [existing], prepared.content);
        await replaceMessageMedia(tx, message.id, prepared);
      }
      const chat = await tx.chat.findUniqueOrThrow({ where: { id: conversationId }, select: { historyRevision: true } });
      return { data: message, historyRevision: chat.historyRevision };
    });
    return Response.json({ ...result, data: messageForDisplay(result.data) });
  } catch (error) {
    console.error("/api/conversations/[id]/messages/[messageId] PATCH error", normalizeApiError(error).code);
    return createApiErrorResponse(error, "Failed to update message");
  }
}

async function DELETEHandler(req: NextRequest, context: Params) {
  try {
    await requireLocalWorkspace(req);const { id: conversationId, messageId } = await context.params;

    const existing = await getScopedMessage(conversationId, messageId);
    if (!existing) {
      throw new ApiError({ code: "NOT_FOUND", message: t("server.message.notFound") });
    }

    await db.$transaction(async (tx) => {
      await tx.mediaAsset.updateMany({ where: { references: { some: { messageId: existing.id } } }, data: { lastUsedAt: new Date() } });
      await invalidateChatSummary(tx, conversationId);
      const removed = await tx.message.delete({ where: { id: existing.id } });
      await retireLaunches(tx, conversationId, [removed]);
    });

    return Response.json({ success: true });
  } catch (error) {
    console.error("/api/conversations/[id]/messages/[messageId] DELETE error", normalizeApiError(error).code);
    return createApiErrorResponse(error, "Failed to delete message");
  }
}

export const GET = protectDataOperation(GETHandler);
export const PATCH = protectDataOperation(PATCHHandler);
export const DELETE = protectDataOperation(DELETEHandler);
