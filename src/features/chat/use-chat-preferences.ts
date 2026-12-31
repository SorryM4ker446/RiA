import { ModelMode } from "@/features/chat/page-utils";
import { t } from "@/lib/locale";
import { modelRefKey } from "@/lib/models/preferences-schema";
import { isModelSelectable } from "@/features/models/model-label";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getDefaultChatPreferences, readChatPreferences, loadAccountChatDefaults, parseModelRefValue, resolveChatPreferences } from "@/features/chat/preferences";
import { TASK_DEFAULT_MODEL, type ChatScopedPreferences } from "@/features/chat/types";
import { onModelPreferencesChanged } from "@/features/models/preference-events";
import { useConversationStore, type ModelPreferenceWrite } from "@/features/chat/conversation-store";

type StoredPreferences = (Partial<ChatScopedPreferences> & { queueNeedsReview?: boolean }) | null;
type DefaultsRead = { version: number; value?: Awaited<ReturnType<typeof loadAccountChatDefaults>>; error?: string };

function restorePreferences(chatId: string, saved: StoredPreferences, inherited: { modelMode: ModelMode; reviewQueue: boolean }): StoredPreferences {
  // A complete server record is authoritative. The partial record on older
  // workspaces is only a fallback for a browser that cannot see its old storage.
  return saved?.modelMode ? saved : readChatPreferences(chatId, inherited) ?? saved;
}

type Selection = {
  chatId: string | null;
  // Only the unsaved draft has no row to hold its explicit overrides.
  draft?: Partial<ChatScopedPreferences>;
  pending?: ModelPreferenceWrite;
  reviewQueue?: boolean;
  error?: string;
  dismissedVersion?: number;
};

export function useChatPreferences(activeChatId: string | null) {
  const { chats, pendingModelPreferences, saveModelPreferences } = useConversationStore();
  const chat = chats.find(item => item.id === activeChatId);
  // A failed first read says nothing about whether a saved model was removed.
  // Keep the last confirmed library through any later refresh failure.
  const [defaults, setDefaults] = useState<DefaultsRead>();
  const modelLibrary = defaults?.value?.library ?? null;
  // Hold sends until the saved choices have been resolved against the
  // same library read. Settings can change in place while history is loading.
  const [defaultsVersion, setDefaultsVersion] = useState(0);
  const reloadModels = useCallback(() => setDefaultsVersion(version => version + 1), []);
  useEffect(() => onModelPreferencesChanged(reloadModels), [reloadModels]);
  useEffect(() => {
    const controller = new AbortController();
    void loadAccountChatDefaults(controller.signal).then(value => {
      if (!controller.signal.aborted) setDefaults({ version: defaultsVersion, value });
    }).catch(error => {
      if (controller.signal.aborted) return;
      const message = error instanceof Error && error.message ? error.message : t("chatPrefs.defaultsLoadFailed");
      setDefaults(previous => ({ version: defaultsVersion, value: previous?.value, error: message }));
    });
    return () => controller.abort();
  }, [defaultsVersion]);

  // A write belongs to the conversation store and can outlive this page.
  // Only the view still showing that choice can report its result.
  function restoredSelection(): Selection {
    return { chatId: activeChatId, pending: activeChatId ? pendingModelPreferences(activeChatId) : undefined };
  }
  const [selection, setSelection] = useState(restoredSelection);
  if (selection.chatId !== activeChatId) setSelection(restoredSelection());
  const { pending, dismissedVersion } = selection;
  useEffect(() => {
    if (!pending) return;
    let current = true;
    void pending.settled.then(({ error }) => {
      if (current) setSelection(previous => previous.pending !== pending ? previous
        : { chatId: previous.chatId, error, reviewQueue: !!error && previous.reviewQueue });
    });
    return () => { current = false; };
  }, [pending]);

  // Derive the picker and the queue's target from the same render. An old
  // conversation may inherit its mode or still use local preferences.
  const saved = chat?.modelPreferences;
  const confirmed = useMemo(() => activeChatId && defaults ? restorePreferences(activeChatId, saved ?? null, {
    modelMode: defaults.value?.preferences.modelMode ?? "chat",
    reviewQueue: defaults.value?.reviewInheritedQueue ?? true,
  }) : null, [activeChatId, defaults, saved]);
  const stored = activeChatId === null ? selection.draft ?? null
    : pending && !pending.waitsForTask ? pending.value : confirmed;
  const preferences = resolveChatPreferences(stored, defaults?.value?.preferences ?? getDefaultChatPreferences());
  const { modelMode, selectedChatModel, selectedImageModel } = preferences;
  const preferencesError = selection.error ?? (dismissedVersion === defaultsVersion ? null : defaults?.error ?? null);
  // A notification can open a row beyond the loaded pages. A history read
  // alone cannot authorize a queued send with the account's default model.
  const isLoadingPreferences = defaults?.version !== defaultsVersion || (activeChatId !== null && !chat) || !!pending?.waitsForTask;
  const queueNeedsReview = Boolean(chat?.queueNeedsReview || selection.reviewQueue || confirmed?.queueNeedsReview
    || (!confirmed?.modelMode && (defaults?.value?.reviewInheritedQueue ?? true)));

  function choosePreferences(change: Partial<ChatScopedPreferences>) {
    if (isLoadingPreferences) return;
    if (chat) {
      const write = saveModelPreferences(chat, { ...preferences, ...change });
      setSelection({ chatId: chat.id, pending: write, reviewQueue: queueNeedsReview });
    } else {
      setSelection({ chatId: null, draft: { ...selection.draft, ...change } });
    }
  }

  function onModelSelect(value: string, mode: ModelMode = modelMode) {
    // Switching modes can make Radix emit an empty value for a selection
    // from the previous list. It must not clear a configured model.
    if (!value || isLoadingPreferences) return;
    const selected = value === "none" ? null : parseModelRefValue(value);
    // The palette may still hold a selection from before a library refresh.
    if (selected && !modelLibrary?.some(item => modelRefKey(item) === value && isModelSelectable(item, mode))) return;
    if (chat?.task && mode === "chat") {
      if (!selected && value !== TASK_DEFAULT_MODEL) return;
      const write = saveModelPreferences(chat, { ...preferences, modelMode: mode },
        { id: chat.task.id, model: selected, switchMode: modelMode !== mode || queueNeedsReview });
      setSelection({ chatId: chat.id, pending: write, reviewQueue: queueNeedsReview });
      return;
    }
    const field = mode === "chat" ? "selectedChatModel" : "selectedImageModel";
    choosePreferences({ modelMode: mode, [field]: selected });
  }

  return {
    modelMode, setModelMode: (mode: ModelMode) => choosePreferences({ modelMode: mode }), selectedChatModel, selectedImageModel,
    onModelSelect, queueNeedsReview, queueSelectionPending: !!pending,
    isLoadingPreferences, preferencesError, modelLibrary,
    defaultChatModel: defaults?.value?.preferences.selectedChatModel ?? null,
    modelLoadError: defaults?.error, reloadModels,
    clearPreferencesError() {
      setSelection(previous => ({ ...previous, error: undefined, dismissedVersion: defaultsVersion }));
    },
  };
}
