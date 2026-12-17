import { Chat } from "@ai-sdk/react";
import { lastAssistantMessageIsCompleteWithApprovalResponses, type ChatTransport, type UIMessage } from "ai";
import { chatApi, isSubmissionSaved } from "@/features/chat/api-client";
import { isApprovalRetained, refusedSubmission } from "@/lib/api-error-message";
import { clearChatDraft, readChatDraft, releaseStoredChatDraft, writeChatDraft } from "@/features/chat/draft";
import { mapStoredMessagesToUI, type TurnNotice, type UploadableFilePart } from "@/features/chat/page-utils";
import { completedChatFinish } from "@/lib/chat/finish-reason";
import { chatStorage } from "./chat-storage";
import { holdSubmissionLock, withSubmissionLock } from "./submission-lock";
import type { WorkspaceReference } from "@/lib/project-files/reference-schema";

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
export const DRAFT_CHAT = "draft";

/** A message written while its conversation was answering, waiting to be sent. */
export type QueuedMessage = ComposerDraft & { id: string; held?: "failed" | "unconfirmed" };
/** What the message box holds. */
export type ComposerDraft = { text: string; attachments: UploadableFilePart[]; workspaceReferences?: WorkspaceReference[] };
/** idle: not read yet; loading: the first read is under way; ready: read; error: could not be read. */
export type HistoryState = "idle" | "loading" | "ready" | "error";

export type SessionState = {
  history: HistoryState;
  olderCursor: string | null;
  loadingOlder: boolean;
  /** Waiting for a place, or the provider being retried: said until the turn moves on. */
  notice: TurnNotice | null;
  /** The service is folding older turns before it can answer. */
  organizing: boolean;
  draft: ComposerDraft;
  queue: QueuedMessage[];
  /** The SDK already appended this message, but the service has not confirmed it. */
  submitting: string | null;
  images: Record<string, string>;
  videos: Record<string, string>;
};

const EMPTY_DRAFT: ComposerDraft = { text: "", attachments: [] };
const QUEUE_STORAGE_KEY = "ria.chat.queue";
/** Enough to keep writing; the queue is not a place to park a backlog. */
export const MAX_QUEUED = 10;

function readQueues(): Record<string, QueuedMessage[]> | undefined {
  if (typeof window === "undefined") return;
  try {
    const value = JSON.parse(chatStorage().getItem(QUEUE_STORAGE_KEY) ?? "{}") as Record<string, QueuedMessage[]>;
    return value && typeof value === "object" ? value : {};
  } catch { return undefined; }
}
// Each window owns only the submissions it starts. Writing a stale snapshot of
// the shared queue must never replace another window's outstanding receipt.
const submissionPrefix = (chatId: string) => `ria.chat.submission.${encodeURIComponent(chatId)}/`;

function readSubmissions(chatId: string): QueuedMessage[] {
  const prefix = submissionPrefix(chatId);
  const pending: QueuedMessage[] = [];
  try {
    const storage = chatStorage();
    for (const key of storage.keys(prefix)) {
      try {
        const item = JSON.parse(storage.getItem(key) ?? "null");
        if (item?.held === "unconfirmed" && typeof item.id === "string" && key === prefix + item.id
          && typeof item.text === "string" && Array.isArray(item.attachments)) pending.push(item);
      } catch { /* One unreadable entry does not hide the others. */ }
    }
  } catch { /* Storage unavailable. */ }
  return pending;
}

function storedSubmission(chatId: string, id: string) {
  try {
    if (chatStorage().getItem(submissionPrefix(chatId) + id) !== null) return true;
    const queues = readQueues();
    if (!queues) return undefined;
    const inline = queues[chatId];
    return Array.isArray(inline) && inline.some(item => item?.id === id && item.held === "unconfirmed");
  } catch { return undefined; }
}

function writeQueue(chatId: string, previous: QueuedMessage[], queue: QueuedMessage[], persisted: WeakSet<QueuedMessage>) {
  if (typeof window === "undefined") return true;
  const prefix = submissionPrefix(chatId);
  const removed = previous.filter(item => item.held === "unconfirmed" && !queue.includes(item));
  for (const item of queue) {
    if (item.held !== "unconfirmed" || previous.includes(item)) continue;
    try {
      chatStorage().setItem(prefix + item.id, JSON.stringify(item));
      persisted.add(item);
    } catch {
      // A failed transfer cannot discard an already durable queue entry.
      if (previous.some(entry => entry.id === item.id && persisted.has(entry))) return false;
    }
  }
  const before = previous.filter(item => item.held !== "unconfirmed");
  const next = queue.filter(item => item.held !== "unconfirmed");
  const changed = before.length !== next.length || before.some((item, i) => item !== next[i]);
  if (!changed && !removed.length) return true;
  const queues = readQueues();
  if (!queues) return true;
  // Older builds stored pending entries inline. Retain them until checked.
  const stored = Array.isArray(queues[chatId]) ? queues[chatId] : [];
  const removedPendingIds = new Set(removed.map(item => item.id));
  const removedIds = new Set(before.filter(item => !next.some(entry => entry.id === item.id)).map(item => item.id));
  const retained = stored.filter(item => item && !(item.held === "unconfirmed" ? removedPendingIds.has(item.id)
    : removedIds.has(item.id) || (item.held === undefined && removedPendingIds.has(item.id))));
  // Apply this window's queue edits without restoring deleted entries or
  // dropping entries another window added after this one loaded.
  const additions = next.filter(item => !before.includes(item));
  const additionIds = new Set(additions.map(item => item.id));
  const kept = retained.filter(item => !additionIds.has(item.id));
  const updated = changed ? [...additions.filter(item => item.held === "failed"), ...kept,
    ...additions.filter(item => item.held !== "failed")] : retained;
  try {
    const storage = chatStorage();
    if (changed || retained.length !== stored.length) {
      if (updated.length) queues[chatId] = updated; else delete queues[chatId];
      storage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(queues));
      for (const item of additions) persisted.add(item);
    }
    // A leftover ready entry must be retired before its pending record or a
    // reloaded window could treat it as a new send.
    for (const item of removed) storage.removeItem(prefix + item.id);
  } catch { /* Kept for this visit only. */ }
  return true;
}

/** A send that could not go because the conversation's history could not be read. */
export class HistoryUnavailableError extends Error {
  constructor() { super("The conversation's history could not be read"); this.name = "HistoryUnavailableError"; }
}

export const isAnswering = (chat: Chat<UIMessage>) => chat.status === "submitted" || chat.status === "streaming";

function emptyAssistant(message: UIMessage) {
  return message.role === "assistant" && message.parts.every(part =>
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

/** Where the history is read from; the service's, unless a test gives another. */
export type HistorySource = (chatId: string, cursor?: string) => Promise<{ data?: unknown[]; pageInfo?: { nextCursor?: string | null } }>;

export class ConversationSession {
  readonly id: string;
  readonly chat: Chat<UIMessage>;
  private state: SessionState;
  private readonly listeners = new Set<() => void>();
  private readonly readHistory: HistorySource;
  private historyRequest = 0;
  private olderInFlight = false;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  private hydrated = false;
  private disposed = false;
  /** Typed in this visit (not only read back from storage): it moves with the user when the conversation is created. */
  private typedHere = false;
  private restoredId?: string;
  private readonly isSaved: typeof isSubmissionSaved;
  private submission?: { id: string; confirm: () => void; unlock: () => void; refused: boolean; needsCatchUp: boolean };
  private readonly persistedQueue = new WeakSet<QueuedMessage>();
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

  constructor(id: string, transport: ChatTransport<UIMessage>, options: { history?: HistoryState; readHistory?: HistorySource; isSaved?: typeof isSubmissionSaved } = {}) {
    this.id = id;
    this.readHistory = options.readHistory ?? ((chatId, cursor) => chatApi.listMessages(chatId, cursor));
    this.isSaved = options.isSaved ?? isSubmissionSaved;
    this.state = {
      history: options.history ?? (id === DRAFT_CHAT ? "ready" : "idle"),
      olderCursor: null, loadingOlder: false, notice: null, organizing: false,
      draft: EMPTY_DRAFT, queue: [], submitting: null, images: {}, videos: {},
    };
    const reading = (messageId: string | null, turnId: string | null) => {
      this.requestMessageId = messageId;
      this.turnId = turnId;
      this.readSequence++;
    };
    this.chat = new Chat<UIMessage>({
      id,
      transport: {
        sendMessages: async request => {
          const sent = request.messages.at(-1);
          const turnId = crypto.randomUUID();
          reading(sent?.id ?? null, turnId);
          const headers = new Headers(request.headers);
          headers.set("x-ria-turn-id", turnId);
          if (sent?.role === "user" && sent.id === this.submission?.id) {
            headers.set("x-ria-submission", `${this.id}.${sent.id}`);
          }
          try { return await transport.sendMessages({ ...request, headers }); }
          catch (error) {
            // Only an entry-point validation error establishes refusal without
            // an id. A stream error with the same code can come after a write.
            if (this.submission && sent?.id === this.submission.id && invalidRequest(error)) this.submission.refused = true;
            throw error;
          }
        },
        reconnectToStream: request => { reading(null, null); return transport.reconnectToStream(request); },
      },
      sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
      onData: part => {
        if (part.type === "data-submission-saved" && this.submission && part.data === this.submission.id) this.submission.confirm();
        if (part.type === "data-turn-identity" && typeof part.data === "string") this.turnId = part.data;
        if (part.type === "data-turn-status") this.noteNotice(part.data as TurnNotice | { state: "running" });
        if (part.type === "data-context-status") this.set({ organizing: (part.data as { organizing: boolean }).organizing });
      },
      onFinish: ({ messages, message, isAbort, isError, isDisconnect, finishReason }) => {
        const last = messages.at(-1);
        // A replayed receipt or a stream cut off before the reply can close
        // without either a finish chunk or an SDK network error.
        if (this.submission && (isDisconnect || (!isAbort && !isError && finishReason === undefined
          && last && (last.id === this.submission.id || emptyAssistant(last))))) this.submission.needsCatchUp = true;
        this.noteNotice({ state: "running" });
        this.set({ organizing: false });
        // A refused continuation never started. Restore the pending decision
        // after the SDK settles, without replacing the snapshot being read.
        if (isError && isApprovalRetained(this.chat.error?.message)) {
          void this.loadHistory({ quiet: true });
          return;
        }
        if (!last || last.id !== message.id || last.role !== "assistant") return;
        if (!emptyAssistant(last)) {
          // A server stop can close the reader without a finish chunk. Keep
          // that distinct from a successful finish even when text was written.
          if (last.parts.some(part => part.type.startsWith("tool-") || part.type === "dynamic-tool")) {
            const interrupted = isAbort || isError || isDisconnect || !completedChatFinish(finishReason);
            const metadata = last.metadata as { interrupted?: boolean } | undefined;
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
    const stored = readChatDraft(this.storageId);
    const storedQueue = this.id === DRAFT_CHAT ? [] : readQueues()?.[this.id];
    const hasQueue = this.state.queue.length > 0;
    const queue = hasQueue ? this.state.queue : Array.isArray(storedQueue) ? storedQueue.filter(item =>
      typeof item?.id === "string" && typeof item.text === "string" && Array.isArray(item.attachments)
      && (item.held === undefined || item.held === "failed" || item.held === "unconfirmed")) : [];
    // Something written before this ran (a draft moved in) is newer than what was stored.
    const draft = this.hasDraft ? this.state.draft : stored ? { text: stored.text, attachments: stored.attachments, workspaceReferences: stored.workspaceReferences } : EMPTY_DRAFT;
    const pending = this.id === DRAFT_CHAT ? [] : readSubmissions(this.id).filter(item =>
      !queue.some(entry => entry.id === item.id && entry.held === "unconfirmed"));
    for (const item of pending) this.persistedQueue.add(item);
    if (!hasQueue) for (const item of queue) this.persistedQueue.add(item);
    this.set({ draft, queue: [...pending, ...queue.filter(entry => !pending.some(item => item.id === entry.id))] });
  }

  private get storageId() { return this.id === DRAFT_CHAT ? null : this.id; }

  // --- the message box ------------------------------------------------------------------------

  /** Whether its history was ever read from the service: one made here, new, has nothing there to check against. */
  get historyRead() { return this.readOnce; }

  get hasDraft() { return this.state.draft.text.length > 0 || this.state.draft.attachments.length > 0; }
  get draftTypedHere() { return this.typedHere; }
  get restoredMessageId() { return this.restoredId; }

  /** What the user writes (or attaches); kept in this browser like any draft. */
  setDraft(change: ComposerDraft | ((current: ComposerDraft) => ComposerDraft), options: { typed?: boolean; restoredId?: string; persist?: boolean } = {}) {
    const draft = typeof change === "function" ? change(this.state.draft) : change;
    if (draft.text === this.state.draft.text && draft.attachments === this.state.draft.attachments && draft.workspaceReferences === this.state.draft.workspaceReferences) return;
    if (options.typed !== false) this.typedHere = true;
    this.restoredId = options.restoredId;
    this.set({ draft });
    if (options.persist === false) return;
    if (draft.text || draft.attachments.length) writeChatDraft(this.storageId, draft);
    else clearChatDraft(this.storageId);
  }

  /** Empties the message box for a send, returning what it held. */
  takeDraft({ persist = true } = {}): ComposerDraft {
    const taken = this.state.draft;
    this.typedHere = false;
    this.setDraft(EMPTY_DRAFT, { typed: false, persist });
    return taken;
  }

  takeDraftForSubmission() {
    const release = releaseStoredChatDraft(this.storageId, this.state.draft);
    return { draft: this.takeDraft({ persist: false }), release };
  }

  /** A send that did not reach the service: what it said goes back, unless something new was written meanwhile. */
  restoreDraft(draft: ComposerDraft, restoredId?: string) {
    if (this.hasDraft) return false;
    this.setDraft(draft, { typed: false, restoredId });
    return true;
  }

  // --- queued messages ------------------------------------------------------------------------

  setQueue(change: (current: QueuedMessage[]) => QueuedMessage[]) {
    const previous = this.state.queue;
    const queue = change(previous);
    if (queue === previous) return true;
    if (this.id !== DRAFT_CHAT && !writeQueue(this.id, previous, queue, this.persistedQueue)) return false;
    this.set({ queue });
    return true;
  }

  /** Shared drafts may have changed since this window opened the conversation. */
  async editQueued(id: string) {
    await withSubmissionLock(this.id, id, () => {
      const item = this.state.queue.find(entry => entry.id === id && entry.held !== "unconfirmed");
      if (!item || this.disposed || this.hasDraft) return;
      const shared = readChatDraft(this.storageId);
      if (shared) {
        const { text, attachments, workspaceReferences } = shared;
        this.set({ draft: { text, attachments, workspaceReferences } });
        return;
      }
      if (this.queuedElsewhereWasRemoved(item)) {
        this.setQueue(queue => queue.filter(entry => entry !== item));
        return;
      }
      const { text, attachments, workspaceReferences } = item;
      this.setDraft({ text, attachments, workspaceReferences });
      this.setQueue(queue => queue.filter(entry => entry !== item));
    });
  }

  private queuedElsewhereWasRemoved(item: QueuedMessage) {
    if (!this.persistedQueue.has(item)) return false;
    const queues = readQueues();
    if (!queues) return false;
    const stored = queues[this.id];
    return !Array.isArray(stored) || !stored.some(entry => entry?.id === item.id && entry.held === item.held);
  }

  /** A newer draft keeps the input. A refused message stays editable, never auto-sent. */
  recoverDraft(id: string, draft: ComposerDraft) {
    if (!readChatDraft(this.storageId) && this.restoreDraft(draft, id)) return true;
    this.setQueue(queue => [{ ...draft, id, held: "failed" }, ...queue.filter(item => item.id !== id)]);
    return false;
  }

  // --- notices --------------------------------------------------------------------------------

  private noteNotice(notice: TurnNotice | { state: "running" }) {
    clearTimeout(this.noticeTimer);
    if (notice.state === "running") { this.set({ notice: null }); return; }
    this.set({ notice });
    // A retry says how long it waits; after that the call is under way again.
    if (notice.state === "retrying") this.noticeTimer = setTimeout(() => this.set({ notice: null }), notice.seconds * 1000);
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
    if (this.id === DRAFT_CHAT) return {};
    const request = ++this.historyRequest;
    let before = this.chat.messages;
    this.olderInFlight = false;
    this.set({ olderCursor: null, loadingOlder: false, ...(options.quiet ? {} : { history: "loading" as const }) });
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
            const { text, attachments, workspaceReferences } = unresolved;
            this.recoverDraft(unresolved.id, { text, attachments, workspaceReferences });
          }
          this.setQueue(queue => queue.filter(item => item !== unresolved));
        });
        if (request !== this.historyRequest) return {};
      }
      const payload = await this.readHistory(this.id);
      if (request !== this.historyRequest) return {};
      const mapped = mapStoredMessagesToUI((payload.data ?? []) as Parameters<typeof mapStoredMessagesToUI>[0]);
      // A read that comes back after something happened here (an answer started, or one ended) is
      // older than what is shown: it never replaces it; the next read adds what is new.
      const unchangedHere = this.chat.messages === before && !isAnswering(this.chat) && !this.state.submitting;
      if (!options.quiet) { if (unchangedHere) this.chat.messages = mapped.uiMessages; }
      else if (unchangedHere) {
        const merged = keepUnchanged(before, mapped.uiMessages);
        if (merged !== before) this.chat.messages = merged;
      }
      this.readOnce = true;
      this.set({ images: mapped.imageMap, videos: mapped.videoMap, olderCursor: payload.pageInfo?.nextCursor ?? null, history: "ready" });
      return {};
    } catch (error) {
      if (request !== this.historyRequest) return {};
      if (!options.quiet) this.set({ history: "error" });
      return { error };
    }
  }

  /** The page of history before what is shown. */
  async loadOlder(): Promise<{ error?: unknown }> {
    const cursor = this.state.olderCursor;
    if (!cursor || this.olderInFlight || this.state.history !== "ready") return {};
    const request = this.historyRequest;
    this.olderInFlight = true;
    this.set({ loadingOlder: true });
    try {
      const page = await this.readHistory(this.id, cursor);
      if (request !== this.historyRequest) return {};
      const mapped = mapStoredMessagesToUI((page.data ?? []) as Parameters<typeof mapStoredMessagesToUI>[0]);
      const current = this.chat.messages;
      this.chat.messages = [...mapped.uiMessages.filter(message => !current.some(item => item.id === message.id)), ...current];
      this.set({ images: { ...mapped.imageMap, ...this.state.images }, videos: { ...mapped.videoMap, ...this.state.videos }, olderCursor: page.pageInfo?.nextCursor ?? null });
      return {};
    } catch (error) {
      return request === this.historyRequest ? { error } : {};
    } finally {
      if (request === this.historyRequest) { this.olderInFlight = false; this.set({ loadingOlder: false }); }
    }
  }

  /**
   * Adds what was written since it was read (a task's run, another window):
   * the turns after the last one shown (all of them when none is shown yet),
   * and the saved version of a message shown here that was updated elsewhere
   * (an approval answered in another window). Nothing while a turn is being
   * read here, and nothing from a read that something here has overtaken.
   */
  async addNewTurns() {
    await this.readNewTurns(false);
  }

  private async readNewTurns(forReconnect: boolean): Promise<string | undefined> {
    const canRead = () => !this.disposed && this.state.history === "ready" && !isAnswering(this.chat) && !this.state.submitting && (!this.reconnecting || forReconnect);
    if (!canRead()) return;
    const before = this.chat.messages;
    const payload = await this.readHistory(this.id).catch(() => null);
    if (!payload || !canRead()) return;
    const mapped = mapStoredMessagesToUI((payload.data ?? []) as Parameters<typeof mapStoredMessagesToUI>[0]);
    const current = this.chat.messages;
    // Something happened here while it was read (a turn started and ended): this read is older than that.
    if (current !== before) return;
    const known = new Set(current.map(message => message.id));
    let lastShared = -1;
    mapped.uiMessages.forEach((message, index) => { if (known.has(message.id)) lastShared = index; });
    if (!current.length) {
      // An empty conversation's first turn came from elsewhere (a task, another window).
      if (mapped.uiMessages.length) this.chat.messages = mapped.uiMessages;
    } else if (lastShared >= 0) {
      // Without a turn in common the page and the store disagree on more than new turns; it is left as it is.
      const saved = new Map(mapped.uiMessages.map(message => [message.id, message]));
      const updated = keepUnchanged(current, current.map(message => saved.get(message.id) ?? message));
      const added = mapped.uiMessages.slice(lastShared + 1).filter(message => !known.has(message.id));
      if (updated !== current || added.length) this.chat.messages = [...updated, ...added];
    }
    this.set({ images: { ...mapped.imageMap, ...this.state.images }, videos: { ...mapped.videoMap, ...this.state.videos } });

    if (!forReconnect) return;
    const saved = mapped.uiMessages.at(-1);
    const shown = this.chat.lastMessage;
    const savedRunId = (saved?.metadata as { runId?: string } | undefined)?.runId;
    if (saved?.role !== "assistant" || shown?.id !== saved.id || !savedRunId || (shown.metadata as { runId?: string } | undefined)?.runId !== savedRunId) return;
    // A saved answer can land while the server is still draining its stream.
    // Use the saved copy, including when the window had only read part of it.
    if (JSON.stringify(shown) !== JSON.stringify(saved)) this.chat.messages = [...this.chat.messages.slice(0, -1), saved];
    return savedRunId;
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
    if (this.state.history === "ready") return Promise.resolve();
    if (this.state.history === "error") return Promise.reject(new HistoryUnavailableError());
    if (this.state.history === "idle") void this.loadHistory();
    return new Promise((resolve, reject) => this.historyWaiters.push({ resolve, reject }));
  }

  // --- media ----------------------------------------------------------------------------------

  setAsset(kind: "image" | "video", messageId: string, url: string) {
    if (kind === "image") this.set({ images: { ...this.state.images, [messageId]: url } });
    else this.set({ videos: { ...this.state.videos, [messageId]: url } });
  }

  // --- sending and following ------------------------------------------------------------------

  /** Only a confirmed refusal returns true and permits the caller to restore the draft. */
  async send(message: UIMessage, options: Parameters<Chat<UIMessage>["sendMessage"]>[1], hooks: {
    onStarted?: (pendingPersisted: boolean) => void; onSaved?: () => void; draft?: ComposerDraft; queued?: QueuedMessage;
  } = {}): Promise<boolean> {
    await this.historyReady();
    const unlock = await holdSubmissionLock(this.id, message.id);
    try {
      return await this.sendLocked(message, options, hooks, unlock);
    } finally { unlock(); }
  }

  private async sendLocked(message: UIMessage, options: Parameters<Chat<UIMessage>["sendMessage"]>[1], hooks: {
    onStarted?: (pendingPersisted: boolean) => void; onSaved?: () => void; draft?: ComposerDraft; queued?: QueuedMessage;
  }, unlock: () => void): Promise<boolean> {
    if (this.disposed || this.submission || this.state.queue.some(item => item.held === "unconfirmed")) throw new HistoryUnavailableError();
    const { queued } = hooks;
    if (queued && (!this.state.queue.includes(queued) || this.queuedElsewhereWasRemoved(queued))) {
      this.setQueue(queue => queue.includes(queued) ? queue.filter(item => item !== queued) : queue);
      await this.addNewTurns();
      return false;
    }
    this.following = true;
    const id = message.id;
    let saved = false;
    let catchUp = false;
    // Persist the in-flight draft alongside the queue. A reload before the
    // receipt arrives checks this id, and never sends the entry automatically.
    const draft = hooks.draft ?? { text: message.parts.map(part => part.type === "text" ? part.text : "").join(""), attachments: [] };
    const pending: QueuedMessage = { ...draft, id, held: "unconfirmed" };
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
      if (!this.setQueue(queue => [pending, ...queue.filter(item => item !== queued)])) {
        this.setQueue(queue => queue.map(item => item === queued ? { ...item, held: "failed" } : item));
        return false;
      }
      hooks.onStarted?.(this.persistedQueue.has(pending));
      const sending = this.chat.sendMessage(message, options);
      const optimistic = this.chat.lastMessage;
      await sending;
      if (this.disposed) return false;
      if (saved) {
        if (this.submission.needsCatchUp) {
          this.following = false;
          catchUp = true;
        }
        return false;
      }
      if (!this.submission.refused && refusedSubmission(this.chat.error?.message)?.id !== id) {
        // A status stream may open before the transaction commits. A dropped
        // connection, stop or server error alone says nothing about that write.
        let found: boolean;
        try { found = await this.isSaved(this.id, id); }
        catch {
          // Leave it held until the next history read can resolve it.
          return false;
        }
        if (this.disposed) return false;
        if (found) {
          // The original reader disconnected. A finish notice may have been
          // skipped during lookup, or the turn may still need a live reader.
          this.following = false;
          catchUp = true;
          confirm();
          return false;
        }
      }
      if (optimistic?.id === id) this.chat.messages = this.chat.messages.filter(item => item !== optimistic);
      release();
      return true;
    } finally {
      this.submission = undefined;
      this.set({ submitting: null });
      if (catchUp) await this.addNewTurns();
    }
  }

  /**
   * Keeps this window reading the turn the service runs here. `answering` is the
   * service's word for it. A turn this window is already reading (its own, or
   * one it attached to) is not attached to again, also not in the moment after
   * it ended while the service is still said to be answering.
   */
  follow(answering: boolean) {
    if (this.state.submitting) return;
    if (isAnswering(this.chat)) { this.following = true; return; }
    if (!answering) { this.following = false; return; }
    if (this.state.history !== "ready" || this.following || this.reconnecting) return;
    this.following = true;
    this.reconnecting = true;
    // A turn this window did not start began with a message of its own (a task's prompt, RiA's notice
    // that sub-agents ended), saved before it answers. Read first, so the answer follows that message
    // instead of being added to the last answer shown.
    void this.readNewTurns(true).catch(() => undefined)
      .then(runId => {
        if (!isAnswering(this.chat)) return this.chat.resumeStream({ headers: runId ? { "x-ria-seen-run-id": runId } : undefined });
      })
      .finally(() => {
        this.reconnecting = false;
        // The turn can finish during the reconnect, before this window could read it.
        return this.addNewTurns();
      })
      .catch(() => { /* The next history read can recover an interrupted reconnect. */ });
  }

  /**
   * Names the turn being read here, for a stop meant for it alone: the run its answer belongs to, once
   * the answer has said, and the last message of the request that started it.
   */
  turnBinding() {
    return { turnId: this.turnId, messageId: this.requestMessageId, readSequence: this.readSequence };
  }

  /**
   * Stops reading here the turn a stop was meant for, when the service had none to stop: only while
   * this window still reads that same request, so a late stop never ends the next one.
   */
  stopReading(binding: { readSequence: number }) {
    if (!isAnswering(this.chat) || this.readSequence !== binding.readSequence) return false;
    void this.chat.stop();
    return true;
  }

  /** A turn someone else started here, heard while this window was not reading one: it is new, so it can be followed. */
  othersTurnStarted() {
    if (!isAnswering(this.chat)) this.following = false;
  }

  /** Stops reading here (the service goes on with the answer) and lets go of timers. */
  dispose() {
    // A reopened session owns the persisted queue and any outstanding receipt.
    // The evicted reader must never write its older queue back over it.
    this.disposed = true;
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
  active = id === DRAFT_CHAT ? null : id;
  if (active) { const entry = kept.get(active); if (entry) entry.seenAt = ++clock; }
  const others = [...kept.entries()].filter(([key]) => key !== active).sort((a, b) => b[1].seenAt - a[1].seenAt);
  let readers = 0, idle = 0;
  for (const [key, entry] of others) {
    if (isAnswering(entry.session.chat)) {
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
  return [...kept.entries()].map(([id, entry]) => ({ id, answering: isAnswering(entry.session.chat) }));
}
