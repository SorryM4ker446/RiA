/** A timer can wait for the next tick. A change needs a fresh snapshot now. */
export function createListRefresh<T>(
  read: (signal: AbortSignal) => Promise<T>,
  commit: (value: T) => void,
  failed: (cause: unknown) => void,
) {
  let current: AbortController | undefined;
  function cancel() { current?.abort(); }
  async function refresh(reason: "poll" | "update" = "update") {
    if (reason === "poll" && current) return;
    cancel();
    const request = new AbortController();
    current = request;
    try {
      const value = await read(request.signal);
      if (!request.signal.aborted) commit(value);
    } catch (cause) {
      if (!request.signal.aborted) failed(cause);
    } finally {
      if (current === request) current = undefined;
    }
  }
  return { refresh, cancel };
}
