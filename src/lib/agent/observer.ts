/** Start notifications synchronously so a listener can retain work during
 * handoff. An observer owns neither completion nor retries of the operation.
 * Approval, authorization and durable writes must be awaited separately. */
export async function notifyObserver(code: string, send: () => void) {
  try { await send(); }
  catch { console.error(code); }
}
