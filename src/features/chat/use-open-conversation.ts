"use client";

import { useLayoutEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useConversationStore } from "./conversation-store";
import { lastActiveChatKey, OPEN_CONVERSATION_EVENT } from "./open-conversation";

/** A create or unarchive can finish after the user has opened another chat. */
export function useOpenConversation() {
  const router = useRouter();
  const { reload } = useConversationStore();
  const selection = useRef(0);
  useLayoutEffect(() => {
    const invalidate = () => { selection.current++; };
    // A sidebar selection takes effect before the route transition commits.
    window.addEventListener(OPEN_CONVERSATION_EVENT, invalidate);
    return () => {
      invalidate();
      window.removeEventListener(OPEN_CONVERSATION_EVENT, invalidate);
    };
  }, []);

  return async (prepare: () => Promise<string>) => {
    const request = ++selection.current;
    const id = await prepare();
    if (request !== selection.current) {
      void reload({ background: true });
      return;
    }
    window.localStorage.setItem(lastActiveChatKey(), id);
    router.push("/chat");
  };
}
