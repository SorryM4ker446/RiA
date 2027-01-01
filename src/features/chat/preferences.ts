import { storagePrefix } from "@/lib/workspace-client";
import { ModelMode } from "@/features/chat/page-utils";
import { t, tf } from "@/lib/locale";
import { LEGACY_PANEL_VISIBILITY_STORAGE_KEY, PANEL_VISIBILITY_STORAGE_KEY, readRenamedStorageItem } from "@/lib/ui-preferences";
import type { ChatScopedPreferences } from "@/features/chat/types";
import { CHAT_PREFS_STORAGE_PREFIX } from "@/features/chat/types";
import { settingsRequest } from "@/features/settings/api-client";
import { isModelSelectable, modelAccessHint, modelChoiceLabels } from "@/features/models/model-label";
import { imageModelUnavailable } from "@/lib/media/limits";
import { activeModelMode, isModelModeAvailable, modelAccessIssue, modelRefKey, providerIdSchema, type ModelAccessIssue, type ModelLibraryItem, type ModelPreferences, type ModelRef } from "@/lib/models/preferences-schema";

export async function loadAccountChatDefaults(signal?: AbortSignal) {
  const { data, reviewInheritedQueue } = await settingsRequest<{ data: ModelPreferences; reviewInheritedQueue?: boolean }>("/api/models", { signal });
  return {
    reviewInheritedQueue: reviewInheritedQueue === true,
    preferences: { modelMode: data.defaultMode, selectedChatModel: data.chat.model, selectedImageModel: data.image.model },
    library: data.library,
  };
}

export type ModelHint = { action: "add" | "choose" | null; text: string; rejected?: ModelAccessIssue };

/** Only the active mode and the actual destination (including a template or
 * task override) can block this draft. An unread library is not an empty one. */
export function resolveComposerModel(
  ref: ModelRef | null, mode: ModelMode, library: ModelLibraryItem[] | null,
  { attempted, fixedByTemplate }: { attempted: boolean; fixedByTemplate: boolean },
): { available?: ModelLibraryItem; hint?: ModelHint } {
  if (!library) return {};
  const item = ref && library.find(entry => modelRefKey(entry) === modelRefKey(ref));
  if (item && isModelSelectable(item, mode)) return { available: item };
  const rejected = modelAccessIssue(item, mode);
  if (item && rejected && !item.unavailableModes?.includes(mode)) {
    const choose = !fixedByTemplate && library.some(entry => isModelSelectable(entry, mode));
    return { hint: { rejected, action: choose ? "choose" : null,
      text: modelAccessHint(rejected, item.name) } };
  }
  if (ref && mode === "chat" && fixedByTemplate) {
    return { hint: { action: null, text: tf("chat.modelHint.templateUnavailable", { model: item?.name ?? ref.modelId }) } };
  }
  const action = library.some(entry => isModelSelectable(entry, mode)) ? "choose" : "add";
  if (!ref && !attempted && action === "choose") return {};
  let text = t(action === "add" ? "chat.modelHint.add" : "chat.modelHint.choose");
  if (ref && !attempted) {
    if (!item?.modes.includes(mode)) text = t("chatPrefs.staleModelWarning");
    else if (!isModelModeAvailable(item, mode)) text = modelChoiceLabels(library, mode)(item);
    else if (mode === "image") text = imageModelUnavailable(item.imageConstraints, item.endpointImageInput) ?? text;
  }
  return { hint: { action, text } };
}

export function resolveChatPreferences(stored: Partial<ChatScopedPreferences> | null, defaults: ChatScopedPreferences): ChatScopedPreferences {
  return {
    modelMode: stored?.modelMode ?? defaults.modelMode,
    selectedChatModel: stored?.selectedChatModel ?? defaults.selectedChatModel,
    selectedImageModel: stored?.selectedImageModel ?? defaults.selectedImageModel,
  };
}

export function getDefaultChatPreferences(): ChatScopedPreferences {
  return { modelMode: "chat", selectedChatModel: null, selectedImageModel: null };
}

export function getChatPrefsStorageKey(chatId: string): string { return `${storagePrefix()}${CHAT_PREFS_STORAGE_PREFIX}${chatId}`; }

/**
 * A stored selection is a provider plus a model id. Entries written before that
 * distinction existed were a bare id, always OpenRouter, and are read that way
 * rather than discarded — the user's saved choice should not evaporate on an
 * upgrade that did not change which provider it used.
 */
function readStoredModelRef(value: unknown): ModelRef | null {
  if (typeof value === "string" && value.length <= 200) return { providerId: "openrouter", modelId: value };
  if (value && typeof value === "object" && "providerId" in value && "modelId" in value) {
    const candidate = value as { providerId?: unknown; modelId?: unknown };
    if (typeof candidate.providerId === "string" && typeof candidate.modelId === "string" && candidate.modelId.length <= 200) {
      return { providerId: candidate.providerId as ModelRef["providerId"], modelId: candidate.modelId };
    }
  }
  return null;
}

export function parseModelRefValue(value: string): ModelRef | null {
  const [providerId, ...rest] = value.split(":");
  const modelId = rest.join(":");
  if (!providerId || !modelId) return null;
  const match = providerIdSchema.safeParse(providerId).success && modelId.length <= 200 ? { providerId, modelId } as ModelRef : null;
  return match;
}

export function readChatPreferences(chatId: string, inherited: { modelMode: ModelMode; reviewQueue: boolean } = { modelMode: "chat", reviewQueue: false }): (ChatScopedPreferences & { queueNeedsReview?: true }) | null {
  try {
    const raw = window.localStorage.getItem(getChatPrefsStorageKey(chatId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Omit<ChatScopedPreferences, "modelMode">> & { modelMode?: unknown };
    // A saved model alone says nothing about which mode paused the queue.
    const mode = parsed.modelMode === "chat" || parsed.modelMode === "image" || parsed.modelMode === "video" ? parsed.modelMode : undefined;
    const modelMode = mode ? activeModelMode(mode) : inherited.modelMode;
    const reviewQueue = mode ? mode === "video" : inherited.reviewQueue;
    return { modelMode, ...(reviewQueue && { queueNeedsReview: true as const }), selectedChatModel: readStoredModelRef(parsed.selectedChatModel), selectedImageModel: readStoredModelRef(parsed.selectedImageModel) };
  } catch { return null; }
}

/**
 * Side-rail visibility is a workspace-level preference, not a per-conversation
 * one: collapsing the task list to read a message should not reset the next
 * time the user opens a different conversation.
 */

export type PanelVisibility = { conversations: boolean; tasks: boolean };

export function readPanelVisibility(): PanelVisibility {
  if (typeof window === "undefined") return { conversations: true, tasks: true };
  try {
    const raw = JSON.parse(readRenamedStorageItem(window.localStorage, PANEL_VISIBILITY_STORAGE_KEY, LEGACY_PANEL_VISIBILITY_STORAGE_KEY) || "null");
    if (raw && typeof raw === "object") {
      return {
        conversations: raw.conversations !== false,
        tasks: raw.tasks !== false,
      };
    }
  } catch {
    // A corrupt entry just falls back to both panels open.
  }
  return { conversations: true, tasks: true };
}

export function writePanelVisibility(value: PanelVisibility): void {
  if (typeof window === "undefined") return;
  document.documentElement.dataset.conversationsOpen = String(value.conversations);
  document.documentElement.dataset.tasksOpen = String(value.tasks);
  try {
    window.localStorage.setItem(PANEL_VISIBILITY_STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Private-mode storage refusals must not break the toggle itself.
  }
}
