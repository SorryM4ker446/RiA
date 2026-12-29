import { skillText } from "@/lib/plugins/display";
import { toolText } from "@/tools/display";
import { getLocale, t, tf, type Locale } from "@/lib/locale";
import type { ModelMode, UploadableFilePart } from "@/features/chat/page-utils";
import { encodePersistedAssistantToolMessage, encodePersistedUserMessage, type PersistedAssistantToolItem } from "@/lib/ai/ui-message";
import { invocationForFiles, readMessageInvocation, type MessageInvocation } from "@/lib/chat/invocation-schema";
import { formatLabel, type ExportFormat } from "@/lib/document-processor/schema";
import { assetIdFromUrl } from "@/lib/media/message-codec";
import { UIMessage } from "ai";
import { DRAFT_CHAT, type BeginDirect, type ComposerDraft, type ConversationSession } from "./conversation-session";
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

export function catalogToolName(tools: readonly ToolCatalogItem[], id: string, locale = getLocale()) {
  const tool = tools.find(item => item.id === id);
  return tool ? toolLabel(tool, locale) : toolText(id, "displayName", "", locale) || null;
}

export function skippedToolName(tools: readonly ToolCatalogItem[], id: unknown, previousMetadata: unknown, locale = getLocale()) {
  if (typeof id !== "string" || !id) return null;
  // The reply owns the id. A matching choice can supply the name of a removed extension.
  const previous = readMessageInvocation(previousMetadata)?.tool;
  return previous?.id === id ? toolText(id, "displayName", previous.label, locale) : catalogToolName(tools, id, locale) ?? id;
}

export function invocationOf(choice: ComposerChoice, fileCount = 0): MessageInvocation | null {
  if (!choice.tool && !choice.skills.length) return null;
  return invocationForFiles({
    ...(choice.tool ? { tool: { id: choice.tool.id, label: toolLabel(choice.tool) } } : {}),
    ...(choice.skills.length ? { skills: choice.skills.map(skill => ({ packageId: skill.packageId, skillId: skill.skillId, label: skillText(skill)?.skillName ?? skill.name, ...(skill.bundled ? { bundled: skill.bundled } : {}) })) } : {}),
    ...(choice.tool && DOCUMENT_TOOLS.has(choice.tool.id) && choice.document ? { document: { id: choice.document.id, filename: choice.document.filename } } : {}),
    ...(choice.tool?.id === "convertDocument" ? { format: choice.format, ...(choice.targetLocale ? { targetLocale: choice.targetLocale } : {}) } : {}),
  }, fileCount);
}

/** A first conversion keeps its files in the unbound composer until it settles.
 * Remove only the exact successful parts, even if another edit came in. */
export function settleConversionDraft(source: ConversationSession, target: ConversationSession, submitted: ComposerDraft, sent: UploadableFilePart[], failed: boolean) {
  if (source.isDisposed || target.isDisposed) return;
  const current = source.getSnapshot().draft;
  if (sent.length) {
    const attachments = remainingAttachments(current.attachments, sent);
    if (attachments.length !== current.attachments.length) source.setDraft({ ...current, attachments }, { typed: false });
  }
  if (!failed || current !== submitted) return;
  if (source !== target) {
    if (source.id !== DRAFT_CHAT) return;
    target.hydrate();
    if (target.hasDraft || target.draftTypedHere || target.uploading) return;
    if (source.hasDraft && !source.moveDraftTo(target, false, { onlyIfEmpty: true })) return;
  }
  return target.getSnapshot().draft;
}

type Options = { session: ConversationSession; beginDirect: BeginDirect; loadChats: (options?: { silent?: boolean }) => Promise<void>; modelMode: ModelMode };
type FirstSubmission = { id?: string; cleared: ComposerChoice; previous: ComposerChoice; retryTarget?: ConversationSession };

export function useTools({ session, beginDirect, loadChats, modelMode }: Options) {
  const [tools, setTools] = useState<ToolCatalogItem[]>([]);
  const [skills, setSkills] = useState<SkillCatalogItem[]>([]);
  const [toolCatalogError, setToolCatalogError] = useState<string | null>(null);
  const [choice, setChoice] = useState<ComposerChoice>(EMPTY_CHOICE);
  const firstSubmission = useRef<FirstSubmission | null>(null);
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
      return (first.id && restored === first.id) || first.retryTarget === session ? first.previous : current;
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
    const first: FirstSubmission | null = session.id === DRAFT_CHAT ? { id: messageId, cleared, previous: choice } : null;
    firstSubmission.current = first;
    setChoice(cleared);
    return (target = session) => {
      // A quick conversion can finish before the new conversation opens.
      if (first && target !== session && firstSubmission.current === first) first.retryTarget = target;
      else setChoice(current => current === cleared ? choice : current);
    };
  }, [choice, session]);

  // A tool that was disabled or removed since it was chosen does not stay chosen.
  const hasChosenTool = useMemo(() => !choice.tool || tools.some(tool => tool.id === choice.tool!.id && tool.available), [choice.tool, tools]);
  useEffect(() => { if (tools.length && !hasChosenTool) removeTool(); }, [tools.length, hasChosenTool, removeTool]);

  /**
   * One click from a file to a converted copy, with no model involved. Each source
   * is its own call: one unreadable file does not cost the others their result.
   */
  async function convertDocuments(params: { draft: ComposerDraft; format: ExportFormat; invocation: MessageInvocation }) {
    const { document, targetLocale } = params.invocation;
    const files = params.draft.attachments;
    const options = { format: params.format, ...(targetLocale ? { targetLocale } : {}) };
    const sources = files.length
      ? files.map(file => ({ label: file.filename || t("mediaGen.untitledFile"), input: { attachmentId: assetIdFromUrl(file.url) ?? "", ...options } }))
      : document ? [{ label: document.filename, input: { documentId: document.id, ...options } }] : [];
    const text = tf("chat.convert.request", { format: formatLabel(params.format) });
    let target = session, finish: (() => void) | undefined, retryDraft: ComposerDraft | undefined;
    const userMessageId = crypto.randomUUID(), assistantMessageId = crypto.randomUUID();
    let persistedUser = false;
    try {
      ({ target, finish } = await beginDirect("conversion", sources[0]?.label ?? text));
      const { id: chatId, chat } = target;
      const calls = sources.map(source => ({ ...source, toolCallId: crypto.randomUUID() }));
      const part = (call: (typeof calls)[number], fields: Record<string, unknown>) => ({ type: "tool-convertDocument", toolCallId: call.toolCallId, input: call.input, ...fields }) as unknown as UIMessage["parts"][number];
      chat.messages = [...chat.messages,
        { id: userMessageId, role: "user", metadata: { invocation: params.invocation, createdAt: new Date().toISOString() }, parts: [{ type: "text", text }, ...files] },
        { id: assistantMessageId, role: "assistant", parts: [{ type: "text", text: t("chat.convert.running") }, ...calls.map(call => part(call, { state: "input-available" }))] },
      ];
      await persistConversationMessage({ chatId, role: "user", content: encodePersistedUserMessage({ type: "user-message", text, files: files.map(file => ({ url: file.url, mediaType: file.mediaType, ...(file.filename ? { filename: file.filename } : {}) })), invocation: params.invocation }), clientMessageId: userMessageId });
      persistedUser = true;
      if (target.isDisposed) return;
      const results = await Promise.all(calls.map(async call => {
        try { return { call, output: (await chatApi.runTool("convertDocument", call.input, chatId)).data }; }
        catch (error) { return { call, errorText: error instanceof Error ? error.message : t("chatApi.runToolFailed") }; }
      }));
      if (target.isDisposed) return;
      const failed = results.filter(result => "errorText" in result).length;
      const summary = failed === results.length ? t("chat.convert.failed") : failed ? tf("chat.convert.partlyDone", { done: results.length - failed, failed }) : t("chat.convert.done");
      const items: PersistedAssistantToolItem[] = results.map(result => ({ toolName: "convertDocument", toolCallId: result.call.toolCallId, input: result.call.input, ...("errorText" in result ? { state: "output-error", errorText: result.errorText } : { state: "output-available", output: result.output }) }));
      const metadata = await persistDirectResult({
        chatId, promptId: userMessageId, clientMessageId: assistantMessageId, status: failed === results.length ? "error" : "success",
        content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: summary, tools: items }),
      });
      if (target.isDisposed) return;
      chat.messages = chat.messages.map(message => message.id === assistantMessageId ? { ...message, metadata, parts: [{ type: "text", text: summary }, ...results.map(result => part(result.call, "errorText" in result ? { state: "output-error", errorText: result.errorText } : { state: "output-available", output: result.output }))] } : message);
      const sent = files.filter((_, index) => !("errorText" in results[index]));
      retryDraft = settleConversionDraft(session, target, params.draft, sent, failed > 0);
      await loadChats({ silent: true });
      return { target, retryDraft };
    } catch (error) {
      if (!target.isDisposed && !persistedUser) {
        if (finish) target.chat.messages = target.chat.messages.filter(message => message.id !== assistantMessageId && message.id !== userMessageId);
        retryDraft = settleConversionDraft(session, target, params.draft, [], true);
      }
      return { target, retryDraft, error };
    } finally { finish?.(); }
  }

  /** Folds the open conversation's earlier turns, keeping what `focus` names. */
  async function compactContext(focus: string) {
    if (session.id === DRAFT_CHAT) return { status: "nothing" as const, freedTokens: 0 };
    return (await chatApi.runTool(COMPACT_CONTEXT_TOOL, focus ? { focus } : {}, session.id)).data as { status: "compacted" | "nothing"; freedTokens: number };
  }

  return { compactContext, tools, skills, toolCatalogError, loadToolCatalog, choice, setChoice, chooseTool, toggleSkill, removeLastChoice, removeTool, setToolDocument, setToolFormat, setToolTargetLocale, clearChoice, convertDocuments };
}
