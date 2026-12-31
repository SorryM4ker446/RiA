import { stopReplySubagents } from "@/lib/agents/live-subagents";
import { defaultApprovalRule } from "@/lib/approvals/preferences";
import { MessageRole, MessageStatus, type Message, type Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { UIMessage } from "ai";
import { db } from "@/db";
import { decodePersistedAssistantToolMessage, decodePersistedUserMessage, encodePersistedAssistantToolMessage, placeholderTitle, truncateTitle } from "@/lib/ai/ui-message";
import { ApiError } from "@/lib/server/api-error";
import { migrateMessageMedia, prepareMessageMedia, replaceMessageMedia } from "@/lib/media/messages";
import { directMediaFailure, DIRECT_MEDIA_FAILURES, IMAGE_MESSAGE_PREFIX, VIDEO_MESSAGE_PREFIX } from "@/lib/media/message-codec";
import { isDocumentAttachment } from "@/lib/media/limits";
import { pageResult, type PageOptions } from "@/lib/server/pagination";
import { deleteConversations } from "@/lib/conversations/mutations";
import { assistantText } from "@/lib/assistants/defaults";
import { resolveAssistant } from "@/lib/assistants/store";
import { announceConversationsChanged } from "@/lib/conversations/events";
import { assertSelectableWorkspace } from "@/lib/local-files/workspace";
import type { ChatModelPreferences } from "./model-preferences";

import { readAnswer } from "@/tools/definitions/ask-user";
import { t, type Locale } from "@/lib/locale";
const summaryInvalidation = {
  historyRevision: { increment: 1 }, summary: null, summaryUpToMessageId: null, summaryModelId: null, summaryRevision: null, summaryState: null,
};

/**
 * What rewriting a stored message does to the summary, run before the write.
 *
 * Saving a new message changes no history, so it leaves everything alone; the
 * answer ending every turn is saved this way, and clearing the summary there would
 * have each long conversation summarized from scratch on every request. Rewriting
 * a message advances the revision, which refuses any summary still being written
 * from the old text. The stored summary goes too, unless it provably ends before
 * that message, as it does for an answer continuing after an approval. A summary
 * with no end marks only tool calls folded during the turn, whose ids a rewrite of
 * that turn keeps, so it stays as well.
 */
function rewriteStatements(client: Pick<Prisma.TransactionClient, "$executeRaw">, chatId: string, messageRef: string) {
  return [
    client.$executeRaw`
      UPDATE "chats" SET "historyRevision" = "historyRevision" + 1, "summary" = NULL, "summaryUpToMessageId" = NULL, "summaryModelId" = NULL, "summaryRevision" = NULL, "summaryState" = NULL
      WHERE "id" = ${chatId}
        AND EXISTS (SELECT 1 FROM "messages" m WHERE m."chatId" = ${chatId} AND m."clientMessageId" = ${messageRef})
        AND NOT ("summary" IS NOT NULL AND "summaryState" IS NOT NULL AND "summaryUpToMessageId" IS NULL)
        AND NOT EXISTS (
          SELECT 1 FROM "messages" m JOIN "messages" c ON c."id" = "chats"."summaryUpToMessageId" AND c."chatId" = m."chatId"
          WHERE m."chatId" = ${chatId} AND m."clientMessageId" = ${messageRef}
            AND (c."createdAt" < m."createdAt" OR (c."createdAt" = m."createdAt" AND c."id" < m."id")))`,
    // Whatever the statement above did not clear is still valid at the new revision.
    client.$executeRaw`
      UPDATE "chats" SET "historyRevision" = "historyRevision" + 1,
        "summaryRevision" = CASE WHEN "summaryRevision" = "historyRevision" THEN "historyRevision" + 1 ELSE "summaryRevision" END
      WHERE "id" = ${chatId}
        AND EXISTS (SELECT 1 FROM "messages" m WHERE m."chatId" = ${chatId} AND m."clientMessageId" = ${messageRef})
        AND "summary" IS NOT NULL`,
  ];
}

export async function getChat(chatId: string) {
  return db.chat.findFirst({ where: { id: chatId } });
}

/**
 * titleSource: "auto" for the placeholder made from the first message, which a model-written title may
 * replace, "manual" for a name someone gave. A conversation with no title of its own yet ("New Chat" or
 * its template's name) is "auto"; any other given title is kept ("named").
 */
type ChatOptions = { chatId?: string; title?: string; assistantTemplateId?: string; templateLocale?: Locale; ephemeral?: boolean; titleSource?: "auto" | "manual"; modelPreferences?: ChatModelPreferences; workspaceGrantId?: string };

/** Resolve conversation defaults before the caller opens its write transaction. */
export async function newChatData(params: Omit<ChatOptions, "workspaceGrantId">): Promise<Prisma.ChatUncheckedCreateInput> {
  const { chatId, title } = params;
  const assistant = params.assistantTemplateId ? await resolveAssistant(params.assistantTemplateId) : null;
  return {
    approvalRule: await defaultApprovalRule(),
    ...(assistant ? { assistantConfig: assistant, ephemeral: !assistant.usesMemory } : {}),
    modelPreferences: params.modelPreferences,
    ...(chatId ? { id: chatId } : {}),
    ...(params.ephemeral === undefined ? {} : { ephemeral: params.ephemeral }),
    title: truncateTitle(title ?? (assistant ? assistantText(assistant.templateId, assistant, params.templateLocale).name : "New Chat")),
    titleSource: params.titleSource ?? (title === undefined ? "auto" : "named"),
    lastMessageAt: new Date(),
  };
}

export async function createChat(params: ChatOptions) {
  const { chatId, workspaceGrantId } = params;
  const findExisting = async (client: Pick<typeof db, "chat">) => chatId ? client.chat.findUnique({ where: { id: chatId } }) : null;
  if (!workspaceGrantId) {
    const existing = await findExisting(db);
    if (existing) return existing;
  }
  const data = { ...await newChatData(params), workspaceGrantId };
  const created = workspaceGrantId ? await db.$transaction(async tx => {
    await assertSelectableWorkspace(workspaceGrantId, tx);
    const existing = await findExisting(tx);
    if (existing && existing.workspaceGrantId !== workspaceGrantId) {
      throw new ApiError({ code: "CONFLICT", message: t("server.workspace.notCurrent") });
    }
    return existing ?? tx.chat.create({ data });
  }) : await db.chat.create({ data });
  announceConversationsChanged();
  return created;
}

export async function deleteChat(chatId: string) {
  const existing = await getChat(chatId);
  if (!existing) return false;

  await deleteConversations([chatId]);

  return true;
}

export async function listChatMessagePage(chatId: string, options: PageOptions) {
  const cursor = options.cursor;
  // Only the newest page can acknowledge a reply. Its position must come
  // from the same database snapshot as the messages the window receives.
  const [chat, rows] = await db.$transaction([
    cursor
      ? db.chat.findUnique({ where: { id: chatId }, select: { id: true } })
      : db.chat.findUnique({ where: { id: chatId }, select: { lastMessageAt: true, _count: { select: { messages: true } } } }),
    db.message.findMany({
      where: { chatId, ...(cursor ? { OR: [
        { createdAt: { lt: cursor.date } },
        { createdAt: cursor.date, id: { lt: cursor.id } },
      ] } : {}) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: options.limit + 1,
    }),
  ]);
  if (!chat) return null;
  const page = pageResult(rows, options, `messages:${chatId}`, (row) => row.createdAt);
  const data = [];
  for (const message of page.data.reverse()) data.push(await migrateMessageMedia(message));
  return { ...page, data, ...("_count" in chat ? {
    readThrough: { lastMessageAt: chat.lastMessageAt.toISOString(), messageCount: chat._count.messages },
  } : {}) };
}

type CompletedRun = { id: string; reason?: string };

/** A stale answer must roll back with its message and report receipts.
 * The same statement also fits the batch used for large approval scripts. */
function commitAnswerRun(client: Prisma.TransactionClient, chatId: string, run: CompletedRun) {
  return client.agentRun.update({
    where: { id: run.id, chatId, finishedAt: null, status: "running" },
    data: { status: "succeeded", finishedAt: new Date(), stopReason: run.reason ?? null },
    select: { id: true },
  });
}

export async function saveChatMessage(params: {
  completedRun?: CompletedRun;
  chatId: string;
  role: MessageRole;
  submittedAt?: Date;
  content: string;
  status?: MessageStatus;
  clientMessageId?: string;
  updateExisting?: boolean;
  /** An ordinary chat submission may acknowledge only an identical retry. */
  requireMatchingSubmission?: boolean;
  /** Other writes that stand or fall with this message, in the same transaction. */
  alongside?: (client: Prisma.TransactionClient) => Promise<unknown>;
  /** A receipt with no dependent reads can join the engine-side batch. */
  reportReceipt?: (client: Prisma.TransactionClient) => Prisma.PrismaPromise<unknown> | undefined;
}) {
  const { chatId, role, content, status = "success", clientMessageId, updateExisting = false, alongside } = params;
  const normalizedClientMessageId = clientMessageId?.trim() ? clientMessageId.trim() : undefined;
  const chat = await db.chat.findUnique({ where: { id: chatId }, select: { id: true } });
  if (!chat) throw new ApiError({ code: "NOT_FOUND", message: t("server.conversation.notFound") });
  const prepared = await prepareMessageMedia(content);
  const userMessage = role === "user" ? decodePersistedUserMessage(content) : null;
  const titleSeed = role === "user" && !userMessage?.notice ? (userMessage?.text ?? content).trim() : "";
  const data = {
    chatId, role, content: prepared.content, status,
    ...(role === "user" && params.submittedAt ? { createdAt: params.submittedAt } : {}),
    ...(normalizedClientMessageId ? { clientMessageId: normalizedClientMessageId } : {}),
  };
  const writeMessage = (client: Prisma.TransactionClient) => normalizedClientMessageId
    ? client.message.upsert({
        where: { chatId_clientMessageId: { chatId, clientMessageId: normalizedClientMessageId } },
        create: data,
        update: updateExisting ? { content: prepared.content, status } : {},
      })
    : client.message.create({ data });

  if (updateExisting && prepared.assetIds.length === 0 && !alongside && !titleSeed) {
    // Approval continuations carry complete scripts. These writes need no
    // JavaScript read between queries, so keep them atomic in an engine-side
    // batch instead of expiring an interactive transaction during serialization.
    const message = normalizedClientMessageId
      ? { chatId, clientMessageId: normalizedClientMessageId }
      : { id: { in: [] as string[] } };
    const rewrite = normalizedClientMessageId ? rewriteStatements(db, chatId, normalizedClientMessageId) : [];
    const receipt = params.reportReceipt?.(db);
    const saved = (await db.$transaction([
      ...rewrite,
      ...(params.completedRun ? [commitAnswerRun(db, chatId, params.completedRun)] : []),
      ...(receipt ? [receipt] : []),
      db.mediaAsset.updateMany({ where: { references: { some: { message } } }, data: { lastUsedAt: new Date() } }),
      db.messageMedia.deleteMany({ where: { message } }),
      normalizedClientMessageId
        // Bind a large body once. The ORM upsert serializes both create.content
        // and update.content even though SQLite only uses one of them.
        ? db.$queryRaw<Message[]>`
            INSERT INTO "messages" ("id", "chatId", "clientMessageId", "role", "content", "status", "createdAt")
            VALUES (${randomUUID()}, ${chatId}, ${normalizedClientMessageId}, ${role}, ${prepared.content}, ${status}, ${new Date()})
            ON CONFLICT ("chatId", "clientMessageId") DO UPDATE SET
              "content" = excluded."content", "status" = excluded."status"
            RETURNING "id", "chatId", "clientMessageId", "role", "content", "status", "createdAt"
          `
        : db.message.create({ data }),
      db.chat.update({ where: { id: chatId }, data: { lastMessageAt: new Date() } }),
    ])).at(-2) as Message | Message[];
    announceConversationsChanged();
    return Array.isArray(saved) ? saved[0] : saved;
  }

  const saved = await db.$transaction(async (tx) => {
    if (updateExisting && normalizedClientMessageId) for (const statement of rewriteStatements(tx, chatId, normalizedClientMessageId)) await statement;
    // Fill the stock title with the first available text, even after an attachment-only turn.
    if (titleSeed) {
      await tx.chat.updateMany({
        where: { id: chatId, titleSource: "auto", title: { in: ["New Chat", "新会话", "Untitled"] } },
        data: { title: placeholderTitle(titleSeed) },
      });
    }
    const message = await writeMessage(tx);
    if (params.requireMatchingSubmission) assertSameSubmission(message, message.content === prepared.content, clientMessageId);
    if (message.content === prepared.content) await replaceMessageMedia(tx, message.id, prepared);
    if (params.completedRun) await commitAnswerRun(tx, chatId, params.completedRun);
    await params.reportReceipt?.(tx);
    await alongside?.(tx);
    await tx.chat.update({ where: { id: chatId }, data: { lastMessageAt: new Date() } });
    return message;
  });
  announceConversationsChanged();
  return saved;
}

function assertSameSubmission(saved: Pick<Message, "role">, contentMatches: boolean, clientMessageId: string | undefined) {
  if (saved.role !== "user" || !contentMatches) {
    throw new ApiError({
      code: "CONFLICT", message: t("server.request.invalidId"),
      details: { unsavedMessageId: clientMessageId },
    });
  }
}

/** A receipt can be replayed only for the same user content. */
export async function isMatchingSavedSubmission(chatId: string, clientMessageId: string, content: string) {
  const saved = await db.message.findUnique({
    where: { chatId_clientMessageId: { chatId, clientMessageId } },
    select: { role: true, content: true },
  });
  if (!saved) return false;
  assertSameSubmission(saved, matchesSubmissionContent(saved.content, content), clientMessageId);
  return true;
}

function matchesSubmissionContent(saved: string, submitted: string) {
  if (saved === submitted) return true;
  const old = decodePersistedUserMessage(saved);
  const next = decodePersistedUserMessage(submitted);
  if (!old || !next) return false;
  const { files: oldFiles, workspaceReferences: oldReferences = [], ...oldFields } = old;
  const { files, workspaceReferences = [], ...fields } = next;
  if (!isDeepStrictEqual(oldFields, fields) || oldFiles.length !== files.length
    || oldReferences.length !== workspaceReferences.length) return false;
  // The saved row has indexed asset metadata, canonical document names and
  // pinned workspace versions. Replaying its receipt does not read them again.
  return files.every((file, index) => {
    const oldFile = oldFiles[index];
    return file.url === oldFile.url && file.mediaType === oldFile.mediaType
      && (file.filename === oldFile.filename || isDocumentAttachment(file.mediaType));
  }) && workspaceReferences.every((reference, index) => {
    const oldReference = oldReferences[index];
    const version = reference.version ?? oldReference.version;
    return isDeepStrictEqual({ ...reference, ...(version ? { version } : {}) }, oldReference);
  });
}

export async function getRegenerationSnapshot(chatId: string, messageId: string) {
  const target = await db.message.findFirst({ where: {
    chatId, role: "user", OR: [{ id: messageId }, { clientMessageId: messageId }],
  } });
  if (!target) {
    throw new ApiError({ code: "NOT_FOUND", message: t("server.chat.regenerateMissing") });
  }
  const from = { createdAt: target.createdAt, id: target.id };
  const rows = await db.message.findMany({
    where: { chatId, ...fromMessage(from) }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  // A successful retry replaces everything after the question. Protect the
  // entire branch before even importing any legacy files into the library.
  assertReplaceableReplies(rows);
  const messages = [];
  for (const message of rows) messages.push(await migrateMessageMedia(message));
  return { chatId, from, messages };
}

function assertReplaceableReplies(rows: Pick<Message, "role" | "status" | "content">[]) {
  for (const row of rows) {
    if (row.role !== "assistant") continue;
    const failure = directMediaFailure(row);
    if (failure === "video" || row.content.startsWith(VIDEO_MESSAGE_PREFIX)) {
      throw new ApiError({ code: "CONFLICT", message: t("lib.media.videoGenerationRemoved") });
    }
    if (failure === "image" || row.content.startsWith(IMAGE_MESSAGE_PREFIX)) {
      throw new ApiError({ code: "CONFLICT", message: t("lib.media.imageModeNewTurn") });
    }
  }
}

async function checkDirectReplies(client: Pick<Prisma.TransactionClient, "message">, chatId: string, scope: Prisma.MessageWhereInput) {
  const replies = await client.message.findMany({
    where: { chatId, role: "assistant", AND: scope, OR: [
      { content: { startsWith: VIDEO_MESSAGE_PREFIX } },
      { content: { startsWith: IMAGE_MESSAGE_PREFIX } },
      { status: "error", content: { in: [...DIRECT_MEDIA_FAILURES.video, ...DIRECT_MEDIA_FAILURES.image] } },
    ] },
    select: { role: true, status: true, content: true },
  });
  assertReplaceableReplies(replies);
}

// An edit affects one exchange, even for clients that omit the displayed
// tail. A later question can have a direct media result of its own.
export async function assertEditableMessage(client: Prisma.TransactionClient, message: Message) {
  // Explicitly replacing a picture still updates its references. Editing its
  // question or regenerating the branch through chat would change its source.
  if (message.role === "assistant" && message.content.startsWith(IMAGE_MESSAGE_PREFIX)) return;
  if (message.role !== "user") return assertReplaceableReplies([message]);
  const { chatId } = message;
  const next = await client.message.findFirst({
    where: { chatId, role: "user", ...fromMessage(message), id: { not: message.id } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, createdAt: true },
  });
  await checkDirectReplies(client, chatId, { ...fromMessage(message), ...(next && { NOT: fromMessage(next) }) });
}

// A retry replaces the whole branch. Check it before older clients can
// submit another question, even when they only identify the saved answer.
export async function assertRegenerableBranch(
  client: Pick<Prisma.TransactionClient, "message">, chatId: string,
  question: Pick<Message, "id" | "createdAt"> | null, messageId?: string,
) {
  // Older clients may identify the original question instead of its reply
  // while submitting a different client id for the edited text.
  const named = messageId && messageId !== question?.id ? await client.message.findFirst({
    where: { chatId, role: "user", OR: [{ id: messageId }, { clientMessageId: messageId }] },
    select: { id: true, createdAt: true },
  }) : null;
  const targets = [...(question ? fromMessage(question).OR : []), ...(named ? fromMessage(named).OR : []),
    ...(messageId ? [{ id: messageId }, { clientMessageId: messageId }] : [])];
  if (targets.length) await checkDirectReplies(client, chatId, { OR: targets });
}

function fromMessage(from: { createdAt: Date; id: string }) {
  return { OR: [{ createdAt: { gt: from.createdAt } }, { createdAt: from.createdAt, id: { gte: from.id } }] };
}

function approvalMessage(chatId: string, messageId: string) {
  return db.message.findFirst({ where: {
    chatId, role: "assistant",
    OR: [{ id: messageId }, { clientMessageId: messageId }],
  }, select: { id: true, content: true, createdAt: true } });
}

export async function approvalIsScheduled(chatId: string, messageId: string) {
  const row = await approvalMessage(chatId, messageId);
  if (!row) return false;
  const scheduled = decodePersistedAssistantToolMessage(row.content)?.scheduled;
  if (scheduled !== undefined) return scheduled;
  // An approval already waiting when the app was updated can still be linked
  // to the scheduled run that saved it.
  return Boolean(await db.scheduledRun.findFirst({ where: {
    chatId, trigger: "scheduled", status: "waiting_approval",
    startedAt: { lte: row.createdAt }, finishedAt: { gte: row.createdAt },
  }, select: { id: true } }));
}

/** Claim a persisted pending approval once, before any side effect is executed. */
export async function claimToolApproval(chatId: string, message: UIMessage, historyRevision?: number, approvalTail?: Pick<Message, "id" | "createdAt">) {
  const existing = await approvalMessage(chatId, message.id);
  const persisted = existing ? decodePersistedAssistantToolMessage(existing.content) : null;
  if (!existing || !persisted) {
    throw new ApiError({ code: "NOT_FOUND", message: t("server.approval.notFound") });
  }
  const previous = persisted.completion;
  const decisions = message.parts.filter((part) => "state" in part && part.state === "approval-responded");
  if (decisions.length === 0) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.approval.decisionRequired") });
  for (const part of decisions) {
    if (!("toolCallId" in part) || !("approval" in part) || !part.approval || typeof part.approval.approved !== "boolean") {
      throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.approval.invalidDecision") });
    }
    const stored = persisted.tools.find((tool) => tool.toolCallId === part.toolCallId);
    if (!stored || stored.state !== "approval-requested" || stored.approval?.id !== part.approval.id) {
      throw new ApiError({ code: "CONFLICT", message: t("server.approval.noLongerPending") });
    }
    // Local approvals cannot be handed off to the provider by a client flag.
    if (part.providerExecuted || part.type !== `tool-${stored.toolName}` || JSON.stringify(part.input) !== JSON.stringify(stored.input)) {
      throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.approval.inputMismatch") });
    }
    if (stored.toolName === "askUser" && part.approval.approved && !readAnswer(stored.input, part.approval.reason)) {
      throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.ask.invalidAnswer") });
    }
    stored.state = "approval-responded";
    stored.approval = part.approval;
  }
  if (!persisted.tools.some(tool => tool.state === "approval-requested")) {
    const denied = persisted.tools.some(tool => tool.approval?.approved === false);
    const blocked = denied || previous?.heldActions;
    persisted.completion = { ...previous, missingEvidence: undefined, heldActions: undefined, delivery: blocked ? "blocked" : "unverified",
      reason: blocked ? "operation-denied" : "awaiting-verification" };
  }
  // Preflight can outlive the history it checked. Rewrites change the revision,
  // while an append only advances the tail. Require both in the claim itself.
  const tail = approvalTail ?? existing;
  const claimed = await db.message.updateMany({
    where: {
      id: existing.id, content: existing.content,
      ...(historyRevision === undefined ? {} : { chat: {
        historyRevision, messages: {
          ...(approvalTail ? { some: { id: tail.id, createdAt: tail.createdAt } } : {}),
          none: { OR: [
            { createdAt: { gt: tail.createdAt } },
            { createdAt: tail.createdAt, id: { gt: tail.id } },
          ] },
        },
      } }),
    },
    data: { content: encodePersistedAssistantToolMessage(persisted) },
  });
  if (claimed.count !== 1) {
    throw new ApiError({ code: "CONFLICT", message: t(historyRevision === undefined ? "server.approval.alreadyProcessed" : "server.approval.noLongerPending") });
  }
  // Resume from the same saved snapshot whose approval we just claimed.
  return {
    runIds: [...new Set([...(persisted.runIds ?? []), ...(persisted.runId ? [persisted.runId] : [])])],
    priorTools: persisted.tools,
    ...(previous?.missingEvidence ? { missingEvidence: previous.missingEvidence } : {}),
    ...(previous?.heldActions ? { heldActions: previous.heldActions } : {}),
    ...(previous?.offeredTools ? { offeredTools: previous.offeredTools } : {}),
    ...(persisted.skippedTool ? { skippedTool: persisted.skippedTool } : {}),
    ...(persisted.progressBoundary ? { progressBoundary: persisted.progressBoundary } : {}),
  };
}

/**
 * Rejects every pending approval in a reply without continuing the turn, for a model that
 * cannot call tools and so cannot carry on from either answer. Nothing runs; the calls are
 * recorded as rejected, and the conversation goes on from the next message.
 */
export async function declineToolApprovals(chatId: string, messageId: string, reason: string, decision?: { approvals?: string[]; revising?: boolean }) {
  const existing = await db.message.findFirst({ where: {
    chatId, role: "assistant",
    OR: [{ id: messageId }, { clientMessageId: messageId }],
  } });
  const persisted = existing ? decodePersistedAssistantToolMessage(existing.content) : null;
  if (!existing || !persisted) throw new ApiError({ code: "NOT_FOUND", message: t("server.approval.notFound") });
  const pending = persisted.tools.filter(tool => tool.state === "approval-requested" && tool.approval?.id);
  const expected = decision?.approvals;
  const pendingIds = new Set(pending.map(tool => tool.approval!.id));
  if (!pending.length || (decision?.revising && !expected) || (expected &&
    (expected.length !== pending.length || pendingIds.size !== pending.length || expected.some(id => !pendingIds.delete(id))))) {
    throw new ApiError({ code: "CONFLICT", message: t("server.approval.noLongerPending") });
  }
  for (const tool of pending) {
    tool.state = "output-denied";
    tool.approval = { ...tool.approval!, approved: false, reason };
  }
  persisted.completion = { ...persisted.completion, missingEvidence: undefined, heldActions: undefined, delivery: "blocked", reason: "operation-denied" };
  // Guarded on the content read, so a decision made at the same moment elsewhere wins once.
  const declined = await db.message.updateMany({
    where: { id: existing.id, content: existing.content },
    data: { content: encodePersistedAssistantToolMessage(persisted) },
  });
  if (declined.count !== 1) throw new ApiError({ code: "CONFLICT", message: t("server.approval.alreadyProcessed") });
  if (decision?.revising) stopReplySubagents(chatId, [...(persisted.runIds ?? []), ...(persisted.runId ? [persisted.runId] : [])]);
  return pending.map(tool => tool.toolCallId);
}

/** Only a background launch receipt links an answer to a pending report.
 * Neither a shared tool name nor a reused call id identifies that report. */
export function backgroundLaunchIds(messages: Pick<Message, "role" | "content">[]) {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const tool of decodePersistedAssistantToolMessage(message.content)?.tools ?? []) {
      if (tool.toolName !== "runSubagent" || tool.state !== "output-available") continue;
      const output = tool.output as { background?: unknown; id?: unknown } | undefined;
      if (output?.background === true && typeof output.id === "string") ids.add(output.id);
    }
  }
  return ids;
}

/** Close delivery in the same transaction as the rewrite, including reports
 * still running. Keep the underlying report and run available for inspection. */
export async function retireLaunches(tx: Prisma.TransactionClient, chatId: string, removed: Pick<Message, "role" | "content">[], replacement?: string) {
  const ids = backgroundLaunchIds(removed);
  if (!ids.size) return;
  if (replacement) for (const id of backgroundLaunchIds([{ role: "assistant", content: replacement }])) ids.delete(id);
  await tx.subagentRun.updateMany({
    where: { chatId, id: { in: [...ids] }, background: true, delivered: false },
    data: { delivered: true },
  });
}

export async function saveRegeneratedResponse(params: {
  completedRun?: CompletedRun;
  snapshot: Awaited<ReturnType<typeof getRegenerationSnapshot>>;
  userMessageId: string;
  content: string;
  clientMessageId: string;
  alongside?: (client: Prisma.TransactionClient) => Promise<void>;
}) {
  const { snapshot } = params;
  // A regenerated answer may have made pictures too; it refers to them as any answer does.
  const prepared = await prepareMessageMedia(params.content);
  const saved = await db.$transaction(async (tx) => {
    const chat = await tx.chat.findFirst({ where: { id: snapshot.chatId } });
    if (!chat) throw new ApiError({ code: "NOT_FOUND", message: t("server.conversation.notFound") });
    const current = await tx.message.findMany({
      where: { chatId: snapshot.chatId, ...fromMessage(snapshot.from) },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    // A concurrent edit/send must not be discarded by a slower generation.
    // What a request was sent with is written as the request starts, and changes nothing a person wrote.
    const compared = (messages: typeof current) => JSON.stringify(messages.map(({ requestContext: _sentWith, ...message }) => message));
    if (compared(current) !== compared(snapshot.messages)) {
      throw new ApiError({ code: "CONFLICT", message: t("server.chat.changedWhileRegenerating") });
    }
    const index = current.findIndex((message) =>
      message.role === "user" && (message.id === params.userMessageId || message.clientMessageId === params.userMessageId),
    );
    if (index < 0) throw new ApiError({ code: "NOT_FOUND", message: t("server.chat.regenerateMissing") });
    const removedIds = current.slice(index + 1).map((message) => message.id);
    await tx.mediaAsset.updateMany({ where: { references: { some: { messageId: { in: removedIds } } } }, data: { lastUsedAt: new Date() } });
    await invalidateChatSummary(tx, snapshot.chatId);
    await retireLaunches(tx, snapshot.chatId, current.slice(index + 1), prepared.content);
    await tx.message.deleteMany({ where: { id: { in: removedIds } } });
    const message = await tx.message.create({ data: {
      chatId: snapshot.chatId,
      role: "assistant",
      content: prepared.content,
      status: "success",
      clientMessageId: params.clientMessageId,
    } });
    if (prepared.assetIds.length) await replaceMessageMedia(tx, message.id, prepared);
    if (params.completedRun) await commitAnswerRun(tx, snapshot.chatId, params.completedRun);
    await params.alongside?.(tx);
    await tx.chat.update({ where: { id: snapshot.chatId }, data: { lastMessageAt: new Date() } });
    return message;
  });
  announceConversationsChanged();
  return saved;
}

/** Rewrite evidence invalidates compression in the same transaction. */
export async function invalidateChatSummary(tx: Prisma.TransactionClient, chatId: string) {
  await tx.chat.update({ where: { id: chatId }, data: summaryInvalidation });
}
