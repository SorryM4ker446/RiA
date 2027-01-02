import type { AssistantSnapshot } from "@/lib/assistants/schema";
import type { GenerationMode, ModelRef } from "@/lib/models/preferences-schema";
import type { ChatModelPreferences } from "@/lib/chat/model-preferences";
import type { ApprovalRule } from "@/lib/approvals/rules";
import { displaySteps } from "@/lib/ai/message-steps";
import {
  decodePersistedAssistantToolMessage,
  decodePersistedUserMessage,
} from "@/lib/ai/ui-message";
import { assetIdFromUrl, decodeMediaMessage, directMediaFailure, encodeMediaMessage, IMAGE_MESSAGE_PREFIX, mediaUrl, VIDEO_MESSAGE_PREFIX, type StoredMediaMessage } from "@/lib/media/message-codec";
import { formatDateTime } from "@/lib/locale";
import { t } from "@/lib/locale";
import { UIMessage } from "ai";

export type ChatSummary = {
  updatedAt?: string;
  id: string;
  title: string;
  lastMessageAt: string;
  messageCount: number;
  pinned?: boolean;
  archived?: boolean;
  ephemeral?: boolean;
  documentScope?: string;
  workspaceGrantId?: string | null;
  /** What the model may do in the workspace without asking; a task's conversation shows the task's. */
  approvalRule?: ApprovalRule;
  assistantConfig?: AssistantSnapshot | null;
  modelPreferences?: Partial<ChatModelPreferences> | null;
  queueNeedsReview?: boolean;
  tags?: string[];
  /**
   * The task that owns this conversation. It adds to it on its own, and decides
   * the model (null: the default chat model) and folder every turn here uses.
   */
  task?: { id: string; model: ModelRef | null; running?: boolean } | null;
  /** The latest answer waits for the user to approve a tool call. */
  awaitingApproval?: boolean;
  /** A turn the service is holding in it now, whoever started it. */
  answering?: boolean;
  /** That turn is waiting for a place to run. */
  queued?: boolean;
  /** An answer arrived that has not been opened yet. */
  unread?: boolean;
};

export type SummaryChange = "unread" | "readThrough" | "title" | "pinned" | "modelPreferences" | "workspaceGrantId" | "assistantConfig";

export type MessagePosition = Pick<ChatSummary, "lastMessageAt" | "messageCount">;

export function sameMessagePosition(chat: MessagePosition & { id: string }, other: Partial<ChatSummary>) {
  return chat.id === other.id && chat.lastMessageAt === other.lastMessageAt && chat.messageCount === other.messageCount;
}

export function sameModelPreferences(left: ChatSummary["modelPreferences"], right: ChatSummary["modelPreferences"]) {
  if (!left || !right) return !left && !right;
  return left.modelMode === right.modelMode && (["selectedChatModel", "selectedImageModel"] as const).every(field => {
    const a = left[field], b = right[field];
    return a === b || (a && b && a.providerId === b.providerId && a.modelId === b.modelId);
  });
}

function sameAssistantConfig(left: ChatSummary["assistantConfig"], right: ChatSummary["assistantConfig"]) {
  if (!left || !right) return !left && !right;
  return left.templateId === right.templateId && left.templateRevision === right.templateRevision &&
    left.name === right.name && left.description === right.description && left.instructions === right.instructions &&
    left.model?.providerId === right.model?.providerId && left.model?.modelId === right.model?.modelId &&
    left.usesMemory === right.usesMemory && left.workspaceFileToolsExplicit === right.workspaceFileToolsExplicit &&
    left.tools.length === right.tools.length && left.tools.every((tool, index) => tool === right.tools[index]) &&
    left.collections.length === right.collections.length && left.collections.every((name, index) => name === right.collections[index]);
}

/** A PATCH returns the whole conversation, including unrelated settings as
 * they were at commit time. Only accept the fields that operation owned. */
export function mergeConversationReceipt(current: ChatSummary[], before: Pick<ChatSummary, "id"> & Partial<ChatSummary>, saved: ChatSummary, change: SummaryChange) {
  if (saved?.id !== before.id || saved.archived) return current;
  const fields = change === "assistantConfig" ? ["assistantConfig", "documentScope", "ephemeral", "title"] as const :
    [change === "readThrough" ? "unread" as const : change];
  return current.map(chat => {
    if (chat.id !== before.id) return chat;
    const older = chat.updatedAt && saved.updatedAt && chat.updatedAt > saved.updatedAt;
    // A matching conditional PATCH confirms this exact position, even if a
    // different setting has since advanced updatedAt. A general event cannot.
    if (change === "readThrough" && (saved.unread !== false || !sameMessagePosition(saved, before) || !sameMessagePosition(chat, before))) return chat;
    if (change === "unread" && (typeof saved.unread !== "boolean" || older || chat.lastMessageAt > saved.lastMessageAt ||
      (chat.lastMessageAt === saved.lastMessageAt && chat.messageCount > saved.messageCount))) return chat;
    // A list refresh recreates the snapshot. Only a different template
    // supersedes the whole receipt, including its scope and memory defaults.
    if (older && change === "assistantConfig" && !sameAssistantConfig(chat.assistantConfig, before.assistantConfig)) return chat;
    const next = { ...chat };
    for (const field of fields) {
      // Another field may have a newer receipt. It cannot disprove this
      // change unless the field itself has also changed since submission.
      if (!(field in saved)) continue;
      if (older && field !== "assistantConfig" &&
        (field === "modelPreferences" ? !sameModelPreferences(chat[field], before[field]) : chat[field] !== before[field])) continue;
      Object.assign(next, { [field]: saved[field] });
      if (field === "modelPreferences") {
        if (saved.queueNeedsReview) next.queueNeedsReview = true;
        else delete next.queueNeedsReview;
      }
    }
    if (!older && saved.updatedAt) next.updatedAt = saved.updatedAt;
    return next;
  });
}

/**
 * A message as the browser receives it, so the fields are the serialised ones.
 *
 * `createdAt` is a string from the API and a `Date` from a database row; either
 * reaches the interface as an ISO string in the message's metadata.
 * `status` is here because the API does send it and a message can be stored as
 * pending, successful or failed.
 */
export type StoredMessage = {
  id: string;
  clientMessageId: string | null;
  role: "user" | "assistant" | "system";
  content: string;
  status?: "pending" | "success" | "error";
  createdAt?: string | Date;
};

export type ToolPart = Extract<UIMessage["parts"][number], { type: `tool-${string}` }>;
export type FilePart = Extract<UIMessage["parts"][number], { type: "file" }>;
export type ModelMode = GenerationMode;
export type MessageStatus = "pending" | "success" | "error";

/** A direct result shown locally while its history write is unconfirmed. */
export function unconfirmedResultFor(message: UIMessage) {
  return (message.metadata as { unconfirmedResultFor?: string } | undefined)?.unconfirmedResultFor;
}

export type StoredImageMessagePayload = StoredMediaMessage & { type: "image-result" };

export type UploadableFilePart = {
  type: "file";
  url: string;
  mediaType: string;
  filename?: string;
};

/** The stream can resume an existing assistant with or without step markers.
 * Count its actual text in SDK order, including whitespace before a later
 * continuation. Only the displayed end excludes the trailing whitespace. */
export function streamTextLength(message: UIMessage, end: "raw" | "visible" = "raw") {
  let length = 0;
  for (let i = message.parts.length - 1; i >= 0; i--) {
    const part = message.parts[i];
    if (part.type === "text") length += end === "visible" && !length ? part.text.trimEnd().length : part.text.length;
  }
  return length;
}

export function readText(message: UIMessage): string {
  const text = message.parts
    .filter(
      (part): part is Extract<(typeof message.parts)[number], { type: "text" }> =>
        part.type === "text",
    )
    .map((part) => part.text)
    .join("")
    .trim();

  if (text.length > 0) return text;

  const legacyContent = (message as { content?: unknown }).content;
  return typeof legacyContent === "string" ? legacyContent : "";
}

export function isToolPart(part: UIMessage["parts"][number]): part is ToolPart {
  return (
    typeof part.type === "string" &&
    part.type.startsWith("tool-") &&
    "toolCallId" in part &&
    "state" in part
  );
}

export function formatToolState(state: string): {
  label: string;
  variant: "secondary" | "success" | "warning" | "danger";
} {
  switch (state) {
    case "input-streaming":
      return { label: t("chat.toolState.inputStreaming"), variant: "secondary" };
    case "input-available":
      return { label: t("chat.toolState.inputAvailable"), variant: "secondary" };
    case "approval-requested":
      return { label: t("chat.toolState.approvalRequested"), variant: "warning" };
    case "approval-responded":
      return { label: t("chat.toolState.approvalResponded"), variant: "success" };
    case "output-available":
      return { label: t("chat.toolState.outputAvailable"), variant: "success" };
    case "output-error":
      return { label: t("chat.toolState.outputError"), variant: "danger" };
    case "output-denied":
      return { label: t("chat.toolState.outputDenied"), variant: "warning" };
    default:
      return { label: state, variant: "secondary" };
  }
}

export function encodeImageMessage(payload: StoredImageMessagePayload): string {
  return encodeMediaMessage(payload);
}

export function getFileParts(message: UIMessage): FilePart[] {
  return message.parts.filter((part): part is FilePart => part.type === "file");
}

type ReplyMedia = { images: Record<string, string>; videos: Record<string, string> };

// A direct failure has text but no file to display or report as missing.
export function directReplyKind(message: UIMessage, media: ReplyMedia) {
  if (Object.hasOwn(media.videos, message.id)) return "video";
  if (Object.hasOwn(media.images, message.id)) return "image";
  return (message.metadata as { directMediaFailure?: "image" | "video" } | undefined)?.directMediaFailure;
}

// The chat transport can only replace a chat answer. A picture made by a
// chat tool belongs to that answer, while an image-mode result stands alone.
export function canRegenerateInChat(message: UIMessage, mode: ModelMode, media: ReplyMedia) {
  return mode === "chat" && !directReplyKind(message, media);
}

/** Sending a revision as a new turn preserves later turns and standalone media. */
export function editRequiresResend(messages: UIMessage[], messageId: string, mode: ModelMode, media: ReplyMedia) {
  const index = messages.findIndex(message => message.id === messageId);
  return index >= 0 && (mode !== "chat" || messages.slice(index + 1).some(message =>
    message.role === "user" || !canRegenerateInChat(message, mode, media)));
}

export function mapStoredMessagesToUI(messages: StoredMessage[]): {
  uiMessages: UIMessage[];
  imageMap: Record<string, string>;
  videoMap: Record<string, string>;
} {
  const imageMap: Record<string, string> = {};
  const videoMap: Record<string, string> = {};
  const mapped = messages.map((message) => {
    const normalizedClientMessageId =
      typeof message.clientMessageId === "string" && message.clientMessageId.trim().length > 0
        ? message.clientMessageId.trim()
        : null;
    const uiMessageId = normalizedClientMessageId ?? message.id;
    const media = decodeMediaMessage(message.content);
    const parsedAssistantToolMessage = decodePersistedAssistantToolMessage(message.content);
    const parsedUserMessage = decodePersistedUserMessage(message.content);

    if (media?.type === "image-result" || (message.role === "assistant" && message.content.startsWith(IMAGE_MESSAGE_PREFIX))) {
      imageMap[uiMessageId] = media?.assetId ? mediaUrl(media.assetId) : media?.dataUrl || "";
      return {
        id: uiMessageId,
        role: message.role,
        parts: [{ type: "text", text: media?.text ?? t("server.media.assetUnavailable") }],
      } satisfies UIMessage;
    }

    if (media?.type === "video-result" || (message.role === "assistant" && message.content.startsWith(VIDEO_MESSAGE_PREFIX))) {
      // Only a successful import can turn a legacy file into a playable URL.
      // A damaged receipt still identifies a video and must keep its prompt.
      const id = media?.assetId || assetIdFromUrl(media?.videoUrl ?? "");
      videoMap[uiMessageId] = id ? mediaUrl(id) : "";
      return {
        id: uiMessageId,
        role: message.role,
        parts: [{ type: "text", text: media?.text ?? "" }],
      } satisfies UIMessage;
    }

    if (parsedAssistantToolMessage) {
      const parts: UIMessage["parts"] = [];
      // A joining window can read the claimed decision before its results.
      // Both local and reconnected continuations append to the raw prefix.
      const continuing = parsedAssistantToolMessage.tools.some(tool => tool.state === "approval-requested" || tool.state === "approval-responded");

      // The page receives display text. The server restores native replay data from storage.
      if (parsedAssistantToolMessage.reasoning) {
        const prefix = continuing ? parsedAssistantToolMessage.steps?.map(step => step.reasoning ?? "").join("") : undefined;
        parts.push({ type: "reasoning", state: "done",
          text: prefix?.trim() === parsedAssistantToolMessage.reasoning ? prefix : parsedAssistantToolMessage.reasoning });
      }

      if (parsedAssistantToolMessage.text) {
        const prefix = continuing ? parsedAssistantToolMessage.steps?.map(step => step.text ?? "").join("") : undefined;
        parts.push({ type: "text", text: prefix?.trim() === parsedAssistantToolMessage.text ? prefix : parsedAssistantToolMessage.text });
      }

      for (const tool of parsedAssistantToolMessage.tools) {
        if (tool.dynamic) {
          parts.push({ type: "dynamic-tool", toolName: tool.toolName, toolCallId: tool.toolCallId,
            state: "output-error", input: undefined, errorText: t("chatState.toolRunFailed") });
          continue;
        }
        parts.push({
          type: `tool-${tool.toolName}` as `tool-${string}`,
          ...(tool.title ? { title: tool.title } : {}),
          toolCallId: tool.toolCallId,
          state: tool.state,
          ...(tool.input !== undefined ? { input: tool.input } : {}),
          ...(tool.output !== undefined ? { output: tool.output } : {}),
          ...(tool.errorText ? { errorText: tool.errorText } : {}),
          ...(tool.approval ? { approval: tool.approval } : {}),
        } as UIMessage["parts"][number]);
      }

      return {
        id: uiMessageId,
        role: message.role,
          ...(parsedAssistantToolMessage.steering || parsedAssistantToolMessage.completion || parsedAssistantToolMessage.thinking || parsedAssistantToolMessage.steps || parsedAssistantToolMessage.skippedTool || parsedAssistantToolMessage.usageId || parsedAssistantToolMessage.runId || parsedAssistantToolMessage.runIds?.length || parsedAssistantToolMessage.modelLabel || parsedAssistantToolMessage.contextBudget || parsedAssistantToolMessage.documentSources?.length || parsedAssistantToolMessage.unavailableTools?.length || parsedAssistantToolMessage.documentDiagnostics
          ? { metadata: {
              ...(parsedAssistantToolMessage.completion ? { completion: parsedAssistantToolMessage.completion } : {}),
              ...(parsedAssistantToolMessage.runId ? { runId: parsedAssistantToolMessage.runId } : {}),
              ...(parsedAssistantToolMessage.usageId ? { usageId: parsedAssistantToolMessage.usageId } : {}),
              ...(parsedAssistantToolMessage.runIds?.length ? { runIds: parsedAssistantToolMessage.runIds } : {}),
              ...(parsedAssistantToolMessage.modelLabel ? { modelLabel: parsedAssistantToolMessage.modelLabel } : {}),
              ...(parsedAssistantToolMessage.answeredBy && (!message.status || message.status === "success")
                ? { answeredBy: parsedAssistantToolMessage.answeredBy } : {}),
              ...(parsedAssistantToolMessage.contextBudget ? { contextBudget: parsedAssistantToolMessage.contextBudget } : {}),
              ...(parsedAssistantToolMessage.documentDiagnostics ? { documentDiagnostics: parsedAssistantToolMessage.documentDiagnostics } : {}),
              ...(parsedAssistantToolMessage.documentSources?.length ? { documentSources: parsedAssistantToolMessage.documentSources } : {}),
              ...(parsedAssistantToolMessage.unavailableTools?.length ? { unavailableTools: parsedAssistantToolMessage.unavailableTools } : {}),
              ...(parsedAssistantToolMessage.steering ? { steering: parsedAssistantToolMessage.steering } : {}),
              ...(parsedAssistantToolMessage.skippedTool ? { skippedTool: parsedAssistantToolMessage.skippedTool } : {}),
              ...(parsedAssistantToolMessage.thinking ? { thinking: parsedAssistantToolMessage.thinking } : {}),
              ...(parsedAssistantToolMessage.steps ? { steps: displaySteps.parse(parsedAssistantToolMessage.steps) } : {}),
            } }
          : {}),
        parts: parts.length > 0 || parsedAssistantToolMessage.steering?.length ? parts : [{ type: "text", text: t("chat.messages.toolCallFallback") }],
      } satisfies UIMessage;
    }

    if (parsedUserMessage) {
      const parts: UIMessage["parts"] = [];
      if (parsedUserMessage.text) {
        parts.push({ type: "text", text: parsedUserMessage.text });
      }
      for (const file of parsedUserMessage.files) {
        parts.push({
          type: "file",
          url: file.url,
          mediaType: file.mediaType,
          ...(file.filename ? { filename: file.filename } : {}),
        });
      }

      return {
        id: uiMessageId,
        role: message.role,
        ...(parsedUserMessage.invocation || parsedUserMessage.notice || parsedUserMessage.resumeRunId || parsedUserMessage.workspaceReferences?.length ? { metadata: {
          ...(parsedUserMessage.invocation ? { invocation: parsedUserMessage.invocation } : {}),
          ...(parsedUserMessage.notice ? { notice: parsedUserMessage.notice } : {}),
          ...(parsedUserMessage.resumeRunId ? { resumeRunId: parsedUserMessage.resumeRunId } : {}),
          ...(parsedUserMessage.workspaceReferences?.length ? { workspaceReferences: parsedUserMessage.workspaceReferences } : {}),
        } } : {}),
        parts: parts.length > 0 ? parts : [{ type: "text", text: t("chat.messages.attachmentOnlyFallback") }],
      } satisfies UIMessage;
    }

    return {
      id: uiMessageId,
      role: message.role,
      parts: [{ type: "text", text: message.content }],
    } satisfies UIMessage;
  });

  // Added here because each kind of message above builds its own metadata, or none.
  const uiMessages = mapped.map((message, index): UIMessage => {
    const saved = messages[index].createdAt;
    const at = saved === undefined ? null : new Date(saved);
    const createdAt = at && !Number.isNaN(at.getTime()) ? at.toISOString() : null;
    const interrupted = message.role === "assistant" && messages[index].status === "error";
    const failure = directMediaFailure(messages[index]);
    if (!createdAt && !interrupted) return message;
    return { ...message, metadata: { ...(message.metadata as object | undefined),
      ...(createdAt ? { createdAt } : {}), ...(interrupted ? { interrupted } : {}),
      ...(failure ? { directMediaFailure: failure } : {}) } };
  });
  return { uiMessages, imageMap, videoMap };
}

export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatDateTime(date, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function getMessageRoleLabel(role: UIMessage["role"]): string {
  if (role === "user") return t("chat.role.user");
  if (role === "assistant") return t("chat.role.assistant");
  return t("chat.role.system");
}

/** What a turn's stream says while it waits for a place, or while the provider is retried. */
export type TurnNotice = { state: "organizing" } | { state: "queued"; ahead: number } | { state: "retrying"; attempt: number; seconds: number; retryAt?: number } | { state: "reviewing" };
