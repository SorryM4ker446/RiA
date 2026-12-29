import { skillText } from "@/lib/plugins/display";
import { toolText } from "@/tools/display";
import { getLocale, t, tf, type Locale } from "@/lib/locale";
import type { ModelMode, UploadableFilePart } from "@/features/chat/page-utils";
import { encodePersistedAssistantToolMessage, encodePersistedUserMessage, type PersistedAssistantToolItem } from "@/lib/ai/ui-message";
import type { MessageInvocation } from "@/lib/chat/invocation-schema";
import { formatLabel, type ExportFormat } from "@/lib/document-processor/schema";
import { assetIdFromUrl } from "@/lib/media/message-codec";
import { UIMessage } from "ai";
import { DRAFT_CHAT, type BeginDirect, type ConversationSession } from "./conversation-session";
import { remainingAttachments } from "./use-media-generation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chatApi, persistConversationMessage, persistDirectResult } from "@/features/chat/api-client";
import type { SkillCatalogItem, ToolCatalogItem, ToolDocumentSelection } from "@/features/chat/types";
import { COMPACT_CONTEXT_TOOL } from "@/lib/chat/compact-context";

/** What the composer has chosen for the next message: at most one tool, and any number of skills. */
export type ComposerChoice = { tool: ToolCatalogItem | null; skills: SkillCatalogItem[]; document: ToolDocumentSelection | null; format: ExportFormat; targetLocale?: Locale };
export const EMPTY_CHOICE: ComposerChoice = { tool: null, skills: [], document: null, format: "docx" };
/** The tool that needs a document chosen beside the text. */
export const DOCUMENT_TOOLS = new Set(["readDocument", "convertDocument"]);

export function toolLabel(tool: ToolCatalogItem, locale = getLocale()) {
  if (!tool.extensionId) return toolText(tool.id, "displayName", tool.displayName, locale);
  return tool.extensionName ? tool.displayName.slice(tool.extensionName.length + 3) || tool.displayName : tool.displayName;
}

export function catalogToolName(tools: readonly ToolCatalogItem[], id: string) {
  const tool = tools.find(item => item.id === id);
  return tool ? toolLabel(tool) : toolText(id, "displayName", "") || null;
}

export function invocationOf(choice: ComposerChoice): MessageInvocation | null {
  if (!choice.tool && !choice.skills.length) return null;
  return {
    ...(choice.tool ? { tool: { id: choice.tool.id, label: toolLabel(choice.tool) } } : {}),
    ...(choice.skills.length ? { skills: choice.skills.map(skill => ({ packageId: skill.packageId, skillId: skill.skillId, label: skillText(skill)?.skillName ?? skill.name, ...(skill.bundled ? { bundled: skill.bundled } : {}) })) } : {}),
    ...(choice.tool && DOCUMENT_TOOLS.has(choice.tool.id) && choice.document ? { document: { id: choice.document.id, filename: choice.document.filename } } : {}),
    ...(choice.tool?.id === "convertDocument" ? { format: choice.format, ...(choice.targetLocale ? { targetLocale: choice.targetLocale } : {}) } : {}),
  };
}

type Options = { session: ConversationSession; beginDirect: BeginDirect; loadChats: (options?: { silent?: boolean }) => Promise<void>; modelMode: ModelMode };

export function useTools({ session, beginDirect, loadChats, modelMode }: Options) {
  const [tools, setTools] = useState<ToolCatalogItem[]>([]);
  const [skills, setSkills] = useState<SkillCatalogItem[]>([]);
  const [toolCatalogError, setToolCatalogError] = useState<string | null>(null);
  const [choice, setChoice] = useState<ComposerChoice>(EMPTY_CHOICE);
  const firstSubmission = useRef<{ id: string; cleared: ComposerChoice; previous: ComposerChoice } | null>(null);
  const catalogRequest = useRef(0);

  const loadToolCatalog = useCallback(async () => {
    const request = ++catalogRequest.current;
    try {
      const payload = await chatApi.listTools();
      if (request !== catalogRequest.current) return;
      setTools(Array.isArray(payload.data) ? payload.data : []);
      setSkills(Array.isArray(payload.skills) ? payload.skills : []);
      setToolCatalogError(null);
    } catch (error) {
      if (request !== catalogRequest.current) return;
      setToolCatalogError(error instanceof Error ? error.message : t("chatApi.listToolsFailed"));
    }
  }, []);
  useEffect(() => { void loadToolCatalog(); }, [loadToolCatalog]);

  // The first send opens a new session. Keep its empty selection intact so
  // that a refusal can restore the choice, even if it arrived before opening.
  useEffect(() => {
    const first = firstSubmission.current;
    firstSubmission.current = null;
    const restored = session.restoredMessageId;
    setChoice(current => {
      if (!first || current !== first.cleared) return EMPTY_CHOICE;
      return restored === first.id ? first.previous : current;
    });
  }, [session]);
  useEffect(() => { if (modelMode !== "chat") setChoice(EMPTY_CHOICE); }, [modelMode]);

  const chooseTool = useCallback((tool: ToolCatalogItem) => setChoice(current => current.tool?.id === tool.id ? { ...current, tool: null, document: null } : { ...current, tool, document: null }), []);
  const toggleSkill = useCallback((skill: SkillCatalogItem) => setChoice(current => {
    const chosen = current.skills.some(item => item.packageId === skill.packageId && item.skillId === skill.skillId);
    return { ...current, skills: chosen ? current.skills.filter(item => item.packageId !== skill.packageId || item.skillId !== skill.skillId) : [...current.skills, skill] };
  }), []);
  const removeLastChoice = useCallback(() => setChoice(current => current.skills.length ? { ...current, skills: current.skills.slice(0, -1) } : { ...current, tool: null, document: null }), []);
  const removeTool = useCallback(() => setChoice(current => ({ ...current, tool: null, document: null })), []);
  const setToolDocument = useCallback((document: ToolDocumentSelection | null) => setChoice(current => ({ ...current, document })), []);
  const setToolFormat = useCallback((format: ExportFormat) => setChoice(current => ({ ...current, format })), []);
  const setToolTargetLocale = useCallback((targetLocale?: Locale) => setChoice(current => ({ ...current, targetLocale })), []);
  // Restoring a failed operation must not displace a later choice, even if
  // the user switched away and back or cleared that later choice again.
  const clearChoice = useCallback((messageId?: string) => {
    const cleared = { ...EMPTY_CHOICE };
    firstSubmission.current = session.id === DRAFT_CHAT && messageId ? { id: messageId, cleared, previous: choice } : null;
    setChoice(cleared);
    return () => setChoice(current => current === cleared ? choice : current);
  }, [choice, session]);

  // A tool that was disabled or removed since it was chosen does not stay chosen.
  const hasChosenTool = useMemo(() => !choice.tool || tools.some(tool => tool.id === choice.tool!.id && tool.available), [choice.tool, tools]);
  useEffect(() => { if (tools.length && !hasChosenTool) removeTool(); }, [tools.length, hasChosenTool, removeTool]);

  /**
   * One click from a file to a converted copy, with no model involved. Each source
   * is its own call: one unreadable file does not cost the others their result.
   */
  async function convertDocuments(params: { files: UploadableFilePart[]; document: ToolDocumentSelection | null; format: ExportFormat; text: string; invocation: MessageInvocation }) {
    const targetLocale = params.invocation.targetLocale;
    const options = { format: params.format, ...(targetLocale ? { targetLocale } : {}) };
    const sources = params.files.length
      ? params.files.map(file => ({ label: file.filename || t("mediaGen.untitledFile"), input: { attachmentId: assetIdFromUrl(file.url) ?? "", ...options } }))
      : params.document ? [{ label: params.document.filename, input: { documentId: params.document.id, ...options } }] : [];
    const text = params.text || tf("chat.convert.request", { format: formatLabel(params.format) });
    const { target, finish } = await beginDirect("conversion", sources[0]?.label ?? text);
    const { id: chatId, chat } = target;
    const userMessageId = crypto.randomUUID(), assistantMessageId = crypto.randomUUID();
    let persistedUser = false;
    try {
      const calls = sources.map(source => ({ ...source, toolCallId: crypto.randomUUID() }));
      const part = (call: (typeof calls)[number], fields: Record<string, unknown>) => ({ type: "tool-convertDocument", toolCallId: call.toolCallId, input: call.input, ...fields }) as unknown as UIMessage["parts"][number];
      chat.messages = [...chat.messages,
        { id: userMessageId, role: "user", metadata: { invocation: params.invocation, createdAt: new Date().toISOString() }, parts: [{ type: "text", text }, ...params.files] },
        { id: assistantMessageId, role: "assistant", parts: [{ type: "text", text: t("chat.convert.running") }, ...calls.map(call => part(call, { state: "input-available" }))] },
      ];
      await persistConversationMessage({ chatId, role: "user", content: encodePersistedUserMessage({ type: "user-message", text, files: params.files.map(file => ({ url: file.url, mediaType: file.mediaType, ...(file.filename ? { filename: file.filename } : {}) })), invocation: params.invocation }), clientMessageId: userMessageId });
      persistedUser = true;
      if (target.isDisposed) return { failed: true };
      const results = await Promise.all(calls.map(async call => {
        try { return { call, output: (await chatApi.runTool("convertDocument", call.input, chatId)).data }; }
        catch (error) { return { call, errorText: error instanceof Error ? error.message : t("chatApi.runToolFailed") }; }
      }));
      if (target.isDisposed) return { failed: true };
      const failed = results.filter(result => "errorText" in result).length;
      const summary = failed === results.length ? t("chat.convert.failed") : failed ? tf("chat.convert.partlyDone", { done: results.length - failed, failed }) : t("chat.convert.done");
      const items: PersistedAssistantToolItem[] = results.map(result => ({ toolName: "convertDocument", toolCallId: result.call.toolCallId, input: result.call.input, ...("errorText" in result ? { state: "output-error", errorText: result.errorText } : { state: "output-available", output: result.output }) }));
      const metadata = await persistDirectResult({
        chatId, promptId: userMessageId, clientMessageId: assistantMessageId, status: failed === results.length ? "error" : "success",
        content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: summary, tools: items }),
      });
      if (target.isDisposed) return { failed: true };
      chat.messages = chat.messages.map(message => message.id === assistantMessageId ? { ...message, metadata, parts: [{ type: "text", text: summary }, ...results.map(result => part(result.call, "errorText" in result ? { state: "output-error", errorText: result.errorText } : { state: "output-available", output: result.output }))] } : message);
      if (failed < results.length && params.files.length) {
        const sent = results.flatMap((result, index) => "errorText" in result ? [] : [params.files[index]]);
        session.setDraft(current => ({ ...current, attachments: remainingAttachments(current.attachments, sent) }));
      }
      await loadChats({ silent: true });
      return { failed: failed === results.length };
    } catch (error) {
      if (!target.isDisposed && !persistedUser) chat.messages = chat.messages.filter(message => message.id !== assistantMessageId && message.id !== userMessageId);
      throw error;
    } finally { finish(); }
  }

  /** Folds the open conversation's earlier turns, keeping what `focus` names. */
  async function compactContext(focus: string) {
    if (session.id === DRAFT_CHAT) return { status: "nothing" as const, freedTokens: 0 };
    return (await chatApi.runTool(COMPACT_CONTEXT_TOOL, focus ? { focus } : {}, session.id)).data as { status: "compacted" | "nothing"; freedTokens: number };
  }

  return { compactContext, tools, skills, toolCatalogError, loadToolCatalog, choice, setChoice, chooseTool, toggleSkill, removeLastChoice, removeTool, setToolDocument, setToolFormat, setToolTargetLocale, clearChoice, convertDocuments };
}
