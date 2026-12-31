"use client";
import { useLocale } from "@/lib/locale/client";
import { skillText } from "@/lib/plugins/display";
import { toolText } from "@/tools/display";
import { t, tf } from "@/lib/locale";
import { isModelModeAvailable, modelRefKey } from "@/lib/models/preferences-schema";
import { isModelSelectable, modelChoiceLabels } from "@/features/models/model-label";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectSeparator,
  SelectValue,
} from "@/components/ui/select";
import { useOpenSettings } from "@/features/settings/settings-context";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { CHAT_ATTACHMENT_TYPES, DOCUMENT_ATTACHMENT_TYPES, IMAGE_MEDIA_TYPES } from "@/lib/media/limits";
import { cn } from "@/lib/utils/cn";
import { useToast } from "@/components/ui/toast";
import { isTextDraft } from "./conversation-session";
import { canSteerText } from "@/lib/chat/steering";
import { ArrowUp, CornerUpRight, FileInput, ListPlus, Paperclip, Square } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { DocumentToolBar } from "@/features/chat/document-tool-bar";
import { ComposerChoices, type ChoiceWord } from "@/features/chat/composer-choices";
import { SKILL_ICON, SlashMenu, toolIcon } from "@/features/chat/slash-menu";
import { useSlashMenu } from "@/features/chat/use-slash-menu";
import { useWorkspaceReferenceMenu } from "@/features/chat/use-workspace-reference-menu";
import { SteeringDock } from "./steering-status";
import { ComposerAttachments, QueuedMessages } from "@/features/chat/composer-parts";
import { Reveal } from "@/components/ui/reveal";
import { catalogToolName, DOCUMENT_TOOLS, toolLabel } from "@/features/chat/use-tools";
import type { ChatState } from "@/features/chat/use-chat-state";
import { ModelMode } from "@/features/chat/page-utils";
import type { ModelLibraryItem } from "@/lib/models/preferences-schema";
import { ContextUsage } from "@/features/chat/context-usage";
import { ApprovalRulePicker } from "@/features/chat/approval-rule-picker";
import { ImageOptionsPicker } from "@/features/chat/image-options-picker";
import { COMPACT_CONTEXT_TOOL } from "@/lib/chat/compact-context";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentPropsWithRef, type ReactNode, type UIEvent } from "react";
import { pendingQuestion } from "./question-card";
import { TASK_DEFAULT_MODEL } from "@/features/chat/types";

/**
 * The model name last shown for a mode. Until the saved choice is read it
 * stands in for the model, so returning to chat starts with the name and the
 * width it ends with rather than growing into them.
 */
/** The model menu's last entry, which leads to adding a model rather than choosing one. */
const ADD_MODEL = "__add_model";

const modelLabelKey = (mode: ModelMode) => `chat:model-label:${mode}`;
const noSubscription = () => () => {};
function useRememberedModelLabel(mode: ModelMode, loading: boolean) {
  return useSyncExternalStore(noSubscription, () => { if (!loading) return ""; try { return window.localStorage.getItem(modelLabelKey(mode)) ?? ""; } catch { return ""; } }, () => "");
}

const EMPTY_LIBRARY: ModelLibraryItem[] = [];

type Props = Pick<
  ChatState,
  | "isModelMenuOpen"
  | "setIsModelMenuOpen"
  | "onStop"
  | "onSubmit"
  | "modelMode"
  | "isPending"
  | "isDocumentScopeSaving"
  | "isWorking"
  | "canStop"
  | "isLoadingPreferences"
  | "isConversationReady"
  | "isConverting"
  | "freedByCompaction"
  | "tools"
  | "skills"
  | "choice"
  | "chooseTool"
  | "toggleSkill"
  | "removeLastChoice"
  | "removeTool"
  | "setToolDocument"
  | "setToolFormat"
  | "setToolTargetLocale"
  | "loadToolCatalog"
  | "toolCatalogError"
  | "assistants"
  | "applyAssistant"
  | "canApplyAssistant"
  | "setInput"
  | "insertWorkspaceReference"
  | "handleTextareaKeyDown"
  | "onTextareaPaste"
  | "textareaRef"
  | "activeChatId"
  | "session"
  | "onAttachmentInputChange"
  | "fileInputRef"
  | "attachments"
  | "isUploadingAttachments"
  | "isDraggingFiles"
  | "onComposerDragOver"
  | "onComposerDragLeave"
  | "onComposerDrop"
  | "removeAttachmentAt"
  | "attachmentNames"
  | "imageOptions"
  | "setImageOptions"
  | "maskIndex"
  | "maskBlocked"
  | "activeChat"
  | "selectedModel"
  | "selectedModelInfo"
  | "defaultChatModel"
  | "onModeSelect"
  | "onModelSelect"
  | "modelLibrary"
  | "messages"
  | "updates"
  | "setApprovalRule"
  | "isApprovalSaving"
  | "isLoadingChats"
  | "queuedMessages"
  | "replan" | "replanning" | "steering" | "sendingUpdate" | "sendingQueuedId" | "queueForApproval" | "queueInsteadOfSend" | "steerQueued" | "updateError"
  | "queueHeldBy"
  | "confirmQueued"
  | "canQueue"
  | "queueMessage"
  | "removeQueued"
  | "editQueued"
  | "attachingImageKey"
>;

export function Composer(props: Props) {
  const { activeChat, activeChatId, modelMode, selectedModelInfo, choice, removeTool, setToolFormat, attachments,
    queuedMessages, queueHeldBy, editQueued, removeQueued, toolCatalogError, removeAttachmentAt, isUploadingAttachments,
    messages, setInput, onAttachmentInputChange, fileInputRef, attachmentNames, selectedModel, defaultChatModel,
    onModeSelect, onModelSelect, isModelMenuOpen, setIsModelMenuOpen, setApprovalRule, isApprovalSaving,
    isLoadingChats, isLoadingPreferences, isConversationReady, isPending, setToolDocument, freedByCompaction } = props;
  useLocale();
  const isDocumentTool = modelMode === "chat" && DOCUMENT_TOOLS.has(choice.tool?.id ?? "");
  const hasReference = attachments.some(file => file.mediaType.startsWith("image/"));
  const imageModeLabel = t(hasReference ? "chat.toolbar.modeReference" : "chat.toolbar.modeImage");
  const isConvertTool = modelMode === "chat" && choice.tool?.id === "convertDocument";
  const allowedToolIds = activeChat?.assistantConfig?.tools;
  // A task's conversation that names no model follows the default chat model.
  const followsDefault = modelMode === "chat" && Boolean(activeChat?.task) && !activeChat?.task?.model;
  const modelLibrary = props.modelLibrary ?? EMPTY_LIBRARY;
  const choiceLabel = useMemo(() => modelChoiceLabels(modelLibrary, modelMode), [modelLibrary, modelMode]);
  const defaultItem = defaultChatModel && modelLibrary.find(model => modelRefKey(model) === modelRefKey(defaultChatModel));
  const defaultModelName = defaultItem ? choiceLabel(defaultItem) : defaultChatModel?.modelId ?? t("chat.toolbar.modelNone");
  const modelCanCallTools = selectedModelInfo?.supportsTools !== false;
  const openSettings = useOpenSettings();
  // A tool the model would have to call goes with a model that cannot, as it does with a template that does not allow it.
  useEffect(() => { if (modelMode === "chat" && !modelCanCallTools && choice.tool?.surface.user?.run === "model") removeTool(); }, [modelMode, modelCanCallTools, choice.tool, removeTool]);

  // A template that no longer allows the chosen tool takes it away, rather than refusing the send later.
  useEffect(() => {
    if (choice.tool && allowedToolIds && choice.tool.surface.template !== "always" && !allowedToolIds.includes(choice.tool.id)) removeTool();
  }, [choice.tool, allowedToolIds, removeTool]);
  // Converting a Word file into Word would be no conversion at all.
  const sourceIsWord = attachments.length ? attachments.every(part => part.mediaType === DOCUMENT_ATTACHMENT_TYPES[1]) : /\.docx$/i.test(choice.document?.filename ?? "");
  useEffect(() => { if (choice.tool?.id === "convertDocument" && sourceIsWord && choice.format === "docx") setToolFormat("md"); }, [choice.tool?.id, choice.format, sourceIsWord, setToolFormat]);

  const draftOwner = useRef(activeChatId);
  useLayoutEffect(() => { draftOwner.current = activeChatId; }, [activeChatId]);
  const canChooseLocalFile = useSyncExternalStore(noSubscription, () => Boolean(window.riaDesktop?.chooseLocalFile), () => false);
  async function chooseLocalFile() {
    const result = await window.riaDesktop?.chooseLocalFile?.().catch(() => undefined);
    if (result && !result.canceled && draftOwner.current === activeChatId) setInput(current => `${current}${current ? "\n" : ""}${result.path}`);
  }
  const rememberedModelLabel = useRememberedModelLabel(modelMode, isLoadingPreferences);
  const selectedItem = selectedModel && modelLibrary.find(model => modelRefKey(model) === modelRefKey(selectedModel) && model.modes.includes(modelMode));
  const modelLabel = !selectedModel ? t("chat.toolbar.modelNone")
    : selectedItem ? choiceLabel(selectedItem)
    : props.modelLibrary ? tf("chat.toolbar.modelUnavailable", { modelId: selectedModel.modelId }) : selectedModel.modelId;
  const taskDefaultLabel = tf("chat.toolbar.taskDefaultModel", { name: defaultModelName });
  const modelHintLabel = followsDefault ? taskDefaultLabel
    : isLoadingPreferences ? rememberedModelLabel : selectedModel ? modelLabel : "";
  useEffect(() => {
    if (isLoadingPreferences) return;
    try { window.localStorage.setItem(modelLabelKey(modelMode), modelLabel); } catch { /* Only a starting label; nothing depends on it being kept. */ }
  }, [isLoadingPreferences, modelMode, modelLabel]);
  const placeholder = modelMode === "image"
    ? t("chat.composer.placeholderImage")
    : choice.tool?.surface.user
      ? toolText(choice.tool.extensionId ? "extension" : choice.tool.id, "hint", choice.tool.surface.user.hint)
      : choice.skills.length
        ? t("chat.slash.skillHint")
        : pendingQuestion(messages)
          ? t("chat.ask.placeholder")
          : t("chat.composer.placeholderChat");

  return <DraftForm {...props} placeholder={placeholder} isDocumentTool={isDocumentTool}
    before={<>
      <SteeringDock key={props.steering?.target ?? props.session.id} records={props.updates}
        hasReply={messages.at(-1)?.role === "assistant"} toolName={id => catalogToolName(props.tools, id)} />
      {props.updateError ? <p role="alert" className="text-xs text-destructive">{t("chat.steer.refused")}</p> : null}
      <QueuedMessages steering={props.canStop && isConversationReady ? props.steering : undefined}
        sendingQueuedId={props.sendingQueuedId} sendingUpdate={props.sendingUpdate} steerQueued={props.steerQueued}
        queuedMessages={queuedMessages} queueHeldBy={queueHeldBy} confirmQueued={props.confirmQueued} editQueued={editQueued} removeQueued={removeQueued} />
      {props.maskBlocked && <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-warning">
        <span className="min-w-0 flex-1 basis-48">{t("chat.imageOptions.maskBlocked")}</span>
        <Button size="sm" variant="outline" onClick={() => props.setImageOptions({})}>{t("chat.imageOptions.unmark")}</Button>
      </div>}
      {modelMode === "chat" && toolCatalogError ? (
        <p className="text-[11px] text-warning">
          {tf("chat.composer.toolCatalogError", { detail: toolCatalogError })}
        </p>
      ) : null}
      {modelMode === "chat" && choice.skills.length > 0 && (!modelCanCallTools || allowedToolIds?.length === 0) ? (
        <p role="status" className="text-xs text-muted-foreground">{t("chat.composer.skillsWithoutTools")}</p>
      ) : null}
    </>}
    attachmentRow={<Reveal className="composer-attachments-reveal">{attachments.length || isUploadingAttachments
      ? <ComposerAttachments attachments={attachments} imageOptions={props.imageOptions} maskIndex={props.maskIndex}
        removeAttachmentAt={removeAttachmentAt} isUploadingAttachments={isUploadingAttachments} /> : null}</Reveal>}>
    <TooltipProvider delayDuration={300} disableHoverableContent><div className="composer-controls flex min-w-0 flex-1 flex-wrap items-center">
      <Tooltip><TooltipTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" className="size-7 shrink-0 text-muted-foreground"
          aria-label={t("chat.composer.chooseFile")} disabled={!isConversationReady || isUploadingAttachments}
          onClick={() => fileInputRef.current?.click()}>
          <Paperclip aria-hidden="true" className="size-3.5" />
        </Button>
      </TooltipTrigger><TooltipContent side="top">{t(modelMode === "chat" ? "chat.composer.attachHint" : "chat.composer.attachImageHint")}</TooltipContent></Tooltip>
      <input
          accept={modelMode === "chat" ? [...CHAT_ATTACHMENT_TYPES, ".pdf", ".docx"].join(",") : IMAGE_MEDIA_TYPES.join(",")}
          aria-label={t("chat.composer.fileInputLabel")}
          className="sr-only"
          tabIndex={-1}
          disabled={!isConversationReady || isUploadingAttachments}
          multiple
          onChange={onAttachmentInputChange}
          ref={fileInputRef}
          type="file"
      />
      {canChooseLocalFile && modelMode === "chat" && !isDocumentTool ? <Tooltip><TooltipTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" className="size-7 text-muted-foreground" aria-label={t("ui.chat.externalFile.choose")}
          disabled={!isConversationReady} onClick={() => void chooseLocalFile()}><FileInput aria-hidden="true" className="size-3.5" /></Button>
      </TooltipTrigger><TooltipContent side="top">{t("chat.composer.insertFilePathHint")}</TooltipContent></Tooltip> : null}
      {/* Choosing a document tool already says what kind of work this is, and a
        conversion needs no model, so their controls make way for its own. */}
      {isDocumentTool ? null : <Select
        disabled={isPending || isLoadingPreferences}
        onValueChange={(value) => onModeSelect(value as ModelMode)}
        value={modelMode}
      >
        <Tooltip><TooltipTrigger asChild><SelectTrigger
          aria-label={modelMode === "image" ? imageModeLabel : t("chat.toolbar.modeChat")}
          variant="ghost"
          size="sm"
          className="composer-control w-auto"
        >
          <SelectValue />
        </SelectTrigger></TooltipTrigger><TooltipContent side="top">
          {t(hasReference ? "chat.composer.referenceModeHint" : "chat.composer.modeHint")}
        </TooltipContent></Tooltip>
        <SelectContent>
          <SelectItem value="chat">
            {t("chat.toolbar.modeChat")}
          </SelectItem>
          <SelectItem value="image">
            {imageModeLabel}
          </SelectItem>
        </SelectContent>
      </Select>}
      {isConvertTool ? null : <Select
        disabled={isPending || isLoadingPreferences || (modelMode === "chat" && !!activeChat?.assistantConfig?.model)}
        open={isModelMenuOpen}
        onOpenChange={setIsModelMenuOpen}
        // "添加模型…" opens the model settings instead of becoming the selection.
        onValueChange={value => value === ADD_MODEL ? openSettings("models") : onModelSelect(value)}
        // Until the saved choice is read, the last model shown stands in for
        // it, rather than "选择模型" claiming no model is chosen. With no
        // model the placeholder says so; it is not an item to tick.
        // A task that follows the default chat model shows that choice, not the model it resolves to.
        value={followsDefault ? TASK_DEFAULT_MODEL : selectedModel && !isLoadingPreferences ? modelRefKey(selectedModel) : ""}
      >
        {/* Sized to the name; a different name eases to its width instead of pushing the tools aside. */}
        <Tooltip><TooltipTrigger asChild><SelectTrigger
          aria-label={t("chat.toolbar.modelSelectLabel")}
          variant="ghost"
          size="sm"
          fluid
          className="composer-control w-auto max-w-[200px]"
        >
          <SelectValue className="truncate" placeholder={isLoadingPreferences ? rememberedModelLabel : t("chat.toolbar.modelNone")} />
        </SelectTrigger></TooltipTrigger><TooltipContent side="top">{modelHintLabel ? tf("chat.composer.modelHint", { model: modelHintLabel })
          : t("chat.toolbar.modelSelectLabel")}</TooltipContent></Tooltip>
        <SelectContent>
          {activeChat?.task && modelMode === "chat" ? <>
            <SelectItem value={TASK_DEFAULT_MODEL} disabled={!!defaultItem && !isModelModeAvailable(defaultItem, "chat")}>{taskDefaultLabel}</SelectItem>
            <SelectSeparator />
          </> : null}
          {!followsDefault && selectedModel && !selectedItem ? (
            <SelectItem value={modelRefKey(selectedModel)} disabled>
              {modelLabel}
            </SelectItem>
          ) : null}
          {modelLibrary
            .filter((model: ModelLibraryItem) =>
              model.modes.includes(modelMode),
            )
            .map((model) => (
              <SelectItem
                key={modelRefKey(model)}
                value={modelRefKey(model)}
                disabled={!isModelSelectable(model, modelMode)}
              >
                {choiceLabel(model)}
              </SelectItem>
            ))}
          <SelectSeparator />
          <SelectItem value={ADD_MODEL}>{t("chat.modelHint.addMenuItem")}</SelectItem>
        </SelectContent>
      </Select>}
      {props.imageOptions && <ImageOptionsPicker key={JSON.stringify([props.session.id, selectedModel?.modelId])}
        options={props.imageOptions} attachments={attachments} onChange={props.setImageOptions}
        disabled={isPending || isLoadingPreferences || !isConversationReady || isUploadingAttachments} />}
      {isDocumentTool ? (
        <DocumentToolBar
          document={choice.document}
          onDocumentChange={setToolDocument}
          format={choice.format}
          onFormatChange={setToolFormat}
          targetLocale={choice.targetLocale}
          onTargetLocaleChange={props.setToolTargetLocale}
          showFormat={choice.tool?.id === "convertDocument"}
          hasAttachments={attachments.length > 0}
          scope={activeChat?.documentScope}
          disabled={isPending}
        />
      ) : null}

      {/* Choosing a folder already lets the assistant work there; the rule beside the
        context ring says what waits for the user first. */}
      {modelMode === "chat" && selectedModelInfo?.supportsTools !== false ? <ApprovalRulePicker
        rule={activeChat?.approvalRule ?? null}
        locked={isPending}
        saving={isApprovalSaving || isLoadingChats}
        onSelect={setApprovalRule}
      /> : null}
      {modelMode === "chat" && !isConvertTool ? <ContextUsage messages={messages} freedTokens={freedByCompaction} /> : null}

      {/* The attachments show as thumbnails above, each named and removable there, so this row
        keeps to the controls; these hidden nodes let a screen reader hear the attachment state in
        the interface language instead of the browser's own wording. */}
      {attachmentNames.length === 0 ? <span className="sr-only">{t("chat.composer.pasteHint")}</span> : null}
      <span aria-live="polite" className="sr-only">
        {attachmentNames.length > 0
          ? tf("chat.composer.attachmentsSelected", {
              count: attachmentNames.length,
              names: attachmentNames.join(
                t("chat.composer.attachmentSeparator"),
              ),
            })
          : ""}
      </span>
    </div></TooltipProvider>
  </DraftForm>;
}

/** The field, its suggestions and the send action update as the user types.
 * Controls, attachments and queued rows come from the parent and stay put. */
function DraftForm({
  session, messages, replan, replanning, steering, sendingUpdate, sendingQueuedId, queueForApproval, queueInsteadOfSend, selectedModel, onSubmit, onStop, modelMode, isPending, isWorking, canStop, isConverting, isDocumentScopeSaving,
  isConversationReady, tools, skills, choice, chooseTool, toggleSkill, removeLastChoice, removeTool,
  loadToolCatalog, assistants, applyAssistant, canApplyAssistant, setInput, insertWorkspaceReference,
  handleTextareaKeyDown, onTextareaPaste, textareaRef, activeChatId, activeChat, selectedModelInfo,
  isDraggingFiles, onComposerDragOver, onComposerDragLeave, onComposerDrop, canQueue, queueMessage,
  attachingImageKey, placeholder, isDocumentTool, before, attachmentRow, children, maskBlocked,
}: Props & { placeholder: string; isDocumentTool: boolean; before: ReactNode; attachmentRow: ReactNode; children: ReactNode }) {
  const readDraft = () => session.getSnapshot().draft;
  const draft = useSyncExternalStore(session.subscribe, readDraft, readDraft);
  const { text: input, attachments } = draft;
  const last = messages.at(-1);
  const textOnly = modelMode === "chat" && isTextDraft(draft) && !choice.tool && !choice.skills.length;
  const plainUpdate = textOnly && isConversationReady && !!input.trim() && !session.uploading && !attachingImageKey;
  const toast = useToast();
  const unconfirmed = session.isUnconfirmedUpdate(draft);
  const canUpdate = canStop && steering?.open && !queueForApproval && (!unconfirmed || session.isUnconfirmedUpdate(draft, steering.target));
  const updateLimit = plainUpdate && steering && !canSteerText(steering.records, input);
  const canReplan = queueForApproval && last && textOnly && !unconfirmed && selectedModel && !isPending && !isDocumentScopeSaving &&
    !last.parts.some(part => "state" in part && part.state === "approval-responded");
  const queueable = canQueue(draft);
  const busy = isWorking || queueInsteadOfSend;
  const showActions = replanning || queueable || (plainUpdate && (canUpdate || canReplan)) || (sendingUpdate && !sendingQueuedId);
  function steer() {
    if (sendingUpdate) return;
    if (!canUpdate || !plainUpdate) return toast(t("chat.steer.unavailable"));
    if (updateLimit) return toast(t("chat.steer.limit"));
    textareaRef.current?.focus({ preventScroll: true });
    void session.steer(steering.target, draft);
  }
  const allowedToolIds = activeChat?.assistantConfig?.tools;
  const modelCanCallTools = selectedModelInfo?.supportsTools !== false;
  const isDirectRun = modelMode === "chat" && choice.tool?.surface.user?.run === "direct" && !input.trim();
  const isCompact = modelMode === "chat" && choice.tool?.id === COMPACT_CONTEXT_TOOL;
  const canSend = isCompact || (isDocumentTool ? attachments.length > 0 || Boolean(choice.document) : Boolean(input.trim()) || attachments.length > 0);
  // ---- The slash menu: what the word being typed offers, and moving through it.
  const slash = useSlashMenu({
    modelMode, input, setInput, tools, skills, assistants, choice, chooseTool, toggleSkill, applyAssistant, canApplyAssistant, isPending, loadToolCatalog,
    removeLastChoice, handleTextareaKeyDown: event => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.shiftKey) {
        event.preventDefault();
        if (!event.repeat && !event.altKey) steer();
        return;
      }
      handleTextareaKeyDown(event, draft);
    }, textareaRef, allowedToolIds, modelCanCallTools, activeTemplateId: activeChat?.assistantConfig?.templateId,
  });
  const workspaceMenu = useWorkspaceReferenceMenu({ input, chatId: activeChatId,
    grantId: modelMode === "chat" && !isPending ? activeChat?.workspaceGrantId : null, textarea: textareaRef, insert: insertWorkspaceReference });
  const menu = workspaceMenu.open ? workspaceMenu : slash;

  // ---- The chosen words sit in the box's first line; the text starts right after them.
  const choiceWords: ChoiceWord[] = modelMode !== "chat" ? [] : [
    ...(choice.tool ? [{
      key: choice.tool.id,
      label: toolLabel(choice.tool),
      icon: toolIcon(choice.tool.id, Boolean(choice.tool.extensionId)),
      remove: removeTool,
    }] : []),
    ...choice.skills.map(skill => ({ key: `${skill.packageId}:${skill.skillId}`, label: skillText(skill)?.skillName ?? skill.name, icon: SKILL_ICON, remove: () => toggleSkill(skill) })),
  ];
  const choicesRef = useRef<HTMLDivElement>(null);
  const keepDraftFocus = useRef(false);
  const bindDraft = useCallback((node: HTMLTextAreaElement | null) => {
    textareaRef.current = node;
    if (!node) return;
    if (keepDraftFocus.current) node.focus({ preventScroll: true });
    keepDraftFocus.current = false;
    return () => {
      keepDraftFocus.current = document.activeElement === node;
      textareaRef.current = null;
    };
  }, [textareaRef]);
  const wordKeys = choiceWords.map(word => `${word.key}:${word.label}`).join("|");
  useLayoutEffect(() => {
    const box = choicesRef.current, input = textareaRef.current;
    if (!input) return;
    const measure = () => {
      const last = box?.querySelector<HTMLElement>("[data-choice-word]:last-child");
      const first = box?.querySelector<HTMLElement>("[data-choice-word]");
      if (!box || !last || !first) { input.style.textIndent = ""; input.style.paddingTop = ""; return; }
      const right = last.getBoundingClientRect().right + parseFloat(getComputedStyle(last).marginRight);
      input.style.textIndent = `${Math.round(right - box.getBoundingClientRect().left)}px`;
      input.style.paddingTop = `calc(0.75rem + ${Math.round(last.getBoundingClientRect().top - first.getBoundingClientRect().top)}px)`;
    };
    measure();
    if (!box) return;
    // A word's own width changes when the font finishes loading, which the box around it never notices.
    const observer = new ResizeObserver(measure);
    box.querySelectorAll("[data-choice-word]").forEach(word => observer.observe(word));
    void document.fonts?.ready.then(measure);
    return () => observer.disconnect();
  }, [session, wordKeys, textareaRef]);
  const followScroll = (event: UIEvent<HTMLTextAreaElement>) => { if (choicesRef.current) choicesRef.current.style.transform = `translateY(${-event.currentTarget.scrollTop}px)`; };
  return (
    <form
      className={cn(
        "mx-auto flex w-full max-w-[42rem] flex-col gap-2 rounded-xl transition-shadow duration-[--dur-fast]",
        // Only lit while a real file drag is over the composer, so a drag of
        // selected text does not look like an invitation to drop a file.
        isDraggingFiles &&
          "outline outline-2 outline-offset-2 outline-ring",
      )}
      noValidate
      onDragLeave={onComposerDragLeave}
      onDragOver={onComposerDragOver}
      onDrop={onComposerDrop}
      onSubmit={event => { event.preventDefault(); if (busy) queueMessage(draft); else void onSubmit({ draft }); }}
    >
      {before}
      {/* One bordered surface holds the prompt, the controls that shape it, and the
        send action. Scattering those across separate full-width rows left the
        send button visually unconnected to what it submits. */}
      <SlashMenu
        listLabel={t(workspaceMenu.open ? "chat.slash.group.workspace" : "chat.slash.label")}
        open={menu.open} notice={menu.notice} items={menu.items} activeIndex={menu.activeIndex} query={menu.query} listId={menu.listId}
        onActivate={menu.setActiveIndex} onSelect={menu.select} onDismiss={menu.dismiss}
        anchor={
      <div className="composer-surface" data-attachments={attachments.length > 0 || undefined}>
        <div className="composer-body">
          <div className="composer-field">
            {choiceWords.length ? <ComposerChoices ref={choicesRef} words={choiceWords} /> : null}
            <DraftTextarea
              key={session.id}
              data-chat-draft
              readOnly={replanning}
              className="composer-input block h-full min-h-0 w-full resize-none overflow-y-auto rounded-none px-4 py-3 shadow-none focus-visible:ring-0"
              onValue={box => { slash.onChange(box); workspaceMenu.onCaret(box.selectionStart); }}
              onKeyDown={event => { if (!workspaceMenu.onKeyDown(event)) slash.onKeyDown(event); }}
              onSelect={event => { slash.onCaret(event.currentTarget.selectionStart); workspaceMenu.onCaret(event.currentTarget.selectionStart); }}
              onScroll={followScroll}
              onPaste={onTextareaPaste}
              placeholder={placeholder}
              ref={bindDraft}
              rows={3}
              value={input}
              role={menu.open ? "combobox" : undefined}
              aria-expanded={menu.open ? true : undefined}
              aria-controls={menu.open ? menu.listId : undefined}
              aria-autocomplete={menu.open ? "list" : undefined}
              aria-activedescendant={menu.open && menu.items.length ? `${menu.listId}-${menu.activeIndex}` : undefined}
            />
          </div>
        </div>
        {attachmentRow}
        {/* Keep the 36px action row and its padding while a queued turn
            has neither a send nor a stop button. */}
        <div className="flex min-h-12 items-center justify-between gap-2 px-3 pb-3">
          {children}
          {busy ? (
            <TooltipProvider delayDuration={250}>
              <div className="composer-followup" inert={!showActions}>
                {last && (canReplan || replanning) ? (
                  <Tooltip><TooltipTrigger asChild>
                    <Button size="sm" variant="ghost" aria-label={t("chat.steer.replan")}
                      onClick={() => { textareaRef.current?.focus({ preventScroll: true }); void replan(draft, last); }}
                      disabled={replanning || !plainUpdate || sendingUpdate}>
                      {replanning ? <Spinner /> : null}{t("chat.steer.replanShort")}
                    </Button>
                  </TooltipTrigger><TooltipContent>{t("chat.steer.replan")}</TooltipContent></Tooltip>
                ) : canUpdate && textOnly ? (
                  <Tooltip><TooltipTrigger asChild>
                    <Button size="sm" variant="ghost" aria-label={t("chat.steer.send")} aria-keyshortcuts="Control+Enter Meta+Enter"
                      aria-disabled={!!updateLimit} disabled={sendingUpdate || !plainUpdate} onClick={steer}>
                      {sendingUpdate && !sendingQueuedId ? <Spinner /> : <CornerUpRight aria-hidden="true" />}
                      {t("chat.steer.short")}
                    </Button>
                  </TooltipTrigger><TooltipContent>
                    {updateLimit ? t("chat.steer.limit") : <>{t("chat.steer.hint")} · {typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+"}Enter</>}
                  </TooltipContent></Tooltip>
                ) : null}
                <Tooltip><TooltipTrigger asChild>
                  <Button size="sm" variant="ghost" aria-label={t("chat.queue.add")} aria-keyshortcuts="Enter"
                    disabled={!queueable} onClick={() => { textareaRef.current?.focus({ preventScroll: true }); queueMessage(draft); }}>
                    <ListPlus aria-hidden="true" />{t("chat.queue.short")}
                  </Button>
                </TooltipTrigger><TooltipContent>{t("chat.queue.hint")} · Enter</TooltipContent></Tooltip>
              </div>
            </TooltipProvider>
          ) : null}
          {isConverting && !canStop ? (
            <Button size="icon" className="rounded-full" disabled aria-label={t("ui.chat.composer.runningTool")}>
              <Spinner data-icon="inline-start" />
            </Button>
          ) : canStop ? (
            <Button
              aria-label={t("chat.composer.stop")} title={t("chat.composer.stopHint") + " · Esc"}
              className="rounded-full"
              size="icon"
              onClick={onStop}
              type="button"
              variant="secondary"
            >
              <Square aria-hidden="true" className="fill-current" />
              <span className="sr-only">{t("chat.composer.stop")}</span>
            </Button>
          ) : queueInsteadOfSend ? null : (
            <Button
              size="icon"
              className="rounded-full"
              // A picture being added from the conversation joins this message; sending waits for it.
              disabled={isPending || !!sendingQueuedId || unconfirmed || !isConversationReady || isDocumentScopeSaving || !canSend || maskBlocked || Boolean(attachingImageKey)}
              type="submit"
            >
              <ArrowUp aria-hidden="true" strokeWidth={2.25} />
              <span className="sr-only">
                {isCompact ? t("chat.compact.submit") : isDirectRun ? t("chat.convert.submit") : t("chat.composer.send")}
              </span>
            </Button>
          )}
        </div>
      </div>
      } />
    </form>
  );
}

/** An input method owns its provisional text. Keep it visible through stream
 * updates, without replacing the committed draft or handling candidate keys. */
function DraftTextarea({ value, onValue, onKeyDown, ...props }: ComponentPropsWithRef<"textarea"> & {
  onValue: (box: HTMLTextAreaElement) => void;
}) {
  const [preedit, setPreedit] = useState<string | null>(null);
  return <Textarea {...props}
    value={preedit ?? value}
    onCompositionStart={event => setPreedit(event.currentTarget.value)}
    onCompositionEnd={event => { setPreedit(null); onValue(event.currentTarget); }}
    onChange={event => {
      if (preedit !== null || (event.nativeEvent as InputEvent).isComposing) setPreedit(event.currentTarget.value);
      else onValue(event.currentTarget);
    }}
    onKeyDown={event => {
      if (preedit !== null || event.nativeEvent.isComposing || event.keyCode === 229) return;
      onKeyDown?.(event);
    }}
  />;
}
