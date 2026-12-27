"use client";

import { storagePrefix } from "@/lib/workspace-client";
import { lastActiveChatKey } from "@/features/chat/open-conversation";
import { useEffect, useEffectEvent, useState } from "react";

/**
 * Things the command palette and keyboard shortcuts ask of the chat page. The
 * page owns the conversation state, so a command is handed to it rather than
 * carried out elsewhere: on the chat page at once, from any other page after
 * navigating there (kept for the page to pick up once it is ready).
 */
export type ChatCommand =
  | { type: "new-conversation"; workspaceGrantId?: string }
  | { type: "open-conversation"; id: string }
  | { type: "focus-composer" }
  | { type: "toggle-records" }
  | { type: "select-model"; model: string; chatId?: string }
  /** Starts a new conversation and sends this as its first message. */
  | { type: "ask"; text: string };

const EVENT = "ria:chat-command";
const PENDING_CHAT_COMMAND = "ria:pending-chat-command";
const pendingKey = () => storagePrefix() + PENDING_CHAT_COMMAND;

// A Home question can still be waiting for navigation when a restore
// replaces this document. Keep it available to copy while this tab lives.
export function previousChatCommands() {
  const current = pendingKey();
  return Object.keys(sessionStorage).flatMap(key => {
    if (key === current || key.replace(/^[a-f0-9-]{36}\//, "") !== PENDING_CHAT_COMMAND) return [];
    const expected = sessionStorage.getItem(key);
    return expected === null ? [] : [{ key, expected, value: null, session: true as const }];
  });
}

export function sendChatCommand(command: ChatCommand, { onChatPage, navigate }: { onChatPage: boolean; navigate: (href: string) => void }) {
  if (onChatPage) { window.dispatchEvent(new CustomEvent<ChatCommand>(EVENT, { detail: command })); return; }
  if (command.type === "select-model" && !command.chatId) {
    try {
      const chatId = window.localStorage.getItem(lastActiveChatKey());
      if (chatId) command = { ...command, chatId };
    } catch { /* With no remembered ID, bind the command when the page selects a conversation. */ }
  }
  try { sessionStorage.setItem(pendingKey(), JSON.stringify(command)); } catch { /* The command is lost; the page still opens. */ }
  navigate("/chat");
}

/**
 * The command another page left for the chat page, read without taking it. The page uses it to know,
 * before it draws anything, that it is being opened to start a new conversation rather than to return
 * to the last one.
 */
export function waitingChatCommand(): ChatCommand | null {
  if (typeof window === "undefined") return null;
  try {
    const pending = sessionStorage.getItem(pendingKey());
    return pending ? JSON.parse(pending) as ChatCommand : null;
  } catch { return null; }
}

/** Runs chat commands on the chat page; one left by another page runs once the page is ready. */
export function useChatCommands(run: (command: ChatCommand) => void, { ready, modelReady, chatId }: {
  ready: boolean; modelReady: boolean; chatId: string | null;
}) {
  // Sidebar data may already be loaded on another page, before chat has
  // restored its destination and that conversation's model preferences.
  const [pendingModel, setPendingModel] = useState<Extract<ChatCommand, { type: "select-model" }> | null>(null);
  const receive = useEffectEvent((command: ChatCommand) => {
    if (command.type === "select-model") {
      if (command.chatId && chatId && command.chatId !== chatId) { setPendingModel(null); return; }
      if (!ready || !modelReady) {
        setPendingModel(command.chatId || !chatId ? command : { ...command, chatId });
        return;
      }
      setPendingModel(null);
      if (command.chatId && command.chatId !== chatId) return;
    } else if (command.type === "open-conversation" || command.type === "new-conversation" || command.type === "ask") {
      setPendingModel(null);
    }
    run(command);
  });
  useEffect(() => {
    const listen = (event: Event) => receive((event as CustomEvent<ChatCommand>).detail);
    window.addEventListener(EVENT, listen);
    return () => window.removeEventListener(EVENT, listen);
  }, []);
  useEffect(() => {
    const pending = waitingChatCommand();
    if (!ready && pending?.type !== "select-model") return;
    try { sessionStorage.removeItem(pendingKey()); } catch { return; }
    if (pending) receive(pending);
  }, [ready]);
  useEffect(() => {
    if (pendingModel) receive(pendingModel);
  }, [pendingModel, chatId, ready, modelReady]);
  // Keep the queue closed through the render that consumes a selection.
  // The next render will see the new model or its pending task write.
  return !!pendingModel && (!pendingModel.chatId || !chatId || pendingModel.chatId === chatId);
}
