"use client";
import { useLocale } from "@/lib/locale/client";
import { t } from "@/lib/locale";
import { CompactionFeedback, ReplyPending } from "./message-thinking";
import { useDayRollover } from "./message-time";
import { readThinking } from "@/lib/chat/thinking";
import { MessageNavigator } from "./message-navigator";
import { scrollsTranscript, startSendScroll } from "./send-scroll";
import { storedUpdates } from "./steering-display";
import { replyResults } from "./reply-presentation";
import { Button } from "@/components/ui/button";
import { useAwaitingFirstLoad } from "@/lib/use-awaiting-first-load";
import { canRegenerateInChat, editRequiresResend, getFileParts, readText } from "@/features/chat/page-utils";
import { writeToClipboard } from "@/lib/clipboard";
import { motionDurationMs } from "@/lib/ui/motion";
import { ArrowDown } from "lucide-react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { ChatState } from "@/features/chat/use-chat-state";
import { DRAFT_CHAT } from "./conversation-session";
import type { UIMessage } from "ai";
import { MessageRow, TranscriptSkeleton, type RowActions } from "./message-row";

/** The row a question asked on the home page is shown in before its message exists, and the key that message then keeps. */
const ARRIVING_ROW = "arriving-question";

// The query identity is the open conversation, not a constant. `switchActiveChat`
// only sets the id; it does not clear `messages`, so the previous transcript
// stays mounted until the new one arrives. A constant key left the first-load
// gate permanently satisfied and the stale messages rendered under the new
// chat's header, which the previous `isLoadingHistory` skeleton had masked.
const DRAFT_HISTORY_QUERY = DRAFT_CHAT;

function messageElement(panel: HTMLElement, id: string) {
  return panel.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
}

function isBelowViewport(panel: HTMLElement, message: HTMLElement) {
  return message.getBoundingClientRect().bottom > panel.getBoundingClientRect().bottom + 2;
}

function scrollPosition(panel: HTMLElement) {
  const viewport = panel.clientHeight;
  return { top: panel.scrollTop, end: panel.scrollHeight - viewport, viewport };
}

type ScrollPosition = ReturnType<typeof scrollPosition>;

function scrolledIntoHistory(previous: ScrollPosition, position: ScrollPosition) {
  const gap = position.end - position.top;
  if (position.top >= previous.top - 1 || gap <= 2) return false;
  // A reply can shrink, clamp scrollTop, and grow again as the composer
  // resizes, all before one scroll event. Preserve an existing follower
  // through reflow. Explicit navigation and upward input stop it directly.
  const reflow = previous.viewport !== position.viewport || previous.end !== position.end;
  return !reflow || previous.end - previous.top > 2;
}

/** A visible summary stays put when opened. If another summary replaces it,
 * keep the first message underneath in the same place instead. */
function visibleMessageAnchor(panel: HTMLElement, content: HTMLElement) {
  const rows = content.children;
  const top = panel.getBoundingClientRect().top;
  let start = 0, end = rows.length;
  while (start < end) {
    const middle = (start + end) >>> 1;
    if (rows[middle].getBoundingClientRect().bottom <= top) start = middle + 1;
    else end = middle;
  }
  for (; start < rows.length; start++) {
    const row = rows[start];
    if (!(row instanceof HTMLElement) || !row.matches("[data-message-id], [data-compaction-marker]")) continue;
    const next = row.hasAttribute("data-compaction-marker") ? row.nextElementSibling : null;
    return {
      row, offset: row.offsetTop,
      fallback: next instanceof HTMLElement && next.hasAttribute("data-message-id") ? { row: next, offset: next.offsetTop } : null,
    };
  }
  return null;
}

type ScrollMotion = ReturnType<typeof startSendScroll> | { kind: "latest"; frame: number };

function openingIsVisible(article: HTMLElement, rowTop: number, viewport: DOMRect) {
  const markdown = article.querySelector(".markdown-message");
  if (markdown) {
    const walker = document.createTreeWalker(markdown, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      range.selectNodeContents(node);
      const line = Array.from(range.getClientRects()).find(rect => rect.width > 0 && rect.height > 0);
      if (!line) continue;
      const bubble = article.getBoundingClientRect();
      // Undo the entrance transform before comparing the line with the viewport.
      const scale = article.offsetHeight / bubble.height;
      return rowTop + (line.top - bubble.top) * scale >= viewport.top - 1
        && rowTop + (line.bottom - bubble.top) * scale <= viewport.bottom + 1;
    }
  }
  const padding = Number.parseFloat(getComputedStyle(article).paddingTop);
  const contentTop = rowTop + padding;
  return contentTop >= viewport.top - 1 && contentTop < viewport.bottom;
}

/**
 * Count the visible output in the latest row. Tool and approval transitions
 * do not announce new transcript content unless they produce a visible asset.
 */
export function latestMessageOutput(messages: UIMessage[]) {
  const last = messages.at(-1);
  if (!last) return null;
  if ((last.metadata as { mediaGenerationPending?: boolean } | undefined)?.mediaGenerationPending) {
    return { id: last.id, counts: [0, 0, 0, 0] };
  }
  const assets = last.parts.filter(part => (part.type === "tool-convertDocument" || part.type === "tool-generateImage") && part.state === "output-available");
  return { id: last.id, counts: [readText(last).length, readThinking(last)?.text.length ?? 0, getFileParts(last).length, assets.length] };
}


type OpenLayoutInput = {
  /** The conversation the transcript was last opened for; undefined if none. */
  openedChatId: string | null | undefined;
  activeChatId: string | null;
  awaitingFirstHistoryLoad: boolean;
  messageCount: number;
}

/**
 * Whether a layout is a conversation opening rather than content arriving in one
 * already open.
 *
 * A conversation nobody has opened yet, and one that has just replaced another,
 * have no previous position worth keeping, so they open at the newest message.
 * While its transcript is still loading there is nothing to position: what is on
 * screen belongs to the conversation being left, and measuring the reader
 * against that is what made a switch land wherever the last one was read to.
 * An empty transcript has nothing to open either, so the history that arrives
 * next is what opens it.
 */
export function shouldOpenOnLayout({
  openedChatId,
  activeChatId,
  awaitingFirstHistoryLoad,
  messageCount,
}: OpenLayoutInput): boolean {
  if (awaitingFirstHistoryLoad) return false;
  if (openedChatId !== undefined && openedChatId === activeChatId) return false;
  return messageCount > 0;
}


type Props = Pick<ChatState,
  | "updates" | "compaction" | "turnNotice" | "isWorking" | "compactionFeedback" | "tools" | "selectedModelInfo" | "modelMode" | "activeChatId"
  | "isLoadingHistory" | "isOpeningConversation" | "arrivingQuestion" | "messages" | "imageByMessageId" | "videoByMessageId" | "status" | "editingMessageId"
  | "isPending" | "startEditingMessage" | "regenerateMessage" | "requestDeleteMessage" | "setEditingMessageText" | "editingMessageText"
  | "saveEditedMessage" | "cancelEditingMessage" | "attachingImageKey" | "onReuseImageForEditing" | "reuseImageActionLabel"
  | "addToolApprovalResponse" | "olderMessagesCursor" | "isLoadingOlderMessages" | "loadOlderMessages" | "selectedChatModel"
  | "memoryNoteByMessageId" | "sentMessage" | "submitting" | "regenerating" | "reply" | "pendingMessageIds"
> & { onShowSources?: (messageId: string) => void };
export function MessageRenderer({
  updates, compaction, turnNotice, isWorking, compactionFeedback, tools, selectedModelInfo, onShowSources, modelMode, activeChatId,
  isLoadingHistory, isOpeningConversation, arrivingQuestion, messages, imageByMessageId, videoByMessageId, status, editingMessageId,
  isPending, startEditingMessage, regenerateMessage, requestDeleteMessage, setEditingMessageText, editingMessageText,
  saveEditedMessage, cancelEditingMessage, attachingImageKey, onReuseImageForEditing, reuseImageActionLabel, olderMessagesCursor,
  isLoadingOlderMessages, loadOlderMessages, memoryNoteByMessageId, sentMessage, submitting, regenerating, reply, pendingMessageIds,
}: Props) {
  useLocale();
  // Opening counts as loading: before it is known which conversation is open, or
  // in the render where one has just been chosen, the transcript is not empty yet.
  const awaitingFirstHistoryLoad = useAwaitingFirstLoad(isLoadingHistory || isOpeningConversation, activeChatId ?? DRAFT_HISTORY_QUERY);
  // A model that must reason is reasoning from the moment it is asked, whatever it shows of it.
  const alwaysReasons = selectedModelInfo?.reasoning?.mandatory === true;
  const day = useDayRollover();
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef(true);
  const waitForSendOutput = useRef(false);
  const lastScrollRef = useRef({ top: 0, end: 0, viewport: 0 });
  const upwardInput = useRef(false);
  const unreadMessage = useRef<string | null>(null);
  const unreadFrame = useRef(0);
  const positionedSend = useRef<string | null>(null);
  const handledReceipt = useRef<typeof sentMessage>(null);
  const scrollMotion = useRef<ScrollMotion | null>(null);
  const previousOutput = useRef<{ id: string; counts: number[] } | null>(null);
  const readingAnchor = useRef<ReturnType<typeof visibleMessageAnchor>>(null);
  const rememberReading = useCallback((panel: HTMLElement) => {
    const content = contentRef.current;
    readingAnchor.current = content && !followingRef.current && !scrollMotion.current
      ? visibleMessageAnchor(panel, content) : null;
  }, []);
  const preserveReading = useCallback((panel: HTMLElement) => {
    let anchor = readingAnchor.current;
    if (!anchor || followingRef.current || scrollMotion.current) return;
    if (anchor.row.parentElement !== contentRef.current) {
      if (!anchor.fallback || anchor.fallback.row.parentElement !== contentRef.current) { rememberReading(panel); return; }
      anchor = { ...anchor.fallback, fallback: null };
    } else if (anchor.fallback) {
      // A disclosure may have grown or shrunk without a scroll event.
      const row = anchor.fallback.row;
      anchor = { ...anchor, fallback: { row, offset: row.offsetTop } };
    }
    // Only the layout above this row counts. Apply that difference to the
    // reader's current position, including any movement during the request.
    const offset = anchor.row.offsetTop;
    if (offset !== anchor.offset) {
      panel.scrollTop += offset - anchor.offset;
      anchor = { ...anchor, offset };
      lastScrollRef.current = scrollPosition(panel);
    }
    readingAnchor.current = anchor;
  }, [rememberReading]);
  /*
   * Following the conversation is only right while the reader is already at the
   * bottom. Yanking the viewport down mid-scroll would throw away the place they
   * scrolled to, so the position decides: near the bottom follows new content,
   * anywhere else stays put until new output arrives below the viewport.
   */
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const clearUnread = useCallback(() => {
    unreadMessage.current = null;
    setHasUnreadBelow(false);
  }, []);
  const clearVisibleUnread = useCallback((panel: HTMLElement) => {
    if (!unreadMessage.current) return;
    const message = messageElement(panel, unreadMessage.current);
    if (!message || !isBelowViewport(panel, message)) clearUnread();
  }, [clearUnread]);
  const publishUnread = useCallback(() => {
    if (unreadFrame.current) return;
    unreadFrame.current = requestAnimationFrame(() => {
      unreadFrame.current = 0;
      setHasUnreadBelow(unreadMessage.current !== null && scrollMotion.current?.kind !== "latest");
    });
  }, []);
  // Keep the jump button mounted just long enough for its exit transition, then remove it.
  // Switching conversations hides it at once so the previous chat's pill never lingers over the new one.
  const [jumpState, setJumpState] = useState<"hidden" | "open" | "closing">("hidden");
  const [jumpChatId, setJumpChatId] = useState(activeChatId);
  if (activeChatId !== jumpChatId) {
    setJumpChatId(activeChatId);
    if (hasUnreadBelow) setHasUnreadBelow(false);
    if (jumpState !== "hidden") setJumpState("hidden");
  } else if (hasUnreadBelow && jumpState !== "open") setJumpState("open");
  else if (!hasUnreadBelow && jumpState === "open") {
    const reduced = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    setJumpState(reduced ? "hidden" : "closing");
  }
  useEffect(() => {
    if (jumpState !== "closing") return;
    const timer = window.setTimeout(() => setJumpState(current => (current === "closing" ? "hidden" : current)), 220);
    return () => window.clearTimeout(timer);
  }, [jumpState]);
  // Which conversation the transcript was last opened for, so the next one is
  // recognised as new rather than as a conversation already being read. Without it
  // only the first conversation of a session opened at its newest message, and the
  // rest kept the position the reader left the previous one in.
  const openedChatIdRef = useRef<string | null | undefined>(undefined);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const [refusedMessageId, setRefusedMessageId] = useState<string | null>(null);

  /**
   * Copying an answer is a first-class action, not something to be done by
   * selecting across a code block. The confirmation falls back on its own so it
   * cannot be left saying "copied" after the reader has moved on.
   */
  async function copyAnswer(message: { id: string; text: string }) {
    const outcome = await writeToClipboard(message.text);
    if (outcome === "unavailable") return;
    if (outcome === "refused") {
      setRefusedMessageId(message.id);
      setTimeout(() => setRefusedMessageId((current) => (current === message.id ? null : current)), 2000);
      return;
    }
    setCopiedMessageId(message.id);
    setTimeout(() => setCopiedMessageId((current) => (current === message.id ? null : current)), 2000);
  }
  const rowActions = useRef<RowActions | null>(null);
  useLayoutEffect(() => {
    rowActions.current = {
      startEditingMessage, regenerateMessage, requestDeleteMessage, setEditingMessageText, saveEditedMessage, cancelEditingMessage,
      onReuseImageForEditing, copyAnswer, onShowSources,
    };
  });
  const cancelScrollMotion = useCallback((event?: Event) => {
    const motion = scrollMotion.current;
    scrollMotion.current = null;
    if (motion?.kind === "latest") cancelAnimationFrame(motion.frame);
    if (motion?.kind === "send") motion.cancel(event);
  }, []);

  const settleSendScroll = useCallback((panel: HTMLElement, resumeFollowing = false) => {
    const position = scrollPosition(panel);
    lastScrollRef.current = position;
    followingRef.current = resumeFollowing || position.end - position.top <= 2;
    rememberReading(panel);
  }, [rememberReading]);

  const interruptScroll = useCallback((event: Event) => {
    const panel = scrollRef.current;
    if (!panel || !scrollMotion.current) return;
    cancelScrollMotion(event);
    followingRef.current = false;
    rememberReading(panel);
    clearVisibleUnread(panel);
    publishUnread();
  }, [cancelScrollMotion, clearVisibleUnread, publishUnread, rememberReading]);

  const onWheel = useCallback((event: WheelEvent) => {
    const panel = scrollRef.current;
    if (!panel || !scrollsTranscript(panel, event)) return;
    interruptScroll(event);
    // The wheel event can arrive before the viewport moves or before a text delta is painted.
    upwardInput.current = event.deltaY < 0 && panel.scrollTop > 1;
    if (upwardInput.current) followingRef.current = false;
    if (event.deltaY > 0 && panel.scrollHeight - panel.scrollTop - panel.clientHeight <= 2) {
      followingRef.current = true;
      waitForSendOutput.current = false;
    }
  }, [interruptScroll]);

  const followLayout = useCallback(() => {
    const panel = scrollRef.current;
    if (!panel || submitting || !followingRef.current || waitForSendOutput.current || scrollMotion.current) return;
    // Respect movement before its queued event. Let the scroll handler
    // decide intent once the browser has applied the whole layout.
    if (scrolledIntoHistory(lastScrollRef.current, scrollPosition(panel))) return;
    panel.scrollTo({ top: panel.scrollHeight, behavior: "instant" });
    lastScrollRef.current = scrollPosition(panel);
  }, [submitting]);

  useLayoutEffect(() => {
    const panel = scrollRef.current;
    if (!panel) return;
    lastScrollRef.current = scrollPosition(panel);
    const onScroll = () => {
      const position = scrollPosition(panel);
      const previous = lastScrollRef.current;
      const gap = position.end - position.top;
      if (scrollMotion.current?.kind === "send") scrollMotion.current.onScroll(position.top);
      if (!scrollMotion.current) {
        if (gap <= 2 && !upwardInput.current) {
          followingRef.current = true;
          waitForSendOutput.current = false;
        } else if (scrolledIntoHistory(previous, position)) followingRef.current = false;
      }
      if (gap > 2) upwardInput.current = false;
      lastScrollRef.current = position;
      rememberReading(panel);
      clearVisibleUnread(panel);
    };
    const onScrollEnd = () => {
      upwardInput.current = false;
      const motion = scrollMotion.current;
      if (motion?.kind !== "send" || !motion.finish()) return;
      scrollMotion.current = null;
      settleSendScroll(panel);
    };
    const interruptWithKey = (event: KeyboardEvent) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) interruptScroll(event);
      if (event.target === panel && !event.defaultPrevented && panel.scrollTop > 1
        && (["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey))) {
        upwardInput.current = true;
        followingRef.current = false;
      }
    };
    panel.addEventListener("scroll", onScroll, { passive: true });
    panel.addEventListener("scrollend", onScrollEnd);
    panel.addEventListener("wheel", onWheel, { passive: true });
    panel.addEventListener("touchstart", interruptScroll, { passive: true });
    panel.addEventListener("pointerdown", interruptScroll);
    panel.addEventListener("keydown", interruptWithKey);
    return () => {
      readingAnchor.current = null;
      cancelScrollMotion();
      panel.removeEventListener("scroll", onScroll);
      panel.removeEventListener("scrollend", onScrollEnd);
      cancelAnimationFrame(unreadFrame.current);
      unreadFrame.current = 0;
      panel.removeEventListener("wheel", onWheel);
      panel.removeEventListener("touchstart", interruptScroll);
      panel.removeEventListener("pointerdown", interruptScroll);
      panel.removeEventListener("keydown", interruptWithKey);
    };
  }, [activeChatId, cancelScrollMotion, clearVisibleUnread, interruptScroll, onWheel, rememberReading, settleSendScroll]);

  // A moved summary can displace the reader without changing total height.
  const firstMessageId = messages[0]?.id;
  useLayoutEffect(() => {
    const panel = scrollRef.current;
    if (panel && !awaitingFirstHistoryLoad) preserveReading(panel);
  }, [activeChatId, awaitingFirstHistoryLoad, firstMessageId, olderMessagesCursor, compaction, preserveReading]);

  useLayoutEffect(() => {
    const panel = scrollRef.current, content = contentRef.current;
    if (!panel || !content) return;
    // Images, wrapping, dock resizing and disclosure animations can change the
    // layout without changing any message text. Keep the existing scroll intent.
    const observer = new ResizeObserver(() => {
      if (openedChatIdRef.current !== activeChatId) return;
      preserveReading(panel);
      followLayout();
      clearVisibleUnread(panel);
    });
    observer.observe(panel);
    observer.observe(content);
    return () => observer.disconnect();
  }, [activeChatId, clearVisibleUnread, followLayout, preserveReading]);

  const lastReply = messages.at(-1);
  // A short response can arrive complete in one render. Mark the actual
  // mounted row when we saw its prompt submitted or the reply itself live.
  // Reopening a transcript starts with fresh rows, without replaying entry.
  const pendingPrompt = useRef<{ chatId: string | null; id: string } | null>(null);
  const answerId = lastReply?.role === "assistant" ? lastReply.id : null;
  const promptId = answerId ? messages.at(-2)?.id : lastReply?.id;
  useLayoutEffect(() => {
    const pending = pendingPrompt.current;
    pendingPrompt.current = null;
    if (awaitingFirstHistoryLoad) return;
    if (!answerId) {
      if (reply.live && promptId) pendingPrompt.current = { chatId: activeChatId, id: promptId };
      return;
    }
    if (!reply.live && !(pending?.chatId === activeChatId && pending.id === promptId)) return;
    const panel = scrollRef.current;
    const row = panel && messageElement(panel, answerId);
    row?.setAttribute("data-streamed", "");
  }, [activeChatId, answerId, promptId, reply.live, awaitingFirstHistoryLoad]);
  const results = useMemo(() => !reply.live && lastReply?.role === "assistant" ? replyResults(lastReply) : undefined,
    [lastReply, reply.live]);
  const visibleChanges = results ? results.changes.files.length + Number(!results.changes.complete) : 0;
  const visibleSources = results && onShowSources ? results.web.length + results.documents.length : 0;
  useLayoutEffect(() => {
    // Follow the reader's scroll intent. Growing text changes scrollHeight
    // even when they have stayed at the end of the conversation.
    const panel = scrollRef.current;
    if (!panel || awaitingFirstHistoryLoad) return;
    if (!submitting && positionedSend.current && !messages.some(message => message.id === positionedSend.current)) {
      if (scrollMotion.current?.kind === "send") {
        // Only followers see an optimistic send move. A refused write may
        // remove it before the first scroll event. User input cancels it first.
        cancelScrollMotion();
        settleSendScroll(panel, sentMessage?.id !== positionedSend.current);
      }
      waitForSendOutput.current = false;
      positionedSend.current = null;
    }
    // A reader already following the conversation can see the optimistic
    // question while its write is pending. A reader in history only moves
    // when the service confirms the submission.
    const pendingSend = submitting && followingRef.current && positionedSend.current !== submitting
      ? messageElement(panel, submitting) : null;
    if (submitting && !pendingSend) return;
    const output = latestMessageOutput(messages);
    if (output) output.counts.push(Number(Boolean(imageByMessageId[output.id] || videoByMessageId[output.id])), visibleChanges, visibleSources, updates?.filter(record => record.state === "applied").length ?? 0);
    const previous = previousOutput.current;
    previousOutput.current = output;
    // A queued send can move the viewport without replacing the last manual
    // receipt. Consume that receipt once, including when already positioned.
    const receipt = !submitting && sentMessage?.chatId === activeChatId && sentMessage !== handledReceipt.current ? sentMessage : null;
    const sentId = pendingSend ? submitting : receipt?.id;
    const newSend = pendingSend ?? (sentId && sentId !== positionedSend.current ? messageElement(panel, sentId) : null);
    if (receipt && (newSend || receipt.id === positionedSend.current)) handledReceipt.current = receipt;
    const opening = shouldOpenOnLayout({
      openedChatId: openedChatIdRef.current,
      activeChatId,
      awaitingFirstHistoryLoad,
      messageCount: messages.length,
    });
    if (opening) {
      openedChatIdRef.current = activeChatId;
      cancelScrollMotion();
      waitForSendOutput.current = false;
      upwardInput.current = false;
      unreadMessage.current = null;
      if (!newSend) {
        panel.scrollTo({ top: panel.scrollHeight, behavior: "instant" });
        lastScrollRef.current = scrollPosition(panel);
        followingRef.current = true;
        return;
      }
    }
    if (openedChatIdRef.current !== activeChatId) return;
    const grew = lastReply?.role === "assistant" && output && previous && (output.id === previous.id
      ? output.counts.some((count, index) => count > previous.counts[index])
      : messages.some(message => message.id === previous.id) && output.counts.some(Boolean));
    if (grew) waitForSendOutput.current = false;
    if (newSend && sentId) {
      positionedSend.current = sentId;
      const row = newSend.getBoundingClientRect();
      const viewport = panel.getBoundingClientRect();
      // Use the bubble's layout height so its entrance animation and the row's
      // space for hover actions do not decide whether the message is visible.
      const article = newSend.querySelector("article");
      const height = article?.offsetHeight ?? row.height;
      const fits = height <= panel.clientHeight;
      const startVisible = row.top >= viewport.top - 1 && row.top < viewport.bottom;
      const alreadyVisible = fits
        ? startVisible && row.top + height <= viewport.bottom + 1
        : !!article && openingIsVisible(article, row.top, viewport);
      const position = scrollPosition(panel);
      const wasFollowing = followingRef.current;
      const inset = fits ? Math.min(20, panel.clientHeight - height) : 20;
      const revealOffset = fits && startVisible && !wasFollowing
        ? row.top + height - viewport.bottom
        : row.top - viewport.top - inset;
      const next = alreadyVisible ? position.top : Math.max(0, Math.min(position.end, position.top + revealOffset));
      const stayingAtBottom = wasFollowing && position.end - next <= 2;
      const animate = !opening && !stayingAtBottom && Math.abs(next - position.top) > 2
        && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      followingRef.current = false;
      waitForSendOutput.current = false;
      upwardInput.current = false;
      unreadMessage.current = null;
      publishUnread();
      cancelScrollMotion();
      if (animate) scrollMotion.current = startSendScroll(panel, next, onWheel);
      else if (!alreadyVisible) panel.scrollTo({ top: next, behavior: "instant" });
      lastScrollRef.current = scrollPosition(panel);
      if (!animate) {
        const atBottom = lastScrollRef.current.end - lastScrollRef.current.top <= 2;
        const keepFollowing = alreadyVisible && fits && wasFollowing;
        followingRef.current = atBottom || keepFollowing;
        // A waiting indicator can extend below a fully visible prompt. Keep
        // the position until the assistant actually produces content.
        waitForSendOutput.current = keepFollowing && !atBottom && !grew;
      }
    } else {
      followLayout();
    }
    if (followingRef.current) return;
    const unread = output && grew ? messageElement(panel, output.id) : null;
    if (output && unread && isBelowViewport(panel, unread)) {
      unreadMessage.current = output.id;
      publishUnread();
    } else if (unreadMessage.current) {
      const lastUnread = messageElement(panel, unreadMessage.current);
      if (!lastUnread || !isBelowViewport(panel, lastUnread)) {
        unreadMessage.current = null;
        publishUnread();
      }
    }
  }, [messages, lastReply, updates, visibleChanges, visibleSources, imageByMessageId, videoByMessageId, activeChatId, awaitingFirstHistoryLoad, sentMessage, submitting, cancelScrollMotion, followLayout, onWheel, publishUnread, settleSendScroll]);

  function jumpToLatest(event: MouseEvent<HTMLButtonElement>) {
    const panel = scrollRef.current;
    if (!panel) return;
    cancelScrollMotion();
    waitForSendOutput.current = false;
    upwardInput.current = false;
    if (!event.detail) panel.focus({ preventScroll: true });
    const finish = () => {
      scrollMotion.current = null;
      followingRef.current = true;
      lastScrollRef.current = scrollPosition(panel);
      clearUnread();
    };
    const position = scrollPosition(panel);
    const duration = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? 0 : motionDurationMs("--dur-base", getComputedStyle(panel), 240);
    if (position.end - position.top <= 2 || duration === 0) {
      panel.scrollTo({ top: position.end, behavior: "instant" });
      finish();
      return;
    }
    const started = performance.now();
    const motion: ScrollMotion = { kind: "latest", frame: 0 };
    scrollMotion.current = motion;
    followingRef.current = false;
    setHasUnreadBelow(false);
    const advance = (now: number) => {
      if (scrollMotion.current !== motion) return;
      const progress = Math.max(0, Math.min(1, (now - started) / duration));
      const end = panel.scrollHeight - panel.clientHeight;
      // Follow the moving end for the duration of one animation.
      panel.scrollTop = position.top + (end - position.top) * (1 - (1 - progress) ** 3);
      if (progress < 1) motion.frame = requestAnimationFrame(advance);
      else finish();
    };
    motion.frame = requestAnimationFrame(advance);
  }

  const jumpToMessage = useCallback((id: string) => {
    const panel = scrollRef.current;
    const target = panel && messageElement(panel, id);
    if (!panel || !target) return false;
    cancelScrollMotion();
    waitForSendOutput.current = false;
    const top = Math.max(0, Math.min(panel.scrollHeight - panel.clientHeight,
      panel.scrollTop + target.getBoundingClientRect().top - panel.getBoundingClientRect().top - 20));
    if (Math.abs(top - panel.scrollTop) <= 1) return false;
    followingRef.current = false;
    panel.scrollTo({ top,
      behavior: isPending || window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    return true;
  }, [cancelScrollMotion, isPending]);

  function loadEarlier() {
    const panel = scrollRef.current;
    if (panel) rememberReading(panel);
    void loadOlderMessages();
  }

  // A question asked on the home page is shown at once, before its conversation exists, as the message
  // it is about to be: the transcript lists it as its only message. When the real message arrives it
  // takes over the same row: that message keeps the row's key, so the question stays where it is
  // instead of leaving and coming back in.
  const showsArriving = arrivingQuestion !== null && messages.length === 0;
  const [wasArriving, setWasArriving] = useState(showsArriving);
  const [arrivedAs, setArrivedAs] = useState<string | null>(null);
  if (showsArriving !== wasArriving) {
    setWasArriving(showsArriving);
    if (!showsArriving && messages[0]?.role === "user") setArrivedAs(messages[0].id);
  }
  const arrivingMessage = useMemo<UIMessage | null>(() => arrivingQuestion === null ? null
    : { id: ARRIVING_ROW, role: "user", parts: [{ type: "text", text: arrivingQuestion }] }, [arrivingQuestion]);
  const shown = showsArriving && arrivingMessage ? [arrivingMessage] : messages;
  const shownStatus: typeof status = showsArriving ? "submitted" : status;
  const media = { images: imageByMessageId, videos: videoByMessageId };

  const showNavigation = !awaitingFirstHistoryLoad && messages.length > 1 && messages.some(message => message.role === "user");

  return (<div className="chat-transcript-frame relative flex min-h-0 flex-1" data-navigation={showNavigation}>
  <div ref={scrollRef} className="chat-transcript relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-4 py-6 sm:px-7" data-testid="message-list" tabIndex={-1}
    onClick={event => {
      if (!editingMessageId || event.defaultPrevented) return;
      const target = event.target;
      // The transcript, its column and the space beside a message bubble are blank areas.
      if (target === event.currentTarget || target === contentRef.current ||
        (target instanceof HTMLElement && target.parentElement === contentRef.current && target.hasAttribute("data-message-id"))) {
        cancelEditingMessage();
      }
    }}>
  <div ref={contentRef} className="chat-transcript-content flex min-h-full flex-col gap-5">
    {/* Same rule as the conversation list: the label stays put while older
        messages load, so the button does not resize and the scroll position
        does not shift. */}
    {olderMessagesCursor && !isLoadingHistory ? (
      <Button className="w-full" disabled={isPending || isLoadingOlderMessages} onClick={loadEarlier} type="button" variant="secondary">
        {t("chat.messages.loadOlder")}
      </Button>
    ) : null}
    {/*
      The skeleton is measured against a real exchange rather than picked to
      look like a placeholder. It stood three fixed bars tall, so a conversation
      with four messages arrived by collapsing two hundred pixels of reserved
      space into its true height — the page jumped on every load, which reads as
      a flicker even though nothing moved on its own. The bars below use the
      bubble's own metrics, so the swap changes content and not geometry.
    */}
    {!showsArriving && awaitingFirstHistoryLoad ? <TranscriptSkeleton /> : shown.length === 0 ? (
      <div className="chat-welcome flex min-h-40 flex-1 flex-col items-center justify-center gap-2 text-center">
        <h1 className="chat-welcome-title">
          {modelMode === "image" ? t("ui.chat.message-renderer.bringYourImaginationIntoView")
            : t("ui.chat.message-renderer.whatWouldYouLikeToWork")}
        </h1>
        <p className="chat-welcome-description">{t("chat.messages.empty")}</p>
      </div>
    ) : (<>
      {shown.map((message, index) => {
        const isLast = index === shown.length - 1;
        // The message just sent arrives with motion; history that is loaded appears at once.
        const inLiveTurn = showsArriving || (reply.live && (isLast || (message.role === "user" && index === shown.length - 2 && lastReply?.role === "assistant")));
        const pending = pendingMessageIds.has(message.id);
        const arriving = showsArriving || (inLiveTurn && message.role === "user" && (isLast || sentMessage?.id === message.id));
        const isEditing = editingMessageId === message.id;
        const resendsEdited = isEditing && editRequiresResend(messages, message.id, modelMode, media);
        const key = showsArriving || message.id === arrivedAs ? ARRIVING_ROW : JSON.stringify([activeChatId, message.id]);
        const note = memoryNoteByMessageId[message.id];
        return <Fragment key={key}><MessageRow message={message} previousMetadata={shown[index - 1]?.metadata}
          updates={isLast && message.role === "assistant" ? updates : undefined}
          isLast={isLast} arriving={arriving} reply={isLast && message.role === "assistant" ? reply : undefined}
          canRegenerate={isLast && message.role === "assistant" && canRegenerateInChat(message, modelMode, media)}
          latestResults={isLast ? results : undefined} actionsLocked={regenerating || inLiveTurn || pending}
          isPending={pending || ((isLast || message.role === "user") && (isPending || reply.live || showsArriving))}
          retainsUpdates={isEditing && !resendsEdited && storedUpdates(shown[index + 1]?.metadata)?.some(record => record.state === "applied")}
          isEditing={isEditing} editingText={isEditing ? editingMessageText : ""} resendsEdited={resendsEdited}
          copyState={copiedMessageId === message.id ? "copied" : refusedMessageId === message.id ? "refused" : null}
          imageUrl={imageByMessageId[message.id]} videoUrl={videoByMessageId[message.id]}
          attachingImageKey={attachingImageKey} reuseImageActionLabel={reuseImageActionLabel} canAttachImage={modelMode === "chat" && Boolean(selectedModelInfo?.supportsImageInput)}
          tools={tools} alwaysReasons={alwaysReasons} notice={isLast ? turnNotice : null} canShowSources={!!onShowSources} memoryNote={note?.chatId === activeChatId ? note : undefined}
          compactionSummary={compaction?.coveredIds.includes(message.id) ? compaction.summary : null}
          chatId={activeChatId} day={day} actions={rowActions} />
          {message.role === "user" && (isLast || (index === shown.length - 2 && lastReply?.role === "assistant")) && modelMode === "chat" ?
            <ReplyPending visible={isLast && shownStatus === "submitted"} reasoning={alwaysReasons} notice={turnNotice} /> : null}
        </Fragment>;
      })}
    </>)}
    {!isWorking && <CompactionFeedback key={activeChatId} status={compactionFeedback} />}
  </div>
  </div>
  {/* Floats at the bottom centre of the transcript frame, right above the composer, without shifting scroll geometry. */}
  {jumpState !== "hidden" ? (
    <div
      className="chat-jump-latest"
      data-state={jumpState}
      aria-hidden={jumpState === "closing" || undefined}
      onAnimationEnd={event => {
        if (event.target === event.currentTarget && jumpState === "closing") setJumpState("hidden");
      }}
    >
      <Button className="chat-jump-latest-button" onClick={jumpToLatest} size="sm" type="button" variant="secondary" tabIndex={jumpState === "closing" ? -1 : undefined}>
        <ArrowDown aria-hidden="true" className="h-3.5 w-3.5" />
        {t("chat.messages.jumpToLatest")}
      </Button>
    </div>
  ) : null}
  {showNavigation && <MessageNavigator key={activeChatId ?? DRAFT_CHAT} messages={messages} scrollRef={scrollRef} onNavigate={jumpToMessage}
    hasOlder={!!olderMessagesCursor} loadingOlder={isLoadingOlderMessages} disabled={isPending} onLoadOlder={loadEarlier} />}
  </div>);
}
