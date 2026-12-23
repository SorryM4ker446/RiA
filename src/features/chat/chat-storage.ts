/** A checked write can update several composer records together in the desktop store. */
export type ChatStorageChange = { key: string; expected: string | null; value: string | null };
export type ChatStorage = Pick<Storage, "getItem" | "setItem" | "removeItem"> & {
  keys(prefix: string): string[];
  compareAndSet(changes: ChatStorageChange[]): boolean;
  atomic: boolean;
};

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
export function chatStorage(): ChatStorage {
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
        if (key?.startsWith(prefix)) keys.push(key);
      }
      return keys;
    },
  };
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
