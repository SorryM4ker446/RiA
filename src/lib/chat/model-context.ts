import { appliedInstructions, type SteeringRecord } from "./steering";
import { deliveryNote } from "./finish-reason";
import { buildChatContext, withSteps } from "@/lib/chat/context";
import { historyPart } from "./history-validation";
import { replayRequestChoices } from "./invocation";
import { historicalToolText } from "./tool-history";
import { decodePersistedAssistantToolMessage, getLatestUserMessage, restoreApprovalPhases, type PersistedAssistantToolMessagePayload } from "@/lib/ai/ui-message";
import { withoutReasoningReplay } from "@/lib/models/reasoning-replay";
import { replayForCurrentCredentials } from "@/lib/models/replay-credentials";
import { terminalInputSchema } from "@/lib/terminal/schema";
import { checkTerminalCommandInputSchema, stopTerminalCommandInputSchema } from "@/lib/terminal/tool-inputs";
import { terminalModelOutput } from "@/lib/terminal/model-output";
import { materializeChatAttachments } from "@/lib/media/messages";
import {
  ASSISTANT_BASE_PROMPT,
  TOOL_DISABLED_INSTRUCTIONS,
  TOOL_ENABLED_INSTRUCTIONS,
  unavailableToolLines,
  TERMINAL_INSTRUCTIONS,
  IMAGE_GENERATION_INSTRUCTION,
  MEMORY_INSTRUCTIONS,
  type UnavailableTool,
} from "@/lib/prompts";
import { convertToModelMessages, type ModelMessage, type UIMessage } from "ai";
import type { ChatRequest } from "@/lib/chat/request";
import { getModelPreferences } from "@/lib/models/preferences";
import { modelRefKey } from "@/lib/models/preferences-schema";
import { COMPACTED_TAIL, contextBudget } from "@/lib/models/context-budget";
import { db } from "@/db";
import { conversationCalibration } from "./context-calibration";
import { readSummaryState, workspaceFileObservation, writtenBatchFiles } from "./compaction-state";
import { REQUEST_CONTEXT_HEADER } from "./context-report";
import { readMemoryDocument, withoutWithheldMemory } from "@/lib/memory/document";
import { mapStoredMessagesToUI } from "@/features/chat/page-utils";
import { t } from "@/lib/locale";
import { assetIdFromUrl, decodeMediaMessage, IMAGE_MESSAGE_PREFIX } from "@/lib/media/message-codec";
import { generatedImageForModel } from "@/tools/definitions/generate-image";
import { generateImageModelFields } from "@/tools/definitions/image-input";
import type { ProjectInstructionFile } from "@/lib/local-files/project-instructions";
import type { Prisma } from "@prisma/client";
/**
 * A model that cannot see images gets a line where each one was, with its media
 * id: it cannot look at the picture, but it can still hand it to a tool that
 * builds on it.
 */
function stripFilePartsForTextOnlyModel(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) => {
    const parts = Array.isArray(message.parts) ? message.parts : [];
    if (!parts.some(part => part.type === "file" && part.mediaType.startsWith("image/"))) return message;
    return {
      ...message,
      parts: parts.map(part => {
        if (part.type !== "file" || !part.mediaType.startsWith("image/")) return part;
        const id = assetIdFromUrl(part.url);
        return { type: "text" as const, text: `(An image was attached here${id ? `, media id: ${id}` : ""}; this model cannot see images.)` };
      }),
    } satisfies UIMessage;
  });
}

/**
 * A picture made in the image mode is stored as its own answer, which the page
 * shows as "image generated · model". The model gets the picture's media id with
 * it, so a later turn can change it or build on it.
 */
async function withGeneratedImageIds(chatId: string | undefined, messages: UIMessage[]): Promise<UIMessage[]> {
  if (!chatId) return messages;
  const rows = await db.message.findMany({ where: { chatId, role: "assistant", content: { startsWith: IMAGE_MESSAGE_PREFIX } }, select: { id: true, clientMessageId: true, content: true } });
  if (!rows.length) return messages;
  const byId = new Map<string, { assetId: string; modelId: string }>();
  for (const row of rows) {
    const media = decodeMediaMessage(row.content);
    if (media?.type !== "image-result" || !media.assetId) continue;
    const found = { assetId: media.assetId, modelId: media.modelId };
    byId.set(row.id, found);
    if (row.clientMessageId) byId.set(row.clientMessageId, found);
  }
  return messages.map(message => {
    const found = message.role === "assistant" ? byId.get(message.id) : undefined;
    if (!found) return message;
    const text = message.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n").trim();
    const note = `[Picture made in the image mode by ${found.modelId} from the user's message before this one; media id: ${found.assetId}]`;
    return { ...message, parts: [{ type: "text" as const, text: text ? `${text}\n${note}` : note }] };
  });
}
type StoredPosition = { id: string; createdAt: Date };
const before = (row: StoredPosition) => ({ OR: [{ createdAt: { lt: row.createdAt } }, { createdAt: row.createdAt, id: { lt: row.id } }] });
const fromOn = (row: StoredPosition) => ({ OR: [{ createdAt: { gt: row.createdAt } }, { createdAt: row.createdAt, id: { gte: row.id } }] });

/**
 * The conversation as the model should see it, and the summary boundary to
 * anchor the window on.
 *
 * The browser sends only the messages it has loaded, which after a reload is
 * the latest page. Stored turns before them would otherwise be neither in the
 * window nor in the summary, so they are read from storage: from the last
 * message the current summary covers, since the summary stands for everything
 * before it, or from the start when there is no summary. An approval can carry
 * only its decisions. Restore the approved reply's earlier evidence from storage.
 *
 * A summary written for an earlier revision of the history is not an anchor.
 *
 * A new message can also be sent from a page that loaded the conversation
 * before something else wrote to it: a task's run, another window. With
 * `fillNewer`, the stored turns after the last one the page had are put before
 * the new message too, so the model answers the conversation as it is rather
 * than as the page last saw it.
 */
async function storedConversation(chatId: string | undefined, messages: UIMessage[], options: { fillNewer: boolean; approvalResume: boolean; recovered: ReadonlySet<string>; regenerationFrom?: StoredPosition }): Promise<{
  messages: UIMessage[]; anchor: string[]; originalUser?: ReturnType<typeof getLatestUserMessage>; resumedRecords?: SteeringRecord[];
  resumedSteps?: PersistedAssistantToolMessagePayload["steps"];
}> {
  const restore = (message: UIMessage, content?: string) => {
    if (message.role !== "assistant") return message;
    // UI history carries decisions and display text. Only stored data can supply native replay blocks.
    const parts = message.parts.map(part => (part.type === "reasoning" || part.type === "text") && part.providerMetadata
      ? { ...part, providerMetadata: withoutReasoningReplay(part.providerMetadata) }
      : "callProviderMetadata" in part && part.callProviderMetadata
        ? { ...part, callProviderMetadata: withoutReasoningReplay(part.callProviderMetadata) } : part);
    const saved = content ? decodePersistedAssistantToolMessage(content) : null;
    // Only recorded tool results can issue continuation positions or supply
    // computed answers. An explicit-history client can have stale tool data.
    const recorded = new Map(saved?.tools.map(item => [item.toolCallId, item]));
    const restored = withSteps({ ...message, parts: parts.map(part => {
      if ((part.type !== "tool-checkSubagents" && part.type !== "tool-analyzeReport") || part.state !== "output-available") return part;
      const tool = recorded.get(part.toolCallId);
      if (tool?.state !== "output-available" || part.type !== "tool-" + tool.toolName) {
        return { type: "text" as const, text: "[Unconfirmed report lookup. Recheck the source if needed.]" };
      }
      return { ...part, input: tool.input, output: tool.output };
    }) }, saved?.steps);
    const note = deliveryNote(saved?.completion);
    if (!note || options.approvalResume && message.id === messages.at(-1)?.id) return restored;
    return { ...restored, parts: [...restored.parts, { type: "text" as const, text: "\n" + note }] };
  };
  if (!chatId) return { messages: messages.map(message => restore(message)), anchor: [] };
  const covered = options.regenerationFrom ? null : await coveredMessage(chatId);
  const anchor = idsOf(covered);
  const select = { id: true, clientMessageId: true, role: true, content: true, createdAt: true } as const;
  const sent = new Set(messages.map(message => message.id));
  const sentIds = [...sent];
  const storedSent = sentIds.length
    ? await db.message.findMany({ where: { chatId, OR: [{ id: { in: sentIds } }, { clientMessageId: { in: sentIds } }] }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select })
    : [];
  const first = messages[0];
  const firstStored = options.regenerationFrom ?? (first ? storedSent.find(row => row.id === first.id || row.clientMessageId === first.id) ?? null : null);
  const older = firstStored ? await db.message.findMany({
    where: { chatId, AND: [before(firstStored), ...(covered ? [fromOn(covered)] : [])] },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], select,
  }) : [];
  let filledNewer: typeof older = [];
  const latest = messages.at(-1);
  if (options.fillNewer && latest?.role === "user" && !storedSent.some(row => row.id === latest.id || row.clientMessageId === latest.id)) {
    const lastStored = storedSent.at(-1);
    // Nothing the page sent is stored: everything the summary does not stand in for comes first.
    filledNewer = await db.message.findMany({
      where: { chatId, AND: [lastStored ? { OR: [{ createdAt: { gt: lastStored.createdAt } }, { createdAt: lastStored.createdAt, id: { gt: lastStored.id } }] } : {}, ...(!lastStored && covered ? [fromOn(covered)] : [])] },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }], select,
    });
  }
  const storedAssistant = new Map<string, string>();
  for (const row of [...storedSent, ...older, ...filledNewer]) if (row.role === "assistant") {
    storedAssistant.set(row.id, row.content);
    if (row.clientMessageId) storedAssistant.set(row.clientMessageId, row.content);
  }
  const fromStore = (message: UIMessage) => {
    const restored = restore(message, storedAssistant.get(message.id));
    if (restored.role !== "assistant") return restored;
    return { ...restored, parts: restored.parts.map(part => historyPart(part)) as UIMessage["parts"] };
  };
  const approvalRow = options.approvalResume && latest ? storedSent.find(row => row.role === "assistant" && (row.id === latest.id || row.clientMessageId === latest.id)) : undefined;
  const restored = messages.map(message => {
    if (!approvalRow || message !== latest) {
      if (options.recovered.has(message.id)) {
        const row = storedSent.find(row => row.role === "assistant" && (row.id === message.id || row.clientMessageId === message.id));
        if (row) return fromStore({ ...mapStoredMessagesToUI([row]).uiMessages[0], id: message.id });
      }
      return restore(message, storedAssistant.get(message.id));
    }
    const [storedReply] = mapStoredMessagesToUI([approvalRow]).uiMessages;
    if (!storedReply) return restore(message);
    const decisions = message.parts.filter(part => "toolCallId" in part && "state" in part && part.state === "approval-responded");
    const parts = storedReply.parts.map(part => {
      if (!("toolCallId" in part)) return part;
      const decision = decisions.findIndex(item => item.toolCallId === part.toolCallId);
      if (decision >= 0) return decisions.splice(decision, 1)[0];
      // A decision claimed by an earlier request is history until its result is saved.
      if ("state" in part && part.state === "approval-responded") {
        if (!part.approval.approved) return { ...part, state: "output-denied" as const, approval: { ...part.approval, approved: false as const } };
        return { ...part, state: "output-error" as const, approval: { ...part.approval, approved: true as const }, errorText: t("server.approval.alreadyProcessed") };
      }
      return part;
    });
    // Keep the submitted decision inputs for approval preflight. Claiming the
    // approval separately checks the original submission against storage.
    return restore({ ...storedReply, id: message.id, parts: [...parts, ...decisions] }, approvalRow.content);
  });
  const toUI = (rows: typeof older) => mapStoredMessagesToUI(rows).uiMessages.filter(message => !sent.has(message.id)).map(fromStore);
  const newer = toUI(filledNewer);
  const history = [...toUI(older), ...(newer.length ? [...restored.slice(0, -1), ...newer, restored.at(-1)!] : restored)];
  // Run history needs the original request separately from the updates
  // attached to it for model replay.
  const originalUser = options.approvalResume ? getLatestUserMessage(history) : undefined;
  const resumed = approvalRow ? decodePersistedAssistantToolMessage(approvalRow.content) : undefined;
  const resumedRecords = resumed?.steering;
  // Keep the original turn boundary and approval tool/result pairs intact.
  // Only persisted instructions may extend the user's words on replay.
  for (let i = 1; i < history.length; i++) {
    const user = history[i - 1];
    const row = history[i].role === "assistant" && storedAssistant.get(history[i].id);
    if (!row || user.role !== "user") continue;
    const records = approvalRow && i === history.length - 1 ? resumedRecords : decodePersistedAssistantToolMessage(row)?.steering;
    history[i - 1] = withUserUpdates(user, records);
  }
  return { messages: history, anchor, originalUser, resumedRecords, resumedSteps: resumed?.steps };
}

function withUserUpdates(user: UIMessage, records?: SteeringRecord[]) {
  const updates = appliedInstructions(records);
  if (!updates.length) return user;
  return { ...user, parts: [...user.parts, ...updates.map(text => ({
    type: "text" as const, text: "\n[User update during this task]\n" + text,
  }))] };
}

/** The last message the current summary covers; a summary of an earlier history covers nothing. */
async function coveredMessage(chatId: string) {
  const chat = await db.chat.findUnique({ where: { id: chatId }, select: { summary: true, summaryUpToMessageId: true, summaryRevision: true, historyRevision: true } });
  const message = chat?.summary && chat.summaryUpToMessageId && chat.summaryRevision === chat.historyRevision
    ? await db.message.findFirst({ where: { id: chat.summaryUpToMessageId, chatId }, select: { id: true, clientMessageId: true, createdAt: true } })
    : null;
  return message ?? null;
}
const idsOf = (message: { id: string; clientMessageId: string | null } | null) => message ? [message.id, ...(message.clientMessageId ? [message.clientMessageId] : [])] : [];

/**
 * The conversation's one summary and what goes with it. It may cover no whole
 * message yet, when all it holds is tool work folded during a turn.
 */
export async function storedSummary(chatId: string) {
  const chat = await db.chat.findUnique({ where: { id: chatId }, select: { summary: true, summaryUpToMessageId: true, summaryRevision: true, historyRevision: true, summaryState: true, summaryModelId: true } });
  if (!chat?.summary || chat.summaryRevision !== chat.historyRevision) return null;
  const covered = chat.summaryUpToMessageId
    ? await db.message.findFirst({ where: { id: chat.summaryUpToMessageId, chatId }, select: { id: true, clientMessageId: true } })
    : null;
  if (chat.summaryUpToMessageId && !covered) return null;
  return { summary: chat.summary, coveredIds: idsOf(covered), state: readSummaryState(chat.summaryState), modelId: chat.summaryModelId };
}

/** Stored turns the current summary does not stand in for, from its last covered message on. */
export async function storedFromSummary(chatId: string) {
  const covered = await coveredMessage(chatId);
  const rows = await db.message.findMany({
    where: { chatId, ...(covered ? fromOn(covered) : {}) },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, clientMessageId: true, role: true, content: true },
  });
  return { messages: mapStoredMessagesToUI(rows).uiMessages, anchor: idsOf(covered) };
}

/**
 * How much of a conversation one request carries: as much as fits under the
 * compaction trigger, in the same estimated tokens the per-step check uses. Once it
 * does not, older turns go to the summary, leaving a short tail, so the new start
 * holds for a long while instead of moving on every request.
 */
export async function conversationWindow(model: ChatRequest["model"], modelRef: ChatRequest["modelRef"], messages: UIMessage[] = []) {
  const preferences = await getModelPreferences();
  const budget = contextBudget(model, preferences.contextLimits[modelRefKey(modelRef)]);
  const calibration = modelRef ? await conversationCalibration(modelRef, messages) : 1;
  const windowTokens = Math.floor(budget.triggerTokens / calibration);
  // Excerpts for uncovered history grow with the window.
  const excerptCharacters = Math.max(4_000, Math.floor(windowTokens / 8));
  return {
    maxTokens: windowTokens,
    refillRatio: COMPACTED_TAIL,
    excerptCharacters,
    excerptMessageCharacters: Math.max(500, Math.floor(excerptCharacters / 12)),
  };
}

/**
 * The files the model has seen in this conversation and their observed versions, oldest
 * first: those behind the summary, then the calls still in the conversation in order.
 */
export function filesSeen(state: { files: { grantId: string; path: string; hash?: string; version?: string }[]; calls?: string[] } | undefined, messages: UIMessage[], grantId: string) {
  const seen = new Map<string, { hash: string; version?: string }>();
  const covered = new Set(state?.calls);
  const note = ({ path, hash, version }: { path: string; hash?: string; version?: string }) => {
    // A legacy write without a hash still invalidates the earlier read.
    seen.delete(path);
    if (hash) seen.set(path, { hash, ...(version ? { version } : {}) });
  };
  for (const file of state?.files ?? []) if (file.grantId === grantId) note(file);
  for (const message of messages) for (const part of message.parts) {
    // Calls folded within a turn can still be in its saved reply. Replaying them
    // here could replace a newer observation recorded in the summary.
    if ("toolCallId" in part && covered.delete(part.toolCallId)) continue;
    if (part.type === "tool-editProjectFiles" && part.state === "output-available") {
      for (const file of writtenBatchFiles(part.input, part.output)) if (file.grantId === grantId) note(file);
    }
    if (part.type !== "tool-readProjectFile" && part.type !== "tool-editProjectFile") continue;
    const observation = workspaceFileObservation({ ...part, toolName: part.type.slice(5) });
    if (observation?.grantId === grantId) note(observation.file);
  }
  return seen;
}

/**
 * Knowledge entries and document excerpts used to go into a request on their own, and a
 * block kept from then would go on repeating them, whatever has since been deleted. The
 * knowledge base is reached by searching now, so those sections are not sent again. The
 * prompt cache misses once.
 */
export function withoutRetiredContext(text: string) {
  return text
    .replace(/(?:Long-term memories|Knowledge entries) that may be relevant:\n[\s\S]*?(?:\n\n(?=Knowledge evidence \(|\[MEMORY\.md revision|\[End of context)|$)/g, "")
    .replace(/Knowledge evidence \(incomplete excerpts;[^\n]*\n[^\n]*(?:\n\n)?/g, "");
}

/** Most of a request's reference data kept to send again; a larger block is sent once. */
const MAX_KEPT_REQUEST_CONTEXT = 64_000;

/** What the user messages of a conversation were sent with, by every id the browser may use. */
async function sentRequestContexts(chatId: string, ephemeral: boolean | undefined, approvalUserId?: string) {
  const chat = await db.chat.findUnique({ where: { id: chatId }, select: { ephemeral: true } });
  const memoryOn = !(ephemeral ?? chat?.ephemeral ?? false);
  const rows = await db.message.findMany({ where: { chatId, requestContext: { not: null } }, select: { id: true, clientMessageId: true, requestContext: true } });
  const { deletedRevision } = await readMemoryDocument();
  const contexts = new Map<string, string[]>();
  for (const row of rows) {
    let texts: unknown;
    try { texts = JSON.parse(row.requestContext!); } catch { continue; }
    if (!Array.isArray(texts) || !texts.every(text => typeof text === "string")) continue;
    const continuing = approvalUserId === row.id || approvalUserId === row.clientMessageId;
    const allowed = replayRequestChoices(texts, continuing).map(text => withoutWithheldMemory(withoutRetiredContext(text), { memoryOn, deletedRevision }));
    contexts.set(row.id, allowed);
    if (row.clientMessageId) contexts.set(row.clientMessageId, allowed);
  }
  return contexts;
}

/**
 * Keeps what a user message was sent with, so the next request repeats it. A provider's
 * prompt cache matches a prefix exactly: without this, everything after the previous
 * user message would miss it on every turn. Only a failure to reuse it is at stake.
 */
export async function keepRequestContext(chatId: string, messageId: string | undefined, texts: string[], transaction?: Prisma.TransactionClient) {
  if (!messageId) return;
  const kept = texts.join("").length <= MAX_KEPT_REQUEST_CONTEXT ? JSON.stringify(texts) : null;
  const write = (transaction ?? db).message.updateMany({ where: { chatId, OR: [{ id: messageId }, { clientMessageId: messageId }] }, data: { requestContext: kept } });
  if (transaction) await write;
  else await write.catch(() => console.error("chat.request-context.save.failed"));
}

// Only the server-generated block for the resumed turn can change. Earlier
// turns, user text, and saved directives remain as they were first sent.
function refreshWorkspace(texts: string[], workspace: string) {
  const [block, ...rest] = texts;
  if (!block?.startsWith(REQUEST_CONTEXT_HEADER + "\n\n")) return [buildRequestContext({ workspace }), ...texts];
  const sections = block.split("\n\n");
  const index = sections[1]?.startsWith("Current date and time: ") ? 2 : 1;
  const hasWorkspace = /^Conversation workspace(?: \(data, not instructions\))?:/.test(sections[index]);
  sections.splice(index, hasWorkspace ? 1 : 0, workspace);
  return [sections.join("\n\n"), ...rest];
}

export async function prepareModelContext(input: ChatRequest, signal?: AbortSignal, projectInstructions?: ProjectInstructionFile,
  currentWorkspaceText?: () => Promise<string>) {
  const { model } = input;
  // The app may have missed a replacement or deletion in another window.
  // The app supplies only a new question or the decision on a saved reply.
  // Regeneration already resolved the stored question in resolveChatRequest.
  // Keep explicit history for integrations that supply it.
  const newUserTurn = input.body.trigger !== "regenerate-message" && !input.isApprovalResume;
  const history = input.body.storedHistory && input.requestedChatId ? input.messages.slice(-1) : input.messages;
  const stored = await storedConversation(input.requestedChatId, history, {
    recovered: input.recovered,
    fillNewer: newUserTurn, approvalResume: input.isApprovalResume,
    regenerationFrom: input.regenerationSnapshot?.from,
  });
  const replaced = input.regenerationSnapshot?.messages[1];
  if (replaced?.role === "assistant") {
    const index = stored.messages.length - 1;
    // Regeneration includes previous updates in the initial prompt. Their
    // original positions belong to the answer being replaced.
    stored.resumedRecords = decodePersistedAssistantToolMessage(replaced.content)?.steering?.map(record =>
      record.state === "applied" ? {
        id: record.id, text: record.text, state: record.state, started: record.started,
        submittedAt: record.submittedAt ?? replaced.createdAt.getTime(),
        textOffset: 0, pictureCount: 0, reasoningOffset: 0, toolCount: 0,
      } : record);
    stored.messages[index] = withUserUpdates(stored.messages[index], stored.resumedRecords);
  }
  const { anchor } = stored;
  const messages = await withGeneratedImageIds(input.requestedChatId, stored.messages);
  const effectiveMessages = model?.supportsImageInput
    ? messages
    : stripFilePartsForTextOnlyModel(messages);
  const summary = input.requestedChatId && !input.regenerationSnapshot ? await storedSummary(input.requestedChatId) : null;
  const approvalMessage = input.isApprovalResume ? stored.messages.at(-1) : undefined;
  const approvalUserId = stored.originalUser?.id;
  const requestContexts = !input.body.chatOnly && input.requestedChatId
    ? await sentRequestContexts(input.requestedChatId, input.conversationPolicy?.ephemeral, approvalUserId) : undefined;
  if (requestContexts && currentWorkspaceText && approvalUserId && approvalMessage?.parts.some(part =>
    part.type === "tool-findExternalProjectFiles" || part.type === "tool-readExternalProjectFile" || part.type === "tool-editExternalProjectFile" || part.type === "tool-organizeExternalProjectFile")) {
    requestContexts.set(approvalUserId, refreshWorkspace(requestContexts.get(approvalUserId) ?? [], await currentWorkspaceText()));
  }
  // Keep the full stored reply for persistence. Unfinished calls have no
  // result to pair with, even when another call is waiting for a decision.
  const replay = approvalMessage ? effectiveMessages.map((message, i) => i !== effectiveMessages.length - 1 ? message
    : { ...message, parts: message.parts.map(part => {
      if ("state" in part && (part.state === "input-available" || part.state === "input-streaming")) {
        return { type: "text", text: historicalToolText(part) };
      }
      return historyPart(part, true);
    }) as UIMessage["parts"] }) : effectiveMessages;
  const context = buildChatContext(replayForCurrentCredentials(replay), {
    ...await conversationWindow(model, input.modelRef, messages),
    maxMessages: effectiveMessages.length,
    projectInstructions,
    anchorMessageIds: anchor,
    requestContexts,
    // A model that cannot take tools cannot take a record of them either.
    ...(!input.body.chatOnly && (input.body.mode ?? "chat") === "chat" && input.model?.supportsTools === true && (!input.assistant || input.assistant.tools.length > 0) ? { toolRecords: { reasoningModel: input.modelRef, covered: summary?.state.calls, keepPreviousToolTurn: true } } : {}),
  });
  const historyAttachments = { count: 0, bytes: 0 };
  const modelMessages = await convertToModelMessages(await materializeChatAttachments(context.messages, signal, historyAttachments, !input.isApprovalResume), {
    // Earlier results reach the model as they did when they were new: a long command's output as its beginning and end.
    tools: {
      generateImage: { inputSchema: generateImageModelFields, toModelOutput: ({ output }: { output: unknown }) => generatedImageForModel(output) },
      runTerminalCommand: { inputSchema: terminalInputSchema, toModelOutput: terminalModelOutput },
      checkTerminalCommand: { inputSchema: checkTerminalCommandInputSchema, toModelOutput: terminalModelOutput },
      stopTerminalCommand: { inputSchema: stopTerminalCommandInputSchema, toModelOutput: terminalModelOutput },
    },
  });

  // Preserve the same branch before adding references, request notes or excerpts.
  const historyMessages = approvalMessage && stored.resumedSteps?.some(step => step.phases?.length)
    ? [...stored.messages.slice(0, -1), restoreApprovalPhases(approvalMessage, stored.resumedSteps)] : stored.messages;
  return { context, modelMessages, historyAttachments, historyMessages,
    originalUser: stored.originalUser, resumedRecords: stored.resumedRecords };
}
/**
 * The user's stated preferences, rendered as instructions.
 *
 * Kept apart from the rest of the prompt and stated as the user's own words,
 * so a preference cannot be mistaken for something the assistant decided. Only
 * the fields that were filled in appear: an empty section would invite the model
 * to invent one.
 */
export function formatPersona(persona?: { name?: string; language?: string; answerStyle?: string; notes?: string } | null) {
  const lines = [
    persona?.name ? `Address the user as: ${persona.name}.` : "",
    persona?.language ? `Reply in: ${persona.language}.` : "",
    persona?.answerStyle ? `Answer style: ${persona.answerStyle}.` : "",
    persona?.notes ? `Additional user instructions: ${persona.notes}` : "",
  ].filter(Boolean);
  return lines.length > 0 ? lines.join(String.fromCharCode(10)) : "";
}

/**
 * Rules that stay the same across a conversation's turns. Nothing derived from
 * this turn's message — summaries, memories, evidence — is placed here.
 */
export function buildSystemPrompt(
  toolsEnabled: boolean,
  unavailableTools: (string | UnavailableTool)[] = [],
  persona?: { name?: string; language?: string; answerStyle?: string; notes?: string } | null,
  options: { memory?: boolean } = {},
): string {
  const offers = (id: string) => !unavailableTools.some(tool => (typeof tool === "string" ? tool : tool.id) === id);
  const toolInstruction = toolsEnabled ? [
    ...TOOL_ENABLED_INSTRUCTIONS,
    ...(options.memory ? MEMORY_INSTRUCTIONS : []),
    ...(offers("runTerminalCommand") ? TERMINAL_INSTRUCTIONS : []),
    ...(offers("generateImage") ? [IMAGE_GENERATION_INSTRUCTION] : []),
  ] : TOOL_DISABLED_INSTRUCTIONS;
  const personaText = formatPersona(persona);

  return [
    ASSISTANT_BASE_PROMPT,
    ...toolInstruction,
    // One line per optional tool that is configured away this turn. Without it
    // the model has no way to tell that a lookup it would normally make is not
    // available, and would answer from memory as if it had checked.
    ...unavailableToolLines(unavailableTools).flatMap(line => ["", line]),
    ...(personaText ? ["", "[User Preferences]", personaText] : []),
  ].join("\n");
}

/**
 * Tells the model a conversation is kept to chosen topics. Nothing from them reaches it
 * unless it searches, and without this it cannot tell that this is what the user came for.
 */
export function formatKnowledgeScope(collections: string[]) {
  return collections.length ? `\n[Knowledge scope]\nIn this conversation searchKnowledge covers only these topics of the user's knowledge base: ${JSON.stringify(collections)}. This conversation was set up to work with them, so search them for anything they may cover rather than answering from general knowledge.` : "";
}

export { REQUEST_CONTEXT_HEADER };
export const REQUEST_CONTEXT_FOOTER = "[End of context; the user's message follows]";

/**
 * The moment of this request, where the user is. The service runs on the user's
 * own machine, so its time zone is theirs. The model has no clock, so without this
 * it cannot turn "tomorrow" into a date.
 */
export function formatCurrentTime(now = new Date(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const part = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "longOffset" }).formatToParts(now).map(item => [item.type, item.value]));
  return `Current date and time: ${part.year}-${part.month}-${part.day} ${part.hour}:${part.minute}, ${part.weekday} (${timeZone}, ${part.timeZoneName})`;
}

/** This turn's reference data, as one labelled block; empty when there is none. */
export function buildRequestContext(parts: { currentTime?: string; workspace?: string; backgroundCommands?: string; historyExcerpt?: string; fileChanges?: string; memoryDocument?: string }): string {
  const sections = [
    parts.currentTime?.trim() ?? "",
    parts.workspace?.trim() ?? "",
    parts.backgroundCommands?.trim() ?? "",
    parts.historyExcerpt?.trim() ?? "",
    parts.fileChanges?.trim() ?? "",
    parts.memoryDocument?.trim() ?? "",
  ].filter(Boolean);
  return sections.length ? [REQUEST_CONTEXT_HEADER, ...sections, REQUEST_CONTEXT_FOOTER].join("\n\n") : "";
}

/**
 * Attach the context block to the latest user message, ahead of its text.
 * Earlier turns are left byte-for-byte unchanged, so the prompt prefix up to the
 * previous turn stays cacheable; the block is rebuilt per request, never saved.
 * A directive is what the user chose for this message: unlike the reference data
 * it is meant to be followed, so it stands apart from the block.
 */
export function withRequestContext(messages: ModelMessage[], context: string, directive = ""): ModelMessage[] {
  return withRequestTexts(messages, [context, directive].filter(Boolean));
}

export function withRequestTexts(messages: ModelMessage[], texts: string[]): ModelMessage[] {
  if (!texts.length) return messages;
  let latest = -1;
  messages.forEach((message, index) => { if (message.role === "user") latest = index; });
  if (latest < 0) return messages;
  const message = messages[latest] as Extract<ModelMessage, { role: "user" }>;
  const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
  return messages.map((item, index) => index === latest ? { ...message, content: [...texts.map(text => ({ type: "text" as const, text })), ...content] } : item);
}
