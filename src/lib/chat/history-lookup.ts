import { decodePersistedAssistantToolMessage, decodePersistedUserMessage } from "@/lib/ai/ui-message";
import { db } from "@/db";
import { ApiError } from "@/lib/server/api-error";
import { messageImages, throughMessage, type ConversationImageScope } from "@/lib/media/conversation-images";
import { decodeMediaMessage } from "@/lib/media/message-codec";
import { appliedInstructions } from "./steering";

const PAGE_CHARACTERS = 20_000, SNIPPET_CHARACTERS = 200, MAX_MATCHES = 10;

type Entry = {
  messageId: string;
  role: string;
  text: string;
  appliedUserUpdates: string[];
  tools: { toolCallId: string; toolName: string; record: string }[];
};

function entryOf(row: { id: string; role: string; content: string }): Entry {
  const assistant = decodePersistedAssistantToolMessage(row.content);
  if (assistant) return {
    messageId: row.id, role: row.role, text: assistant.text,
    appliedUserUpdates: row.role === "assistant" ? appliedInstructions(assistant.steering) : [],
    tools: assistant.tools.map(tool => ({
      toolCallId: tool.toolCallId, toolName: tool.toolName,
      record: JSON.stringify({ state: tool.state, approved: tool.approval?.approved, input: tool.input, output: tool.output, errorText: tool.errorText }),
    })),
  };
  const text = decodePersistedUserMessage(row.content)?.text ?? decodeMediaMessage(row.content)?.text ?? row.content;
  return { messageId: row.id, role: row.role, text, appliedUserUpdates: [], tools: [] };
}

const page = (text: string, offset: number) => ({ text: text.slice(offset, offset + PAGE_CHARACTERS), totalCharacters: text.length, nextOffset: offset + PAGE_CHARACTERS < text.length ? offset + PAGE_CHARACTERS : null });

function snippet(text: string, at: number, length: number) {
  const start = Math.max(0, at - SNIPPET_CHARACTERS);
  return `${start ? "..." : ""}${text.slice(start, at + length + SNIPPET_CHARACTERS)}${at + length + SNIPPET_CHARACTERS < text.length ? "..." : ""}`;
}

/** A conversation's own saved messages and tool results; nothing outside it. */
export async function lookupConversationHistory(chatId: string | null | undefined, input: { toolCallId?: string; messageId?: string; query?: string; offset?: number }, through?: ConversationImageScope["through"]) {
  if (!chatId) throw new ApiError({ code: "VALIDATION_ERROR", message: "This tool only works inside a conversation." });
  const rows = await db.message.findMany({ where: { chatId, ...throughMessage(through) }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true, clientMessageId: true, role: true, content: true } });
  const offset = input.offset ?? 0;
  if (input.messageId) {
    const row = rows.find(item => item.id === input.messageId) ?? rows.find(item => item.clientMessageId === input.messageId);
    if (!row) return { found: false as const };
    const entry = entryOf(row);
    const images = messageImages(row.id, row.content);
    // The updates belong to the user and are stored on the reply. Return
    // them once, separately from the assistant text and its offsets.
    return { found: true as const, messageId: entry.messageId, role: entry.role, toolCallIds: entry.tools.map(tool => tool.toolCallId),
      ...(offset === 0 && entry.appliedUserUpdates.length ? { appliedUserUpdates: entry.appliedUserUpdates } : {}),
      ...(images.length ? { images } : {}), ...page(entry.text, offset) };
  }
  if (input.toolCallId) {
    for (const row of rows) {
      if (!row.content.includes(input.toolCallId)) continue;
      const tool = entryOf(row).tools.find(item => item.toolCallId === input.toolCallId);
      if (tool) return { found: true as const, messageId: row.id, toolCallId: tool.toolCallId, toolName: tool.toolName, ...page(tool.record, offset) };
    }
    return { found: false as const };
  }
  const query = (input.query ?? "").toLowerCase();
  const encodedQuery = JSON.stringify(query).slice(1, -1);
  const matches: { messageId: string; role: string; appliedUserUpdate?: number; toolCallId?: string; toolName?: string; snippet: string; images?: ReturnType<typeof messageImages> }[] = [];
  for (const row of rows) {
    if (matches.length >= MAX_MATCHES) break;
    const stored = row.content.toLowerCase();
    if (!stored.includes(query) && (encodedQuery === query || !stored.includes(encodedQuery))) continue;
    const entry = entryOf(row);
    const inText = entry.text.toLowerCase().indexOf(query);
    const images = messageImages(row.id, row.content);
    const namedImages = images.filter(image => image.name?.toLowerCase().includes(query) || image.mediaId.toLowerCase().includes(query));
    if (inText >= 0 || namedImages.length) matches.push({ messageId: entry.messageId, role: entry.role, snippet: inText >= 0 ? snippet(entry.text, inText, query.length) : namedImages.map(image => image.name ?? image.mediaId).join(", "), ...(images.length ? { images: inText >= 0 ? images : namedImages } : {}) });
    for (const [index, text] of entry.appliedUserUpdates.entries()) {
      if (matches.length >= MAX_MATCHES) break;
      const at = text.toLowerCase().indexOf(query);
      if (at >= 0) matches.push({ messageId: entry.messageId, role: "user", appliedUserUpdate: index + 1, snippet: snippet(text, at, query.length) });
    }
    for (const tool of entry.tools) {
      if (matches.length >= MAX_MATCHES) break;
      const inRecord = tool.record.toLowerCase().indexOf(query);
      if (inRecord >= 0) matches.push({ messageId: entry.messageId, role: entry.role, toolCallId: tool.toolCallId, toolName: tool.toolName, snippet: snippet(tool.record, inRecord, query.length) });
    }
  }
  return { found: matches.length > 0, matches, newestFirst: true, moreMayExist: matches.length >= MAX_MATCHES };
}
