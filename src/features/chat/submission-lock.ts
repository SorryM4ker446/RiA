const local = new Map<string, Promise<void>>();

/** One window sends or reconciles a message at a time. In the desktop
 * renderer and on localhost, Web Locks coordinate separate windows. */
export function withSubmissionLock<T>(chatId: string, messageId: string, work: () => T | Promise<T>): Promise<T> {
  const key = `ria.chat.submission/${encodeURIComponent(chatId)}/${encodeURIComponent(messageId)}`;
  if (typeof navigator !== "undefined" && navigator.locks) return navigator.locks.request(key, work);

  const result = (local.get(key) ?? Promise.resolve()).then(work);
  const done = result.then(() => undefined, () => undefined);
  local.set(key, done);
  void done.then(() => { if (local.get(key) === done) local.delete(key); });
  return result;
}

/** A receipt releases the lock while the reply is still streaming. */
export function holdSubmissionLock(chatId: string, messageId: string): Promise<() => void> {
  return new Promise((resolve, reject) => {
    void withSubmissionLock(chatId, messageId, () => new Promise<void>(release => resolve(release))).catch(reject);
  });
}
