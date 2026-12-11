import type { ModelMessage, ToolResultPart } from "ai";
import { estimateImageTokens } from "@/lib/models/context-budget";
import type { ConversationImageScope, ImageRead } from "@/lib/media/conversation-images";
import { MEDIA_LIMITS } from "@/lib/media/limits-constants";
import { ASSET_ID_PATTERN } from "@/lib/media/message-codec";
import type { LocalFileImages } from "@/lib/project-files/content";

type MediaStats = { count: number; encodedBytes: number; visualTokens: number };
type ImageContentPart = Extract<ToolResultPart["output"], { type: "content" }>["value"][number];
const base64Head = (data: string) => Buffer.from(data.slice(0, 87_380), "base64");
const base64Bytes = (data: string) => Math.floor(data.length * 3 / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
const encoded = (bytes: number) => 4 * Math.ceil(bytes / 3);

export function stepImageStats(messages: ModelMessage[]): MediaStats {
  const stats = { count: 0, encodedBytes: 0, visualTokens: 0 };
  const add = (data: string | Uint8Array) => {
    const bytes = typeof data === "string" ? base64Bytes(data) : data.byteLength;
    stats.count++;
    stats.encodedBytes += encoded(bytes);
    stats.visualTokens += estimateImageTokens(typeof data === "string" ? base64Head(data) : data, bytes);
  };
  for (const message of messages) {
    if (typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type === "file" && part.mediaType.startsWith("image/")) {
        if (typeof part.data === "string" && part.data.startsWith("data:image/")) add(part.data.slice(part.data.indexOf(",") + 1));
        else if (part.data instanceof Uint8Array) add(part.data);
      }
      if (part.type === "tool-result" && part.output.type === "content") for (const item of part.output.value) if (item.type === "image-data") add(item.data);
    }
  }
  return stats;
}

function receiptImages(part: ToolResultPart): { mediaId: string; available: boolean }[] {
  if (part.output.type !== "json") return [];
  const value = part.output.value as Partial<ImageRead> & { mediaId?: string; status?: string } | null;
  if (part.toolName === "generateImage" && value?.status === "generated" && value.mediaId && ASSET_ID_PATTERN.test(value.mediaId)) return [{ mediaId: value.mediaId, available: true }];
  if (part.toolName === "readConversationHistory" && value?.kind === "conversation-images" && Array.isArray(value.images)) {
    return value.images.slice(0, MEDIA_LIMITS.historyAttachmentCount).filter(image => image && typeof image.mediaId === "string" && ASSET_ID_PATTERN.test(image.mediaId));
  }
  return [];
}

function localImageReceipt(part: ToolResultPart) {
  if (part.output.type !== "json" || (part.toolName !== "readProjectFile" && part.toolName !== "readExternalProjectFile")) return null;
  const value = part.output.value as { kind?: unknown; imageId?: unknown; path?: unknown; width?: unknown; height?: unknown } | null;
  if (value?.kind !== "local-file-image" || typeof value.path !== "string" || typeof value.imageId !== "string") return null;
  return { id: value.imageId, receipt: { path: value.path, width: value.width, height: value.height } };
}

/** Attach pixels to current-turn tool results only. Stable ids stay with every omitted picture. */
export async function prepareStepImages(messages: ModelMessage[], options: { chatId: string; supportsImages: boolean; inputTokens: number; historyAttachments?: { count: number; bytes: number }; signal?: AbortSignal; imageScope?: ConversationImageScope; localFileImages?: LocalFileImages }) {
  const latestUser = messages.map(message => message.role).lastIndexOf("user");
  const sent = new Set<string>();
  const input = options.supportsImages ? messages : messages.map(message => message.role === "user" && Array.isArray(message.content)
    ? { ...message, content: message.content.map(part => part.type === "file" && part.mediaType.startsWith("image/")
      ? { type: "text" as const, text: "[This model cannot see the attached picture.]" } : part) } : message);
  if (options.supportsImages) for (const message of input) {
    if (message.role !== "user" || typeof message.content === "string") continue;
    for (let index = 1; index < message.content.length; index++) {
      const part = message.content[index], label = message.content[index - 1];
      if (part.type !== "file" || !part.mediaType.startsWith("image/") || label.type !== "text") continue;
      const id = /^\[Image attachment, media id: (.+)\]$/.exec(label.text)?.[1];
      if (id && ASSET_ID_PATTERN.test(id)) sent.add(id);
    }
  }
  let encodedBytes = stepImageStats(input).encodedBytes;
  let remainingPixels = Math.floor(options.inputTokens * 0.4);
  let count = options.historyAttachments?.count ?? 0, bytes = options.historyAttachments?.bytes ?? 0;
  const toolResults = input.slice(latestUser + 1).flatMap(message => message.role === "tool" ? message.content.filter(part => part.type === "tool-result") : []);
  const candidates = toolResults.flatMap(receiptImages);
  if (!candidates.length && !toolResults.some(localImageReceipt)) return input;
  const conversationImages = candidates.length && options.supportsImages ? await import("@/lib/media/conversation-images") : null;
  const allowed = conversationImages ? await conversationImages.conversationImageIds(options.chatId, candidates.filter(image => image.available).map(image => image.mediaId), options.imageScope) : new Set<string>();
  const result = input.slice();
  const roomForImage = () => count >= MEDIA_LIMITS.historyAttachmentCount ? 0
    : Math.min(MEDIA_LIMITS.historyAttachmentBytes - bytes, 3 * Math.floor((MEDIA_LIMITS.modelImageEncodedBytes - encodedBytes) / 4));
  function appendImage(data: { bytes: Uint8Array; mediaType: string }, value: ImageContentPart[], receipt: object) {
    const tokens = estimateImageTokens(data.bytes);
    if (tokens > remainingPixels) return false;
    value.push({ type: "text", text: JSON.stringify({ ...receipt, imageAttached: true }) },
      { type: "image-data", data: Buffer.from(data.bytes.buffer, data.bytes.byteOffset, data.bytes.byteLength).toString("base64"), mediaType: data.mediaType });
    count++;
    bytes += data.bytes.byteLength;
    encodedBytes += encoded(data.bytes.byteLength);
    remainingPixels -= tokens;
    return true;
  }
  // Newer requests to inspect a picture get room first. Each comparison retains the requested order.
  for (let index = result.length - 1; index > latestUser; index--) {
    const message = result[index];
    if (message.role !== "tool") continue;
    const content = [...message.content];
    for (let partIndex = content.length - 1; partIndex >= 0; partIndex--) {
      const part = content[partIndex];
      if (part.type !== "tool-result") continue;
      const local = localImageReceipt(part);
      if (local) {
        const image = options.localFileImages?.get(local.id);
        const value: ImageContentPart[] = [];
        let note = !options.supportsImages ? "this model cannot see images; switch to a model that accepts pictures"
          : !image ? "pixels are no longer available; read the file again if needed" : "image exceeds the remaining media budget";
        if (options.supportsImages && image && image.bytes.length <= roomForImage() && remainingPixels > 0) {
          try {
            options.signal?.throwIfAborted();
            await image.verify();
            options.signal?.throwIfAborted();
            appendImage(image, value, local.receipt);
          } catch {
            options.signal?.throwIfAborted();
            note = "file or workspace permission changed; read the file again if needed";
          }
        }
        if (!value.length) value.push({ type: "text", text: JSON.stringify({ ...local.receipt, imageAttached: false, note }) });
        content[partIndex] = { ...part, output: { type: "content", value } };
        continue;
      }
      const images = receiptImages(part);
      if (!images.length) continue;
      const value: ImageContentPart[] = [];
      for (const image of images) {
        options.signal?.throwIfAborted();
        let note = !image.available ? "image unavailable in this conversation" : !options.supportsImages ? "this model cannot see images" :
          !allowed.has(image.mediaId) ? "image no longer available in this conversation" : sent.has(image.mediaId) ? "pixels already included elsewhere in this request" : "image exceeds the remaining media budget";
        const room = roomForImage();
        if (conversationImages && allowed.has(image.mediaId) && !sent.has(image.mediaId) && room > 0 && remainingPixels > 0) {
          try {
            const data = await conversationImages.conversationImageData(image.mediaId, room);
            if (data && appendImage(data, value, { mediaId: image.mediaId, ...(part.toolName === "generateImage" ? { status: "generated" } : {}) })) {
              sent.add(image.mediaId);
              continue;
            }
          } catch { options.signal?.throwIfAborted(); note = "the saved image could not be read"; }
        }
        value.push({ type: "text", text: JSON.stringify({ mediaId: image.mediaId, imageAttached: false, note }) });
      }
      // Keep the generation receipt when no pixels reach a text-only model.
      if (part.toolName !== "generateImage" || value.some(item => item.type === "image-data")) content[partIndex] = { ...part, output: { type: "content", value } };
    }
    result[index] = { ...message, content };
  }
  return result;
}
