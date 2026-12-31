import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { DRAFT_MAX_AGE_MS, NEW_CONVERSATION_DRAFT, chatQueueKey, hasReadableReferences, isStoredAttachment, isStoredSteering } from "./chat-draft-policy";

const QUEUE_KEY = "ria.chat.queue";
const DRAFT_KEY = /^(?:ria|private-ai)\.chat\.draft\.(?:[A-Za-z0-9_-]{1,200}|:new)$/;
const SUBMISSION_KEY = /^ria\.chat\.submission\.([A-Za-z0-9_-]{1,200})\/[A-Za-z0-9_-]{1,200}$/;
const SUBMISSION_PREFIX = /^ria\.chat\.submission\.[A-Za-z0-9_-]{1,200}\/$/;
const VERSION = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\//;
const STORAGE_BYTES = 5 * 1024 * 1024;

export type ChatStorageChange = { key: string; expected: string | null; value: string | null };
export type LegacyChatStorageEntry = { key: string; value: string };
export type ChatStorageOperation = "getItem" | "setItem" | "removeItem" | "keys" | "compareAndSet" | "importLegacy" | "flushEdits";
export type ChatStorageReply<T> = { ok: true; value: T } | { ok: false };
export type ComposerEdit = {
  kind: "draft" | "retry";
  prefix?: string;
  chatId: string;
  expected: string | null;
  legacy?: string | null;
  value: string | null;
  ticket: string;
  after?: string;
};
export type EditReceipt = { status: "saved" | "failed" | "conflict"; saved?: string };

type PendingEdit = {
  owner: number;
  edit: ComposerEdit;
  resolve: (receipt: EditReceipt) => void;
  result: Promise<EditReceipt>;
};

export const editSignal = { waiting: 0, saved: 1, conflict: 2, failed: 3 } as const;
export type EditWork = { edit?: ComposerEdit; signal: Int32Array };
export function createChatStorageWorker(file: string) {
  return new Worker(join(__dirname, "chat-storage-worker.js"), { workerData: file });
}

const workerDeadlineMs = 5_000;
function completed(signal: Int32Array, deadline: number) {
  const remaining = Math.max(0, deadline - performance.now());
  return Atomics.wait(signal, 0, editSignal.waiting, remaining) !== "timed-out";
}

export function isLegacyChatStorageKey(key: unknown): key is string {
  return typeof key === "string" && (key === QUEUE_KEY || DRAFT_KEY.test(key) || SUBMISSION_KEY.test(key));
}

export function isChatStorageKey(key: unknown): key is string {
  if (typeof key !== "string") return false;
  const local = key.replace(VERSION, "");
  return isLegacyChatStorageKey(local) || local === "ria.chat.damaged-queue";
}

function assertKey(key: unknown): asserts key is string {
  if (!isChatStorageKey(key)) {
    throw new Error("Invalid desktop chat storage key.");
  }
}

function assertValue(value: unknown): asserts value is string | null {
  if (value !== null && (typeof value !== "string" || value.length * 2 > STORAGE_BYTES)) {
    throw new Error("Desktop chat storage entry exceeds its size limit or is invalid.");
  }
}

function assertChanges(entries: unknown): asserts entries is ChatStorageChange[] {
  if (!Array.isArray(entries)) throw new Error("Invalid desktop chat storage entries.");
  const keys = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") throw new Error("Invalid desktop chat storage entry.");
    assertKey(entry.key);
    if (keys.has(entry.key)) throw new Error("Duplicate desktop chat storage key.");
    keys.add(entry.key);
    assertValue(entry.value);
    assertValue(entry.expected);
  }
}

const fingerprint = (value: string) => createHash("sha256").update(value, "utf16le").digest("hex");
const queueRecord = (chatId: string, id: string) => `queue:${fingerprint(JSON.stringify([chatId, id]))}`;
type QueuedItem = { id: string; text: string; attachments: unknown[]; held?: "failed" | "unconfirmed"; [key: string]: unknown };
function validQueuedItem(item: unknown): item is QueuedItem {
  if (!item || typeof item !== "object") return false;
  const candidate = item as Partial<QueuedItem>;
  return typeof candidate.id === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(candidate.id)
    && typeof candidate.text === "string" && Array.isArray(candidate.attachments) && candidate.attachments.every(isStoredAttachment)
    && hasReadableReferences(candidate.workspaceReferences)
    && ((candidate.steeringTarget === undefined && candidate.steeringId === undefined)
      || (candidate.held === "failed" && isStoredSteering(candidate.steeringTarget, candidate.steeringId, candidate.text)))
    && (candidate.held === undefined || candidate.held === "failed" || candidate.held === "unconfirmed");
}

function readSubmission(key: string, raw: string | null) {
  if (raw === null) return;
  try {
    const item: unknown = JSON.parse(raw);
    if (validQueuedItem(item) && item.held === "unconfirmed" && key.endsWith(`/${item.id}`)) return item;
  } catch { /* An unreadable receipt cannot stand in for a queued version. */ }
}

function sameQueuedContent(left: QueuedItem, right: QueuedItem) {
  return left.text === right.text && left.steeringId === right.steeringId
    && left.steeringTarget === right.steeringTarget && left.queueTransfer === right.queueTransfer
    && isDeepStrictEqual(left.attachments, right.attachments)
    && isDeepStrictEqual(left.imageEdit, right.imageEdit)
    && isDeepStrictEqual(left.workspaceReferences ?? [], right.workspaceReferences ?? []);
}

// Only the receipt can use the original id for reconciliation with the
// service. A distinct edit must survive either outcome without auto-sending.
function recoverQueuedVersion(item: QueuedItem, receipt: QueuedItem): QueuedItem | null {
  if (sameQueuedContent(item, receipt)) return null;
  return { ...item, id: randomUUID(), held: "failed" };
}

function queueObject(raw: string | null): object {
  const value: unknown = raw === null ? {} : JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid stored message queue.");
  return value;
}

function draftContent(raw: string) {
  const parsed = JSON.parse(raw);
  const pending = parsed?.pendingUpdate;
  if (typeof parsed?.text !== "string" || !Array.isArray(parsed.attachments) || !parsed.attachments.every(isStoredAttachment)
    || !hasReadableReferences(parsed.workspaceReferences)
    || (pending !== undefined && !isStoredSteering(pending?.target, pending?.id, parsed.text))
    || typeof parsed.updatedAt !== "number" || !Number.isFinite(parsed.updatedAt)) throw new Error("Invalid stored draft.");
  if (Date.now() - parsed.updatedAt > DRAFT_MAX_AGE_MS || (!parsed.text && !parsed.attachments.length)) return null;
  return { text: parsed.text, attachments: parsed.attachments, workspaceReferences: parsed.workspaceReferences,
    ...(parsed.imageEdit !== undefined && { imageEdit: parsed.imageEdit }),
    ...(pending ? { steeringTarget: pending.target, steeringId: pending.id } : {}) };
}

/** Preserves composer state across desktop launches, which use different web origins. */
export class DesktopChatStorage {
  private database: DatabaseSync | undefined;
  private readonly queue: PendingEdit[] = [];
  private scheduled?: NodeJS.Immediate;
  private worker?: Worker;
  private running?: { pending: PendingEdit; signal: Int32Array; timeout: NodeJS.Timeout };
  private stopping?: Worker;
  // Only opaque tickets are kept. A sender waiting for a synchronous transfer
  // can observe a COMMIT before the corresponding Promise reaches its page.
  private readonly receipts = new Map<string, EditReceipt>();

  constructor(private readonly file: string, private readonly spawn?: typeof createChatStorageWorker) {}

  /** Accept edits immediately, even if the page disappears before the reply.
   * Only an uninterrupted chain from the same window can share a COMMIT. */
  edit(owner: number, input: unknown): Promise<EditReceipt> {
    const next = input as ComposerEdit;
    if (!next || (next.kind !== "draft" && next.kind !== "retry")
      || (next.prefix !== undefined && (typeof next.prefix !== "string" || next.prefix.replace(VERSION, "") !== ""))
      || typeof next.chatId !== "string" || !/^(?:[A-Za-z0-9_-]{1,200}|:new)$/.test(next.chatId)
      || typeof next.ticket !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(next.ticket)
      || (next.after !== undefined && (typeof next.after !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(next.after)))) {
      throw new Error("Invalid desktop edit.");
    }
    const previous = this.queue.at(-1);
    if (previous && previous.owner === owner && next.after === previous.edit.ticket
      && next.prefix === previous.edit.prefix && next.kind === previous.edit.kind && next.chatId === previous.edit.chatId
      && next.expected === previous.edit.value && next.legacy == null) {
      previous.edit.value = next.value;
      previous.edit.ticket = next.ticket;
      return previous.result;
    }
    if (this.stopping || this.queue.length >= 16) return Promise.resolve({ status: "failed" });
    let resolve!: PendingEdit["resolve"];
    const result = new Promise<EditReceipt>(settle => { resolve = settle; });
    this.queue.push({ owner, edit: { ...next }, resolve, result });
    if (this.spawn) this.dispatch();
    else this.scheduled ??= setImmediate(() => this.flushEdits());
    return result;
  }

  private settle({ owner, edit, resolve }: PendingEdit, signal: number) {
    const before = edit.after ? this.receipts.get(`${owner}:${edit.after}`) : undefined;
    const receipt: EditReceipt = signal === editSignal.saved ? { status: "saved", saved: edit.ticket }
      : { status: signal === editSignal.conflict ? "conflict" : "failed", saved: before?.saved };
    this.receipts.set(`${owner}:${edit.ticket}`, receipt);
    if (this.receipts.size > 128) this.receipts.delete(this.receipts.keys().next().value!);
    resolve(receipt);
  }

  private startWorker() {
    const worker = this.spawn!(this.file);
    worker.on("message", (ticket: unknown) => {
      if (worker !== this.worker || !this.running || ticket !== this.running.pending.edit.ticket) return;
      if (this.finishRunning()) this.dispatch();
    });
    worker.once("error", () => this.stopFailedWorker(worker));
    worker.once("exit", () => {
      if (worker === this.worker) this.stopFailedWorker(worker);
      if (worker === this.stopping) this.stopping = undefined;
    });
    this.worker = worker;
    return worker;
  }

  private finishRunning() {
    const task = this.running;
    if (!task) return false;
    const result = Atomics.load(task.signal, 0);
    if (result === editSignal.waiting) return false;
    this.running = undefined;
    clearTimeout(task.timeout);
    this.settle(task.pending, result);
    return true;
  }

  /** A timed-out write might still be inside SQLite. Refuse all access until
   * its thread exits, so a late COMMIT cannot follow a newer operation. */
  private stopFailedWorker(worker: Worker) {
    if (worker !== this.worker) return;
    this.worker = undefined;
    this.stopping = worker;
    if (!this.finishRunning() && this.running) {
      clearTimeout(this.running.timeout);
      this.settle(this.running.pending, editSignal.failed);
      this.running = undefined;
    }
    for (const pending of this.queue.splice(0)) this.settle(pending, editSignal.failed);
    void worker.terminate();
  }

  private dispatch() {
    while (this.queue.length && !this.running) {
      const pending = this.queue.shift()!;
      const { edit, owner } = pending;
      const before = edit.after ? this.receipts.get(`${owner}:${edit.after}`) : undefined;
      // A failed clear, in particular, cannot authorize a later write based
      // on the assumption that the record is now empty.
      if (edit.after && before?.status !== "saved") {
        this.settle(pending, before?.status === "conflict" ? editSignal.conflict : editSignal.failed);
        continue;
      }
      try {
        if (!this.spawn) {
          this.settle(pending, this.applyEdit(edit) ? editSignal.saved : editSignal.conflict);
          continue;
        }
        assertValue(edit.expected);
        assertValue(edit.value);
        assertValue(edit.legacy ?? null);
        const worker = this.worker ?? this.startWorker();
        const signal = new Int32Array(new SharedArrayBuffer(4));
        worker.postMessage({ edit, signal } satisfies EditWork);
        const timeout = setTimeout(() => {
          // A busy main loop may have delayed only the notification.
          if (this.finishRunning()) this.dispatch();
          else this.stopFailedWorker(worker);
        }, workerDeadlineMs);
        this.running = { pending, signal, timeout };
      } catch {
        this.settle(pending, editSignal.failed);
      }
    }
  }

  flushEdits(owner?: number, ticket?: string): EditReceipt {
    clearImmediate(this.scheduled);
    this.scheduled = undefined;
    const deadline = performance.now() + workerDeadlineMs;
    this.dispatch();
    while (this.running) {
      if (!completed(this.running.signal, deadline)) {
        this.stopFailedWorker(this.worker!);
        break;
      }
      this.finishRunning();
      this.dispatch();
    }
    if (this.stopping) throw new Error("Desktop chat storage is unavailable.");
    return this.receipts.get(`${owner}:${ticket}`) ?? { status: "failed" };
  }

  applyEdit({ kind, chatId, expected, legacy, value, prefix = "" }: ComposerEdit) {
    if (kind === "draft") return this.compareAndSet([
      { key: prefix + "ria.chat.draft." + chatId, expected, value },
      { key: prefix + "private-ai.chat.draft." + chatId, expected: legacy ?? null, value: null },
    ]);
    assertValue(expected);
    assertValue(value);
    // A local draft that lost a version race is held separately. Clearing
    // that composer may retire only its own exact held version.
    if (value === null && expected === null) return true;
    const item = JSON.parse(value ?? expected ?? "null");
    if (!validQueuedItem(item) || item.held !== "failed") throw new Error("Invalid failed edit.");
    return this.transaction(database => {
      const raw = this.getItem(prefix + QUEUE_KEY);
      const queues = queueObject(raw) as Record<string, unknown[]>;
      if (chatId !== NEW_CONVERSATION_DRAFT && this.getItem(prefix + `ria.chat.submission.${chatId}/${item.id}`) !== null) return false;
      const key = chatQueueKey(chatId, queues);
      const items = Object.hasOwn(queues, key) ? queues[key] : [];
      if (!Array.isArray(items)) return false;
      const index = items.findIndex(existing => (existing as { id?: string } | null)?.id === item.id);
      if (expected === null) {
        if (index >= 0 || chatId === "__proto__") return false;
        queues[key] = [item, ...items];
      } else {
        const existing = items[index];
        if (!validQueuedItem(existing) || existing.held !== "failed" || JSON.stringify(existing) !== expected) return false;
        if (value === null) {
          items.splice(index, 1);
          if (!items.length) delete queues[key];
        } else items[index] = item;
      }
      this.writeChanges(database, [{ key: prefix + QUEUE_KEY, expected: raw, value: JSON.stringify(queues) }]);
      return true;
    });
  }

  private db() {
    if (this.running || this.scheduled || this.stopping) this.flushEdits();
    if (this.database) return this.database;
    // Create a private empty file on first use without truncating existing data.
    closeSync(openSync(this.file, "a", 0o600));
    const database = new DatabaseSync(this.file);
    try {
      // A successful write can be followed immediately by a send or a quit.
      database.exec(`
        PRAGMA journal_mode = DELETE;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS chat_storage (
          key TEXT NOT NULL PRIMARY KEY,
          value BLOB NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS legacy_chat_records (
          origin TEXT NOT NULL,
          record TEXT NOT NULL,
          PRIMARY KEY(origin, record)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS legacy_chat_scan (
          origin TEXT NOT NULL PRIMARY KEY
        ) STRICT;
      `);
      this.database = database;
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  getItem(key: unknown) {
    assertKey(key);
    const row = this.db().prepare("SELECT value FROM chat_storage WHERE key = ?").get(key) as { value: Uint8Array } | undefined;
    return row ? Buffer.from(row.value).toString("utf16le") : null;
  }

  setItem(key: unknown, value: unknown) {
    assertKey(key);
    assertValue(value);
    if (value === null) {
      throw new Error("Desktop chat storage entry exceeds its size limit or is invalid.");
    }
    // Count keys and values in UTF-16, including the replacement only once.
    // Binding the value as a BLOB preserves all JavaScript string code units.
    const encoded = Buffer.from(value, "utf16le");
    const result = this.db().prepare(`
      INSERT INTO chat_storage (key, value)
      SELECT ?, ? WHERE (
        SELECT COALESCE(SUM(2 * length(key) + length(value)), 0)
        FROM chat_storage WHERE key != ?
      ) + ? <= ?
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
    `).run(key, encoded, key, key.length * 2 + encoded.length, STORAGE_BYTES);
    if (!result.changes) throw new Error("Desktop chat storage is full.");
  }

  removeItem(key: unknown) {
    assertKey(key);
    this.db().prepare("DELETE FROM chat_storage WHERE key = ?").run(key);
  }

  keys(prefix: unknown) {
    if (prefix === ":recovery") {
      return this.db().prepare("SELECT key FROM chat_storage ORDER BY rowid").all()
        .map(row => row.key as string).filter(isChatStorageKey);
    }
    if (typeof prefix !== "string" || !SUBMISSION_PREFIX.test(prefix.replace(VERSION, ""))) throw new Error("Invalid desktop submission prefix.");
    return this.db().prepare("SELECT key FROM chat_storage WHERE key GLOB ? ORDER BY rowid").all(`${prefix}*`)
      .map(row => row.key as string);
  }

  private transaction<T>(work: (database: DatabaseSync) => T): T {
    const database = this.db();
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = work(database);
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  /** Validate the final footprint before changing any records. A transfer may
   * fit even when the store has no room for a temporary second copy. */
  private writeChanges(database: DatabaseSync, changes: ChatStorageChange[]) {
    const row = database.prepare("SELECT COALESCE(SUM(2 * length(key) + length(value)), 0) AS size FROM chat_storage").get();
    let size = Number(row?.size);
    for (const { key, expected, value } of changes) {
      if (expected !== null) size -= (key.length + expected.length) * 2;
      if (value !== null) size += (key.length + value.length) * 2;
    }
    if (size > STORAGE_BYTES) throw new Error("Desktop chat storage is full.");
    const remove = database.prepare("DELETE FROM chat_storage WHERE key = ?");
    const set = database.prepare("INSERT INTO chat_storage (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
    for (const { key, value } of changes) {
      if (value === null) remove.run(key);
      else set.run(key, Buffer.from(value, "utf16le"));
    }
  }

  compareAndSet(changes: unknown) {
    assertChanges(changes);
    return this.transaction(database => {
      if (changes.some(({ key, expected }) => this.getItem(key) !== expected)) return false;
      this.writeChanges(database, changes);
      return true;
    });
  }

  /** An old renderer may disappear after this commits and before removing its
   * localStorage keys. Remember the identities atomically with the import so
   * revisiting an old origin does not recreate already processed messages.
   * One damaged or oversized source entry cannot hide unrelated drafts. */
  importLegacy(origin: string, entries: unknown): boolean {
    if (!Array.isArray(entries)) throw new Error("Invalid desktop chat storage entries.");
    let complete = true;
    const valid: LegacyChatStorageEntry[] = [];
    const source = new Map<string, string | null>();
    let sourceQueue = new Map<string, unknown>();
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || !isLegacyChatStorageKey(entry.key) || source.has(entry.key)) {
        complete = false;
        continue;
      }
      if (typeof entry.value !== "string" || entry.value.length * 2 > STORAGE_BYTES) {
        source.set(entry.key, null);
        complete = false;
        continue;
      }
      source.set(entry.key, entry.value);
      if (entry.key === QUEUE_KEY) {
        try { sourceQueue = new Map(Object.entries(queueObject(entry.value))); }
        catch { complete = false; continue; }
      }
      valid.push(entry);
    }
    // Establish the owner of a submitted id before importing editable copies.
    // Current-name drafts still take precedence over old product-name keys.
    const priority = (key: string) => SUBMISSION_KEY.test(key) ? 0 : key.startsWith("private-ai.") ? 2 : 1;
    valid.sort((left, right) => priority(left.key) - priority(right.key));
    for (const entry of valid) {
      try { if (!this.importLegacyEntry(origin, entry, source, sourceQueue)) complete = false; }
      catch { complete = false; }
    }
    // False means the source must stay intact. The successful entries'
    // markers make a later attempt safe even if the user removes them meanwhile.
    return complete;
  }

  private importLegacyEntry(origin: string, { key, value }: LegacyChatStorageEntry,
    source: ReadonlyMap<string, string | null>, sourceQueue: ReadonlyMap<string, unknown>): boolean {
    return this.transaction(database => {
      const seen = database.prepare("SELECT 1 FROM legacy_chat_records WHERE origin = ? AND record = ?");
      const remember = database.prepare("INSERT INTO legacy_chat_records (origin, record) VALUES (?, ?)");
      const changes: ChatStorageChange[] = [];
      let nativeQueue: string | null = null;
      let queue: Map<string, unknown> | undefined;
      let queueChanged = false;
      let complete = true;
      const readQueue = () => {
        if (!queue) {
          nativeQueue = this.getItem(QUEUE_KEY);
          try { queue = new Map(Object.entries(queueObject(nativeQueue))); }
          catch { return; }
        }
        return queue;
      };
      const merge = (bucket: string, incoming: QueuedItem, submission?: LegacyChatStorageEntry) => {
        const queues = readQueue();
        const unbound = bucket === "draft" || bucket === NEW_CONVERSATION_DRAFT;
        const chatId = unbound ? (queues?.has(NEW_CONVERSATION_DRAFT) ? NEW_CONVERSATION_DRAFT : "draft") : bucket;
        const stored = queues?.has(chatId) ? queues.get(chatId) : [];
        const items = Array.isArray(stored) ? stored : [];
        const index = items.findIndex(item => item?.id === incoming.id);
        const native = items[index];
        if (native && !validQueuedItem(native)) return false;

        // Both formats of native receipt take priority. A receipt already
        // resolved on an earlier import can still identify a stale queue row.
        let receipt: QueuedItem | undefined;
        if (!unbound) {
          const pending = `ria.chat.submission.${chatId === ":draft" ? "draft" : chatId}/${incoming.id}`;
          if (!submission && source.has(pending) && !seen.get(origin, pending)) {
            // The receipt failed to import. Leave this source row for a
            // retry and keep an existing native copy out of automatic sends.
            if (native && !native.held) {
              items[index] = { ...native, held: "failed" };
              queueChanged = true;
            }
            return false;
          }
          const current = this.getItem(pending);
          if (current !== null) {
            receipt = readSubmission(pending, current);
            if (!receipt) return false;
          } else if (native?.held === "unconfirmed") receipt = native;
          else if (submission) receipt = incoming;
          else if (source.has(pending)) {
            receipt = readSubmission(pending, source.get(pending)!);
            if (!receipt) return false;
          } else if (incoming.held === "unconfirmed") receipt = incoming;
        }

        const replacements: QueuedItem[] = [];
        if (receipt) {
          if (receipt === native || (!submission && receipt === incoming)) replacements.push(receipt);
          for (const version of [native, incoming]) {
            if (!version || replacements.some(copy => sameQueuedContent(copy, version))) continue;
            const copy = recoverQueuedVersion(version, receipt);
            if (copy) replacements.push(copy);
          }
        } else {
          if (native) return true;
          replacements.push(incoming);
        }
        if (native || replacements.length) {
          // Standalone receipts can survive a damaged queue, but do not
          // retire a distinct edit unless the queue can actually keep it.
          if (!queues || !Array.isArray(stored)) return false;
          if (index < 0) items.push(...replacements);
          else items.splice(index, 1, ...replacements);
          queues.set(chatId, items);
          queueChanged = true;
        }
        if (submission) {
          if (receipt === incoming) changes.push({ ...submission, expected: null });
          // Mark a duplicate source row in the receipt's transaction, so
          // a quota failure on an unrelated row cannot bring it back.
          const older = sourceQueue.get(chatId);
          const alias = Array.isArray(older) && older.find(row => row?.id === incoming.id);
          if (validQueuedItem(alias) && [native, incoming, receipt].some(item => item && sameQueuedContent(item, alias))) {
            const record = queueRecord(chatId, incoming.id);
            if (!seen.get(origin, record)) remember.run(origin, record);
          }
        }
        return true;
      };
      if (key === QUEUE_KEY) {
        for (const [chatId, items] of sourceQueue) {
          if (!/^(?:[A-Za-z0-9_-]{1,200}|:new|:draft)$/.test(chatId) || !Array.isArray(items)) { complete = false; continue; }
          for (const item of items) {
            if (!validQueuedItem(item)) { complete = false; continue; }
            const record = queueRecord(chatId, item.id);
            if (seen.get(origin, record)) continue;
            if (!merge(chatId, item)) { complete = false; continue; }
            remember.run(origin, record);
          }
        }
      } else if (SUBMISSION_KEY.test(key)) {
        if (seen.get(origin, key)) return true;
        const incoming = readSubmission(key, value);
        const chatId = chatQueueKey(SUBMISSION_KEY.exec(key)![1], {});
        if (!incoming || !merge(chatId, incoming, { key, value })) return false;
        remember.run(origin, key);
      } else {
        const record = `${key}:${fingerprint(value)}`;
        if (seen.get(origin, record)) return true;
        const shadowed = key.startsWith("private-ai.") && source.has(key.replace(/^private-ai\./, "ria."));
        const draft = !shadowed ? draftContent(value) : null;
        if (!draft) {
          // Source cleanup can be interrupted after removing just the current key.
          // A stale alias must remain superseded even when seen alone next time.
          remember.run(origin, record);
          return true;
        }
        const canonical = key.replace(/^private-ai\./, "ria.");
        const current = this.getItem(canonical);
        const alias = canonical.replace(/^ria\./, "private-ai.");
        const previous = this.getItem(alias);
        const existing = current ?? previous;
        const existingDraft = existing !== null ? draftContent(existing) : null;
        if (!existingDraft) {
          changes.push({ key: canonical, expected: current, value });
          if (previous !== null) changes.push({ key: alias, expected: previous, value: null });
        } else if (existing !== value) {
          if (JSON.stringify(draft) !== JSON.stringify(existingDraft)) {
            const chatId = key.slice(key.lastIndexOf(".") + 1);
            // A distinct older draft is still the user's unsent message.
            // Keep it editable in that conversation (or the new-chat queue).
            if (!merge(chatQueueKey(chatId, {}),
              { ...draft, id: `legacy-${fingerprint(JSON.stringify([origin, record]))}`, held: "failed" })) return false;
          }
        }
        remember.run(origin, record);
      }
      if (queueChanged && queue) changes.push({ key: QUEUE_KEY, expected: nativeQueue, value: JSON.stringify(Object.fromEntries(queue)) });
      if (changes.length) this.writeChanges(database, changes);
      return complete;
    });
  }

  legacyScanDone(origin: string) {
    return Boolean(this.db().prepare("SELECT 1 FROM legacy_chat_scan WHERE origin = ?").get(origin));
  }

  markLegacyScanDone(origin: string) {
    this.db().prepare("INSERT OR IGNORE INTO legacy_chat_scan (origin) VALUES (?)").run(origin);
  }

  close() {
    try {
      this.flushEdits();
      if (this.worker) {
        const signal = new Int32Array(new SharedArrayBuffer(4));
        this.worker.postMessage({ signal } satisfies EditWork);
        if (!completed(signal, performance.now() + workerDeadlineMs) || Atomics.load(signal, 0) !== editSignal.saved) {
          this.stopFailedWorker(this.worker);
          throw new Error("Desktop edit worker did not close its database.");
        }
        this.worker = undefined;
      }
    } finally {
      this.receipts.clear();
      this.database?.close();
      this.database = undefined;
    }
  }
}
