import { ModelMode } from "@/features/chat/page-utils";
import { t } from "@/lib/locale";
import type { ModelLibraryItem, ModelRef } from "@/lib/models/preferences-schema";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { getDefaultChatPreferences, readChatPreferences, loadAccountChatDefaults, parseModelRefValue, resolveChatPreferences, staleChatModelWarning } from "@/features/chat/preferences";
import { TASK_DEFAULT_MODEL, type ChatScopedPreferences } from "@/features/chat/types";
import { onModelPreferencesChanged } from "@/features/models/preference-events";
import { useConversationStore, type ModelPreferenceWrite } from "@/features/chat/conversation-store";

type StoredPreferences = Partial<ChatScopedPreferences> | null;

function restorePreferences(chatId: string, saved: StoredPreferences): StoredPreferences {
  // A complete server record is authoritative. The partial record on older
  // workspaces is only a fallback for a browser that cannot see its old storage.
  return saved?.modelMode ? saved : readChatPreferences(chatId) ?? saved;
}

export function useChatPreferences(activeChatId: string | null) {
  const { chats, pendingModelPreferences, saveModelPreferences } = useConversationStore();
  const chat = chats.find(item => item.id === activeChatId);
  // A notification can open a row beyond the loaded pages. A history read
  // alone cannot authorize a queued send with the account's default model.
  const waitingForChat = activeChatId !== null && !chat;
  const savedPreferences = JSON.stringify(chat?.modelPreferences ?? null);
  const [preferences, applyChatPreferences] = useState(getDefaultChatPreferences);
  const { modelMode, selectedChatModel, selectedImageModel, selectedVideoModel } = preferences;
  const [modelLibrary, setModelLibrary] = useState<ModelLibraryItem[]>([]);
  const [hydratedChatId, setHydratedChatId] = useState<string | null>(null);
  const [defaultsLoaded, setDefaultsLoaded] = useState(false), [preferencesError, setPreferencesError] = useState<string | null>(null);
  const accountDefaults = useRef(getDefaultChatPreferences());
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
    void loadAccountChatDefaults().then(value => { if (active) { accountDefaults.current = value.preferences; defaultsErrorRef.current = null; setDefaultChatModel(value.preferences.selectedChatModel); setModelLibrary(value.library); } })
      .catch(error => { if (active) { const message = error instanceof Error ? error.message : t("chatPrefs.defaultsLoadFailed"); defaultsErrorRef.current = message; setPreferencesError(message); } })
      .finally(() => { if (active) setDefaultsLoaded(true); });
    return () => { active = false; };
  }, [defaultsVersion]);
  const isLoadingPreferences = !defaultsLoaded || waitingForChat || hydratedChatId !== activeChatId;

  function choosePreferences(value: ChatScopedPreferences) {
    if (isLoadingPreferences) return;
    applyChatPreferences(value);
    setPreferencesError(null);
    setSelectionResult(null);
    if (chat) observe(chat.id, saveModelPreferences(chat, value));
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
      setHydratedChatId(null);
      observe(chat.id, saveModelPreferences(chat, { ...preferences, modelMode: mode },
        { id: chat.task.id, model: selected, switchMode: modelMode !== mode }));
      return;
    }
    // The palette can change mode and model in one action. Both belong to
    // the same preference write, including when a media mode was on screen.
    const field = mode === "chat" ? "selectedChatModel" : mode === "image" ? "selectedImageModel" : "selectedVideoModel";
    choosePreferences({ ...preferences, modelMode: mode, [field]: selected });
  }
  useEffect(() => {
    if (!defaultsLoaded || waitingForChat) return;
    const pending = activeChatId ? pendingModelPreferences(activeChatId) : undefined;
    if (activeChatId && pending) observe(activeChatId, pending);
    if (pending?.waitsForTask) return;
    const stored = activeChatId ? pending?.value ?? restorePreferences(activeChatId, JSON.parse(savedPreferences)) : null;
    applyChatPreferences(resolveChatPreferences(stored, accountDefaults.current));
    const warning = staleChatModelWarning(stored, modelLibrary);
    setPreferencesError(warning ?? defaultsErrorRef.current);
    setHydratedChatId(activeChatId);
  }, [activeChatId, defaultsLoaded, modelLibrary, savedPreferences, waitingForChat, pendingModelPreferences, observe, selectionResult]);
  return {
    modelMode, setModelMode: (mode: ModelMode) => choosePreferences({ ...preferences, modelMode: mode }), selectedChatModel, selectedImageModel,
    selectedVideoModel, applyChatPreferences, onModelSelect,
    isLoadingPreferences, preferencesError: selectionResult?.error ?? preferencesError, modelLibrary,
    defaultChatModel,
    clearPreferencesError() { defaultsErrorRef.current = null; setPreferencesError(null); setSelectionResult(null); },
  };
}
