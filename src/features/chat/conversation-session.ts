import { canSteerText, steeringRequest, type SteeringSnapshot } from "@/lib/chat/steering";
import { workspaceFetch } from "@/lib/workspace-client";
import { partsInCallOrder } from "@/lib/ai/ui-message";
import { Chat } from "@ai-sdk/react";
import { readTurn, type ReadConnection, type TurnTransport } from "./turn-reader";
import { chatQueueKey, NEW_CONVERSATION_DRAFT } from "../../../electron/chat-draft-policy";
import { lastAssistantMessageIsCompleteWithApprovalResponses, type UIMessage, type UIMessageChunk } from "ai";
import type { TurnFinish } from "@/lib/chat/live-turns";
import { chatApi, isConflictError, isNotFoundError, isSubmissionSaved } from "@/features/chat/api-client";
import { isApprovalRetained, refusedSubmission } from "@/lib/api-error-message";
import { draftChanges, draftSnapshot, draftValue, isUploadablePart, readChatDraft, releaseStoredChatDraft, snapshotDraft, writeChatDraft, type DraftRelease } from "@/features/chat/draft";
import { mapStoredMessagesToUI, readText, streamTextLength, unconfirmedResultFor, type MessagePosition, type TurnNotice, type UploadableFilePart } from "@/features/chat/page-utils";
import { completedChatFinish } from "@/lib/chat/finish-reason";
import { t } from "@/lib/locale";
import { chatStorage, ComposerEdits, mutateChatStorage, type ChatStorage, type ChatStorageChange, type StoredVersion } from "./chat-storage";
import { holdSubmissionLock, withSubmissionLock } from "./submission-lock";
import { adjustImageEdit, imageEditSchema, type ImageEdit } from "./image-draft";
import { workspaceReferenceText, workspaceReferencesSchema, type WorkspaceReference } from "@/lib/project-files/reference-schema";

/*
 * One conversation as this window holds it.
 *
 * Everything that belongs to a conversation rather than to the page lives
 * here: its chat client (the messages and the answer being read), what is
 * being written in its message box, the messages queued behind its answer, the
 * notice its turn last gave, how far its history has been read, and the images
 * and videos its messages show. The page shows one session at a time and
 * switching conversations is switching sessions: nothing has to be parked when
 * leaving one or brought back when returning, and what happens in a
 * conversation while another is open (its answer streaming, a send failing)
 * lands in its own session.
 *
 * A session is plain state with listeners, read by the page through
 * `useSyncExternalStore`, so it can be tested without React.
 */

/** The new conversation before it has an id: never kept, it starts empty each time. */
export const DRAFT_CHAT = NEW_CONVERSATION_DRAFT;

/** A message written while its conversation was answering, waiting to be sent. */
export type QueuedMessage = ComposerDraft & {
  id: string; held?: "failed" | "unconfirmed"; recoverTo?: "queue"; queueTransfer?: string;
  /** Only older queues can predate the removal of a conversation's mode. */
  queuedMode?: "chat";
  steeringTarget?: string; steeringId?: string;
};
/** What the message box holds. */
export type ComposerDraft = { text: string; attachments: UploadableFilePart[]; workspaceReferences?: WorkspaceReference[]; imageEdit?: ImageEdit };
/** As with a regular send, a deleted @ token no longer carries a reference. */
export function isTextDraft(draft: ComposerDraft) {
  return !draft.attachments.length && !draft.workspaceReferences?.some(ref => draft.text.includes(workspaceReferenceText(ref.path)));
}
export function canSteerQueued(snapshot: SteeringSnapshot, item: QueuedMessage) {
  return snapshot.open && !item.queueTransfer && isTextDraft(item) && canSteerText(snapshot.records, item.text) &&
    (!item.held || (item.held === "failed" && item.steeringTarget === snapshot.target && !!item.steeringId));
}
type SendResult = "saved" | "unconfirmed" | "refused" | "conflict" | "superseded" | "storage-error";
type TurnEnd = Partial<TurnFinish>;
type SendHooks = {
  shouldStart?: () => boolean;
  onStarted?: (pendingPersisted: boolean) => void; onSaved?: () => void; draft?: ComposerDraft; queued?: QueuedMessage; sourceDraft?: DraftRelease; recoverRefused?: boolean | "queue";
};
/** idle: not read yet; loading: the first read is under way; ready: read; error: could not be read. */
export type HistoryState = "idle" | "loading" | "ready" | "error";
export type DirectOperation = "image" | "conversion" | "compaction";
export type BeginDirect = (kind: Exclude<DirectOperation, "compaction">, title: string) => Promise<{ target: ConversationSession; finish: () => void }>;

/** A composer stays reserved until the last batch settles. Releasing an old
 * batch twice cannot unlock a new one. */
export function createUploadLock(changed: (busy: boolean, imageKey?: string) => void) {
  let count = 0;
  return (imageKey?: string) => {
    count++;
    changed(true, imageKey);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (!--count) changed(false);
    };
  };
}

export type SessionState = {
  attaching?: boolean;
  replayedTextLength?: number;
  connection?: ReadConnection;
  readFailure?: string;
  steering?: SteeringSnapshot & { ownerMessageId?: string };
  sendingUpdate?: boolean;
  sendingQueuedId?: string;
  updateError?: boolean;
  /** Composer operations belong to this session, including while its page is hidden. */
  directOperation?: DirectOperation;
  uploading?: boolean;
  attachingImageKey?: string;
  compaction?: { summary: string; coveredIds: string[] } | null;
  freedByCompaction?: { lastMessageId?: string; tokens: number };
  draftStorageError?: boolean | "conflict";
  damagedQueue?: boolean;
  history: HistoryState;
  /** Position of the latest history page actually applied to this conversation. */
  readThrough?: MessagePosition;
  olderCursor: string | null;
  loadingOlder: boolean;
  /** Waiting for a place, or the provider being retried: said until the turn moves on. */
  notice: TurnNotice | null;
  /** The service is folding older turns before it can answer. */
  organizing: boolean;
  draft: ComposerDraft;
  queue: QueuedMessage[];
  /** A revision still owns the visible draft while its pending actions are declined. */
  startingSend?: boolean | "replan";
  /** The SDK already appended this message, but the service has not confirmed it. */
  submitting: string | null;
  /** The optimistic replacement cannot serve as another edit's rollback value. */
  savingEditId?: string;
  /** A replacement is provisional until the service settles it and history is read. */
  regenerating: boolean;
  /** A rejected decision is still pending until history restores the tool. */
  recoveringApprovalId?: string;
  images: Record<string, string>;
  videos: Record<string, string>;
};

const EMPTY_DRAFT: ComposerDraft = { text: "", attachments: [] };
const QUEUE_STORAGE_KEY = "ria.chat.queue";
const DAMAGED_QUEUE_KEY = "ria.chat.damaged-queue";
const sameDraft = (a: ComposerDraft, b: ComposerDraft) => a.text === b.text
  && JSON.stringify(a.attachments) === JSON.stringify(b.attachments)
  && JSON.stringify(a.imageEdit) === JSON.stringify(b.imageEdit)
  && JSON.stringify(a.workspaceReferences) === JSON.stringify(b.workspaceReferences);
/** Enough to keep writing; the queue is not a place to park a backlog. */
export const MAX_QUEUED = 10;

function decodeQueues(raw: string | null): Record<string, QueuedMessage[]> | undefined {
  try {
    const value = JSON.parse(raw ?? "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* Preserve unreadable data before starting a new queue. */ }
}

function readQueues(onDamage?: () => void): Record<string, QueuedMessage[]> | undefined {
  if (typeof window === "undefined") return;
  try {
    const storage = chatStorage();
    const raw = storage.getItem(QUEUE_STORAGE_KEY);
    const queues = decodeQueues(raw);
    if (queues) return queues;
    onDamage?.();
    const backup = storage.getItem(DAMAGED_QUEUE_KEY);
    if (backup !== null && backup !== raw) return;
    storage.compareAndSet([
      { key: DAMAGED_QUEUE_KEY, expected: backup, value: raw },
      { key: QUEUE_STORAGE_KEY, expected: raw, value: null },
    ]);
    return decodeQueues(storage.getItem(QUEUE_STORAGE_KEY));
  } catch { return undefined; }
}
// Each window owns only the submissions it starts. Writing a stale snapshot of
// the shared queue must never replace another window's outstanding receipt.
const submissionPrefix = (chatId: string) => `ria.chat.submission.${encodeURIComponent(chatId)}/`;

function validQueueEntry(item: QueuedMessage) {
  return typeof item?.id === "string" && typeof item.text === "string" && Array.isArray(item.attachments)
    && item.attachments.every(isUploadablePart)
    && (item.imageEdit == null || imageEditSchema.safeParse(item.imageEdit).success)
    && (item.workspaceReferences === undefined || workspaceReferencesSchema.safeParse(item.workspaceReferences).success)
    && ((item.steeringTarget === undefined && item.steeringId === undefined) || (item.held === "failed" &&
      steeringRequest.safeParse({ target: item.steeringTarget, id: item.steeringId, text: item.text }).success))
    && (item.held === undefined || item.held === "failed" || item.held === "unconfirmed");
}

function readSubmissions(chatId: string, onDamage: () => void): QueuedMessage[] {
  const prefix = submissionPrefix(chatId);
  const pending: QueuedMessage[] = [];
  try {
    const storage = chatStorage();
    for (const key of storage.keys(prefix)) {
      try {
        const item = JSON.parse(storage.getItem(key) ?? "null");
        if (item?.held === "unconfirmed" && key === prefix + item.id && validQueueEntry(item)) pending.push(item);
        else if (item !== null) onDamage();
      } catch { onDamage(); }
    }
  } catch { /* Storage unavailable. */ }
  return pending;
}

function storedSubmission(chatId: string, id: string) {
  if (chatId === DRAFT_CHAT) return false;
  try {
    if (chatStorage().getItem(submissionPrefix(chatId) + id) !== null) return true;
    const queues = readQueues();
    if (!queues) return undefined;
    const inline = queues[chatQueueKey(chatId, queues)];
    return Array.isArray(inline) && inline.some(item => item?.id === id && item.held === "unconfirmed");
  } catch { return undefined; }
}

type ExtraStorageChanges = (storage: ChatStorage) => ChatStorageChange[] | null;
type QueueVersions = WeakMap<QueuedMessage, string>;
const queueVersion = (item: QueuedMessage) => JSON.stringify(item);
const matchesQueueVersion = (item: QueuedMessage, version: string | undefined) =>
  version !== undefined && queueVersion(item) === version;

/** Apply a window's queue edits to the latest durable queue. The native store
 * commits the queue, pending receipts and any draft transfer together. */
function writeQueue(chatId: string, previous: QueuedMessage[], queue: QueuedMessage[], persisted: QueueVersions, extra?: ExtraStorageChanges, required?: QueuedMessage) {
  if (typeof window === "undefined") return true;
  const prefix = submissionPrefix(chatId);
  const addedPending = queue.filter(item => item.held === "unconfirmed" && !previous.includes(item));
  const removed = previous.filter(item => item.held === "unconfirmed" && !queue.includes(item));
  const before = previous.filter(item => item.held !== "unconfirmed");
  const next = queue.filter(item => item.held !== "unconfirmed");
  const changed = before.length !== next.length || before.some((item, i) => item !== next[i]);
  const additions = next.filter(item => !before.includes(item));
  let browserTransferStarted = false;
  const success = mutateChatStorage(storage => {
    browserTransferStarted = false;
    const pendingChanges = addedPending.map(item => ({ key: prefix + item.id, expected: storage.getItem(prefix + item.id), value: queueVersion(item) }));
    // Even an identical existing receipt belongs to an earlier submission.
    if (pendingChanges.some(change => change.expected !== null)) return null;
    const retire = removed.flatMap(item => {
      const key = prefix + item.id;
      const expected = storage.getItem(key);
      return expected !== null && matchesQueueVersion(JSON.parse(expected), persisted.get(item)) ? [{ key, expected, value: null }] : [];
    });
    const planned = extra?.(storage);
    if (planned === null) return null;
    // Retiring a held source (possibly from the new-chat composer) and
    // changing this conversation's queue must produce one CAS for the key.
    const retiring = planned?.find(change => change.key === QUEUE_STORAGE_KEY);
    const other = planned?.filter(change => change !== retiring);
    const changes: ChatStorageChange[] = [...pendingChanges];
    // On browsers without a transaction, establish a destination before any
    // source removal. A failed second write leaves a recoverable pending copy.
    if (other) changes.push(...other.filter(change => change.value !== null));
    if (changed || removed.length || retiring) {
      const raw = retiring ? retiring.expected : storage.getItem(QUEUE_STORAGE_KEY);
      const parsed = decodeQueues(retiring ? retiring.value : raw);
      // Standalone receipts can still be settled when an unrelated queue is unreadable.
      if (!parsed && (changed || retire.length !== removed.length)) return null;
      const queues = parsed ?? {};
      const key = chatQueueKey(chatId, queues);
      if (changed && Object.hasOwn(queues, key) && !Array.isArray(queues[key])) return null;
      const stored = Array.isArray(queues[key]) ? queues[key] : [];
      const stillStored = (item: QueuedMessage) => stored.some(entry => matchesQueueVersion(entry, persisted.get(item)))
        || (item.held === "unconfirmed" && retire.some(change => change.key === prefix + item.id));
      if (required && persisted.has(required)) {
        if (!stillStored(required)) return null;
      }
      // Replacing a queued item is conditional on the version seen by this
      // window. Another window may have edited the same identity meanwhile.
      for (const addition of additions) {
        const replaced = previous.find(item => item.id === addition.id);
        if (replaced && persisted.has(replaced)) {
          if (!stillStored(replaced)) return null;
        } else if (stored.some(entry => entry?.id === addition.id && !matchesQueueVersion(entry, queueVersion(addition)))) return null;
      }
      const retired = new Map(removed.filter(stillStored).map(item => [item.id, item]));
      const discarded = before.filter(item => !next.some(entry => entry.id === item.id));
      const removedVersions = new Set(discarded.map(item => persisted.get(item)));
      // An interrupted browser edit can leave a hidden destination behind.
      // Remove it first so a failed discard still has its held source.
      if (!other && !addedPending.length && discarded.some(item => item.queueTransfer)) {
        const snapshot = draftSnapshot(storage, chatId === DRAFT_CHAT ? null : chatId);
        const draft = snapshotDraft(snapshot);
        if (draft?.queueTransfer && discarded.some(item => item.queueTransfer === draft.queueTransfer
          && stillStored(item) && sameDraft(item, draft))) {
          changes.push({ key: snapshot.key, expected: snapshot.current, value: null });
        }
      }
      const retained = stored.filter(item => {
        if (!item) return true;
        const receipt = retired.get(item.id);
        if (item.held === "unconfirmed") return !receipt;
        // A browser can have saved the receipt but failed to remove its source.
        // Only retire the matching content, including a retried failed edit.
        return !removedVersions.has(queueVersion(item)) && !(receipt && sameDraft(receipt, item));
      });
      const additionIds = new Set(additions.map(item => item.id));
      // Reserving an update must not reorder the other messages on reload.
      const reserved = new Map(additions.filter(item => item.steeringId && retained.some(old => old?.id === item.id)).map(item => [item.id, item]));
      const kept = retained.filter(item => !additionIds.has(item?.id) || reserved.has(item?.id)).map(item => reserved.get(item?.id) ?? item);
      const updated = changed ? [...additions.filter(item => item.held === "failed" && !reserved.has(item.id)), ...kept,
        ...additions.filter(item => item.held !== "failed")] : retained;
      // A reservation may belong to a different conversation. In that case
      // keep the destination verbatim, even if its queue is unreadable.
      if (changed || retained.length !== stored.length) {
        if (updated.length) queues[key] = updated; else delete queues[key];
      }
      const value = JSON.stringify(queues);
      if (raw !== value && (retiring || changed || retained.length !== stored.length)) changes.push({ key: QUEUE_STORAGE_KEY, expected: raw, value });
    }
    changes.push(...retire);
    if (other) changes.push(...other.filter(change => change.value === null));
    browserTransferStarted = !storage.atomic && pendingChanges.length > 0;
    return changes;
  });
  if (success) {
    for (const item of [...addedPending, ...additions]) persisted.set(item, queueVersion(item));
    return true;
  }
  // A browser can have committed the pending destination before its queue
  // write failed. The pending copy takes precedence on the next hydration.
  // Do not make that exception for the transactional desktop store.
  try {
    const storage = chatStorage();
    if (browserTransferStarted && !storage.atomic && !removed.length && !additions.length
      && addedPending.every(item => storage.getItem(prefix + item.id) === JSON.stringify(item))) {
      for (const item of addedPending) persisted.set(item, queueVersion(item));
      return true;
    }
  } catch { /* Keep the current state on a storage failure. */ }
  return false;
}
/** A send that could not go because the conversation's history could not be read. */
export class HistoryUnavailableError extends Error {
  constructor() { super("The conversation's history could not be read"); this.name = "HistoryUnavailableError"; }
}

export const isAnswering = (chat: Chat<UIMessage>) => chat.status === "submitted" || chat.status === "streaming";

function messageRunId(message?: UIMessage) {
  return (message?.metadata as { runId?: string } | undefined)?.runId;
}

function emptyAssistant(message: UIMessage) {
  return message.role === "assistant" && !(message.metadata as { steering?: unknown[] } | undefined)?.steering?.length && message.parts.every(part =>
    part.type === "step-start" || ((part.type === "text" || part.type === "reasoning") && !part.text.trim()));
}

function invalidRequest(error: unknown) {
  if (!(error instanceof Error)) return false;
  try { return JSON.parse(error.message)?.error?.code === "VALIDATION_ERROR"; }
  catch { return false; }
}

/**
 * The saved history, with every message that says the same as the one shown
 * kept as that object; the shown list itself when nothing differs.
 */
export function keepUnchanged(shown: UIMessage[], saved: UIMessage[]): UIMessage[] {
  const byId = new Map(shown.map(message => [message.id, message]));
  let changed = shown.length !== saved.length;
  const merged = saved.map((message, index) => {
    const old = byId.get(message.id);
    if (old && JSON.stringify(old) === JSON.stringify(message)) {
      if (shown[index] !== old) changed = true;
      return old;
    }
    changed = true;
    return message;
  });
  return changed ? merged : shown;
}

/** Loading an earlier page can prepend rows while a refresh is pending.
 * Any other change may be a newer local turn or edit. */
function sameMessageSuffix(before: UIMessage[], current: UIMessage[]) {
  const offset = current.length - before.length;
  return current === before || (before.length > 0 && offset > 0 &&
    before.every((message, index) => current[offset + index] === message));
}

/** A background refresh may arrive before a direct result can be confirmed.
 * Keep the preview only beside its original, still unanswered prompt. */
function withUnconfirmedResults(previous: UIMessage[], saved: UIMessage[]) {
  const previews = new Map<string, UIMessage>();
  for (const message of previous) {
    const promptId = unconfirmedResultFor(message);
    if (promptId) previews.set(promptId, message);
  }
  if (!previews.size) return saved;
  const byId = new Map(previous.map(message => [message.id, message]));
  const savedIds = new Set(saved.map(message => message.id));
  return saved.flatMap((message, index) => {
    const preview = previews.get(message.id);
    const prompt = byId.get(message.id);
    return preview && !savedIds.has(preview.id) && saved[index + 1]?.role !== "assistant"
      && prompt?.role === "user" && message.role === "user" && readText(prompt) === readText(message)
      ? [message, preview] : [message];
  });
}

/** Where the history is read from; the service's, unless a test gives another. */
export type HistorySource = (chatId: string, cursor?: string, turnId?: string, signal?: AbortSignal) => Promise<{
  data?: unknown[];
  pageInfo?: { nextCursor?: string | null };
  readThrough?: MessagePosition;
}>;

export class ConversationSession {
  readonly id: string;
  readonly chat: Chat<UIMessage>;
  private state: SessionState;
  private readonly listeners = new Set<() => void>();
  private readonly readHistory: HistorySource;
  private historyRequest = 0;
  private recentRequest = 0;
  private refreshAfterDirect = false;
  private olderRequest = 0;
  private unsettledRegeneration?: string;
  private regenerationRead?: AbortController;
  private replacedOnReconnect?: UIMessage[];
  private olderInFlight = false;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  private hydrated = false;
  private disposed = false;
  /** Typed in this visit (not only read back from storage): it moves with the user when the conversation is created. */
  private typedHere = false;
  /** Last saved contents before a sequence of failed autosaves. */
  private unsavedDraftBase?: ComposerDraft;
  private draftVersion: StoredVersion = { current: null };
  private conflictDraft?: { id: string; current: string | null };
  private readonly draftEdits = new ComposerEdits();
  private readonly retryEdits = new ComposerEdits();
  private retryId?: string;
  private compactionRequest = 0;
  private restoredId?: string;
  private readonly isSaved: typeof isSubmissionSaved;
  private submission?: { id: string; confirm: () => void; unlock: () => void; refused: boolean; needsCatchUp: boolean };
  private readonly persistedQueue: QueueVersions = new WeakMap();
  private readonly historyWaiters: { resolve: () => void; reject: (error: Error) => void }[] = [];
  /** This window reads the turn under way: its own, or one it attached to. */
  private following = false;
  /** Keeps saved history from replacing the starting point of a reconnect. */
  private reconnecting = false;
  /** Its history has been read from the service at least once (one made here, new, has none to read). */
  private readOnce = false;
  /**
   * The last message of the request whose answer is being read here (the message sent, or the answer
   * an approval resumes); null for a turn this window attached to. A stop names its turn by it.
   */
  private requestMessageId: string | null = null;
  private turnId: string | null = null;
  private readSequence = 0;
  private reader = new AbortController();
  private retryReader?: () => void;
  private openingRead?: { retry: boolean; error?: Error };
  private nextTurn?: { id: string; finished: boolean };
  // Another window can finish before GET returns any identity. An
  // announcement can explain a missing reply but can never bind a stop.
  private announced?: { id: string; failure?: { questionId: string; usageId?: string; code: string; after: number } };
  private serviceEnd?: TurnEnd;
  private earlyEnd?: TurnEnd & { turnId: string };
  private missingResult = false;
  private opening?: Promise<boolean>;
  private updateRequest?: { target: string; draft: ComposerDraft; id: string };
  private queuedPost?: { item: QueuedMessage; resolve: (accepted: boolean) => void };

  constructor(id: string, transport: TurnTransport, options: { history?: HistoryState; readHistory?: HistorySource; isSaved?: typeof isSubmissionSaved } = {}) {
    this.id = id;
    this.readHistory = options.readHistory ?? ((chatId, cursor, turnId, signal) => chatApi.listMessages(chatId, cursor, turnId, signal));
    this.isSaved = options.isSaved ?? isSubmissionSaved;
    this.state = {
      history: options.history ?? (id === DRAFT_CHAT ? "ready" : "idle"),
      olderCursor: null, loadingOlder: false, notice: null, organizing: false,
      draft: EMPTY_DRAFT, queue: [], submitting: null, regenerating: false, images: {}, videos: {},
    };
    // A replay length counts only this request. The SDK appends an approval
    // continuation to the same assistant, including any prior live steps.
    let prefixLength = 0;
    const reading = (message: UIMessage | undefined, turnId: string | null) => {
      prefixLength = message?.role === "assistant" ? streamTextLength(message) : 0;
      if (turnId) {
        this.reader = new AbortController();
        this.announced = undefined;
      }
      this.retryReader = undefined;
      this.openingRead = turnId ? undefined : { retry: false };
      this.nextTurn = undefined;
      this.serviceEnd = undefined;
      this.missingResult = false;
      this.requestMessageId = message?.id ?? null;
      this.turnId = turnId;
      this.readSequence++;
      // Reattaching the reader does not cancel a POST already in flight.
      this.set({ connection: undefined, readFailure: undefined, replayedTextLength: prefixLength || undefined, steering: undefined, ...(!this.updateRequest && { sendingUpdate: !!this.state.sendingQueuedId, updateError: false }) });
    };
    const subscribe = (stream: ReadableStream<UIMessageChunk>) => {
      if (!transport.resumeTurn) return stream;
      const sequence = this.readSequence;
      const reader = this.reader;
      if (this.disposed) reader.abort();
      let retryOnFailure = false;
      return readTurn(stream, this.turnId, transport.resumeTurn.bind(transport, id), (connection, retry) => {
        if (this.disposed || sequence !== this.readSequence) return;
        // A signal can arrive during the GET, before readTurn has a waiter.
        // Consume it on the next transition of this reader, including success.
        const requested = retryOnFailure;
        retryOnFailure = false;
        this.retryReader = connection === "reconnecting" ? () => { retryOnFailure = true; } : retry;
        this.set({ connection });
        if (connection && this.serviceEnd) reader.abort();
        else if (requested) retry?.();
      }, reader.signal);
    };
    const progress = (part: UIMessageChunk) => {
      if (part.type === "data-turn-replay") {
        const length = (part.data as { textLength?: number } | undefined)?.textLength;
        if (length !== undefined && Number.isSafeInteger(length) && length >= 0) this.set({ replayedTextLength: prefixLength + length });
      } else if (!this.serviceEnd) {
        if (part.type === "data-turn-status") this.noteNotice(part.data as TurnNotice | { state: "running" });
        if (part.type === "data-context-status") this.set({ organizing: (part.data as { organizing: boolean }).organizing });
      }
    };
    this.chat = new Chat<UIMessage>({
      id,
      transport: {
        sendMessages: async request => {
          const sent = request.messages.at(-1);
          const turnId = crypto.randomUUID();
          reading(sent, turnId);
          const headers = new Headers(request.headers);
          headers.set("x-ria-turn-id", turnId);
          headers.set("x-ria-turn-chat-id", this.id);
          if (sent?.role === "user" && sent.id === this.submission?.id) {
            headers.set("x-ria-submission", `${this.id}.${sent.id}`);
          }
          const sentRequest = transport.sendMessages({ ...request, headers });
          const opening = this.opening = sentRequest.then(() => true, () => false);
          try { return subscribe(await sentRequest); }
          catch (error) {
            // Only an entry-point validation error establishes refusal without
            // an id. A stream error with the same code can come after a write.
            if (this.submission && sent?.id === this.submission.id && invalidRequest(error)) this.submission.refused = true;
            throw error;
          } finally {
            if (this.opening === opening) this.opening = undefined;
          }
        },
        reconnectToStream: async request => {
          reading(undefined, null);
          const { signal } = this.reader;
          const stream = transport.resumeTurn
            ? await transport.resumeTurn(id, null, signal, request.headers)
            : await transport.reconnectToStream(request);
          if (!stream) return null;
          if (signal.aborted) { void stream.cancel().catch(() => {}); return null; }
          if (!transport.resumeTurn && this.chat.lastMessage?.role !== "assistant") return stream;
          // The SDK snapshots the last assistant before reading the stream.
          // A new question can commit after the initial history read, while
          // an approval should continue the saved assistant unchanged.
          // Consume the preamble once. A tee would queue every old notice on
          // the SDK branch and play them back after the question was saved.
          const replay = subscribe(stream);
          const reader = replay.getReader();
          let replacement: string | undefined;
          let identity: UIMessageChunk | undefined;
          let steering: UIMessageChunk | undefined;
          let attached = false;
          try {
            while (!this.disposed) {
              const { value } = await reader.read();
              if (!value) {
                this.missingResult = true;
                this.reconcileFailure();
                return null;
              }
              if (value.type === "data-turn-replacement" && typeof value.data === "string") {
                replacement = value.data;
                continue;
              }
              if (value.type === "data-turn-identity" && typeof value.data === "string") {
                identity = value;
                this.identifyTurn(value.data);
                if (replacement !== undefined) {
                  const previous = this.chat.messages;
                  const index = previous.findIndex(message => message.role === "user" && message.id === replacement);
                  if (index < 0) return null;
                  this.replacedOnReconnect = previous;
                  this.set({ regenerating: true });
                  this.chat.messages = previous.slice(0, index + 1);
                }
                this.set({ attaching: true });
                continue;
              }
              if (transport.resumeTurn && !identity) throw new Error("Missing turn identity");
              if (identity && (value.type === "data-context-status" || value.type === "data-turn-status" || value.type === "data-turn-replay")) {
                progress(value);
                continue;
              }
              if (identity && value.type === "data-turn-steering") {
                // The latest snapshot includes all records. Only attach it
                // once the transcript is positioned on the right question.
                steering = value;
                continue;
              }
              if (value.type === "data-submission-saved" && typeof value.data === "string") {
                const questionId = value.data;
                const atQuestion = () => this.chat.lastMessage?.role === "user" && this.chat.lastMessage.id === questionId;
                if (!atQuestion()) await this.readNewTurns(true);
                if (signal.aborted) return null;
                if (!atQuestion()) {
                  // A saved answer can overtake its reader during that read.
                  if (this.chat.messages.some(message => message.role === "user" && message.id === questionId)) return null;
                  throw new HistoryUnavailableError();
                }
              } else if (identity && replacement === undefined && value.type === "start") {
                // Approvals have no submission receipt. The SDK must snapshot
                // the claimed decision, even when this reader joined before
                // the claim or missed another round on the same assistant.
                const { runId, runIds } = (value.messageMetadata ?? {}) as { runId?: string; runIds?: string[] };
                if (runId || this.chat.lastMessage?.role === "assistant") {
                  const previous = Array.isArray(runIds) && runIds.at(-1) === runId ? runIds.at(-2) : undefined;
                  const claimed = (message?: UIMessage) => message?.role === "assistant" && message.id === value.messageId
                    && (!previous || previous === messageRunId(message))
                    && message.parts.some(part => "state" in part && part.state === "approval-responded");
                  const seen = new Headers(request.headers).get("x-ria-seen-run-id");
                  let saved = this.chat.lastMessage;
                  if (!seen || seen !== messageRunId(saved) || !claimed(saved)) saved = await this.readNewTurns(true);
                  if (signal.aborted || (runId && runId === messageRunId(saved))) return null;
                  if (!saved || !claimed(saved)) throw new HistoryUnavailableError();
                  // The initial GET can announce its backlog before the
                  // history read establishes the exact prefix to append to.
                  prefixLength = streamTextLength(saved);
                  if (prefixLength) this.set({ replayedTextLength: prefixLength + (this.state.replayedTextLength ?? 0) });
                }
              }
              reader.releaseLock();
              attached = true;
              return replay.pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({
                start(controller) {
                  if (identity) controller.enqueue(identity);
                  if (steering) controller.enqueue(steering);
                  controller.enqueue(value);
                },
              }));
            }
            return null;
          } finally {
            if (!attached) {
              void reader.cancel().catch(() => {});
              reader.releaseLock();
            }
          }
        },
      },
      sendAutomaticallyWhen: options => !this.state.recoveringApprovalId && lastAssistantMessageIsCompleteWithApprovalResponses(options),
      onData: part => {
        if (this.disposed) return;
        if (part.type === "data-submission-saved" && this.submission && part.data === this.submission.id) this.submission.confirm();
        if (part.type === "data-turn-identity" && typeof part.data === "string") {
          this.identifyTurn(part.data);
          this.set({ attaching: false });
        }
        if (part.type === "data-turn-steering") {
          const snapshot = part.data as SteeringSnapshot;
          this.set({ steering: snapshot });
          this.checkUpdateReceipt(snapshot.records, snapshot.target);
          if (!snapshot.open && this.updateRequest?.target === snapshot.target) this.unconfirmedUpdate(this.updateRequest);
          if (!snapshot.open && this.queuedPost?.item.steeringTarget === snapshot.target)
            this.finishQueuedUpdate(this.queuedPost.item, false);
        }
        progress(part);
      },
      onError: error => {
        // An initial GET can fail before the SDK enters "submitted". If the
        // previous status was already "error", the SDK keeps the previous
        // exception. Record the failure on the attempt that actually failed.
        if (this.reconnecting && (!this.turnId || error instanceof HistoryUnavailableError)) {
          (this.openingRead ??= { retry: false }).error = error;
        }
      },
      onFinish: ({ messages, message, isAbort, isError, isDisconnect, finishReason }) => {
        let last = messages.at(-1);
        if (last?.role === "assistant" && last.id === message.id) {
          const { toolCallOrder, ...metadata } = (last.metadata ?? {}) as Record<string, unknown>;
          if (toolCallOrder) {
            last = { ...last, parts: partsInCallOrder(last.parts, toolCallOrder), metadata };
            this.chat.messages = [...messages.slice(0, -1), last];
          }
        }
        // A receipt confirms the question only. A stream may close cleanly
        // before the reply, or halfway through it, without a finish reason.
        this.missingResult = !isAbort && !isError && finishReason === undefined;
        this.reconcileFailure();
        const endedAfterReceipt = this.state.submitting === null && this.missingResult;
        if (this.submission && (isDisconnect || endedAfterReceipt)) this.submission.needsCatchUp = true;
        this.noteNotice({ state: "running" });
        // A disconnected reader can leave HTTP unresolved. The durable hold
        // survives, but a finished stream must release the submission lock.
        if (this.updateRequest || this.state.queue.some(item => item.steeringId)) {
          const records = (last?.metadata as { steering?: SteeringSnapshot["records"] } | undefined)?.steering;
          if (records) this.checkUpdateReceipt(records);
          if (this.updateRequest) this.unconfirmedUpdate(this.updateRequest);
          if (this.queuedPost) this.finishQueuedUpdate(this.queuedPost.item, false);
        }
        const snapshot = this.state.steering;
        // An error or stop can close the reader without finish metadata.
        // Keep settled updates on their own answer when another turn starts.
        if (snapshot?.records.length && !snapshot.open && last?.role === "assistant" && last.id === message.id) {
          const metadata = last.metadata as { steering?: SteeringSnapshot["records"] } | undefined;
          if (!metadata?.steering || metadata.steering.length < snapshot.records.length) {
            last = { ...last, metadata: { ...metadata, steering: snapshot.records } };
            this.chat.messages = [...messages.slice(0, -1), last];
          }
        }
        this.set({ organizing: false, replayedTextLength: undefined, steering: snapshot && { ...snapshot, open: false, ownerMessageId: last?.id ?? message.id } });
        // A stop can arrive while the optimistic approval response is still
        // the last step. Read back the saved decision before allowing any
        // automatic continuation, or the SDK would submit the decision again.
        if ((isError && isApprovalRetained(this.chat.error?.message)) ||
          (finishReason === undefined && lastAssistantMessageIsCompleteWithApprovalResponses({ messages }))) {
          this.set({ recoveringApprovalId: last?.id });
          void this.loadHistory({ quiet: true });
          return;
        }
        // Approval continuations are submitted directly by the SDK. Wait for
        // its reader and our last message edits to finish before reconciling.
        if (!this.submission && !this.reconnecting && !this.state.regenerating) {
          const sequence = this.readSequence;
          queueMicrotask(() => {
            if (this.disposed || this.readSequence !== sequence) return;
            if (this.nextTurn) this.followNext();
            else if (endedAfterReceipt && transport.resumeTurn) void this.addNewTurns();
          });
        }
        if (!last || last.id !== message.id || last.role !== "assistant") return;
        if (!emptyAssistant(last)) {
          // A server stop can close the reader without a finish chunk. Keep
          // that distinct from a successful finish even when text was written.
          if (last.parts.some(part => part.type.startsWith("tool-") || part.type === "dynamic-tool")) {
            const metadata = last.metadata as { interrupted?: boolean; completion?: { delivery: string } } | undefined;
            const interrupted = isAbort || isError || isDisconnect || (metadata?.completion
              ? ["incomplete", "stopped"].includes(metadata.completion.delivery) : !completedChatFinish(finishReason));
            if (Boolean(metadata?.interrupted) !== interrupted) {
              this.chat.messages = [...messages.slice(0, -1), { ...last, metadata: { ...metadata, interrupted } }];
            }
          }
          // Older services sent the answer without a separate receipt.
          if (this.submission && messages.at(-2)?.id === this.submission.id) this.submission.confirm();
          return;
        }
        // A server-side stop can end the stream normally without setting the
        // SDK's local abort flag. Never carry an empty shell into the next turn.
        this.chat.messages = messages.slice(0, -1);
      },
    });
  }

  // --- listening ---------------------------------------------------------------------------

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  readonly getSnapshot = () => this.state;

  private set(patch: Partial<SessionState>) {
    const next = { ...this.state, ...patch };
    if (Object.keys(patch).every(key => next[key as keyof SessionState] === this.state[key as keyof SessionState])) return;
    const historyChanged = next.history !== this.state.history;
    this.state = next;
    if (historyChanged) this.settleHistoryWaiters();
    for (const listener of [...this.listeners]) listener();
  }

  /** Reads what this browser kept for it (draft, queue), once, after the page has mounted. */
  hydrate() {
    if (this.hydrated || typeof window === "undefined") return;
    this.hydrated = true;
    const stored = readChatDraft(this.storageId, version => { this.draftVersion = version; });
    let damagedQueue = false;
    const onDamage = () => { damagedQueue = true; };
    const queues = readQueues(onDamage);
    const storedQueue = queues?.[chatQueueKey(this.id, queues)];
    const hasQueue = this.state.queue.length > 0;
    const queue = hasQueue ? this.state.queue : Array.isArray(storedQueue) ? storedQueue.filter(validQueueEntry) : [];
    if (!hasQueue && storedQueue !== undefined && (!Array.isArray(storedQueue) || storedQueue.length !== queue.length)) onDamage();
    // Something written before this ran (a draft moved in) is newer than what was stored.
    const draft = this.hasDraft ? this.state.draft : this.restoredDraft(stored);
    const pending = this.id === DRAFT_CHAT ? [] : readSubmissions(this.id, onDamage).filter(item =>
      !queue.some(entry => entry.id === item.id && entry.held === "unconfirmed"));
    for (const item of pending) this.persistedQueue.set(item, queueVersion(item));
    if (!hasQueue) for (const item of queue) this.persistedQueue.set(item, queueVersion(item));
    const transferred = stored?.queueTransfer && queue.find(entry =>
      entry.held === "failed" && entry.queueTransfer === stored.queueTransfer && sameDraft(entry, stored));
    this.set({ draft: transferred && !this.hasDraft ? EMPTY_DRAFT : draft, damagedQueue,
      ...(this.isUnconfirmedUpdate(draft) && !this.state.sendingUpdate && { updateError: true }),
      queue: [...pending, ...queue.filter(entry => !pending.some(item => item.id === entry.id))] });
    if (transferred && !this.hasDraft) this.finishQueueEdit(transferred, draft);
    if (this.state.steering) this.checkUpdateReceipt(this.state.steering.records, this.state.steering.target);
  }

  private get storageId() { return this.id === DRAFT_CHAT ? null : this.id; }

  /** Recreate the receipt only from the exact stored draft. Keep it out of
   * the editable fields, so a later edit cannot inherit the old identity. */
  private restoredDraft(stored: ReturnType<typeof readChatDraft>): ComposerDraft {
    const draft = stored ? { text: stored.text, attachments: stored.attachments, workspaceReferences: stored.workspaceReferences,
      ...(stored.imageEdit !== undefined && { imageEdit: stored.imageEdit }) } : EMPTY_DRAFT;
    this.updateRequest = stored?.pendingUpdate ? { ...stored.pendingUpdate, draft } : undefined;
    return draft;
  }

  // --- the message box ------------------------------------------------------------------------

  /** Whether its history was ever read from the service: one made here, new, has nothing there to check against. */
  get historyRead() { return this.readOnce; }

  get hasDraft() { return this.state.draft.text.length > 0 || this.state.draft.attachments.length > 0; }
  get draftTypedHere() { return this.typedHere; }
  get restoredMessageId() { return this.restoredId; }

  get isDisposed() { return this.disposed; }
  get readingTurn() { return this.reconnecting || isAnswering(this.chat); }
  get uploading() { return !!this.state.uploading || !!this.state.attachingImageKey; }

  /** A pending file belongs to this composer even when a different one opens. */
  readonly holdUpload = createUploadLock((busy, attachingImageKey) => {
    this.set({ uploading: busy && !attachingImageKey, attachingImageKey });
    if (!busy) this.trimIfInactive();
  });

  private get inBackground() { return this.id !== active && kept.get(this.id)?.session === this; }

  private trimIfInactive() {
    if (!this.disposed && this.inBackground) openSession(active);
  }

  /** Direct tools and media publish messages outside the SDK stream. Protect
   * their placeholders from history refreshes and keep the owning instance. */
  holdDirectOperation(kind: DirectOperation) {
    if (this.disposed || this.state.directOperation || this.state.startingSend || this.state.regenerating || this.state.submitting
      || this.state.savingEditId || this.reconnecting || isAnswering(this.chat)) throw new HistoryUnavailableError();
    this.set({ directOperation: kind });
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.set({ directOperation: undefined });
      if (this.refreshAfterDirect) {
        this.refreshAfterDirect = false;
        void this.addNewTurns();
      }
      this.trimIfInactive();
    };
  }

  /** Keep the source draft reserved through first-send creation. It may still
   * contain the references being sent when the new conversation is displayed. */
  async beginDirect(kind: DirectOperation, resolveTarget: () => Promise<ConversationSession | undefined>) {
    const releaseSource = this.holdDirectOperation(kind);
    let releaseTarget: (() => void) | undefined;
    const finish = () => { releaseTarget?.(); releaseSource(); };
    try {
      const target = await resolveTarget();
      if (!target || this.disposed) throw new HistoryUnavailableError();
      if (target !== this) releaseTarget = target.holdDirectOperation(kind);
      await target.historyReady();
      if (target.isDisposed) throw new HistoryUnavailableError();
      return { target, finish };
    } catch (error) {
      finish();
      throw error;
    }
  }

  async loadCompaction(freed?: SessionState["freedByCompaction"]) {
    if (this.disposed || this.id === DRAFT_CHAT) return;
    const request = ++this.compactionRequest;
    if (freed) this.set({ freedByCompaction: freed });
    const compaction = await chatApi.conversationSummary(this.id).catch(() => undefined);
    if (!this.disposed && request === this.compactionRequest && compaction !== undefined) this.set({ compaction });
  }

  flushEdits() {
    this.draftEdits.flush();
    this.retryEdits.flush();
  }

  /** A different window may own the draft key now. Preserve our input
   * separately before leaving, without implicitly sending either version. */
  leaveComposer() {
    this.flushEdits();
    if (this.disposed) return false;
    if (!this.hasDraft && !this.state.directOperation && this.state.draft.imageEdit) this.set({ draft: EMPTY_DRAFT });
    const retry = this.retryId && this.state.queue.find(item => item.id === this.retryId && item.held === "failed");
    if (retry && !matchesQueueVersion(retry, this.persistedQueue.get(retry))) {
      // A failed write may now succeed at the hand-off. Recheck the old
      // version and never replace a concurrent edit.
      const replacement = { ...retry };
      if (!this.setQueue(queue => queue.map(item => item === retry ? replacement : item), undefined, retry)
        && this.queuedElsewhereWasChanged(retry)) {
        this.setQueue(queue => [{ ...retry, id: crypto.randomUUID() }, ...queue.filter(item => item !== retry)]);
      }
    }
    if (!this.state.draftStorageError || typeof window === "undefined" || !window.riaDesktop?.chatStorage?.edit) return true;
    if (this.hasDraft) {
      const item = { ...this.state.draft, id: crypto.randomUUID(), held: "failed" as const };
      if (!this.setQueue(queue => [item, ...queue], this.draftRelease()?.changes)) return false;
    } else if (this.conflictDraft) {
      const held = this.conflictDraft.current;
      if (held !== null && !this.heldRelease(held, { allowMissing: true })()) return false;
    } else if (!mutateChatStorage(storage => {
      // Retry a failed clear at hand-off, only against the version we saw.
      const live = draftSnapshot(storage, this.storageId);
      return live.current === this.draftVersion.current && live.legacy === (this.draftVersion.legacy ?? null)
        ? draftChanges(live, null) : [];
    })) {
      return false;
    }
    const stored = readChatDraft(this.storageId, version => { this.draftVersion = version; });
    this.conflictDraft = undefined;
    this.unsavedDraftBase = undefined;
    this.typedHere = false;
    this.restoredId = undefined;
    this.set({ draft: this.restoredDraft(stored), updateError: !!stored?.pendingUpdate, draftStorageError: false });
    // The version just read may belong to another window. It is available
    // for explicit recovery only, never for an automatic conversation move.
    return false;
  }

  /** What the user writes (or attaches); kept in this browser like any draft. */
  setDraft(change: ComposerDraft | ((current: ComposerDraft) => ComposerDraft), options: { typed?: boolean; restoredId?: string; persist?: boolean; storedValue?: string | null } = {}) {
    if (this.disposed) return;
    const previous = this.state.draft;
    let draft = typeof change === "function" ? change(previous) : change;
    if (draft.imageEdit !== undefined && draft.imageEdit === previous.imageEdit && draft.attachments !== previous.attachments) {
      draft = { ...draft, imageEdit: adjustImageEdit(draft.imageEdit, previous.attachments, draft.attachments) };
    }
    if (draft.text === previous.text && draft.attachments === previous.attachments && draft.workspaceReferences === previous.workspaceReferences) {
      if (draft.imageEdit === previous.imageEdit) return;
      // A selection in an otherwise empty composer is not a draft to store or transfer.
      if (!this.hasDraft) { this.set({ draft }); return; }
    }
    if (!this.state.sendingUpdate) this.updateRequest = undefined;
    if (options.typed !== false) this.typedHere = true;
    this.restoredId = options.restoredId;
    if (options.persist === false) {
      this.draftEdits.flush();
      this.conflictDraft = undefined;
      this.unsavedDraftBase = undefined;
      this.draftVersion = { current: options.storedValue ?? null };
      this.set({ draft, draftStorageError: false, updateError: false });
      return;
    }
    this.set({ draft, updateError: false });
    if (typeof window !== "undefined" && window.riaDesktop?.chatStorage?.edit) {
      if (this.conflictDraft) {
        this.saveConflictDraft(this.conflictDraft);
        return;
      }
      this.draftEdits.write("draft", this.id, this.draftVersion, draftValue(draft), (status, version) => {
        if (this.disposed) return;
        this.draftVersion = version;
        this.unsavedDraftBase = status === "saved" ? undefined : snapshotDraft(version) ?? EMPTY_DRAFT;
        if (status === "conflict" && this.hasDraft) {
          this.conflictDraft = { id: crypto.randomUUID(), current: null };
          this.saveConflictDraft(this.conflictDraft);
        } else if ((this.state.draftStorageError ?? false) !== (status !== "saved")) {
          this.set({ draftStorageError: status !== "saved" });
        }
      });
      return;
    }
    // An automatic edit (e.g. removing converted attachments) cannot claim
    // a newer browser draft written while the operation was in flight.
    // A draft arriving before hydration has no observed version yet.
    const expected = options.typed === false && (this.hydrated || previous !== EMPTY_DRAFT) ? this.draftVersion : undefined;
    const saved = this.hasDraft
      ? writeChatDraft(this.storageId, draft, version => { this.draftVersion = version; }, expected)
      : releaseStoredChatDraft(this.storageId, this.unsavedDraftBase ?? previous, expected)?.();
    if (saved) {
      this.unsavedDraftBase = undefined;
      if (!this.hasDraft) this.draftVersion = { current: null };
    } else this.unsavedDraftBase ??= previous;
    if (Boolean(this.state.draftStorageError) !== !saved) this.set({ draftStorageError: !saved });
  }

  /** A second window owns the shared draft. Continue autosaving this
   * window's text, as a non-sendable queue entry until the user leaves. */
  private saveConflictDraft(copy: { id: string; current: string | null }) {
    const value = this.hasDraft ? queueVersion({ ...this.state.draft, id: copy.id, held: "failed" }) : null;
    this.draftEdits.write("retry", this.id, copy, value, (status, version) => {
      copy.current = version.current;
      if (this.disposed || this.conflictDraft !== copy) return;
      if (status !== "conflict") {
        const issue = status === "failed" ? true : version.current === null ? false : "conflict";
        if (!issue) this.conflictDraft = undefined;
        if (this.state.draftStorageError !== issue) this.set({ draftStorageError: issue });
        return;
      }
      // A different window edited or removed the recovery entry. A fresh
      // identity may preserve our newer text but must never replace theirs.
      this.conflictDraft = undefined;
      if (this.hasDraft && version.current !== null) {
        this.conflictDraft = { id: crypto.randomUUID(), current: null };
        this.saveConflictDraft(this.conflictDraft);
      } else {
        this.set({ draftStorageError: this.hasDraft });
      }
    });
  }

  /** Empties the message box for a send, returning what it held. */
  takeDraft({ persist = true } = {}): ComposerDraft {
    const taken = this.state.draft;
    this.typedHere = false;
    this.setDraft(EMPTY_DRAFT, { typed: false, persist });
    return taken;
  }

  private draftRelease() {
    this.draftEdits.flush();
    if (this.conflictDraft) return this.conflictDraft.current ? this.heldRelease(this.conflictDraft.current) : undefined;
    const version = typeof window !== "undefined" && window.riaDesktop?.chatStorage?.edit ? this.draftVersion : undefined;
    return releaseStoredChatDraft(this.storageId, this.unsavedDraftBase ?? this.state.draft, version);
  }

  takeDraftForSubmission() {
    if (this.disposed || this.uploading || this.state.startingSend || this.isUnconfirmedUpdate(this.state.draft)) throw new HistoryUnavailableError();
    const original = this.draftRelease();
    if (!this.hasDraft || !window.riaDesktop?.chatStorage?.edit) return { draft: this.takeDraft({ persist: false }), release: original };
    // Creation and the submission lock can outlive this window. Reserve the
    // outgoing text as a non-sendable recovery entry before freeing its key
    // for new input. Only the exact reservation can become a pending send.
    const held = { ...this.state.draft, id: crypto.randomUUID(), held: "failed" as const };
    if (!writeQueue(this.id, [], [held], this.persistedQueue, original?.changes)) {
      // An unreadable queue must remain untouched. A fully persisted draft
      // can still transfer directly to its independent submission record.
      if (original && this.state.damagedQueue && !this.state.draftStorageError) {
        return { draft: this.takeDraft({ persist: false }), release: original };
      }
      throw new Error(t("chatState.storageUnavailable"));
    }
    const draft = this.takeDraft({ persist: false });
    return { draft, release: this.heldRelease(queueVersion(held)) };
  }

  private heldRelease(version: string, { allowMissing = false } = {}): DraftRelease {
    let completed = false;
    const changes = (storage: ChatStorage) => {
      if (completed) return [];
      const raw = storage.getItem(QUEUE_STORAGE_KEY);
      const queues = decodeQueues(raw);
      if (!queues) throw new Error("The reserved draft changed.");
      const key = chatQueueKey(this.id, queues);
      const items = queues[key];
      const index = Array.isArray(items) ? items.findIndex(item => matchesQueueVersion(item, version)) : -1;
      if (allowMissing && index < 0 && (items === undefined || Array.isArray(items))) return [];
      if (!items || index < 0) throw new Error("The reserved draft changed.");
      items.splice(index, 1);
      if (!items.length) delete queues[key];
      return [{ key: QUEUE_STORAGE_KEY, expected: raw, value: JSON.stringify(queues) }];
    };
    const committed = () => { completed = true; };
    const release = Object.assign(() => {
      if (completed) return true;
      const saved = mutateChatStorage(changes);
      if (saved) committed();
      return saved;
    }, { changes, committed });
    return release;
  }

  /** Keep both conversations' text when moving an explicitly typed new draft. */
  moveDraftTo(target: ConversationSession, explicit = false, { onlyIfEmpty = false } = {}) {
    if (this.disposed || !this.hasDraft || this === target || target.disposed) return false;
    if (this.isUnconfirmedUpdate(this.state.draft) || target.isUnconfirmedUpdate(target.state.draft)) return false;
    this.flushEdits();
    target.flushEdits();
    const draft = this.state.draft;
    const value = draftValue(draft);
    let replaced: QueuedMessage[];
    let snapshot: ReturnType<typeof draftSnapshot>;
    let source: ReturnType<typeof draftSnapshot>;
    let ownsSource: boolean;
    try {
      const storage = chatStorage();
      source = draftSnapshot(storage, this.storageId);
      const saved = snapshotDraft(source);
      const base = this.unsavedDraftBase ?? draft;
      ownsSource = saved ? sameDraft(saved, base) || sameDraft(saved, draft) : !base.text && !base.attachments.length;
      // Identical remaining attachments can belong to a newer edit in another window.
      if (source.current !== this.draftVersion.current || source.legacy !== (this.draftVersion.legacy ?? null)) ownsSource = false;
      if (!ownsSource && !explicit) return false;
      snapshot = draftSnapshot(storage, target.storageId);
      // A retry cannot move a newer draft from another window into the failed queue.
      if (onlyIfEmpty && (target.hasDraft || snapshot.current !== null || snapshot.legacy !== null)) return false;
      const existing = snapshotDraft(snapshot);
      if (existing?.pendingUpdate || saved?.pendingUpdate) return false;
      const otherDrafts = [existing, target.hasDraft ? target.state.draft : null].filter((item): item is ComposerDraft => item !== null && !sameDraft(item, draft));
      if (otherDrafts.length && ((!this.typedHere && !explicit) || !storage.atomic)) return false;
      replaced = otherDrafts.filter((item, index) => !otherDrafts.slice(0, index).some(other => sameDraft(other, item)))
        .map(({ text, attachments, workspaceReferences, imageEdit }) => ({ id: crypto.randomUUID(), text, attachments, workspaceReferences, imageEdit, held: "failed" }));
    } catch { return false; }
    const stored = target.setQueue(queue => replaced.length ? [...replaced, ...queue] : queue, storage => {
      const current = draftSnapshot(storage, target.storageId);
      if (current.current !== snapshot.current || current.legacy !== snapshot.legacy) return null;
      const liveSource = draftSnapshot(storage, this.storageId);
      if (liveSource.current !== source.current || liveSource.legacy !== source.legacy) return null;
      return [...draftChanges(current, value), ...(ownsSource ? draftChanges(source, null) : [])];
    });
    if (!stored) return false;
    target.setDraft(draft, { typed: this.typedHere, persist: false, storedValue: value });
    this.takeDraft({ persist: false });
    return true;
  }
  /** A send that did not reach the service: what it said goes back, unless something new was written meanwhile. */
  restoreDraft(draft: ComposerDraft, restoredId?: string) {
    if (this.disposed || this.hasDraft) return false;
    this.draftEdits.flush();
    const value = draftValue(draft);
    const committed = mutateChatStorage(storage => {
      const snapshot = draftSnapshot(storage, this.storageId);
      if (snapshotDraft(snapshot)) return null;
      return draftChanges(snapshot, value);
    });
    let storedValue = value;
    if (!committed) {
      storedValue = null;
      const shared = readChatDraft(this.storageId, version => { storedValue = version.current; });
      if (shared && (shared.pendingUpdate || !sameDraft(shared, draft))) return false;
    }
    this.setDraft(draft, { typed: false, restoredId, persist: false, storedValue });
    return true;
  }

  // --- queued messages ------------------------------------------------------------------------

  discardFailedEdit(id: string) {
    if (this.retryId === id) this.retryId = undefined;
    this.retryEdits.flush();
    return this.setQueue(queue => queue.filter(entry => entry.id !== id || entry.held !== "failed"));
  }

  updateFailedEdit(item: QueuedMessage, next: QueuedMessage, onFailure: (copyId?: string) => void) {
    if (this.disposed || item.held !== "failed" || next.id !== item.id || next.held !== "failed" || !this.state.queue.includes(item)) return;
    const change = (current: QueuedMessage[]) => current.map(entry => entry === item ? next : entry);
    // Persistence belongs to the session even if the editor has unmounted
    // by the time a conflict is delivered. Only an explicit discard opts out.
    const failed = (conflict: boolean) => {
      if (conflict) {
        const copy = { ...next, id: crypto.randomUUID() };
        if (this.setQueue(queue => [copy, ...queue.filter(entry => entry.id !== item.id)])) {
          onFailure(copy.id);
          return;
        }
      }
      onFailure();
    };
    if (typeof window === "undefined" || !window.riaDesktop?.chatStorage?.edit) {
      if (!this.setQueue(change, undefined, item)) failed(this.queuedElsewhereWasChanged(item));
      return;
    }
    if (this.retryId !== next.id) this.retryEdits.flush();
    this.retryId = next.id;
    const current = this.persistedQueue.get(item) ?? null;
    if (current !== null) this.persistedQueue.set(next, current);
    this.set({ queue: change(this.state.queue) });
    this.retryEdits.write("retry", this.id, { current }, queueVersion(next), (status, version) => {
      if (this.disposed || !this.state.queue.includes(next)) return;
      if (version.current !== null) this.persistedQueue.set(next, version.current);
      if (status !== "saved" && this.retryId === next.id) failed(status === "conflict");
    });
  }

  setQueue(change: (current: QueuedMessage[]) => QueuedMessage[], extra?: ExtraStorageChanges, required?: QueuedMessage) {
    if (this.disposed) return false;
    this.retryEdits.flush();
    const previous = this.state.queue;
    const queue = change(previous);
    if (queue === previous && !extra) return true;
    if (!writeQueue(this.id, previous, queue, this.persistedQueue, extra, required)) return false;
    this.set({ queue });
    return true;
  }

  queueDraft() {
    if (this.uploading || this.isUnconfirmedUpdate(this.state.draft)) return false;
    const draft = this.state.draft;
    if (draft.imageEdit === null || draft.imageEdit?.mask) return false;
    const release = this.draftRelease();
    const queued: QueuedMessage = { ...draft, id: crypto.randomUUID(), queuedMode: "chat", text: draft.text.trim(), attachments: [...draft.attachments] };
    if (release && !chatStorage().atomic) {
      // Until the draft is retired, no reader may treat this copy as sendable.
      const held = { ...queued, held: "failed" as const };
      if (!this.setQueue(current => [...current, held])) return false;
      if (!release()) {
        this.setQueue(current => current.filter(entry => entry !== held), undefined, held);
        return false;
      }
      this.takeDraft({ persist: false });
      return this.setQueue(current => current.map(entry => entry === held ? queued : entry), undefined, held);
    }
    if (!this.setQueue(current => [...current, queued], release?.changes)) return false;
    this.takeDraft({ persist: false });
    return true;
  }

  private finishQueueEdit(item: QueuedMessage, draft: ComposerDraft) {
    const value = draftValue({ ...draft, queueTransfer: item.queueTransfer });
    let storedValue = value;
    const stored = this.setQueue(queue => queue.filter(entry => entry !== item), storage => {
      const snapshot = draftSnapshot(storage, this.storageId);
      const existing = snapshotDraft(snapshot);
      if (existing) {
        if (!item.queueTransfer || existing.queueTransfer !== item.queueTransfer || !sameDraft(existing, draft)) return null;
        storedValue = snapshot.current;
        return draftChanges(snapshot, snapshot.current);
      }
      return draftChanges(snapshot, value);
    }, item);
    if (stored) { this.setDraft(draft, { persist: false, storedValue }); return true; }
    const shared = readChatDraft(this.storageId, version => { this.draftVersion = version; });
    if (!shared || (item.queueTransfer && item.queueTransfer === shared.queueTransfer)) return false;
    this.set({ draft: this.restoredDraft(shared), updateError: !!shared.pendingUpdate });
    return true;
  }

  /** Shared drafts may have changed since this window opened the conversation. */
  async editQueued(id: string) {
    return await withSubmissionLock(this.id, id, () => {
      let item = this.state.queue.find(entry => entry.id === id && entry.held !== "unconfirmed");
      if (!item || this.disposed || this.uploading || this.hasDraft) return true;
      if (this.queuedElsewhereWasChanged(item)) {
        this.set({ queue: this.state.queue.filter(entry => entry !== item) });
        return true;
      }
      const { text, attachments, workspaceReferences, imageEdit } = item;
      const draft = { text, attachments, workspaceReferences, ...(imageEdit !== undefined && { imageEdit }) };
      // localStorage cannot move two keys atomically. Disable automatic sending
      // before exposing an editable copy. Only the matching transfer may retire it.
      try {
        if (!item.queueTransfer && !chatStorage().atomic && !readChatDraft(this.storageId)) {
          const original = item;
          const held = { ...original, held: "failed" as const, queueTransfer: crypto.randomUUID() };
          if (!this.setQueue(queue => queue.map(entry => entry === original ? held : entry), storage =>
            snapshotDraft(draftSnapshot(storage, this.storageId)) ? null : [], original)) return false;
          item = held;
        }
      } catch { return false; }
      return this.finishQueueEdit(item, draft);
    });
  }

  queuedElsewhereWasChanged(item: QueuedMessage) {
    this.retryEdits.flush();
    if (!this.persistedQueue.has(item)) return false;
    // A browser may have written the receipt before retiring this exact queue version.
    if (item.held !== "unconfirmed" && storedSubmission(this.id, item.id)) return true;
    const queues = readQueues();
    if (!queues) return false;
    const stored = queues[chatQueueKey(this.id, queues)];
    return !Array.isArray(stored) || !stored.some(entry => matchesQueueVersion(entry, this.persistedQueue.get(item)));
  }

  /** A newer draft keeps the input. A refused message stays editable, never auto-sent.
   * The pending copy is removed only in the same transaction as its destination. */
  recoverDraft(id: string, draft: ComposerDraft, source?: DraftRelease) {
    if (this.disposed) return false;
    if (this.restoredId === id || this.state.queue.some(item => item.id === id && item.held === "failed")) return this.restoredId === id;
    const value = draftValue(draft);
    const pending = this.state.queue.find(item => item.id === id && item.held === "unconfirmed");
    if (!this.hasDraft) {
      const intoDraft = this.setQueue(queue => queue.filter(item => item.id !== id), storage => {
        const snapshot = draftSnapshot(storage, this.storageId);
        const existing = snapshotDraft(snapshot);
        if (existing && (existing.pendingUpdate || !sameDraft(existing, draft))) return null;
        const changes = draftChanges(snapshot, value);
        return [...changes, ...(source?.changes(storage).filter(change => !changes.some(other => other.key === change.key)) ?? [])];
      }, pending);
      if (intoDraft) {
        this.setDraft(draft, { typed: false, restoredId: id, persist: false, storedValue: value });
        return true;
      }
    }
    const failed: QueuedMessage = { ...draft, id, held: "failed" };
    const queued = this.setQueue(queue => [failed, ...queue.filter(item => item.id !== id)], source?.changes, pending);
    if (queued) source?.committed?.();
    if (!queued && !pending) {
      let storedValue: string | null = null;
      const shared = readChatDraft(this.storageId, version => { storedValue = version.current; });
      if (!this.hasDraft && (!shared || (!shared.pendingUpdate && sameDraft(shared, draft)))) {
        this.setDraft(draft, { typed: false, restoredId: id, persist: false, storedValue });
        return true;
      }
      this.set({ queue: [failed, ...this.state.queue.filter(item => item.id !== id)] });
    }
    return false;
  }
  /** An edited historical question has its own editor. Keep a refused copy in
   * the queue without replacing any composer text. */
  recoverDraftToQueue(id: string, draft: ComposerDraft) {
    if (this.disposed) return false;
    const existing = this.state.queue.find(item => item.id === id);
    if (existing?.held === "failed" && matchesQueueVersion(existing, this.persistedQueue.get(existing))) return true;
    const failed: QueuedMessage = { ...draft, id, held: "failed", recoverTo: "queue" };
    if (this.setQueue(queue => [failed, ...queue.filter(item => item.id !== id)], undefined, existing)) return true;
    if (!existing) this.set({ queue: [failed, ...this.state.queue] });
    return false;
  }
  // --- notices --------------------------------------------------------------------------------

  private noteNotice(notice: TurnNotice | { state: "running" }) {
    clearTimeout(this.noticeTimer);
    if (notice.state === "running") { this.set({ notice: null }); return; }
    if (notice.state === "retrying") {
      // A replay must not restart a provider's wait. Older services sent
      // only seconds, including fractional waits.
      const { retryAt } = notice;
      const remaining = retryAt !== undefined && Number.isSafeInteger(retryAt) ? retryAt - Date.now() : notice.seconds * 1000;
      if (remaining <= 0) { this.set({ notice: null }); return; }
      if (retryAt !== undefined) notice = { ...notice, seconds: Math.max(1, Math.round(remaining / 1000)) };
      this.noticeTimer = setTimeout(() => this.set({ notice: null }), remaining);
    }
    this.set({ notice });
  }

  // --- history --------------------------------------------------------------------------------

  /**
   * Reads the conversation's saved history. `quiet` is for a conversation shown
   * at once from what this window kept: it stays shown and usable while the
   * history is read, which then replaces it only if nothing happened in it
   * meanwhile and it is not answering (an answer being read is newer than
   * anything saved), and only where it differs. Resolves to the error, if the
   * read failed.
   */
  async loadHistory(options: { quiet?: boolean } = {}): Promise<{ error?: unknown }> {
    if (this.disposed || (this.state.directOperation && this.state.history === "ready")) return {};
    if (this.id === DRAFT_CHAT || this.state.regenerating || this.state.savingEditId) return {};
    const request = ++this.historyRequest;
    let recent: number | undefined;
    const currentPage = () => request === this.historyRequest && (recent === undefined || recent === this.recentRequest);
    const unsettled = this.unsettledRegeneration;
    const controller = unsettled ? new AbortController() : undefined;
    if (controller) {
      this.regenerationRead?.abort();
      this.regenerationRead = controller;
    }
    let before = this.chat.messages;
    this.olderInFlight = false;
    this.set({ loadingOlder: false, ...(options.quiet ? {} : { history: "loading" as const }) });
    try {
      for (const unresolved of this.state.queue) {
        if (unresolved.held !== "unconfirmed" || unresolved.id === this.state.submitting) continue;
        await withSubmissionLock(this.id, unresolved.id, async () => {
          if (request !== this.historyRequest || !this.state.queue.includes(unresolved)) return;
          const resolvedElsewhere = this.persistedQueue.has(unresolved) && storedSubmission(this.id, unresolved.id) === false;
          const saved = resolvedElsewhere || await this.isSaved(this.id, unresolved.id);
          if (request !== this.historyRequest || !this.state.queue.includes(unresolved)) return;
          if (!saved) {
            if (this.chat.messages === before && before.some(item => item.id === unresolved.id)) {
              this.chat.messages = before.filter(item => item.id !== unresolved.id);
              before = this.chat.messages;
            }
            const { text, attachments, workspaceReferences, imageEdit } = unresolved;
            const draft = { text, attachments, workspaceReferences, ...(imageEdit !== undefined && { imageEdit }) };
            if (unresolved.recoverTo === "queue") this.recoverDraftToQueue(unresolved.id, draft);
            else this.recoverDraft(unresolved.id, draft);
          } else this.setQueue(queue => queue.filter(item => item !== unresolved));
        });
        if (request !== this.historyRequest) return {};
      }
      // Queue recovery belongs to this opening. Once it finishes, share the
      // page sequence with turn refreshes so the newest request owns the suffix.
      recent = ++this.recentRequest;
      const payload = await this.readHistory(this.id, undefined, unsettled, controller?.signal);
      if (!currentPage()) return {};
      if (!Array.isArray(payload.data)) throw new HistoryUnavailableError();
      // A read that comes back after something happened here (an answer started, or one ended) is
      // older than what is shown. Asset URLs and the page cursor belong to
      // the same snapshot as the rows and must not be replaced independently.
      const current = this.chat.messages;
      const unchangedHere = (options.quiet ? sameMessageSuffix(before, current) : current === before)
        && !isAnswering(this.chat) && !this.state.submitting;
      if (unsettled && !unchangedHere) throw new HistoryUnavailableError();
      if (unchangedHere) {
        this.applyRecentHistory(payload, current, !!options.quiet);
      } else if (this.state.recoveringApprovalId && this.chat.lastMessage === before.at(-1) && !isAnswering(this.chat)) {
        // An older row changed while the decision was being restored. Never
        // put that row back from this read. Reconcile just the affected suffix.
        const mapped = mapStoredMessagesToUI(payload.data as Parameters<typeof mapStoredMessagesToUI>[0]);
        const index = mapped.uiMessages.findIndex(message => message.id === this.state.recoveringApprovalId);
        if (index < 0) throw new HistoryUnavailableError();
        const suffix = mapped.uiMessages.slice(index);
        this.chat.messages = [...this.chat.messages.slice(0, -1), ...suffix];
        this.checkSavedUpdates(suffix);
        const images = { ...this.state.images }, videos = { ...this.state.videos };
        for (const { id } of suffix) {
          if (Object.hasOwn(mapped.imageMap, id)) images[id] = mapped.imageMap[id]; else delete images[id];
          if (Object.hasOwn(mapped.videoMap, id)) videos[id] = mapped.videoMap[id]; else delete videos[id];
        }
        this.set({ images, videos, readThrough: payload.readThrough });
      }
      this.readOnce = true;
      if (unchangedHere && unsettled === this.unsettledRegeneration) this.unsettledRegeneration = undefined;
      this.set({ history: "ready", recoveringApprovalId: undefined });
      this.followNext();
      // A finish arriving during the initial load could not refresh history.
      if (this.announced?.failure?.after === recent) void this.addNewTurns();
      return {};
    } catch (error) {
      if (!currentPage()) return {};
      if (!options.quiet || unsettled || this.state.recoveringApprovalId) this.set({ history: "error" });
      return { error };
    } finally {
      if (controller && this.regenerationRead === controller) this.regenerationRead = undefined;
    }
  }

  /** The page of history before what is shown. */
  async loadOlder(): Promise<{ error?: unknown }> {
    const cursor = this.state.olderCursor;
    if (!cursor || this.olderInFlight || this.state.history !== "ready" || this.state.regenerating) return {};
    const request = this.historyRequest;
    const older = ++this.olderRequest;
    const currentPage = () => request === this.historyRequest && older === this.olderRequest;
    this.olderInFlight = true;
    this.set({ loadingOlder: true });
    try {
      const page = await this.readHistory(this.id, cursor);
      if (!currentPage()) return {};
      const mapped = mapStoredMessagesToUI((page.data ?? []) as Parameters<typeof mapStoredMessagesToUI>[0]);
      const current = this.chat.messages;
      const olderRows = mapped.uiMessages.filter(message => !current.some(item => item.id === message.id));
      this.chat.messages = [...olderRows, ...current];
      this.checkSavedUpdates(olderRows);
      this.set({ images: { ...mapped.imageMap, ...this.state.images }, videos: { ...mapped.videoMap, ...this.state.videos }, olderCursor: page.pageInfo?.nextCursor ?? null });
      return {};
    } catch (error) {
      return currentPage() ? { error } : {};
    } finally {
      if (currentPage()) { this.olderInFlight = false; this.set({ loadingOlder: false }); }
    }
  }

  // The reply can finish before the reader reconnects. Any newly loaded
  // history page can carry the only receipt for a lost POST response.
  private checkSavedUpdates(messages: UIMessage[]) {
    if (!this.updateRequest && !this.state.queue.some(item => item.steeringId)) return;
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      const records = (message.metadata as { steering?: SteeringSnapshot["records"] } | undefined)?.steering;
      if (records) this.checkUpdateReceipt(records);
    }
  }

  /** A full reload resets pagination, but local results still belong to
   * unchanged, unanswered prompts on the page that actually came back. */
  private applyRecentHistory(payload: Awaited<ReturnType<HistorySource>>, previous: UIMessage[], keepOlderPages = true) {
    if (!Array.isArray(payload.data)) throw new HistoryUnavailableError();
    const mapped = mapStoredMessagesToUI((payload.data ?? []) as Parameters<typeof mapStoredMessagesToUI>[0]);
    const cursor = payload.pageInfo?.nextCursor ?? null;
    const boundary = keepOlderPages && cursor && mapped.uiMessages.length ? previous.findIndex(message => message.id === mapped.uiMessages[0].id) : -1;
    const prefix = boundary > 0 ? previous.slice(0, boundary).filter(message => !unconfirmedResultFor(message)) : [];
    const current = this.chat.messages;
    const next = keepUnchanged(current, withUnconfirmedResults(previous, [...prefix, ...mapped.uiMessages]));
    const olderCursor = prefix.length ? this.state.olderCursor : cursor;
    if (next !== current || olderCursor !== this.state.olderCursor) {
      this.olderRequest++;
      this.olderInFlight = false;
    }
    if (next !== current) this.chat.messages = next;
    if (this.chat.error && current.length) {
      const question = mapped.uiMessages.slice().reverse().find(message => message.role === "user");
      const last = mapped.uiMessages.at(-1);
      const completed = last?.role === "assistant" && !(last.metadata as { interrupted?: boolean } | undefined)?.interrupted;
      if (question && !current.some(item => item.id === question.id)
        || completed && !current.some(item => item.id === last.id)) this.chat.clearError();
    }
    this.checkSavedUpdates(mapped.uiMessages);
    this.checkAnnouncedFailure(mapped.uiMessages.at(-1));
    const retainedIds = new Set(prefix.map(message => message.id));
    for (const message of next) if (unconfirmedResultFor(message)) retainedIds.add(message.id);
    this.set({
      images: { ...Object.fromEntries(Object.entries(this.state.images).filter(([id]) => retainedIds.has(id))), ...mapped.imageMap },
      videos: { ...Object.fromEntries(Object.entries(this.state.videos).filter(([id]) => retainedIds.has(id))), ...mapped.videoMap },
      readThrough: payload.readThrough,
      olderCursor,
      loadingOlder: this.olderInFlight,
    });
    return mapped;
  }

  /** An ordinary history refresh also reconciles a branch replaced in another window. */
  async addNewTurns() {
    // Another window or a task can finish an entire turn while a direct
    // result still owns a placeholder. Reconcile once that result settles.
    if (!this.disposed && this.state.directOperation) {
      this.refreshAfterDirect = true;
      return;
    }
    await this.readNewTurns(false);
  }

  private async readNewTurns(forReconnect: boolean): Promise<UIMessage | undefined> {
    const canRead = () => !this.disposed && !this.state.directOperation && this.state.history === "ready" && !isAnswering(this.chat) && !this.state.submitting
      && !this.state.regenerating && !this.state.savingEditId && !this.state.recoveringApprovalId && (!this.reconnecting || forReconnect);
    if (!canRead()) return;
    const recent = ++this.recentRequest;
    const history = this.historyRequest;
    const before = this.chat.messages;
    const payload = await this.readHistory(this.id, undefined, undefined, forReconnect ? this.reader.signal : undefined).catch(() => null);
    if (!payload || !Array.isArray(payload.data) || recent !== this.recentRequest || history !== this.historyRequest || !canRead()) return;
    const current = this.chat.messages;
    if (!sameMessageSuffix(before, current)) return;
    const mapped = this.applyRecentHistory(payload, current);

    if (!forReconnect) return;
    const saved = mapped.uiMessages.at(-1);
    const shown = this.chat.lastMessage;
    if (saved?.role !== "assistant" || shown?.id !== saved.id || messageRunId(shown) !== messageRunId(saved)) return;
    // A saved answer can land while the server is still draining its stream.
    // Use the saved copy, including when the window had only read part of it.
    if (JSON.stringify(shown) !== JSON.stringify(saved)) this.chat.messages = [...this.chat.messages.slice(0, -1), saved];
    return saved;
  }

  async saveUserEdit(original: UIMessage, edited: UIMessage, content: string, draft: ComposerDraft, expected: { initial: string; tailId: string }) {
    if (this.disposed || this.state.directOperation || this.state.startingSend || this.state.savingEditId || this.state.regenerating || this.state.submitting
      || this.state.history !== "ready" || this.reconnecting || isAnswering(this.chat)
      || !this.chat.messages.includes(original)) throw new HistoryUnavailableError();
    this.set({ savingEditId: original.id });
    // A local result belongs to the prompt as submitted. Hide it during
    // the optimistic edit and restore it only if that same prompt returns.
    const preview = this.chat.messages.find(item => unconfirmedResultFor(item) === original.id);
    let refresh = false;
    try {
      this.chat.messages = this.chat.messages.flatMap(item => item === preview ? [] : [item === original ? edited : item]);
      const { tailId, initial } = expected;
      const { historyRevision } = await chatApi.editMessage(this.id, original.id, content, tailId, initial);
      if (preview && !this.disposed) this.releaseAssets([preview.id]);
      // Older services can save an edit without issuing a revision.
      return Number.isSafeInteger(historyRevision) ? { historyRevision, tailId } : undefined;
    } catch (error) {
      if (!this.disposed && this.chat.messages.includes(edited)) {
        this.chat.messages = this.chat.messages.flatMap(item => item === edited ? (preview ? [original, preview] : [original]) : [item]);
      }
      if (!this.disposed) {
        // A lost response can follow a committed edit. Keep the exact input
        // for review before eviction and reconcile without replaying the PATCH.
        refresh = true;
        if (!this.recoverDraftToQueue(crypto.randomUUID(), draft)) throw new Error(t("chatState.storageUnavailable"));
        if (isConflictError(error) || isNotFoundError(error)) throw new Error(t("chatState.editConflict"));
      }
      throw error;
    } finally {
      this.set({ savingEditId: undefined });
      this.trimIfInactive();
      if (refresh && !this.disposed) void this.addNewTurns();
    }
  }

  /** The SDK removes the affected suffix optimistically. The service commits a
   * replacement only once the answer succeeds, so read the settled history
   * before any further request may use it. */
  async regenerate(options: Parameters<Chat<UIMessage>["regenerate"]>[0]) {
    await this.historyReady();
    if (this.disposed || this.state.directOperation || this.state.startingSend || this.state.savingEditId || this.state.regenerating || this.state.submitting || this.reconnecting || isAnswering(this.chat)) throw new HistoryUnavailableError();
    const previous = this.chat.messages;
    const reading = this.readSequence;
    this.historyRequest++;
    this.olderInFlight = false;
    this.set({ regenerating: true, loadingOlder: false });
    try {
      await this.chat.regenerate(options);
    } finally {
      if (!this.disposed) {
        await this.reconcileRegeneration(previous, this.readSequence !== reading ? this.turnId : null);
        this.followNext();
      }
    }
  }

  private async reconcileRegeneration(previous: UIMessage[], turnId: string | null) {
    this.unsettledRegeneration = turnId ?? undefined;
    const controller = new AbortController();
    this.regenerationRead = controller;
    try {
      const payload = await this.readHistory(this.id, undefined, this.unsettledRegeneration, controller.signal);
      if (!this.disposed) {
        this.applyRecentHistory(payload, previous);
        this.unsettledRegeneration = undefined;
      }
    } catch (error) {
      if (!this.disposed) {
        this.chat.messages = previous;
        this.set({ history: "error" });
      }
      throw error;
    } finally {
      if (this.regenerationRead === controller) this.regenerationRead = undefined;
      if (!this.disposed) this.set({ regenerating: false });
    }
  }

  private settleHistoryWaiters() {
    if (this.state.history !== "ready" && this.state.history !== "error") return;
    const failed = this.state.history === "error";
    for (const waiter of this.historyWaiters.splice(0)) {
      if (failed) waiter.reject(new HistoryUnavailableError()); else waiter.resolve();
    }
  }

  /** Until the history shown is the saved one: a send before that would be replaced by it. */
  private historyReady(): Promise<void> {
    if (this.disposed) return Promise.reject(new HistoryUnavailableError());
    if (this.state.history === "ready" && !this.unsettledRegeneration) return Promise.resolve();
    if (this.state.history === "ready") return Promise.reject(new HistoryUnavailableError());
    if (this.state.history === "error") return Promise.reject(new HistoryUnavailableError());
    if (this.state.history === "idle") void this.loadHistory();
    return new Promise((resolve, reject) => this.historyWaiters.push({ resolve, reject }));
  }

  // --- media ----------------------------------------------------------------------------------

  private releaseAssets(ids: string[]) {
    if (!ids.some(id => Object.hasOwn(this.state.images, id) || Object.hasOwn(this.state.videos, id))) return;
    const images = { ...this.state.images }, videos = { ...this.state.videos };
    for (const id of ids) { delete images[id]; delete videos[id]; }
    this.set({ images, videos });
  }

  removeDeletedMessage(id: string) {
    const removed = this.chat.messages.filter(item => item.id === id || unconfirmedResultFor(item) === id);
    this.chat.messages = this.chat.messages.filter(item => !removed.includes(item));
    this.releaseAssets(removed.map(item => item.id));
  }

  setImage(messageId: string, url: string) {
    this.set({ images: { ...this.state.images, [messageId]: url } });
  }

  // --- sending and following ------------------------------------------------------------------

  /** The wait belongs to the sending session, even when its view is gone. */
  holdSendStart(mode: true | "replan" = true) {
    if (this.disposed || this.state.startingSend || this.state.directOperation) throw new HistoryUnavailableError();
    this.set({ startingSend: mode });
    return () => {
      this.set({ startingSend: false });
      this.trimIfInactive();
    };
  }

  /** Only a refusal permits restoring a submitted message. A conflict never reached the service. */
  async send(message: UIMessage, options: Parameters<Chat<UIMessage>["sendMessage"]>[1], hooks: SendHooks = {}): Promise<SendResult> {
    const started = this.holdSendStart();
    try {
      await this.historyReady();
      if (this.state.regenerating) throw new HistoryUnavailableError();
      const unlock = await holdSubmissionLock(this.id, message.id);
      return this.sendLocked(message, options, hooks, unlock).finally(unlock);
    } finally { started(); }
  }

  private async sendLocked(message: UIMessage, options: Parameters<Chat<UIMessage>["sendMessage"]>[1], hooks: SendHooks, unlock: () => void): Promise<SendResult> {
    this.retryEdits.flush();
    if (hooks.shouldStart && !hooks.shouldStart()) return "superseded";
    if (this.disposed || this.state.directOperation || this.state.savingEditId || this.state.regenerating || this.state.history !== "ready" || this.reconnecting || isAnswering(this.chat)
      || this.submission || this.state.queue.some(item => item.held === "unconfirmed")) throw new HistoryUnavailableError();
    const { queued } = hooks;
    if (queued && (!this.state.queue.includes(queued) || this.queuedElsewhereWasChanged(queued))) {
      this.set({ queue: this.state.queue.filter(item => item !== queued) });
      await this.addNewTurns();
      return "conflict";
    }
    this.following = true;
    const id = message.id;
    let saved = false;
    let catchUp = false;
    // Persist the in-flight draft alongside the queue. A reload before the
    // receipt arrives checks this id, and never sends the entry automatically.
    const draft = hooks.draft ?? { text: message.parts.map(part => part.type === "text" ? part.text : "").join(""), attachments: [] };
    const pending: QueuedMessage = { ...draft, id, held: "unconfirmed", ...(hooks.recoverRefused === "queue" ? { recoverTo: "queue" as const } : {}) };
    const release = () => this.setQueue(queue => queue.filter(item => item !== pending));
    const confirm = () => {
      if (saved || this.disposed) return;
      saved = true;
      hooks.onSaved?.();
      release();
      unlock();
      this.set({ submitting: null });
    };
    this.submission = { id, confirm, unlock, refused: false, needsCatchUp: false };
    this.set({ submitting: id });
    try {
      if (!this.setQueue(queue => [pending, ...queue.filter(item => item !== queued)], hooks.sourceDraft?.changes, queued)) {
        if (!queued) throw new Error(t("chatState.storageUnavailable"));
        const held = { ...queued, ...draft, held: "failed" as const };
        const hold = (queue: QueuedMessage[]) => queue.map(item => item === queued ? held : item);
        if (!this.queuedElsewhereWasChanged(queued) && this.setQueue(hold, undefined, queued)) return "storage-error";
        if (this.queuedElsewhereWasChanged(queued)) {
          this.set({ queue: this.state.queue.filter(item => item !== queued) });
          return "conflict";
        }
        const version = this.persistedQueue.get(queued);
        if (version !== undefined) this.persistedQueue.set(held, version);
        this.set({ queue: hold(this.state.queue) });
        return "storage-error";
      }
      hooks.sourceDraft?.committed?.();
      hooks.onStarted?.(this.persistedQueue.has(pending));
      const sending = this.chat.sendMessage(message, options);
      const optimistic = this.chat.lastMessage;
      await sending;
      if (this.disposed) return saved ? "saved" : "unconfirmed";
      if (saved) {
        if (this.submission.needsCatchUp) {
          this.following = false;
          catchUp = true;
        }
        return "saved";
      }
      if (!this.submission.refused && refusedSubmission(this.chat.error?.message)?.id !== id) {
        // A status stream may open before the transaction commits. A dropped
        // connection, stop or server error alone says nothing about that write.
        let found: boolean;
        try { found = await this.isSaved(this.id, id); }
        catch {
          // Leave it held until the next history read can resolve it.
          return "unconfirmed";
        }
        if (this.disposed) return "unconfirmed";
        if (found) {
          // The original reader disconnected. A finish notice may have been
          // skipped during lookup, or the turn may still need a live reader.
          this.following = false;
          catchUp = true;
          confirm();
          return "saved";
        }
      }
      if (optimistic?.id === id) this.chat.messages = this.chat.messages.filter(item => item !== optimistic);
      if (hooks.recoverRefused === "queue") this.recoverDraftToQueue(id, draft);
      else if (hooks.recoverRefused || queued) this.recoverDraft(id, draft); else release();
      return "refused";
    } finally {
      this.submission = undefined;
      this.set({ submitting: null });
      if (catchUp) await this.addNewTurns();
      this.followNext();
    }
  }

  /** A cached session can miss both the end of one turn and the start of
   * the next. Suppress redundant GETs only within one continuous visit. */
  recheckAttachment() {
    if (!this.readingTurn) this.following = false;
  }

  /**
   * Keeps this window reading the turn the service runs here. `answering` is the
   * service's word for it. A turn this window is already reading (its own, or
   * one it attached to) is not attached to again, also not in the moment after
   * it ended while the service is still said to be answering.
   */
  follow(answering: boolean) {
    if (this.disposed || this.state.directOperation || this.state.startingSend) return;
    if (this.state.submitting || this.state.savingEditId || this.state.regenerating || this.state.recoveringApprovalId) return;
    if (isAnswering(this.chat)) { this.following = true; return; }
    if (!answering) { this.following = false; return; }
    if (this.state.history !== "ready" || this.following || this.reconnecting || this.state.connection) return;
    this.following = true;
    this.reconnecting = true;
    this.reader = new AbortController();
    this.trimIfInactive();
    if (this.disposed) return;
    this.earlyEnd = undefined;
    let retryOpening: (() => void) | undefined;
    // A turn this window did not start began with a message of its own (a task's prompt, RiA's notice
    // that sub-agents ended), saved before it answers. Read first, so the answer follows that message
    // instead of being added to the last answer shown.
    void this.readNewTurns(true).catch(() => undefined)
      .then(saved => {
        const runId = messageRunId(saved);
        if (!this.disposed && !isAnswering(this.chat)) return this.chat.resumeStream({ headers: runId ? { "x-ria-seen-run-id": runId } : undefined });
      })
      .finally(() => {
        this.reconnecting = false;
        const opening = this.openingRead;
        this.openingRead = undefined;
        this.earlyEnd = undefined;
        clearTimeout(this.noticeTimer);
        this.set({ attaching: false, notice: null, organizing: false, replayedTextLength: undefined });
        // The GET itself or its identity preamble can fail before a bound
        // reader exists. Offer a fresh attachment without looping on errors.
        if (!this.disposed && opening?.error) {
          this.turnId = null;
          if (this.chat.error === opening.error) this.chat.clearError();
          this.following = false;
          this.retryReader = () => {
            this.retryReader = undefined;
            this.set({ connection: undefined });
            this.follow(true);
          };
          if (opening?.retry) retryOpening = this.retryReader;
          this.set({ connection: "disconnected" });
        }
        const previous = this.replacedOnReconnect;
        this.replacedOnReconnect = undefined;
        if (previous && !this.disposed) {
          // Reconciliation restores the saved branch and marks history
          // unavailable on failure, just as for a local regeneration.
          return this.reconcileRegeneration(previous, this.turnId).catch(() => undefined);
        }
        // The turn can finish during the reconnect, before this window could read it.
        return this.addNewTurns();
      })
      .catch(() => { /* The next history read can recover an interrupted reconnect. */ })
      .finally(() => {
        if (this.nextTurn) this.followNext();
        else if (!this.disposed && retryOpening === this.retryReader) retryOpening?.();
      });
  }

  private checkUpdateReceipt(records: SteeringSnapshot["records"], target?: string) {
    const request = this.updateRequest;
    if (request && (!target || request.target === target) && records.some(record => record.id === request.id && record.text === request.draft.text.trim()))
      this.acceptUpdate(request);
    for (const item of this.state.queue) {
      if (item.held === "failed" && item.steeringId && (!target || item.steeringTarget === target)
        && records.some(record => record.id === item.steeringId && record.text === item.text.trim()))
        this.finishQueuedUpdate(item, true);
    }
  }

  private acceptUpdate(request: NonNullable<ConversationSession["updateRequest"]>) {
    if (this.disposed || this.updateRequest?.id !== request.id || this.updateRequest.target !== request.target) return;
    this.updateRequest = undefined;
    this.set({ sendingUpdate: !!this.state.sendingQueuedId, updateError: false });
    if (this.state.draft === request.draft) {
      // Text equality alone cannot distinguish a later edit in another
      // window. Retire only the stored version that carried this request.
      const release = releaseStoredChatDraft(this.storageId, request.draft, this.draftVersion);
      const failed = release && !release();
      this.setDraft(EMPTY_DRAFT, { typed: false, persist: false });
      if (failed) this.set({ draftStorageError: true });
    }
  }

  isUnconfirmedUpdate(draft: ComposerDraft, target?: string) {
    return this.updateRequest?.draft === draft && (!target || this.updateRequest.target === target);
  }

  private unconfirmedUpdate(request: NonNullable<ConversationSession["updateRequest"]>) {
    if (this.disposed || this.updateRequest !== request) return;
    if (this.state.draft !== request.draft) this.updateRequest = undefined;
    this.set({ sendingUpdate: !!this.state.sendingQueuedId, updateError: !!this.updateRequest });
  }

  private acceptsUpdate(target: string, draft: ComposerDraft) {
    const current = this.state.steering;
    return !this.disposed && isAnswering(this.chat) && current?.open && current.target === target
      && isTextDraft(draft) && canSteerText(current.records, draft.text);
  }

  async steer(target: string, draft: ComposerDraft) {
    if (this.state.draft !== draft || this.state.sendingUpdate || this.uploading || !this.acceptsUpdate(target, draft)) return;
    const retry = this.updateRequest?.draft === draft ? this.updateRequest : undefined;
    if (retry && retry.target !== target) return;
    const request = { target, draft, id: retry?.id ?? crypto.randomUUID() };
    this.draftEdits.flush();
    // Attach the request to the existing draft before posting. A refresh
    // can then reconcile it even if neither network receipt reached us.
    const value = draftValue({ ...draft, pendingUpdate: { target, id: request.id } });
    if (this.conflictDraft || !mutateChatStorage(storage => {
      const current = draftSnapshot(storage, this.storageId);
      if (current.current !== this.draftVersion.current || current.legacy !== (this.draftVersion.legacy ?? null)) return null;
      return draftChanges(current, value);
    })) {
      this.set({ draftStorageError: this.conflictDraft ? "conflict" : true, updateError: !!retry });
      return;
    }
    this.draftVersion = { current: value };
    this.unsavedDraftBase = undefined;
    this.updateRequest = request;
    this.set({ sendingUpdate: true, updateError: false, draftStorageError: false });
    if (await this.postUpdate(target, request.id, draft.text)) this.acceptUpdate(request);
    else this.unconfirmedUpdate(request);
  }

  private async postUpdate(target: string, id: string, text: string) {
    try {
      const response = await workspaceFetch("/api/chat/" + encodeURIComponent(this.id) + "/stream", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target, id, text }),
      });
      return response.ok;
    } catch { return false; }
  }

  private finishQueuedUpdate(item: QueuedMessage, accepted: boolean) {
    // Another reader may already have retired this version. Queue removals
    // match the stored version and keep a replacement made in that window.
    const removed = accepted && this.state.queue.includes(item)
      && this.setQueue(queue => queue.filter(entry => entry !== item));
    if (this.queuedPost?.item === item) {
      this.queuedPost.resolve(removed);
      this.queuedPost = undefined;
    }
  }

  async steerQueued(target: string, item: QueuedMessage): Promise<boolean> {
    const snapshot = this.state.steering;
    if (this.state.sendingUpdate || this.disposed || !isAnswering(this.chat) || !snapshot || snapshot.target !== target
      || !this.state.queue.includes(item) || !validQueueEntry(item) || !canSteerQueued(snapshot, item)) return false;
    const held = { ...item, held: "failed" as const, steeringTarget: target, steeringId: item.steeringId ?? crypto.randomUUID() };
    if (!validQueueEntry(held)) return false;
    this.set({ sendingUpdate: true, sendingQueuedId: item.id });
    try {
      return await withSubmissionLock(this.id, item.id, () => {
        if (this.disposed || !this.state.queue.includes(item)) return false;
        if (this.queuedElsewhereWasChanged(item)) {
          this.set({ queue: this.state.queue.filter(entry => entry !== item) });
          return false;
        }
        // Reserve the exact durable version before contacting the service.
        // Even a turn that closed while waiting for the lock must not turn
        // this explicit update into an automatic send on the next turn.
        const reserve = (queue: QueuedMessage[]) => queue.map(entry => entry === item ? held : entry);
        // A failed reservation leaves the original queue intact on disk and
        // in the window. No update was posted.
        if (!this.setQueue(reserve, undefined, item)) return false;
        if (!this.acceptsUpdate(target, held) || !this.state.queue.includes(held)) return false;
        // Either channel can confirm the update. A delayed HTTP response must
        // neither retain the lock nor settle a later attempt.
        const receipt = new Promise<boolean>(resolve => { this.queuedPost = { item: held, resolve }; });
        void this.postUpdate(target, held.steeringId, held.text).then(accepted => {
          if (this.disposed) return;
          if (!accepted) {
            if (this.queuedPost?.item === held) this.finishQueuedUpdate(held, false);
            return;
          }
          const matching = this.state.queue.find(entry => entry.id === held.id && entry.steeringId === held.steeringId &&
            entry.steeringTarget === held.steeringTarget && sameDraft(entry, held));
          if (matching) this.finishQueuedUpdate(matching, true);
        });
        return receipt;
      });
    } finally {
      if (!this.disposed) this.set({ sendingUpdate: false, sendingQueuedId: undefined });
    }
  }

  retryRead() {
    if (this.disposed) return;
    // The first GET may still be waiting for its headers or identity.
    // A recovery signal belongs to that attempt only, even if repeated.
    if (this.openingRead) this.openingRead.retry = true;
    else this.retryReader?.();
  }

  clearReadFailure() {
    if (this.announced?.failure) this.announced = undefined;
    this.set({ readFailure: undefined });
  }

  // The finish can arrive while an older history read is still in flight.
  // Verify it against a fresh page. A failed partial reply is still
  // evidence of the failure, but a success or replacement is not.
  private checkAnnouncedFailure(saved?: UIMessage) {
    const failure = this.announced?.failure;
    if (!failure || this.nextTurn || this.reconnecting || this.recentRequest <= failure.after) return;
    const metadata = saved?.metadata as { interrupted?: boolean; usageId?: string } | undefined;
    const partial = saved?.role === "assistant" && metadata?.interrupted && failure.usageId
      && (messageRunId(saved) ?? metadata.usageId) === failure.usageId;
    const question = partial ? this.chat.messages.at(-2) : saved;
    if (question?.role === "user" && question.id === failure.questionId && this.chat.lastMessage?.id === saved?.id) {
      this.set({ readFailure: failure.code });
    } else this.clearReadFailure();
  }

  private failedQuestion(end: TurnEnd) {
    if (end.outcome === "failed" && end.questionId) {
      return { questionId: end.questionId, usageId: end.usageId, code: end.errorCode ?? "INTERNAL_ERROR", after: this.recentRequest };
    }
  }

  // A failed turn with no output has no assistant row to rediscover. The
  // notice can precede the disconnect, interrupt a GET or follow its 204.
  private reconcileFailure() {
    if (this.announced || this.nextTurn || !this.missingResult || this.serviceEnd?.outcome !== "failed") return;
    const failure = this.failedQuestion(this.serviceEnd);
    if (this.turnId && failure) this.announced = { id: this.turnId, failure };
    else this.set({ readFailure: this.serviceEnd.errorCode ?? "INTERNAL_ERROR" });
  }

  private identifyTurn(turnId: string) {
    this.openingRead = undefined;
    this.turnId = turnId;
    if (this.nextTurn?.id === turnId) this.nextTurn = undefined;
    const announced = this.announced;
    if (announced?.id !== this.nextTurn?.id) this.announced = undefined;
    if (this.earlyEnd?.turnId === turnId) this.turnFinished(turnId, this.earlyEnd);
    else if (announced?.id === turnId && announced.failure) {
      this.turnFinished(turnId, { outcome: "failed", errorCode: announced.failure.code,
        questionId: announced.failure.questionId, usageId: announced.failure.usageId });
    }
    this.earlyEnd = undefined;
  }

  turnFinished(turnId?: string, { outcome, errorCode, questionId, usageId }: TurnEnd = {}) {
    if (this.disposed) return;
    const result = { outcome, errorCode, questionId, usageId };
    if (turnId && this.announced?.id === turnId && !this.announced.failure) {
      const failure = this.failedQuestion(result);
      this.announced = failure ? { id: turnId, failure } : undefined;
    }
    // The queued turn can finish while this window is still disconnected
    // from its predecessor. Its outcome belongs only to the queued turn.
    if (turnId && this.nextTurn?.id === turnId && this.turnId) {
      if (!this.nextTurn.finished) {
        this.nextTurn.finished = true;
        this.retryRead();
      }
      return;
    }
    if (!this.turnId) {
      if (turnId && this.reconnecting) this.earlyEnd = { turnId, ...result };
      this.retryRead();
      return;
    }
    if (turnId !== this.turnId || this.serviceEnd) return;
    this.serviceEnd = result;
    clearTimeout(this.noticeTimer);
    this.set({ notice: null, organizing: false });
    this.reconcileFailure();
    if (this.state.connection) this.reader.abort();
  }

  /** Names the turn this reader can stop, including the message that started it. */
  turnBinding() {
    return { turnId: this.turnId, messageId: this.requestMessageId, readSequence: this.readSequence };
  }

  /** DELETE may reach the server before POST. In that case the response
   * headers establish a reservation for this exact request. Never detach the
   * reader as a substitute for the service acknowledging cancellation. */
  async requestStop(binding: ReturnType<ConversationSession["turnBinding"]>) {
    if (!binding.turnId || this.readSequence !== binding.readSequence) return false;
    const opening = this.opening;
    if (await chatApi.stopTurn(this.id, binding)) {
      if (binding.readSequence === this.readSequence) this.retryRead();
      return true;
    }
    if (!opening || !await opening || this.readSequence !== binding.readSequence || !isAnswering(this.chat)) return false;
    return chatApi.stopTurn(this.id, binding);
  }

  /** The previous reader may still be draining when the service starts the next turn. */
  othersTurnStarted(turnId?: string) {
    if (this.disposed) return;
    const newTurn = turnId && turnId !== this.turnId && turnId !== this.nextTurn?.id && turnId !== this.announced?.id;
    if (newTurn || !turnId) {
      // A late finish of the previous reader no longer explains this page,
      // even if the next turn ends before a new attachment is made.
      this.missingResult = false;
      this.announced = turnId ? { id: turnId } : undefined;
      if (newTurn) this.chat.clearError();
      this.set({ readFailure: undefined });
    }
    if (isAnswering(this.chat) || this.reconnecting || this.state.regenerating || this.state.recoveringApprovalId || this.submission) {
      if (newTurn) this.nextTurn = { id: turnId, finished: false };
    } else this.following = false;
    // The event stream may have missed the previous finish. Wake the
    // reader bound to that turn before attaching to a different one.
    if (newTurn && (!this.inBackground || this.readingTurn)) this.retryRead();
  }

  private followNext() {
    if (!this.nextTurn || this.disposed || isAnswering(this.chat) || this.reconnecting) return;
    this.nextTurn = undefined;
    this.following = false;
    if (this.inBackground) return;
    // An attachment that failed before receiving an identity first has to
    // clear its disconnected state through the same retry as a manual read.
    if (this.state.connection === "disconnected") this.retryRead();
    else this.follow(true);
  }

  /** Stops reading here (the service goes on with the answer) and lets go of timers. */
  dispose() {
    // A reopened session owns the persisted queue and any outstanding receipt.
    // The evicted reader must never write its older queue back over it.
    this.leaveComposer();
    this.disposed = true;
    this.reader.abort();
    if (this.queuedPost) this.finishQueuedUpdate(this.queuedPost.item, false);
    this.regenerationRead?.abort();
    this.historyRequest++;
    clearTimeout(this.noticeTimer);
    if (isAnswering(this.chat)) void this.chat.stop();
    this.submission?.unlock();
    for (const waiter of this.historyWaiters.splice(0)) waiter.reject(new HistoryUnavailableError());
  }
}

// --- the sessions this window keeps ------------------------------------------------------------

/*
 * Switching away from a conversation that is answering does not stop reading
 * its answer: its session goes on taking the stream in the background, so
 * coming back shows the answer exactly where it has got to, still moving, with
 * nothing to load or replay. A conversation that is not answering is kept as
 * it was last seen, so going back to it is instant too; the page then checks
 * it against what is saved.
 *
 * Both are bounded. Each answer read in the background holds a connection to
 * the service, and a browser allows only a few per host (six, one of which the
 * conversation events already use), so at most BACKGROUND_READERS are read
 * while another conversation is open; past that the one looked at least
 * recently stops being read here and is read again from the service, merged,
 * when it is opened. The service holds every answer either way: leaving one
 * never stops it. Drafts and queues are kept in the browser, so letting a
 * session go loses neither.
 */

/** Answers read in the background while another conversation is open. */
const BACKGROUND_READERS = 2;
/** Conversations kept as last seen, not answering, for going back to them at once. */
const KEPT_IDLE = 6;

type Entry = { session: ConversationSession; seenAt: number };
const kept = new Map<string, Entry>();
let active: string | null = null;
let clock = 0;

/**
 * The session for a conversation, made with `make` when none is kept.
 * `reused` says it was already here: what it shows is what it showed before.
 * Only the browser keeps sessions; a server render makes one for the moment.
 */
export function sessionFor(id: string, make: () => ConversationSession): { session: ConversationSession; reused: boolean } {
  if (id === DRAFT_CHAT || typeof window === "undefined") return { session: make(), reused: false };
  const entry = kept.get(id);
  if (entry) { entry.seenAt = ++clock; return { session: entry.session, reused: true }; }
  const session = make();
  kept.set(id, { session, seenAt: ++clock });
  return { session, reused: false };
}

/** The session kept for a conversation, if this window keeps one. */
export function keptSession(id: string): ConversationSession | undefined {
  return kept.get(id)?.session;
}

/** The conversation open now (null: none), and whatever the others are kept to. */
export function openSession(id: string | null) {
  const previous = active;
  active = id === DRAFT_CHAT ? null : id;
  const selected = active && kept.get(active);
  if (selected) {
    selected.seenAt = ++clock;
    if (active !== previous) selected.session.recheckAttachment();
  }
  const others = [...kept.entries()].filter(([key]) => key !== active).sort((a, b) => b[1].seenAt - a[1].seenAt);
  let readers = 0, idle = 0;
  for (const [key, entry] of others) {
    const state = entry.session.getSnapshot();
    if (entry.session.uploading || state.savingEditId || state.directOperation || state.startingSend) continue;
    if (entry.session.readingTurn) {
      if (++readers <= BACKGROUND_READERS) continue;
      entry.session.dispose();
      kept.delete(key);
    } else if (++idle > KEPT_IDLE) {
      entry.session.dispose();
      kept.delete(key);
    }
  }
}

/** A conversation that is gone (deleted, archived): nothing of it is kept. */
export function forgetSession(id: string) {
  const entry = kept.get(id);
  if (!entry) return;
  kept.delete(id);
  entry.session.dispose();
}

/** For tests and diagnostics: which conversations are kept, and which of them are being read. */
export function keptSessions() {
  return [...kept.entries()].map(([id, entry]) => ({ id, answering: entry.session.readingTurn }));
}
