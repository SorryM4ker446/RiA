/*
 * "The conversations changed", said to whoever listens: the sidebar of every
 * open window. Whatever writes a conversation, its messages or the task that
 * owns one says so here, so a list shown elsewhere is read again instead of
 * being polled. Read receipts identify their rows because they do not change
 * the membership or order of any page.
 *
 * It lives as long as the service process, like the turns it sits beside.
 */

type Listener = (readIds?: readonly string[]) => void;
const listeners: Set<Listener> = ((globalThis as { __riaConversationListeners?: Set<Listener> }).__riaConversationListeners ??= new Set());

type Pending = { scheduled: boolean; full: boolean; readIds: Set<string> };
const state = ((globalThis as { __riaPendingConversationChanges?: Pending }).__riaPendingConversationChanges ??= { scheduled: false, full: false, readIds: new Set() });

/**
 * Says it once for everything written in the same step: a save that touches a
 * message, its conversation and its task announces three times, and listeners
 * hear one.
 */
export function announceConversationsChanged(readId?: string) {
  if (readId) state.readIds.add(readId);
  else state.full = true;
  if (state.scheduled) return;
  state.scheduled = true;
  queueMicrotask(() => {
    const readIds = state.full ? undefined : [...state.readIds];
    state.readIds.clear();
    state.full = state.scheduled = false;
    for (const listener of listeners) {
      try { listener(readIds); } catch { /* One listener failing does not keep the others from hearing it. */ }
    }
  });
}

export function onConversationsChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * What a background note-taking run did, said to the open windows so the
 * conversation that asked for it can say so: the model's "I'll remember that"
 * is only a request, and this is the answer.
 */
export type MemoryWriteEvent = { chatId: string; outcome: "updated" | "unchanged" | "full" | "failed"; added: number; updated: number; removed: number; dropped: number };
type MemoryListener = (event: MemoryWriteEvent) => void;
const memoryListeners: Set<MemoryListener> = ((globalThis as { __riaMemoryWriteListeners?: Set<MemoryListener> }).__riaMemoryWriteListeners ??= new Set());

export function announceMemoryWrite(event: MemoryWriteEvent) {
  for (const listener of memoryListeners) {
    try { listener(event); } catch { /* One listener failing does not keep the others from hearing it. */ }
  }
}

export function onMemoryWrite(listener: MemoryListener): () => void {
  memoryListeners.add(listener);
  return () => { memoryListeners.delete(listener); };
}
