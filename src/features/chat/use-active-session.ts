import { useChat } from "@ai-sdk/react";
import type { ChatTransport, UIMessage } from "ai";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { ConversationSession, DRAFT_CHAT, openSession, sessionFor } from "@/features/chat/conversation-session";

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
function keepRemaining(source: ConversationSession | null, failed = false) {
  recovery = source && (source.hasDraft || nextHeld(source)) ? { source, failed } : null;
  for (const notify of listeners) notify();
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
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const pending = useSyncExternalStore(subscribe, () => recovery, () => null);
  const chat = useChat({
    chat: session.chat,
    // A fast model sends far more deltas than a screen can show. Rendering at
    // most every 50ms keeps a long transcript from falling behind the stream;
    // the trailing update still delivers the final text.
    experimental_throttle: 50,
  });

  const previous = useRef<ConversationSession | null>(null);
  useEffect(() => {
    openSession(key);
    session.hydrate();
    const from = previous.current;
    previous.current = session;
    if (session === recovery?.source) keepRemaining(null);
    if (!from || from === session || from.id !== DRAFT_CHAT || session.id === DRAFT_CHAT) return;
    from.hydrate();
    const transfer = from.hasDraft && (from.draftTypedHere || !session.hasDraft);
    keepRemaining(from, transfer && !from.moveDraftTo(session));
  }, [key, session]);
  // Leaving the chat page leaves every answer to the background, within its bounds.
  useEffect(() => () => { previous.current = null; openSession(null); }, []);

  const recovering = useRef(false);
  const draftRecovery = pending && session.id !== DRAFT_CHAT ? {
    failed: pending.failed,
    occupied: session.hasDraft,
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
