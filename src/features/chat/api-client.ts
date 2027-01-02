import { workspaceFetch, workspaceHeaders } from "@/lib/workspace-client";
import { decodePersistedUserMessage } from "@/lib/ai/ui-message";
import type { ApprovalRule } from "@/lib/approvals/rules";
import { getLocale, t } from "@/lib/locale";
import { getApiErrorMessage } from "@/lib/api-error-message";
import { attachmentValidationError } from "@/lib/media/limits";
import { supportsOpenAIImageOptions, type OpenAIImageOptions } from "@/lib/media/generation-recipe";
import { decodeMediaMessage, type MediaReference } from "@/lib/media/message-codec";
import { DefaultChatTransport, type UIMessage } from "ai";
import type { ModelRef } from "@/lib/models/preferences-schema";
import type { AssistantTemplate } from "@/lib/assistants/schema";
import { unconfirmedResultFor, type ChatSummary, type MessagePosition, type MessageStatus, type StoredMessage, type UploadableFilePart } from "@/features/chat/page-utils";
import type { ChatScopedPreferences, SkillCatalogItem, ToolCatalogItem } from "@/features/chat/types";

type Data<T> = { data: T };
type Page<T> = Data<T[]> & { pageInfo?: { nextCursor: string | null; hasMore: boolean } };
export type WorkspaceGrant = { id: string; label: string; realPath: string };
export type ConversationWorkspace = WorkspaceGrant & { hasActiveConversations: boolean };
type GeneratedMedia = { asset: MediaReference; modelId?: string };
type ToolResult = { data: unknown; assistantText?: string };
class ApiClientError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export const isNotFoundError = (error: unknown) => error instanceof ApiClientError && error.status === 404;
export const isConflictError = (error: unknown) => error instanceof ApiClientError && error.status === 409;

async function requestJson<T>(url: string, fallback: string, options?: RequestInit): Promise<T> {
  const response = await workspaceFetch(url, { cache: "no-store", ...options });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok || payload === null) throw new ApiClientError(response.status, getApiErrorMessage(payload, fallback));
  return payload as T;
}

function jsonBody(method: "POST" | "PATCH", body: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

const conversationPath = (id: string) => `/api/conversations/${encodeURIComponent(id)}`;
const messagePath = (chatId: string, messageId: string) => `${conversationPath(chatId)}/messages/${encodeURIComponent(messageId)}`;
const withCursor = (path: string, cursor?: string) => cursor ? `${path}?${new URLSearchParams({ cursor })}` : path;

export async function isSubmissionSaved(chatId: string, messageId: string): Promise<boolean> {
  const fallback = t("chatState.unconfirmed");
  const result = await requestJson<Data<boolean>>(`${messagePath(chatId, messageId)}?submission=1`, fallback);
  if (typeof result.data !== "boolean") throw new Error(fallback);
  return result.data;
}

export const chatApi = {
  listConversations: (cursor?: string) => requestJson<Page<ChatSummary> & { workspaces?: ConversationWorkspace[] }>(withCursor("/api/conversations", cursor), t("chatApi.listConversationsFailed")),
  listProjectConversations: (workspaceId: string, cursor?: string, signal?: AbortSignal) => {
    const query = new URLSearchParams({ workspace: `id:${workspaceId}`, group: "project" });
    if (cursor) query.set("cursor", cursor);
    return requestJson<Page<ChatSummary>>(`/api/conversations?${query}`, t("conversationsHook.loadMoreFailed"), { signal });
  },
  async getConversation(id: string): Promise<Data<ChatSummary | null>> {
    try { return await requestJson<Data<ChatSummary>>(conversationPath(id), t("chatApi.getConversationFailed")); }
    catch (error) {
      if (error instanceof ApiClientError && error.status === 404) return { data: null };
      throw error;
    }
  },
  // The page names a conversation only from its first message, which a model-written title may replace.
  createConversation: (title?: string, assistantTemplateId?: string, modelPreferences?: ChatScopedPreferences, workspaceGrantId?: string) => requestJson<Data<ChatSummary>>("/api/conversations", t("chatApi.createConversationFailed"), jsonBody("POST", { title, assistantTemplateId, ...(assistantTemplateId ? { templateLocale: getLocale() } : {}), modelPreferences, workspaceGrantId, ...(title ? { titleSource: "auto" } : {}) })),
  listAssistants: (signal?: AbortSignal) => requestJson<Data<AssistantTemplate[]>>("/api/assistants", t("ui.chat.api-client.couldNotLoadAssistantTemplates"), { signal }),
  setAssistant: (id: string, assistantTemplateId: string | null) => requestJson<Data<ChatSummary>>(conversationPath(id), t("ui.chat.api-client.couldNotApplyAssistantTemplate"), jsonBody("PATCH", { assistantTemplateId, ...(assistantTemplateId ? { templateLocale: getLocale() } : {}) })),
  setModelPreferences: (id: string, modelPreferences: ChatScopedPreferences) => requestJson<Data<ChatSummary>>(conversationPath(id), t("chatPrefs.saveFailed"), jsonBody("PATCH", { modelPreferences })),
  setPinned: (id: string, pinned: boolean) => requestJson<Data<ChatSummary>>(conversationPath(id), t("sidebar.failed"), jsonBody("PATCH", { pinned })),
  setArchived: (id: string, archived: boolean) => requestJson<Data<ChatSummary>>(conversationPath(id), t("sidebar.failed"), jsonBody("PATCH", { archived })),
  // automatic: a title made from the first message, which a model-written title may still replace; otherwise the user named it.
  renameConversation: (id: string, title: string, options: { automatic?: boolean } = {}) => requestJson<Data<ChatSummary>>(conversationPath(id), t("chatApi.renameConversationFailed"), jsonBody("PATCH", { title, ...(options.automatic ? { titleSource: "auto" } : {}) })),
  setWorkspace: (id: string, workspaceGrantId: string | null) => requestJson<Data<ChatSummary>>(conversationPath(id), t("ui.chat.workspace.failed"), jsonBody("PATCH", { workspaceGrantId })),
  setEphemeral: (id: string, ephemeral: boolean) => requestJson<Data<ChatSummary>>(conversationPath(id), t("chatApi.setEphemeralFailed"), jsonBody("PATCH", { ephemeral })),
  // Opened: what arrived in it has been seen.
  markRead: ({ id, lastMessageAt, messageCount }: MessagePosition & { id: string }) =>
    requestJson<Data<ChatSummary>>(conversationPath(id), t("sidebar.failed"), jsonBody("PATCH", { unread: false, readThrough: { lastMessageAt, messageCount } })),
  // Stops the turn the service is holding in this conversation; false when none was running. With a
  // binding, only the turn it names: a stop that arrives after that turn ended leaves the next one alone.
  stopTurn: async (id: string, binding: { turnId?: string | null; runId?: string | null; messageId?: string | null } = {}) => {
    const query = new URLSearchParams();
    if (binding.turnId) query.set("turnId", binding.turnId);
    if (binding.runId) query.set("runId", binding.runId);
    if (binding.messageId) query.set("messageId", binding.messageId);
    const url = `/api/chat/${encodeURIComponent(id)}/stream${query.size ? `?${query}` : ""}`;
    return (await requestJson<Data<{ stopped: boolean }>>(url, t("chatState.requestFailed"), { method: "DELETE" })).data.stopped === true;
  },
  setApprovalRule: (id: string, approvalRule: ApprovalRule) => requestJson<Data<ChatSummary>>(conversationPath(id), t("approval.saveFailed"), jsonBody("PATCH", { approvalRule })),
  deleteConversation: (id: string) => requestJson<unknown>(conversationPath(id), t("chatApi.deleteConversationFailed"), { method: "DELETE" }),
  listMessages: (id: string, cursor?: string, turnId?: string, signal?: AbortSignal) => requestJson<Page<StoredMessage> & { readThrough?: MessagePosition }>(withCursor(`${conversationPath(id)}/messages`, cursor), t("chatApi.listMessagesFailed"),
    { ...(turnId ? { headers: { "x-ria-wait-turn-id": turnId } } : {}), signal }),
  async editMessage(chatId: string, messageId: string, content: string, expectedTailId: string, originalText: string) {
    // Sending a second full question could exceed the JSON request limit.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(originalText));
    const expectedTextHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    return requestJson<{ historyRevision: number }>(messagePath(chatId, messageId), t("chatApi.saveEditFailed"),
      jsonBody("PATCH", { content, expectedTailId, expectedTextHash }));
  },
  deleteMessage: (chatId: string, messageId: string) => requestJson<unknown>(messagePath(chatId, messageId), t("chatApi.deleteMessageFailed"), { method: "DELETE" }),
  listDocuments: (signal: AbortSignal) => requestJson<Data<Array<{ id: string; filename: string; collection: string | null }>>>("/api/documents", t("ui.chat.api-client.couldNotLoadKnowledgeDocuments"), { signal }),
  listTools: () => requestJson<Data<ToolCatalogItem[]> & { skills?: SkillCatalogItem[] }>("/api/tools?mode=chat", t("chatApi.listToolsFailed")),
  /** What stands in for a conversation's earlier turns, if anything does. */
  async conversationSummary(chatId: string) {
    return (await requestJson<{ data: { summary: string; coveredIds: string[] } | null }>(`/api/conversations/${encodeURIComponent(chatId)}/summary`, t("chat.compact.failed"))).data;
  },
  async runTool(tool: string, input: Record<string, unknown>, chatId?: string) {
    const failed = `${tool} ${t("chatApi.runToolFailed")}`;
    const payload = await requestJson<ToolResult>("/api/tools/run", failed, jsonBody("POST", { tool, input, ...(chatId ? { chatId } : {}) }));
    if (payload.data === undefined) throw new Error(failed);
    return payload;
  },
  async generateImage(prompt: string, model: ModelRef, files: UploadableFilePart[], chatId?: string, options?: OpenAIImageOptions) {
    const inputs = files.map(({ url, mediaType }) => ({ url, mediaType }));
    const fallback = t("chatApi.imageGenerateFailed");
    const payload = await requestJson<GeneratedMedia>("/api/image", fallback, jsonBody("POST", {
      ...(supportsOpenAIImageOptions(model) && options),
      prompt, model, ...(chatId ? { chatId } : {}), inputImages: inputs,
    }));
    if (!payload.asset) throw new Error(fallback);
    return payload;
  },
  async readImage(url: string) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(getApiErrorMessage(await response.json().catch(() => null), t("chatApi.readImageFailed")));
    return response.blob();
  },
  async readStoredImageType(url: string) {
    const response = await fetch(url, { method: "HEAD", cache: "no-store" });
    const mediaType = response.headers.get("Content-Type");
    if (!response.ok || !mediaType?.startsWith("image/")) throw new Error(t("chatApi.readImageFailed"));
    return mediaType;
  },
};

// The service expands file references and normalizes generated media on write.
function sameDirectContent(content: string, saved: string) {
  if (content === saved) return true;
  const user = decodePersistedUserMessage(content);
  if (user) {
    const stored = decodePersistedUserMessage(saved);
    const comparable = (item: NonNullable<typeof user>) => JSON.stringify({
      ...item, files: item.files.map(({ url, mediaType }) => ({ url, mediaType })),
    });
    return !!stored && comparable(user) === comparable(stored);
  }
  const media = decodeMediaMessage(content), stored = decodeMediaMessage(saved);
  return !!media?.assetId && stored?.type === media.type && stored.assetId === media.assetId && stored.text === media.text;
}

export async function persistConversationMessage(params: {
  chatId: string;
  role: "user" | "assistant" | "system";
  content: string;
  clientMessageId: string;
  status?: MessageStatus;
}) {
  const { chatId, status = "success", ...message } = params;
  const fallback = t("chatApi.persistMessageFailed");
  const matches = (saved?: StoredMessage | null) => saved?.clientMessageId === message.clientMessageId && saved.role === message.role
    && saved.status === status && typeof saved.content === "string" && sameDirectContent(message.content, saved.content);
  let receipt: StoredMessage;
  try {
    receipt = (await requestJson<Data<StoredMessage>>(`${conversationPath(chatId)}/messages`, fallback, jsonBody("POST", { ...message, status }))).data;
    if (!receipt?.clientMessageId) throw new Error(fallback);
  } catch (error) {
    if (error instanceof ApiClientError && error.status >= 400 && error.status < 500) throw error;
    // Removing a prompt or replacing a result on a lost response would leave
    // this session out of sync. Check the original ID without replaying a POST.
    const saved = await requestJson<Data<StoredMessage>>(messagePath(chatId, message.clientMessageId), fallback)
      .then(result => result.data, () => null);
    if (!matches(saved)) throw error;
    return;
  }
  // An idempotent write can return the row that already owned this ID.
  if (!matches(receipt)) throw new Error(fallback);
}

/** The operation has already finished. A missing receipt affects only how
 * its result is displayed, never the outcome or whether to run it again. */
export async function persistDirectResult({ promptId, ...result }: Omit<Parameters<typeof persistConversationMessage>[0], "role"> & { promptId: string }) {
  try {
    await persistConversationMessage({ ...result, role: "assistant" });
    return { createdAt: new Date().toISOString() };
  } catch {
    return { unconfirmedResultFor: promptId };
  }
}

export async function filesToUploadParts(files: File[]): Promise<UploadableFilePart[]> {
  const validation = attachmentValidationError(files, true);
  if (validation) throw new Error(validation);
  const form = new FormData();
  for (const file of files) form.append("files", file);
  const payload = await requestJson<Data<Array<MediaReference & { filename?: string }>>>("/api/media/upload", t("chatApi.uploadAttachmentFailed"), { method: "POST", body: form });
  if (!payload.data) throw new Error(t("chatApi.uploadAttachmentFailed"));
  return payload.data.map((asset) => ({ type: "file", url: asset.url, mediaType: asset.mediaType, filename: asset.filename }));
}

class ConversationTransport extends DefaultChatTransport<UIMessage> {
  // The SDK's reconnect GET has no abort signal. An evicted session must
  // also be able to leave while the first GET is waiting for headers.
  async resumeTurn(chatId: string, turnId: string | null, signal: AbortSignal, headers?: HeadersInit) {
    const response = await workspaceFetch(`/api/chat/${encodeURIComponent(chatId)}/stream`, {
      method: "GET", cache: "no-store", signal, headers: turnId ? { "x-ria-resume-turn-id": turnId } : headers,
    });
    if (response.status === 204) return null;
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(t("chatState.requestFailed"));
    }
    return this.processResponseStream(response.body);
  }
}

/** The session can open before its conversation settings arrive. Only the
 * conversation id is stable. Each request supplies its mode and, unless the
 * task owns that choice, its current model. */
export function createChatTransport(activeChatId: string | null) {
  return new ConversationTransport({
    api: "/api/chat",
    headers: () => workspaceHeaders(),
    body: activeChatId ? { chatId: activeChatId } : {},
    prepareSendMessagesRequest: ({ id, messages, trigger, messageId, body }) => ({
      body: { ...body, id, messages: messages.filter(message => !unconfirmedResultFor(message)).slice(-100), trigger, messageId, storedHistory: true },
    }),
  });
}
