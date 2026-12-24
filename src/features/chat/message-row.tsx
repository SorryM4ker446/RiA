"use client";
import { SteeringStatus } from "./steering-status";
import { useLocale } from "@/lib/locale/client";
import { localizeMessage, t, tf } from "@/lib/locale";
import { MarkdownMessage } from "@/components/chat/markdown-message";
import { AnswerSources } from "@/features/chat/answer-sources";
import { DocumentAttachment } from "@/components/chat/document-attachment";
import { DocumentDownload } from "@/features/document-processor/document-download";
import { documentDownload } from "@/lib/document-processor/schema";
import { EditedFiles } from "./edited-files";
import { toolActivity } from "./tool-activity";
import { hasSubagentResult, questionRecords, reportWarning } from "./turn-outcomes";
import { TaskPlan } from "./task-plan";
import { replyResults, type ReplyPresentation, type ReplyResults } from "./reply-presentation";
import { Reveal } from "@/components/ui/reveal";
import { QuestionRecords } from "./question-card";
import { MessageThinking, ReplyPending, ToolRunning } from "./message-thinking";
import { CompactionMarker } from "./compaction-marker";
import { formatMessageTime, fullMessageTime, readMessageTime } from "./message-time";
import { readThinking } from "@/lib/chat/thinking";
import { readMessageNotice } from "@/lib/chat/invocation-schema";
import { SubagentCard, SubagentNoticeLine, useSubagentViews } from "@/features/chat/subagent-card";
import { toolLabel } from "./use-tools";
import { MessageChoices } from "./composer-choices";
import { readMessageInvocation } from "@/lib/chat/invocation-schema";
import { isDocumentAttachment } from "@/lib/media/limits";
import { assetIdFromUrl } from "@/lib/media/message-codec";
import { answerPieces, generatedPictures } from "./generated-pictures";
import { ChatPicture } from "./answer-picture";
import { LocalImageSource } from "./local-image-source";
import { localImageReceiptSchema } from "@/lib/project-files/image-receipt";
import { ImageViewer, type ViewedImage } from "@/components/media/image-viewer";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { getFileParts, getMessageRoleLabel, isToolPart, readText } from "@/features/chat/page-utils";
import { cn } from "@/lib/utils/cn";
import { AlertCircle, Check, Copy, ImagePlus, PencilLine, RefreshCw, Trash2 } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import type { ChatState } from "@/features/chat/use-chat-state";
import type { UIMessage } from "ai";
import { removalKey } from "@/lib/ui/removal";
import type { ToolPart, TurnNotice } from "./page-utils";

import type { MemoryNotice } from "./conversation-store";
import { SettingsLink } from "@/features/settings/settings-context";
/*
 * One message of the transcript, and what it is drawn with: the fold of a long
 * earlier answer and the placeholder shown while a history loads.
 */

/**
 * A long answer from earlier in the conversation shows its opening and folds
 * the rest away, so scrolling back passes it quickly; one click unfolds it
 * smoothly. Whether it may fold is decided once, when it first appears: the
 * answer being read when a new question is sent never folds up under the reader.
 */
function useAnswerFold(collapsible: boolean, bodyRef: RefObject<HTMLDivElement | null>) {
  const [foldable] = useState(collapsible);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const node = bodyRef.current;
    if (!foldable || !node) return;
    const measure = () => {
      if (node.dataset.animating) return;
      setOverflows(node.scrollHeight > node.clientHeight + 1 || (expanded && node.scrollHeight > ANSWER_FOLD_PX));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [foldable, expanded, bodyRef]);

  useEffect(() => () => { cleanupRef.current?.(); }, []);

  const toggle = useCallback(() => {
    const node = bodyRef.current;
    if (!foldable || !node || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      cleanupRef.current?.();
      setExpanded(value => !value);
      return;
    }
    const startHeight = node.getBoundingClientRect().height;
    cleanupRef.current?.();
    const nextExpanded = !expanded;
    let timer: number | null = null;
    let frame: number | null = null;
    const onEnd = (event: TransitionEvent) => {
      if (event.target === node && event.propertyName === "height") finish();
    };
    const finish = () => {
      node.removeEventListener("transitionend", onEnd);
      if (timer !== null) { window.clearTimeout(timer); timer = null; }
      if (frame !== null) { window.cancelAnimationFrame(frame); frame = null; }
      if (cleanupRef.current === finish) cleanupRef.current = null;
      delete node.dataset.animating;
      node.style.height = "";
    };
    cleanupRef.current = finish;
    node.dataset.animating = "true";
    node.style.height = `${Math.round(startHeight)}px`;
    setExpanded(nextExpanded);
    frame = window.requestAnimationFrame(() => {
      frame = null;
      const targetHeight = Math.round(nextExpanded ? node.scrollHeight : Math.min(node.scrollHeight, ANSWER_FOLD_PX));
      if (Math.round(startHeight) === targetHeight) {
        finish();
        return;
      }
      node.addEventListener("transitionend", onEnd);
      node.style.height = `${targetHeight}px`;
      timer = window.setTimeout(finish, 360);
    });
  }, [foldable, expanded, bodyRef]);

  return { foldable, expanded, overflows: foldable && overflows, toggle };
}
const ANSWER_FOLD_PX = 448;

/** How long a history load may take before its placeholder is shown at all. */
const SKELETON_DELAY_MS = 200;

/**
 * The transcript's placeholder. It holds its space from the first frame but is
 * only painted once a load has been slow enough to notice: one painted for a
 * few frames and then replaced reads as a flicker. With motion it fades in after
 * the delay (CSS); with reduced motion, which turns animations off, `data-late`
 * marks the moment it may appear.
 */
export function TranscriptSkeleton() {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setLate(true), SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return <div className="chat-transcript-skeleton space-y-4" data-testid="message-skeleton" data-late={late || undefined}>
    <div className="flex w-full justify-end">
      <Skeleton className="h-14 w-2/5 rounded-lg" />
    </div>
    <div className="flex w-full justify-start">
      <Skeleton className="h-24 w-4/5 rounded-lg" />
    </div>
    <div className="flex w-full justify-end">
      <Skeleton className="h-14 w-1/3 rounded-lg" />
    </div>
    <div className="flex w-full justify-start">
      <Skeleton className="h-32 w-3/4 rounded-lg" />
    </div>
  </div>;
}

const readRuns = (metadata: unknown) => {
  const value = metadata as { runId?: unknown; runIds?: unknown } | undefined;
  const runId = typeof value?.runId === "string" ? value.runId : undefined;
  const ids = Array.isArray(value?.runIds) ? value.runIds.filter((id): id is string => typeof id === "string") : [];
  const runIds = [...new Set(runId ? [...ids, runId] : ids)];
  return { runId: runId ?? (runIds.length === 1 ? runIds[0] : undefined), runIds };
};

function toolArtifacts(parts: ToolPart[], chatId: string | null) {
  const items = new Map<string, React.ReactNode>();
  for (const part of parts) {
    if (part.state !== "output-available") continue;
    if (part.type === "tool-convertDocument") {
      const file = documentDownload(part.output);
      if (file) items.set(file.downloadUrl, <DocumentDownload key={file.downloadUrl} output={file} />);
    } else if (chatId && (part.type === "tool-readProjectFile" || part.type === "tool-readExternalProjectFile")) {
      const image = localImageReceiptSchema.safeParse(part.output).data;
      if (!image) continue;
      const key = JSON.stringify([image.grantId, image.grantRevision, image.path, image.version, image.format === "pdf" ? image.pageNumber : null]);
      items.set(key, <LocalImageSource key={key} chatId={chatId} image={image} />);
    }
  }
  return [...items.values()];
}

function ToolArtifacts({ items }: { items: React.ReactNode[] }) {
  const grouped = items.length > 3;
  // Keep existing downloads and previews mounted when the group grows.
  const [expanded, setExpanded] = useState(!grouped);
  return <details className={grouped ? "my-2" : undefined} open={!grouped || expanded}
    onToggle={event => { if (grouped) setExpanded(event.currentTarget.open); }}>
    <summary hidden={!grouped} className="cursor-pointer text-sm text-muted-foreground">
      {tf("chat.messages.artifacts", { count: items.length })}
    </summary>
    {items}
  </details>;
}

function ToolFallback({ parts, runId, text }: { parts: ToolPart[]; runId?: string; text: string }) {
  const views = useSubagentViews();
  if (parts.some(part => hasSubagentResult(part, views, runId)) || questionRecords(parts).length) return null;
  return <p className="text-sm text-muted-foreground" data-chat-copy-ignore>{text}</p>;
}

function PendingReply({ launches, runId, reasoning, notice, showIdle, showLaunch }: {
  launches: ToolPart[]; runId?: string; reasoning: boolean; notice: TurnNotice | null; showIdle: boolean; showLaunch: boolean;
}) {
  const views = useSubagentViews();
  const hasCard = (part: ToolPart) => hasSubagentResult(part, views, runId);
  const pendingLaunch = showLaunch && launches.some(part =>
    (part.state === "input-streaming" || part.state === "input-available") && !hasCard(part));
  return notice || pendingLaunch || (showIdle && !launches.some(hasCard))
    ? <ReplyPending reasoning={reasoning} notice={notice} />
    : null;
}

/** What a row does when acted on; read when used, as the chat's handlers are new on every render. */
export type RowActions = Pick<ChatState,
  | "startEditingMessage" | "regenerateMessage" | "requestDeleteMessage" | "setEditingMessageText"
  | "saveEditedMessage" | "cancelEditingMessage" | "onReuseImageForEditing"
> & {
  copyAnswer: (message: { id: string; text: string }) => Promise<void>;
  onShowSources?: (messageId: string) => void;
};

type MessageRowProps = {
  message: UIMessage;
  /** The metadata of the message before it, which says whether this answer skipped a chosen tool. */
  previousMetadata: unknown;
  isLast: boolean;
  /** The message just sent, while its turn is live: it arrives with motion. */
  arriving?: boolean;
  /** Only the latest assistant row owns the presentation of the current reply. */
  reply?: ReplyPresentation;
  latestResults?: ReplyResults;
  actionsLocked: boolean;
  isPending: boolean;
  isEditing: boolean;
  editingText: string;
  resendsEdited: boolean;
  copyState: "copied" | "refused" | null;
  imageUrl: string | undefined;
  videoUrl: string | undefined;
  attachingImageKey: ChatState["attachingImageKey"];
  reuseImageActionLabel: string | null;
  canAttachImage: boolean;
  tools: ChatState["tools"];
  alwaysReasons: boolean;
  /** What the turn says while it waits or retries; only for the last row. */
  notice?: TurnNotice | null;
  /** What a note-taking run this answer asked for kept, shown once the answer has ended. */
  memoryNote?: MemoryNotice;
  canShowSources: boolean;
  compactionSummary: string | null;
  /** The conversation the row belongs to, for undoing its file changes. */
  chatId: string | null;
  /** Changes at midnight, so "today" and "yesterday" are worked out again. */
  day: number;
  actions: RefObject<RowActions | null>;
};

/** Native editing owns the caret and any IME candidate. Only the save control
 * needs to render when the text crosses the empty/non-empty boundary. */
function MessageEditor({ message, editingText, actions, resendsEdited, isPending }: Pick<MessageRowProps,
  "message" | "editingText" | "actions" | "resendsEdited" | "isPending">) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const committed = useRef(editingText);
  const [empty, setEmpty] = useState(!editingText.trim());
  const resize = (input: HTMLTextAreaElement) => {
    input.style.height = "auto";
    input.style.height = `${Math.min(256, Math.max(68, input.scrollHeight))}px`;
  };
  useLayoutEffect(() => {
    const input = textarea.current!;
    resize(input);
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  }, []);
  const change = (input: HTMLTextAreaElement) => {
    resize(input);
    if (composing.current || committed.current === input.value) return;
    committed.current = input.value;
    setEmpty(!input.value.trim());
    actions.current?.setEditingMessageText(input.value);
  };
  const save = () => {
    if (!composing.current && !isPending && committed.current.trim()) void actions.current?.saveEditedMessage(message);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      actions.current?.cancelEditingMessage();
    } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      save();
    }
  };
  return <div className="chat-user-editor-body">
    <Textarea ref={textarea}
      className="chat-user-editor-input block min-h-[68px] w-full resize-none border-0 bg-transparent px-3.5 pb-2 pt-3 text-sm leading-6 shadow-none focus-visible:ring-0"
      defaultValue={editingText}
      onChange={event => change(event.currentTarget)}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={event => { composing.current = false; change(event.currentTarget); }}
      onKeyDown={onKeyDown}
      rows={2}
    />
    <div className="chat-user-editor-foot">
      <Button onClick={() => actions.current?.cancelEditingMessage()} size="sm" type="button" variant="ghost">
        {t("chat.common.cancel")}
      </Button>
      <Button disabled={isPending || empty} onClick={save} size="sm" type="button">
        {resendsEdited ? t("chat.messages.resendEdited") : t("chat.common.save")}
      </Button>
    </div>
  </div>;
}

/**
 * One message of the transcript. A streamed reply re-renders the transcript on every
 * delta; only a row whose message or place in the conversation changed does any work,
 * so a long, tool-heavy conversation streams at the cost of an empty one.
 */
export const MessageRow = memo(function MessageRow({
  message, previousMetadata, isLast, arriving = false, reply, latestResults, actionsLocked, isPending, isEditing, editingText, resendsEdited, copyState, imageUrl, videoUrl,
  attachingImageKey, reuseImageActionLabel, canAttachImage, tools, alwaysReasons, notice = null, canShowSources, compactionSummary, actions, memoryNote, chatId,
}: MessageRowProps) {
  const locale = useLocale();
  const toolName = (id: string) => {
    // The checklist and questions show as themselves, not as tools the answer used.
    if (id === "updatePlan" || id === "askUser") return null;
    const tool = tools.find(item => item.id === id);
    return tool ? (tool.extensionId ? toolLabel(tool) : localizeMessage(tool.displayName)) : null;
  };
  const isLive = Boolean(reply?.live);
  const results = useMemo(() => latestResults ?? (!isLive && message.role === "assistant" ? replyResults(message) : undefined),
    [latestResults, isLive, message]);
  const isUser = message.role === "user";
  const text = readText(message);
  const fileParts = getFileParts(message);
  const toolParts = message.parts.filter(isToolPart);
  const thinking = isUser ? null : readThinking(message);
  const invocation = isUser ? readMessageInvocation(message.metadata) : null;
  const skippedTool = !isUser && !isLive && typeof (message.metadata as { skippedTool?: unknown } | undefined)?.skippedTool === "string"
    ? readMessageInvocation(previousMetadata)?.tool?.label ?? null : null;
  const isLastAssistantStreaming = reply?.streaming === true;
  const waitingFor = reply?.waitingFor;
  const plan = reply?.plan;
  const isReasoning = reply?.reasoning === true;
  const isEditable = isUser && fileParts.length === 0 && !isEditing && !isPending;
  const isRegenerable = message.role === "assistant" && isLast;
  // An answer still being written has no time to state yet.
  const savedAt = isLive || isEditing ? null : readMessageTime(message.metadata);
  // An answer that made pictures shows them where they were made, between the text written before and after.
  const pieces = isUser ? null : answerPieces(message);
  const savedPictures = !isUser && !pieces ? generatedPictures(toolParts) : [];
  const artifacts = toolArtifacts(toolParts, chatId);
  const launches = toolParts.filter(part => part.type === "tool-runSubagent");
  const { runId, runIds } = readRuns(message.metadata);
  const hasPictureProgress = pieces?.some(piece => piece.kind === "picture" && (piece.picture || piece.state === "input-available"));
  const activity = !isUser && (toolParts.length || message.parts.some(part => part.type === "dynamic-tool"))
    ? toolActivity(message.parts, toolName, { imagePreview: Boolean(pieces), locale }) : null;
  const completion = !isLive && !isUser ? (message.metadata as { completion?: import("@/lib/chat/finish-reason").Completion } | undefined)?.completion : undefined;
  const interrupted = !isLive && !!(message.metadata as { interrupted?: boolean } | undefined)?.interrupted;
  const warning = !isLive && activity && !waitingFor
    ? [interrupted ? t("chat.messages.interruptedTools") : null, activity.warning].filter(Boolean).join(" ") : null;
  // Declining without resuming ends this reply intentionally. The decision
  // below explains the outcome when no operation ran.
  const declined = completion?.delivery === "blocked" && toolParts.length > 0 && toolParts.every(part => part.state === "output-denied");
  const fallback = !isLive && !declined && !warning && !text && !skippedTool && !imageUrl && !videoUrl && !fileParts.length
    && !artifacts.length && !savedPictures.length && !pieces?.some(piece => piece.kind === "picture" && piece.picture) && activity?.fallback;
  const hasCopyBody = !isEditing && Boolean(text || imageUrl || pieces || savedPictures.length || fileParts.some(file => file.mediaType.startsWith("image/")));
  const [viewing, setViewing] = useState<{ image: ViewedImage; returnTo: () => HTMLElement | null } | null>(null);
  const openPicture = (image: ViewedImage, returnTo: () => HTMLElement | null) => setViewing({ image, returnTo });
  const foldBodyRef = useRef<HTMLDivElement>(null);
  const fold = useAnswerFold(!isUser && !isLast, foldBodyRef);
  const reuseButton = (imageUrl: string, key: string, filenameBase: string) => {
    const label = reuseImageActionLabel ?? (canAttachImage && assetIdFromUrl(imageUrl) ? t("chat.contextMenu.attachImage") : null);
    if (!label) return null;
    const activeLabel = attachingImageKey === key ? t("chat.messages.reusing") : label;
    return (
      <Button
        className="chat-picture-action"
        disabled={Boolean(attachingImageKey)}
        onClick={() => void actions.current?.onReuseImageForEditing({ imageUrl, key, filenameBase })}
        size="icon-sm"
        type="button"
        variant="ghost"
        aria-label={activeLabel}
        title={activeLabel}
      >
        {attachingImageKey === key ? <Spinner aria-hidden="true" /> : <ImagePlus aria-hidden="true" />}
      </Button>
    );
  };

  // RiA's own notice that background sub-agents ended: a line between the turns, not the user's message.
  const ownNotice = isUser ? readMessageNotice(message.metadata) : null;
  if (ownNotice) return <div className="flex w-full justify-center pb-3" {...removalKey(message.id)} data-message-id={message.id} data-message-role="notice"><SubagentNoticeLine titles={ownNotice.titles} /></div>;

  return (
    <><div className={cn("flex w-full", isUser ? "justify-end pb-4" : "justify-start")} {...removalKey(message.id)} data-message-id={message.id} data-message-role={message.role} data-arriving={arriving || undefined}>
      <article
        className={cn(
          "group min-w-0 text-sm",
          isUser
            ? isEditing
              ? "chat-user-editor relative w-full max-w-[36rem]"
              : "chat-user-bubble relative max-w-[92%] rounded-xl px-4 py-3 md:max-w-[80%]"
            : "w-full rounded-xl bg-transparent px-4 py-3 text-card-foreground",
        )}
      >
        {isUser ? (
          isEditing ? null : (
          <header className="chat-user-actions absolute right-0 top-full pt-1">
            <div className="message-actions flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
              {savedAt ? (
                <time
                  className="message-time mr-1 whitespace-nowrap font-mono text-[11px] font-medium tracking-wider tabular-nums text-muted-foreground"
                  dateTime={savedAt.toISOString()} title={fullMessageTime(savedAt)}
                >
                  {formatMessageTime(savedAt)}
                </time>
              ) : null}
              {text ? (
                <Button
                  aria-label={copyState === "refused" ? t("chat.messages.copyAnswerRefused") : t("chat.messages.copyMessage")}
                  onClick={() => void actions.current?.copyAnswer({ id: message.id, text })}
                  size="icon"
                  title={copyState === "refused" ? t("chat.messages.copyAnswerRefused") : copyState === "copied" ? t("chat.code.copied") : t("chat.messages.copyMessage")}
                  type="button"
                  variant="ghost"
                >
                  {copyState === "copied" ? (
                    <Check aria-hidden="true" className="copy-confirm-icon h-3.5 w-3.5 text-success" />
                  ) : copyState === "refused" ? (
                    <AlertCircle aria-hidden="true" className="h-3.5 w-3.5 text-destructive" />
                  ) : (
                    <Copy aria-hidden="true" className="h-3.5 w-3.5" />
                  )}
                </Button>
              ) : null}
              {isEditable ? (
                <Button
                  aria-label={t("chat.messages.edit")}
                  title={t("chat.messages.edit")}
                  onClick={() => actions.current?.startEditingMessage(message)}
                  size="icon"
                  type="button"
                  variant="ghost"
                >
                  <PencilLine aria-hidden="true" className="h-3.5 w-3.5" />
                </Button>
              ) : null}
              {!actionsLocked ? <Button
                aria-label={t("chat.messages.delete")}
                title={t("chat.messages.delete")}
                onClick={() => actions.current?.requestDeleteMessage(message)}
                size="icon"
                type="button"
                variant="ghost"
              >
                <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
              </Button> : null}
            </div>
          </header>
          )
        ) : (
          <header className="mb-2 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="label-mono">
                {getMessageRoleLabel(message.role)}
              </span>
            </div>
            {isLastAssistantStreaming ? (
              <span className="label-mono inline-flex items-center">
                <Spinner aria-hidden="true" className="mr-1 h-3 w-3" />
                {t("chat.toolbar.statusGenerating")}
              </span>
            ) : null}
          </header>
        )}

        {isEditing ? <MessageEditor message={message} editingText={editingText} actions={actions}
          resendsEdited={resendsEdited} isPending={isPending} /> : null}
        {thinking ? <MessageThinking thinking={thinking} toolName={toolName}
          live={isLive}
          reasoning={isReasoning}
          answering={reply?.answering === true} /> : null}
        {/* With a checklist on show, the plain "replying" line says nothing it does not; a queue, retry or review still shows. */}
        {activity?.lines.length ? <ToolRunning key={message.id} lines={activity.lines}
          live={isLive && !activity.answered}
          interrupted={interrupted || Boolean(warning)} paused={!!waitingFor || !!notice} /> : null}
        {isLive && !waitingFor
          ? <PendingReply launches={launches} runId={runId} reasoning={alwaysReasons} notice={notice}
            showLaunch={!isReasoning && !activity?.lines.some(line => line.active)}
            showIdle={!plan && !isReasoning && !text && !activity?.lines.length && !hasPictureProgress && (!thinking || thinking.kind === "hidden")} />
          : null}
        {!isUser ? launches.map(part => <SubagentCard key={`subagent-${part.toolCallId}`} part={part} runId={runId} toolName={toolName} />) : null}
        {isLive && !text && waitingFor ? <p className="reply-waiting" role="status">{t(waitingFor.type === "tool-askUser" ? "chat.messages.waitingForAnswer" : "chat.messages.waitingForApproval")}</p> : null}
        {isUser && !isEditing && invocation ? <MessageChoices invocation={invocation} /> : null}
        {/* Leaves with a fold, not a jump, once the final answer starts. */}
        <Reveal>{plan ? <TaskPlan messageId={message.id} items={plan} /> : null}</Reveal>
        {!isUser ? <QuestionRecords parts={toolParts} /> : null}
        <div className={hasCopyBody ? undefined : "contents"} data-chat-copy-body={hasCopyBody || undefined} tabIndex={hasCopyBody ? 0 : undefined}
          role={hasCopyBody ? "group" : undefined} aria-label={hasCopyBody ? t("chat.contextMenu.messageBody") : undefined}>
        {!isEditing && pieces ? (fold.foldable ? (
          <div className="answer-fold" data-folded={!fold.expanded || undefined} data-overflows={fold.overflows || undefined}>
            <div ref={foldBodyRef} className="answer-fold-body">{pieces.map((piece, index) => {
              if (piece.kind === "text") {
                const after = pieces.slice(0, index).reverse().find(item => item.kind === "picture");
                return <MarkdownMessage key={`text-after-${after?.kind === "picture" ? after.callId : "start"}`} text={piece.text} streaming={isLastAssistantStreaming && index === pieces.length - 1} />;
              }
              if (!piece.picture && piece.state !== "input-streaming" && piece.state !== "input-available") return null;
              const picture = piece.picture;
              return <ChatPicture key={`picture-${piece.callId}`} url={picture?.url ?? null} alt={t("chat.messages.generatedImage")} testId="generated-picture" open={openPicture}>
                {picture ? reuseButton(picture.url, `${message.id}-${picture.callId}`, `generated-${picture.mediaId}`) : null}
              </ChatPicture>;
            })}</div>
          </div>
        ) : pieces.map((piece, index) => {
          if (piece.kind === "text") {
            const after = pieces.slice(0, index).reverse().find(item => item.kind === "picture");
            return <MarkdownMessage key={`text-after-${after?.kind === "picture" ? after.callId : "start"}`} text={piece.text} streaming={isLastAssistantStreaming && index === pieces.length - 1} />;
          }
          // A call that failed or was refused made nothing to show; the answer says so.
          if (!piece.picture && piece.state !== "input-streaming" && piece.state !== "input-available") return null;
          const picture = piece.picture;
          return <ChatPicture key={`picture-${piece.callId}`} url={picture?.url ?? null} alt={t("chat.messages.generatedImage")} testId="generated-picture" open={openPicture}>
            {picture ? reuseButton(picture.url, `${message.id}-${picture.callId}`, `generated-${picture.mediaId}`) : null}
          </ChatPicture>;
        }))
          : !isEditing && text ? (fold.foldable ? (
            <div className="answer-fold" data-folded={!fold.expanded || undefined} data-overflows={fold.overflows || undefined}>
              <div ref={foldBodyRef} className="answer-fold-body"><MarkdownMessage text={text} streaming={isLastAssistantStreaming} /></div>
            </div>
          ) : <MarkdownMessage text={text} streaming={isLastAssistantStreaming} />) : null}
        <div className="contents" data-chat-copy-ignore>
        {!warning && !skippedTool && (completion?.delivery === "blocked" || completion?.delivery === "incomplete" ||
          (completion?.delivery === "unverified" && completion.reason !== "awaiting-subagents")) ?
          <p className="mt-2 text-xs text-warning">{reportWarning(completion.reason) ?? t(`chat.delivery.${completion.delivery}`)}</p> : null}
        {!isUser && !isLive ? <SteeringStatus records={(message.metadata as { steering?: import("@/lib/chat/steering").SteeringRecord[] } | undefined)?.steering} /> : null}
        {skippedTool ? <p className="answer-skipped-tool mt-2 text-xs text-muted-foreground">{tf("chat.slash.toolNotCalled", { name: skippedTool })}</p> : null}
        {memoryNote && !isUser && !isLive ? <p className="answer-memory-note mt-2 text-xs text-muted-foreground" data-outcome={memoryNote.outcome}>
          {memoryNote.outcome === "updated" ? tf("chat.memoryNote.updated", { added: memoryNote.added, updated: memoryNote.updated, removed: memoryNote.removed })
            : memoryNote.outcome === "full" ? tf("chat.memoryNote.full", { dropped: memoryNote.dropped })
            : t(memoryNote.outcome === "unchanged" ? "chat.memoryNote.unchanged" : "chat.memoryNote.failed")}
          {memoryNote.outcome === "full" ? <> · <SettingsLink section="ria" className="underline-offset-4 hover:underline">{t("chat.memoryNote.manage")}</SettingsLink></> : null}
        </p> : null}
        {results && canShowSources ? <AnswerSources results={results} onShowAll={() => actions.current?.onShowSources?.(message.id)} /> : null}
        {artifacts.length ? <ToolArtifacts items={artifacts} /> : null}
        </div>
        {savedPictures.map(picture => (
          <ChatPicture key={`picture-${picture.callId}`} url={picture.url} alt={t("chat.messages.generatedImage")} testId="generated-picture" open={openPicture}>
            {reuseButton(picture.url, `${message.id}-${picture.callId}`, `generated-${picture.mediaId}`)}
          </ChatPicture>
        ))}
        {imageUrl ? (
          <ChatPicture url={imageUrl} alt={t("chat.messages.generatedImage")} testId="generated-image" open={openPicture}>
            {reuseButton(imageUrl, `${message.id}-generated`, `generated-${message.id}`)}
          </ChatPicture>
        ) : null}
        {videoUrl ? (
          <video
            data-chat-copy-ignore
            className="mt-3 aspect-video max-h-[420px] w-full rounded-lg bg-black object-contain"
            controls
            preload="metadata"
            src={videoUrl}
          />
        ) : null}
        {fileParts.map((filePart, fileIndex) => {
          if (isDocumentAttachment(filePart.mediaType)) {
            return <div data-chat-copy-ignore className="mt-3 w-64 max-w-full" key={`${message.id}-document-${fileIndex}`}><DocumentAttachment {...filePart} /></div>;
          }
          if (filePart.mediaType.startsWith("image/")) {
            return (
              <ChatPicture key={`${message.id}-file-image-${fileIndex}`} url={filePart.url} alt={filePart.filename ?? `Uploaded image ${fileIndex + 1}`} testId="message-image" open={openPicture}>
                {reuseButton(filePart.url, `${message.id}-file-image-${fileIndex}`, filePart.filename?.replace(/\.[^.]+$/, "") ?? `message-${message.id}-image-${fileIndex + 1}`)}
              </ChatPicture>
            );
          }

          if (filePart.mediaType.startsWith("video/")) {
            return (
              <video
                data-chat-copy-ignore
                className="mt-3 aspect-video max-h-[420px] w-full rounded-lg bg-black object-contain"
                controls
                key={`${message.id}-file-video-${fileIndex}`}
                preload="metadata"
                src={filePart.url}
              />
            );
          }

          return (
            <a
              data-chat-copy-ignore
              className="mt-3 block rounded-lg px-3 py-2 text-xs underline-offset-2 transition-colors duration-[--dur-fast] hover:bg-accent hover:underline"
              href={filePart.url}
              key={`${message.id}-file-link-${fileIndex}`}
              rel="noreferrer"
              target="_blank"
            >
              {filePart.filename ?? `${t("chat.messages.attachmentFallback")} ${fileIndex + 1}`} ({filePart.mediaType})
            </a>
          );
        })}
        </div>
        {warning ? <p role="status" className="mt-2 text-xs text-warning" data-chat-copy-ignore>{warning}</p> : null}
        {fallback && !results?.changes.files.length ? <ToolFallback parts={toolParts} runId={runId} text={fallback} /> : null}
        {results && (results.changes.files.length > 0 || !results.changes.complete)
          ? <EditedFiles changes={results.changes} chatId={chatId} runIds={runIds} /> : null}
        {!isUser ? (
          <footer className="chat-assistant-actions mt-2 flex flex-wrap items-center gap-1" data-has-fold={fold.overflows || undefined} data-chat-copy-ignore>
            {fold.overflows ? (
              <button type="button" className="answer-fold-toggle" aria-expanded={fold.expanded} onClick={fold.toggle}>
                {t(fold.expanded ? "chat.messages.collapseAnswer" : "chat.messages.expandAnswer")}
              </button>
            ) : null}
            <div
              className="message-actions flex items-center gap-0.5"
              data-persistent={isLast && !isLive ? "true" : undefined}
            >
              {text ? (
                <Button
                  aria-label={copyState === "refused" ? t("chat.messages.copyAnswerRefused") : t("chat.messages.copyAnswer")}
                  onClick={() => void actions.current?.copyAnswer({ id: message.id, text })}
                  size="icon"
                  title={copyState === "refused" ? t("chat.messages.copyAnswerRefused") : copyState === "copied" ? t("chat.code.copied") : t("chat.messages.copyAnswer")}
                  type="button"
                  variant="ghost"
                >
                  {copyState === "copied" ? (
                    <Check aria-hidden="true" className="copy-confirm-icon h-3.5 w-3.5 text-success" />
                  ) : copyState === "refused" ? (
                    <AlertCircle aria-hidden="true" className="h-3.5 w-3.5 text-destructive" />
                  ) : (
                    <Copy aria-hidden="true" className="h-3.5 w-3.5" />
                  )}
                </Button>
              ) : null}
              {isRegenerable && !actionsLocked ? (
                <Button
                  disabled={isPending}
                  aria-label={t("chat.messages.regenerate")}
                  title={t("chat.messages.regenerate")}
                  onClick={() => void actions.current?.regenerateMessage(message.id)}
                  size="icon"
                  type="button"
                  variant="ghost"
                >
                  <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />
                </Button>
              ) : null}
              {!actionsLocked ? <Button
                aria-label={t("chat.messages.delete")}
                title={t("chat.messages.delete")}
                onClick={() => actions.current?.requestDeleteMessage(message)}
                size="icon"
                type="button"
                variant="ghost"
              >
                <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
              </Button> : null}
              {savedAt ? (
                <time
                  className="message-time ml-1.5 whitespace-nowrap font-mono text-[11px] font-medium tracking-wider tabular-nums text-muted-foreground"
                  dateTime={savedAt.toISOString()} title={fullMessageTime(savedAt)}
                >
                  {formatMessageTime(savedAt)}
                </time>
              ) : null}
            </div>
          </footer>
        ) : null}
      </article>
    </div>{compactionSummary !== null ? <CompactionMarker summary={compactionSummary} /> : null}
    <ImageViewer image={viewing?.image ?? null} returnFocus={viewing?.returnTo} onClose={() => setViewing(null)} /></>
  );
});
