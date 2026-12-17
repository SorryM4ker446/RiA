import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const QUEUE_KEY = "ria.chat.queue";
const DRAFT_KEY = /^(?:ria|private-ai)\.chat\.draft\.(?:[A-Za-z0-9_-]{1,200}|:new)$/;
const SUBMISSION_KEY = /^ria\.chat\.submission\.[A-Za-z0-9_-]{1,200}\/[A-Za-z0-9_-]{1,200}$/;
const SUBMISSION_PREFIX = /^ria\.chat\.submission\.[A-Za-z0-9_-]{1,200}\/$/;
const STORAGE_BYTES = 5 * 1024 * 1024;

export type ChatStorageOperation = "getItem" | "setItem" | "removeItem" | "keys";
export type ChatStorageReply<T> = { ok: true; value: T } | { ok: false };

function assertKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || (key !== QUEUE_KEY && !DRAFT_KEY.test(key) && !SUBMISSION_KEY.test(key))) {
    throw new Error("Invalid desktop chat storage key.");
  }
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
    if (typeof value !== "string" || value.length * 2 > STORAGE_BYTES) {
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

  close() {
    this.database?.close();
    this.database = undefined;
  }
}
