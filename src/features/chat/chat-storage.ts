import { storagePrefix } from "@/lib/workspace-client";
import type { ComposerEdit, EditReceipt } from "../../../electron/chat-storage";

/** A checked write can update several composer records together in the desktop store. */
export type ChatStorageChange = { key: string; expected: string | null; value: string | null };
export type ChatStorage = Pick<Storage, "getItem" | "setItem" | "removeItem"> & {
  keys(prefix: string): string[];
  compareAndSet(changes: ChatStorageChange[]): boolean;
  atomic: boolean;
};

export type StoredVersion = { current: string | null; legacy?: string | null };
type SettledEdit = (status: EditReceipt["status"], version: StoredVersion) => void;

/** Each stream belongs to one session and one edited record. Post every
 * change straight to the desktop process. A synchronous transfer can claim
 * the last receipt before the asynchronous response reaches the renderer. */
export class ComposerEdits {
  private pending?: { ticket: string; value: string | null; settle: SettledEdit };
  private readonly versions = new Map<string, string | null>();
  private base!: StoredVersion;

  write(kind: ComposerEdit["kind"], chatId: string, version: StoredVersion, value: string | null, settle: SettledEdit) {
    const desktop = window.riaDesktop!.chatStorage!;
    const previous = this.pending;
    if (!previous) this.base = version;
    const ticket = crypto.randomUUID();
    this.pending = { ticket, value, settle };
    this.versions.set(ticket, value);
    const edit = { kind, chatId, ticket, prefix: storagePrefix(), value, after: previous?.ticket,
      expected: previous ? previous.value : version.current, legacy: previous ? null : version.legacy };
    try {
      void desktop.edit(edit).then(
        receipt => this.receive(ticket, receipt),
        () => this.receive(ticket, { status: "failed" }),
      );
    } catch { this.receive(ticket, { status: "failed" }); }
  }

  private receive(ticket: string, receipt: EditReceipt) {
    const pending = this.pending;
    if (!pending || !this.versions.has(ticket)) return;
    // The last successful write may precede a failed batch. Retain only
    // versions whose receipt has not yet been accounted for.
    if (receipt.saved && this.versions.has(receipt.saved)) {
      this.base = { current: this.versions.get(receipt.saved)! };
      for (const key of this.versions.keys()) {
        this.versions.delete(key);
        if (key === receipt.saved) break;
      }
    }
    if (pending.ticket !== ticket && pending.ticket !== receipt.saved) {
      this.versions.delete(ticket);
      return;
    }
    this.pending = undefined;
    this.versions.clear();
    pending.settle(receipt.status, this.base);
  }

  flush() {
    const ticket = this.pending?.ticket;
    if (!ticket) return;
    let receipt: EditReceipt;
    try { receipt = window.riaDesktop!.chatStorage!.flushEdits(ticket); }
    catch { receipt = { status: "failed" }; }
    this.receive(ticket, receipt);
    // A conflict can move this draft into a separate held record. Its
    // write also belongs to the transfer that requested the flush.
    if (this.pending && this.pending.ticket !== ticket) this.flush();
  }
}

const legacyKey = /^(?:(?:ria|private-ai)\.chat\.draft\.(?:[A-Za-z0-9_-]{1,200}|:new)|ria\.chat\.queue|ria\.chat\.submission\.[A-Za-z0-9_-]{1,200}\/[A-Za-z0-9_-]{1,200})$/;
let migrated: Storage | undefined;

/** Import all composer records from the old web origin before reading the native store. */
function migrateLegacyStorage(native: NonNullable<Window["riaDesktop"]>["chatStorage"]) {
  if (!native?.importLegacy) return;
  try {
    const source = window.localStorage;
    if (migrated === source) return;
    migrated = source;
    const entries: { key: string; value: string }[] = [];
    for (let index = 0; index < source.length; index++) {
      const key = source.key(index);
      if (!key || !legacyKey.test(key)) continue;
      const value = source.getItem(key);
      if (value !== null) entries.push({ key, value });
    }
    if (!entries.length) return;
    if (!native.importLegacy(entries)) return;
    // The main process remembers successful imports. Only remove the exact
    // values that were imported; an unsuccessful cleanup is retryable.
    for (const { key, value } of entries) if (source.getItem(key) === value) source.removeItem(key);
  } catch { /* The original copy survives an unavailable store or failed import. */ }
}

/** The browser can preserve copies in order but has no synchronous multi-key transaction. */
function checkedBrowserWrite(storage: Pick<Storage, "getItem" | "setItem" | "removeItem">, changes: ChatStorageChange[]) {
  if (changes.some(({ key, expected }) => storage.getItem(key) !== expected)) return false;
  for (const { key, expected, value } of changes) {
    if (value === expected) continue;
    if (value === null) storage.removeItem(key); else storage.setItem(key, value);
  }
  return true;
}

/** Desktop chat data follows the workspace even when its HTTP origin changes. */
function rawStorage(): ChatStorage {
  const desktop = window.riaDesktop?.chatStorage;
  if (desktop) {
    migrateLegacyStorage(desktop);
    return { ...desktop, atomic: true };
  }

  const storage = window.localStorage;
  return {
    atomic: false,
    getItem: key => storage.getItem(key),
    setItem: (key, value) => storage.setItem(key, value),
    removeItem: key => storage.removeItem(key),
    compareAndSet: changes => checkedBrowserWrite(storage, changes),
    keys(prefix) {
      const keys: string[] = [];
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (!key) continue;
        const name = key.replace(/^[a-f0-9-]{36}\//, "");
        if (prefix === ":recovery" ? legacyKey.test(name) || name === "ria.chat.damaged-queue" : key.startsWith(prefix)) keys.push(key);
      }
      return keys;
    },
  };
}

export function chatStorage(): ChatStorage {
  const storage = rawStorage();
  const prefix = storagePrefix();
  if (!prefix) return storage;
  return {
    atomic: storage.atomic,
    getItem: key => storage.getItem(prefix + key),
    setItem: (key, value) => storage.setItem(prefix + key, value),
    removeItem: key => storage.removeItem(prefix + key),
    compareAndSet: changes => storage.compareAndSet(changes.map(change => ({ ...change, key: prefix + change.key }))),
    keys: key => storage.keys(prefix + key).map(name => name.slice(prefix.length)),
  };
}

// Recovery is read only until the user explicitly clears the exact records
// inspected. Never resolve old attachment references into a restored chat.
export function previousComposerRecords() {
  const prefix = storagePrefix();
  if (!prefix) return [];
  const storage = rawStorage();
  return storage.keys(":recovery").filter(key => !key.startsWith(prefix)).flatMap(key => {
    const expected = storage.getItem(key);
    return expected === null ? [] : [{ key, expected, value: null }];
  });
}

export function discardPreviousRecords(records: ChatStorageChange[]) {
  const prefix = storagePrefix();
  return !!prefix && records.every(record => !record.key.startsWith(prefix) && record.value === null)
    && rawStorage().compareAndSet(records);
}

/** Recompute a change after another window changed one of its inputs. */
export function mutateChatStorage(plan: (storage: ChatStorage) => ChatStorageChange[] | null): boolean {
  if (typeof window === "undefined") return false;
  try {
    const storage = chatStorage();
    // A conflict is normally resolved by reading the new version once. Bound
    // contention so a hot writer cannot hang this renderer indefinitely.
    for (let attempt = 0; attempt < 8; attempt++) {
      const changes = plan(storage);
      if (!changes) return false;
      if (!changes.length || storage.compareAndSet(changes)) return true;
    }
  } catch { /* The caller keeps its original copy when a write fails. */ }
  return false;
}
