import { useChat } from "@ai-sdk/react";
import type { ChatTransport, UIMessage } from "ai";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { ConversationSession, DRAFT_CHAT, MAX_QUEUED, openSession, sessionFor } from "@/features/chat/conversation-session";

// The new-chat composer has no entry in the session cache. Keep its unsaved
// text and any other imported drafts reachable while a conversation is open.
type DraftRecovery = { source: ConversationSession; failed: boolean };
let recovery: DraftRecovery | null = null;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function nextHeld(source: ConversationSession) {
  return source.getSnapshot().queue.find(item => item.held === "failed");
}
function composing(source: ConversationSession) {
  const { startingSend, directOperation } = source.getSnapshot();
  return source.uploading || startingSend || directOperation;
}
function keepRemaining(source: ConversationSession | null, failed = false) {
  recovery = source && (source.hasDraft || nextHeld(source) || composing(source)) ? { source, failed } : null;
  for (const notify of listeners) notify();
}

/** Only the draft/queue facts that can change what the page may do. The
 * editor and the queue below subscribe to their own contents separately. */
function pageSnapshot(session: ConversationSession, restoring: boolean) {
  const select = () => {
    const { draft, queue, ...state } = session.getSnapshot();
    return {
      ...state,
      recoveryOccupied: restoring && (draft.text.length > 0 || draft.attachments.length > 0),
      restoredMessageId: session.restoredMessageId,
      unconfirmed: !state.submitting && queue.some(item => item.held === "unconfirmed"),
      fullHeldQueue: queue.length >= MAX_QUEUED && queue[0]?.held === "failed",
    };
  };
  let current = session.getSnapshot();
  let value = select();
  return () => {
    const next = session.getSnapshot();
    if (next !== current) {
      current = next;
      const selected = select();
      if ((Object.keys(selected) as (keyof typeof selected)[]).some(key => value[key] !== selected[key])) value = selected;
    }
    return value;
  };
}

/** An edit of a refused send has its own text field. Its hidden row still
 * holds the queue, but typing in that field does not invalidate the transcript. */
function queueSnapshot(session: ConversationSession, editingId?: string) {
  let queue = session.getSnapshot().queue;
  return () => {
    const next = session.getSnapshot().queue;
    if (next !== queue && (next.length !== queue.length || next.some((item, index) => {
      const previous = queue[index];
      return item !== previous && !(item.id === editingId && previous.id === editingId
        && item.held === "failed" && previous.held === "failed");
    }))) queue = next;
    return queue;
  };
}

export function useSessionQueue(session: ConversationSession, editingId?: string) {
  const read = useMemo(() => queueSnapshot(session, editingId), [session, editingId]);
  return useSyncExternalStore(session.subscribe, read, read);
}

/**
 * The conversation on screen, as its session (conversation-session).
 *
 * Opening a conversation is choosing its session: one this window kept shows
 * what it showed at once (`reused`), still answering if it was. A session's
 * draft and queue are read from the browser when it is first opened. What was
 * written while no conversation was open moves into the first one opened that
 * has nothing written in it, or into whichever is opened first when it was
 * typed in this visit, so it is neither lost nor left behind to come back later.
 */
export function useActiveSession(activeChatId: string | null, makeTransport: (chatId: string) => ChatTransport<UIMessage>) {
  const key = activeChatId ?? DRAFT_CHAT;
  const { session, reused } = useMemo(
    () => sessionFor(key, () => key === DRAFT_CHAT && recovery ? recovery.source : new ConversationSession(key, makeTransport(key))),
    // The transport is the one current when the conversation's session is made.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );
  const pending = useSyncExternalStore(subscribe, () => recovery, () => null);
  // An unbound upload may be the only part of the draft, arriving after the
  // user explicitly opened another conversation. Offer it there for review.
  const available = useSyncExternalStore(pending?.source.subscribe ?? subscribe,
    () => !!pending && !composing(pending.source) && (pending.source.hasDraft || !!nextHeld(pending.source)), () => false);
  const read = useMemo(() => pageSnapshot(session, available), [session, available]);
  const state = useSyncExternalStore(session.subscribe, read, read);
  const chat = useChat({
    chat: session.chat,
    // A fast model sends far more deltas than a screen can show. Rendering at
    // most every 50ms keeps a long transcript from falling behind the stream;
    // the trailing update still delivers the final text.
    experimental_throttle: 50,
  });

  const previous = useRef<ConversationSession | null>(null);
  useEffect(() => {
    const from = previous.current;
    const mayTransfer = from !== session && from?.leaveComposer();
    openSession(key);
    session.hydrate();
    previous.current = session;
    if (session === recovery?.source) keepRemaining(null);
    if (!from || from === session || from.id !== DRAFT_CHAT || session.id === DRAFT_CHAT) return;
    from.hydrate();
    const transfer = mayTransfer && !composing(from) && from.hasDraft && (from.draftTypedHere || !session.hasDraft);
    keepRemaining(from, transfer && !from.moveDraftTo(session));
  }, [key, session]);
  // Leaving the chat page leaves every answer to the background, within its bounds.
  useEffect(() => {
    const leave = () => previous.current?.leaveComposer();
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
      // The unbound composer has no cache entry. Keep its live owner across
      // route changes until the upload or creation has finished.
      const current = previous.current;
      if (current?.id === DRAFT_CHAT && composing(current)) keepRemaining(current);
      previous.current = null;
      openSession(null);
    };
  }, []);

  const recovering = useRef(false);
  const draftRecovery = pending && available && session.id !== DRAFT_CHAT ? {
    failed: pending.failed,
    occupied: state.recoveryOccupied,
    async restore() {
      if (recovery !== pending || recovering.current || session.hasDraft) return;
      const { source } = pending;
      recovering.current = true;
      try {
        if (!source.hasDraft) {
          const item = nextHeld(source);
          if (!item) return;
          const edited = await source.editQueued(item.id);
          if (recovery !== pending) return;
          // A changed source or an interrupted edit stays available for review.
          if (!edited || !source.hasDraft || source.getSnapshot().queue.includes(item)) {
            keepRemaining(source, !edited);
            return;
          }
        }
        if (previous.current !== session || session.hasDraft) return;
        keepRemaining(source, !source.moveDraftTo(session, source.draftTypedHere));
      } finally { recovering.current = false; }
    },
  } : null;
  return { session, reused, state, draftRecovery, ...chat };
}
