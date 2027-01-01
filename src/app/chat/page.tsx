"use client";
import { useLocale } from "@/lib/locale/client";

import { Suspense, useRef, useState, useSyncExternalStore } from "react";
import { useToastClearance } from "@/components/ui/toast";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ChatHeader } from "@/features/chat/chat-toolbar";
import { Composer } from "@/features/chat/composer";
import { useChatContextMenu } from "@/features/chat/chat-context-menu";
import { DeleteDialog } from "@/features/chat/delete-dialog";
import { SubagentsProvider } from "@/features/chat/subagent-card";
import { MessageRenderer } from "@/features/chat/message-renderer";
import { RunRecords } from "@/features/chat/run-records";
import { ApprovalDock } from "@/features/chat/approval-dock";
import { DirectoryPermissions } from "@/features/chat/directory-permissions";
import { ComposerNotice } from "@/features/chat/composer-notice";
import { useChatState, type ChatState } from "@/features/chat/use-chat-state";
import { DRAFT_CHAT } from "@/features/chat/conversation-session";
import { TriangleAlert } from "lucide-react";
import { ToolLessModelNotice } from "@/features/chat/tool-less-model-notice";
import { localizeMessage, t } from "@/lib/locale";
import { PlanStrip } from "@/features/chat/task-plan";
import { useOpenSettings } from "@/features/settings/settings-context";
import { looksLikeQuestion } from "@/features/chat/image-mode-question";

function InputGuidance({ chat }: { chat: ChatState }) {
  const { session, modelMode } = chat;
  const imageQuestion = useSyncExternalStore(session.subscribe,
    () => modelMode === "image" && looksLikeQuestion(session.getSnapshot().draft.text), () => false);
  return <ComposerNotice modelHint={chat.modelHint} notice={chat.inputNotice} imageQuestion={imageQuestion} dimmed={chat.isModelMenuOpen}
    onChooseModel={() => chat.setIsModelMenuOpen(true)} onDismiss={chat.dismissInputNotice} onSwitchToChat={() => chat.onModeSelect("chat")} />;
}

export default function ChatPage() {
  useLocale();
  const [executionPanel, setExecutionPanel] = useState<{ chatId: string; messageId?: string } | null>(null);
  const chat = useChatState(chatId => setExecutionPanel(previous => previous || !chatId ? null : { chatId }));
  const contextMenu = useChatContextMenu(chat.activeChatId,
    chat.modelMode === "chat" && chat.selectedModelInfo?.supportsImageInput && chat.isConversationReady
      ? imageUrl => chat.onReuseImageForEditing({ imageUrl, key: imageUrl, filenameBase: "reference" })
      : undefined);
  const openSettings = useOpenSettings();
  // Notes in the corner rise above the composer and the cards over it whenever they would cover them.
  const dock = useRef<HTMLDivElement>(null);
  useToastClearance(dock);
  const showExecutionDetails = (messageId: string) => {
    if (chat.activeChatId) setExecutionPanel({ chatId: chat.activeChatId, messageId });
  };
  const {
    effectiveError,
    errorFix,
    setPageError,
    clearError,
    clearPreferencesError,
  } = chat;
  return (
    <SubagentsProvider chatId={chat.activeChatId} enabled={chat.messages.some(message => message.parts.some(part => part.type === "tool-runSubagent"))}>
    <main className="chat-workspace relative flex h-full min-h-0 w-full overflow-hidden" {...contextMenu.events}>
      <Suspense fallback={null}><ToolLessModelNotice {...chat} /></Suspense>
      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Card className="chat-canvas relative flex h-full min-h-0 flex-col overflow-hidden rounded-none border-0 bg-transparent shadow-none">
          <ChatHeader {...chat} />

          <CardContent className="flex min-h-0 flex-1 flex-col gap-0 p-0">
            <MessageRenderer {...chat} onShowSources={showExecutionDetails} />

            {/* Bottom dock: independently scrollable transient cards above a stationary context/records strip and pinned composer. */}
            <div ref={dock} className="chat-dock flex shrink-0 flex-col px-4 pb-5 pt-2 sm:px-7">
              <div className="chat-dock-tray">
                {chat.isHistoryReady ? <PlanStrip messages={chat.messages} reply={chat.reply} /> : null}
                {chat.isHistoryReady ? <ApprovalDock key={chat.activeChatId} {...chat} onDetails={showExecutionDetails} /> : null}

                <InputGuidance chat={chat} />

                {chat.connection ? (
                  <Alert role="status" className="mx-auto w-full max-w-[42rem]">
                    <AlertDescription>{t(chat.connection === "reconnecting" ? "chatState.reconnecting" : "chatState.disconnected")}</AlertDescription>
                    {chat.connection === "disconnected" ? (
                      <Button className="mt-2" size="sm" variant="outline" type="button" onClick={() => chat.session.retryRead()}>
                        {t("chatState.resumeRead")}
                      </Button>
                    ) : null}
                  </Alert>
                ) : null}

                {chat.draftRecovery ? (
                  <Alert variant={chat.draftRecovery.failed ? "destructive" : "default"} className="mx-auto w-full max-w-[42rem]">
                    <AlertDescription>{t(chat.draftRecovery.failed ? "chatState.draftTransferFailed" : "chatState.draftAvailable")}</AlertDescription>
                    <Button className="mt-2" size="sm" type="button" variant="outline" onClick={chat.draftRecovery.restore}
                      disabled={chat.draftRecovery.occupied || !chat.isConversationReady || chat.isPending || chat.isUploadingAttachments}>
                      {t(chat.draftRecovery.failed ? "chatState.retryDraftTransfer" : "chatState.restoreDraft")}
                    </Button>
                  </Alert>
                ) : null}
                {/* As wide as the composer it sits on, not across the whole row. */}
                {effectiveError ? (
                  <Alert variant="destructive" className="chat-error mx-auto w-full max-w-[42rem]">
                    <AlertTitle className="flex items-center gap-2">
                      <TriangleAlert aria-hidden="true" className="h-4 w-4" />
                      {t("chatPage.errorTitle")}
                    </AlertTitle>
                    <AlertDescription>
                      {/* Translated where it is shown, so an application message follows a language switch. */}
                      <p>{localizeMessage(effectiveError)}</p>
                      {chat.retryChatOnly ? <p className="mt-1">{t("chat.context.chatOnlyHint")}</p> : null}
                    </AlertDescription>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {chat.openProjectRules ? (
                        <Button size="sm" variant="outline" type="button" onClick={chat.openProjectRules}>{t("chat.context.openRules")}</Button>
                      ) : null}
                      {chat.retryChatOnly ? (
                        <Button size="sm" type="button" onClick={chat.retryChatOnly}>{t("chat.context.chatOnly")}</Button>
                      ) : null}
                      {errorFix ? (
                        <Button size="sm" type="button" onClick={() => openSettings(errorFix === "apiKeys" ? "services" : "models")}>
                          {t(errorFix === "apiKeys" ? "chatPage.openApiKeys" : "chatPage.openModels")}
                        </Button>
                      ) : null}
                      {chat.retryModels ? (
                        <Button size="sm" type="button" disabled={chat.isLoadingPreferences} onClick={chat.retryModels}>{t("chatPrefs.reloadModels")}</Button>
                      ) : null}
                      {chat.retryConversation ? (
                        <Button size="sm" type="button" onClick={chat.retryConversation}>{t("chatState.reloadConversation")}</Button>
                      ) : <Button size="sm" type="button" variant="outline" onClick={() => { setPageError(null); clearError(); clearPreferencesError(); }}>
                        {t("chatPage.dismissError")}
                      </Button>}
                    </div>
                  </Alert>
                ) : null}
              </div>

              <div className="mx-auto flex w-full max-w-[42rem] items-center">
                <div className="chat-dock-meta">
                  {chat.modelMode === "chat" && chat.selectedModelInfo?.supportsTools !== false ? <DirectoryPermissions
                    workspaceGrantId={chat.activeChat?.workspaceGrantId ?? null}
                    locked={chat.isPending}
                    saving={chat.isWorkspaceSaving || chat.isLoadingChats}
                    onSelect={chat.setWorkspace}
                    // Withdrawing a folder clears it as a workspace on the server; reload so the picker says so.
                    onChange={() => { void chat.loadToolCatalog(); void chat.loadChats({ silent: true }); }}
                  /> : null}
                  {/* Records belong to a conversation known to exist, not one still being restored. */}
                  <RunRecords
                    key={chat.confirmedChatId ?? DRAFT_CHAT}
                    messages={chat.isHistoryReady ? chat.messages : []}
                    open={!!chat.activeChatId && executionPanel?.chatId === chat.activeChatId}
                    focusedMessageId={executionPanel?.chatId === chat.activeChatId ? executionPanel.messageId : undefined}
                    onOpenChange={open => setExecutionPanel(previous => open && chat.activeChatId ? { chatId: chat.activeChatId, ...(previous?.chatId === chat.activeChatId ? { messageId: previous.messageId } : {}) } : null)}
                    activeChatId={chat.confirmedChatId}
                    refreshKey={chat.messages.length}
                    canResume={chat.canResumeExecution}
                    onResume={runId => void chat.resumeExecution(runId)}
                  />
                </div>
              </div>

              <Composer {...chat} />
            </div>
          </CardContent>
        </Card>
      </section>

      <DeleteDialog {...chat} />
      {contextMenu.menu}
    </main>
    </SubagentsProvider>
  );
}
