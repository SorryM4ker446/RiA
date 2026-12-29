import { ModelMode } from "@/features/chat/page-utils";
import { t } from "@/lib/locale";
import type { ModelLibraryItem, ModelRef } from "@/lib/models/preferences-schema";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { getDefaultChatPreferences, readChatPreferences, loadAccountChatDefaults, parseModelRefValue, resolveChatPreferences, staleChatModelWarning } from "@/features/chat/preferences";
import { TASK_DEFAULT_MODEL, type ChatScopedPreferences } from "@/features/chat/types";
import { onModelPreferencesChanged } from "@/features/models/preference-events";
import { useConversationStore, type ModelPreferenceWrite } from "@/features/chat/conversation-store";

type StoredPreferences = (Partial<ChatScopedPreferences> & { queueNeedsReview?: boolean }) | null;

function restorePreferences(chatId: string, saved: StoredPreferences, inherited: { modelMode: ModelMode; reviewQueue: boolean }): StoredPreferences {
  // A complete server record is authoritative. The partial record on older
  // workspaces is only a fallback for a browser that cannot see its old storage.
  return saved?.modelMode ? saved : readChatPreferences(chatId, inherited) ?? saved;
}

export function useChatPreferences(activeChatId: string | null) {
  const { chats, pendingModelPreferences, saveModelPreferences } = useConversationStore();
  const chat = chats.find(item => item.id === activeChatId);
  // A notification can open a row beyond the loaded pages. A history read
  // alone cannot authorize a queued send with the account's default model.
  const waitingForChat = activeChatId !== null && !chat;
  const savedPreferences = JSON.stringify(chat?.modelPreferences ?? null);
  const [preferences, applyChatPreferences] = useState(getDefaultChatPreferences);
  const { modelMode, selectedChatModel, selectedImageModel } = preferences;
  const [modelLibrary, setModelLibrary] = useState<ModelLibraryItem[]>([]);
  const [hydrated, setHydrated] = useState<{ chatId: string | null; reviewQueue: boolean; saving?: boolean }>({ chatId: null, reviewQueue: false });
  const [defaultsLoaded, setDefaultsLoaded] = useState(false), [preferencesError, setPreferencesError] = useState<string | null>(null);
  const accountDefaults = useRef(getDefaultChatPreferences());
  // Until the first successful read, even a task with its own model cannot
  // establish which mode an old queue inherited.
  const reviewInheritedQueue = useRef(true);
  // The account's default chat model, which a task without a model of its own follows.
  const [defaultChatModel, setDefaultChatModel] = useState<ModelRef | null>(null);
  // A reopened page observes the pending selection too. Only the view still
  // showing that selection may roll it back or display its error.
  const observed = useRef<ModelPreferenceWrite | null>(null);
  const [selectionResult, setSelectionResult] = useState<{ id: string; error?: string } | null>(null);
  if (selectionResult && selectionResult.id !== activeChatId) setSelectionResult(null);
  useLayoutEffect(() => () => { observed.current = null; }, [activeChatId]);
  const observe = useCallback((id: string, write: ModelPreferenceWrite) => {
    if (observed.current === write) return;
    observed.current = write;
    void write.settled.then(({ error }) => {
      if (observed.current !== write) return;
      observed.current = null;
      // Re-read the store even when the JSON hasn't changed: a list refresh
      // could have confirmed or superseded this choice while it was pending.
      setSelectionResult({ id, error });
    });
  }, []);
  const defaultsErrorRef = useRef<string | null>(null);
  // Bumped whenever the settings window changes the model library or defaults,
  // so the chat offers what was just added without a reload. A reload after the
  // first keeps the page ready rather than going back to its loading state.
  const [defaultsVersion, setDefaultsVersion] = useState(0);
  useEffect(() => onModelPreferencesChanged(() => setDefaultsVersion(version => version + 1)), []);
  useEffect(() => {
    let active = true;
    void loadAccountChatDefaults().then(value => {
      if (!active) return;
      accountDefaults.current = value.preferences;
      reviewInheritedQueue.current = value.reviewInheritedQueue;
      defaultsErrorRef.current = null;
      setDefaultChatModel(value.preferences.selectedChatModel);
      setModelLibrary(value.library);
    })
      .catch(error => { if (active) { const message = error instanceof Error ? error.message : t("chatPrefs.defaultsLoadFailed"); defaultsErrorRef.current = message; setPreferencesError(message); } })
      .finally(() => { if (active) setDefaultsLoaded(true); });
    return () => { active = false; };
  }, [defaultsVersion]);
  const isLoadingPreferences = !defaultsLoaded || waitingForChat || hydrated.chatId !== activeChatId;
  const savedReview = Boolean(chat?.queueNeedsReview);
  // A list refresh may clear the pause and change the mode together.
  // Keep the old pause until the new mode and model are on screen.
  const queueNeedsReview = savedReview || hydrated.reviewQueue;

  function choosePreferences(value: ChatScopedPreferences) {
    if (isLoadingPreferences) return;
    applyChatPreferences(value);
    setPreferencesError(null);
    setSelectionResult(null);
    if (chat) {
      // The picker remains interactive while writes are serialized. A
      // previous receipt cannot confirm the next selection for a queued send.
      setHydrated(current => ({ ...current, saving: true }));
      observe(chat.id, saveModelPreferences(chat, value));
    }
  }

  function onModelSelect(value: string, mode: ModelMode = modelMode) {
    // Switching mode re-renders the model select against a different,
    // mode-filtered option list. Radix can emit an empty string in that window,
    // and only the literal "none" mapped to null -- so the empty value stored
    // "" and silently blanked a model that was still configured.
    if (!value || isLoadingPreferences) return;
    const selected = value === "none" ? null : parseModelRefValue(value);
    if (chat?.task && mode === "chat") {
      if (!selected && value !== TASK_DEFAULT_MODEL) return;
      setPreferencesError(null);
      setSelectionResult(null);
      setHydrated({ chatId: null, reviewQueue: false });
      observe(chat.id, saveModelPreferences(chat, { ...preferences, modelMode: mode },
        { id: chat.task.id, model: selected, switchMode: modelMode !== mode || queueNeedsReview }));
      return;
    }
    // The palette can change mode and model in one action. Both belong to
    // the same preference write, including when a media mode was on screen.
    const field = mode === "chat" ? "selectedChatModel" : "selectedImageModel";
    choosePreferences({ ...preferences, modelMode: mode, [field]: selected });
  }
  useEffect(() => {
    if (!defaultsLoaded || waitingForChat) return;
    const pending = activeChatId ? pendingModelPreferences(activeChatId) : undefined;
    if (activeChatId && pending) observe(activeChatId, pending);
    if (pending?.waitsForTask) return;
    const inherited = { modelMode: accountDefaults.current.modelMode, reviewQueue: reviewInheritedQueue.current };
    const confirmed = activeChatId ? restorePreferences(activeChatId, JSON.parse(savedPreferences), inherited) : null;
    const stored = pending?.value ?? confirmed;
    applyChatPreferences(resolveChatPreferences(stored, accountDefaults.current));
    const warning = staleChatModelWarning(stored, modelLibrary);
    setPreferencesError(warning ?? defaultsErrorRef.current);
    const needsReview = savedReview || Boolean(confirmed?.queueNeedsReview) || (!confirmed?.modelMode && inherited.reviewQueue);
    setHydrated(current => ({ chatId: activeChatId, saving: !!pending, reviewQueue: needsReview
      || (current.chatId === activeChatId && current.reviewQueue && Boolean(pending || selectionResult?.error)) }));
  }, [activeChatId, defaultsLoaded, modelLibrary, savedPreferences, savedReview, waitingForChat, pendingModelPreferences, observe, selectionResult]);
  return {
    modelMode, setModelMode: (mode: ModelMode) => choosePreferences({ ...preferences, modelMode: mode }), selectedChatModel, selectedImageModel,
    applyChatPreferences, onModelSelect, queueNeedsReview, queueSelectionPending: !!hydrated.saving,
    isLoadingPreferences, preferencesError: selectionResult?.error ?? preferencesError, modelLibrary,
    defaultChatModel,
    clearPreferencesError() { defaultsErrorRef.current = null; setPreferencesError(null); setSelectionResult(null); },
  };
}
