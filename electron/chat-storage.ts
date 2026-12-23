import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { DRAFT_MAX_AGE_MS, isStoredAttachment } from "./chat-draft-policy";

const QUEUE_KEY = "ria.chat.queue";
const DRAFT_KEY = /^(?:ria|private-ai)\.chat\.draft\.(?:[A-Za-z0-9_-]{1,200}|:new)$/;
const SUBMISSION_KEY = /^ria\.chat\.submission\.[A-Za-z0-9_-]{1,200}\/[A-Za-z0-9_-]{1,200}$/;
const SUBMISSION_PREFIX = /^ria\.chat\.submission\.[A-Za-z0-9_-]{1,200}\/$/;
const STORAGE_BYTES = 5 * 1024 * 1024;

export type ChatStorageChange = { key: string; expected: string | null; value: string | null };
export type LegacyChatStorageEntry = { key: string; value: string };
export type ChatStorageOperation = "getItem" | "setItem" | "removeItem" | "keys" | "compareAndSet" | "importLegacy";
export type ChatStorageReply<T> = { ok: true; value: T } | { ok: false };

export function isLegacyChatStorageKey(key: unknown): key is string {
  return typeof key === "string" && (key === QUEUE_KEY || DRAFT_KEY.test(key) || SUBMISSION_KEY.test(key));
}

export function isChatStorageKey(key: unknown): key is string {
  return isLegacyChatStorageKey(key) || key === "ria.chat.damaged-queue";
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
type QueuedItem = { id: string; text: string; attachments: unknown[]; held?: "failed" | "unconfirmed"; [key: string]: unknown };
function validQueuedItem(item: unknown): item is QueuedItem {
  if (!item || typeof item !== "object") return false;
  const candidate = item as Partial<QueuedItem>;
  return typeof candidate.id === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(candidate.id)
    && typeof candidate.text === "string" && Array.isArray(candidate.attachments) && candidate.attachments.every(isStoredAttachment)
    && (candidate.held === undefined || candidate.held === "failed" || candidate.held === "unconfirmed");
}

function queueObject(raw: string | null): object {
  const value: unknown = raw === null ? {} : JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid stored message queue.");
  return value;
}

function draftContent(raw: string): { text: string; attachments: unknown[]; workspaceReferences?: unknown } | null {
  const parsed = JSON.parse(raw);
  if (typeof parsed?.text !== "string" || !Array.isArray(parsed.attachments) || !parsed.attachments.every(isStoredAttachment)
    || typeof parsed.updatedAt !== "number" || !Number.isFinite(parsed.updatedAt)) throw new Error("Invalid stored draft.");
  if (Date.now() - parsed.updatedAt > DRAFT_MAX_AGE_MS || (!parsed.text && !parsed.attachments.length)) return null;
  return { text: parsed.text, attachments: parsed.attachments, workspaceReferences: parsed.workspaceReferences };
}

/** Preserves composer state across desktop launches, which use different web origins. */
export class DesktopChatStorage {
  private database: DatabaseSync | undefined;

  constructor(private readonly file: string) {}

  private db() {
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
    if (typeof prefix !== "string" || !SUBMISSION_PREFIX.test(prefix)) throw new Error("Invalid desktop submission prefix.");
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
    const keys = new Set<string>();
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || !isLegacyChatStorageKey(entry.key) || keys.has(entry.key)) {
        complete = false;
        continue;
      }
      keys.add(entry.key);
      if (typeof entry.value !== "string" || entry.value.length * 2 > STORAGE_BYTES) {
        complete = false;
        continue;
      }
      valid.push(entry);
    }
    // A current-name draft takes precedence over the old product-name key.
    valid.sort((left, right) => Number(left.key.startsWith("private-ai.")) - Number(right.key.startsWith("private-ai.")));
    for (const entry of valid) {
      const shadowed = entry.key.startsWith("private-ai.") && keys.has(entry.key.replace(/^private-ai\./, "ria."));
      try { if (!this.importLegacyEntry(origin, entry, shadowed)) complete = false; }
      catch { complete = false; }
    }
    // False means the source must stay intact. The successful entries'
    // markers make a later attempt safe even if the user removes them meanwhile.
    return complete;
  }

  private importLegacyEntry(origin: string, { key, value }: LegacyChatStorageEntry, shadowed: boolean): boolean {
    return this.transaction(database => {
      const seen = database.prepare("SELECT 1 FROM legacy_chat_records WHERE origin = ? AND record = ?");
      const remember = database.prepare("INSERT INTO legacy_chat_records (origin, record) VALUES (?, ?)");
      const changes: ChatStorageChange[] = [];
      let nativeQueue: string | null = null;
      let queue: Map<string, unknown> | undefined;
      let queueChanged = false;
      let complete = true;
      const append = (chatId: string, item: QueuedItem) => {
        if (!queue) {
          nativeQueue = this.getItem(QUEUE_KEY);
          queue = new Map(Object.entries(queueObject(nativeQueue)));
        }
        // Preserve malformed native records in place. Only the destination
        // list or a conflicting identity can block this particular import.
        const items = queue.has(chatId) ? queue.get(chatId) : [];
        if (!Array.isArray(items)) return false;
        const match = items.find(existing => existing?.id === item.id);
        if (match) return validQueuedItem(match);
        items.push(item);
        queue.set(chatId, items);
        queueChanged = true;
        return true;
      };
      if (key === QUEUE_KEY) {
        for (const [chatId, items] of Object.entries(queueObject(value))) {
          if (!/^[A-Za-z0-9_-]{1,200}$/.test(chatId) || !Array.isArray(items)) { complete = false; continue; }
          for (const item of items) {
            if (!validQueuedItem(item)) { complete = false; continue; }
            const record = `queue:${fingerprint(JSON.stringify([chatId, item.id]))}`;
            if (seen.get(origin, record)) continue;
            if (!append(chatId, item)) { complete = false; continue; }
            remember.run(origin, record);
          }
        }
      } else {
        const isDraft = DRAFT_KEY.test(key);
        const record = isDraft ? `${key}:${fingerprint(value)}` : key;
        if (seen.get(origin, record)) return true;
        const draft = isDraft && !shadowed ? draftContent(value) : null;
        if (isDraft && !draft) {
          // Source cleanup can be interrupted after removing just the current key.
          // A stale alias must remain superseded even when seen alone next time.
          remember.run(origin, record);
          return true;
        }
        if (!isDraft) {
          const pending: unknown = JSON.parse(value);
          if (!validQueuedItem(pending) || pending.held !== "unconfirmed" || !key.endsWith(`/${pending.id}`)) {
            throw new Error("Invalid legacy pending submission.");
          }
        }
        const canonical = isDraft ? key.replace(/^private-ai\./, "ria.") : key;
        const current = this.getItem(canonical);
        const alias = canonical.replace(/^ria\./, "private-ai.");
        const previous = isDraft ? this.getItem(alias) : null;
        const existing = current ?? previous;
        const existingDraft = existing !== null && isDraft ? draftContent(existing) : null;
        if (existing === null || (isDraft && !existingDraft)) {
          changes.push({ key: canonical, expected: current, value });
          if (previous !== null) changes.push({ key: alias, expected: previous, value: null });
        } else if (draft && existing !== value) {
          if (JSON.stringify(draft) !== JSON.stringify(existingDraft)) {
            const chatId = key.slice(key.lastIndexOf(".") + 1);
            // A distinct older draft is still the user's unsent message.
            // Keep it editable in that conversation (or the new-chat queue).
            if (!append(chatId === ":new" ? "draft" : chatId,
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
    this.database?.close();
    this.database = undefined;
  }
}
