type Stoppable = { stop(): Promise<void> };

type ShutdownState = {
  isQuitting: boolean;
  tray: { destroy(): void } | null;
  reminderPoller: Stoppable | null;
  conversationAlerts: Stoppable | null;
  restartAbort: AbortController | null;
  restartInProgress: Promise<void> | null;
  nextServer: Stoppable | null;
  pendingServer?: Stoppable | null;
  updateService?: { installation?: Promise<unknown> | null; cancelDownload?(): unknown } | null;
  handoff?: { release(): void } | null;
};

/** Starts one quit. Remove the desktop presence before any asynchronous service cleanup. */
export function beginDesktopShutdown(
  state: ShutdownState, hideWindows: () => void, unregisterShortcuts: () => void,
  waitForRetry?: (error: unknown) => Promise<void>,
) {
  if (state.isQuitting) return;
  state.isQuitting = true;
  hideWindows();
  state.tray?.destroy();
  state.tray = null;
  unregisterShortcuts();
  state.updateService?.cancelDownload?.();
  state.restartAbort?.abort(new Error("The application is quitting."));

  return (async () => {
    const stopped = await Promise.allSettled([
      state.reminderPoller?.stop(),
      state.conversationAlerts?.stop(),
      state.restartInProgress,
      state.updateService?.installation,
    ]);
    // A restart owns any child it has not adopted yet. Wait for it to settle
    // before looking up the service the application still owns.
    const owned = state.nextServer ?? state.pendingServer;
    state.nextServer = null;
    state.pendingServer = owned;
    while (owned) {
      try {
        await owned.stop();
        break;
      } catch (error) {
        if (!waitForRetry) throw error;
        // Keep the handoff and the child until a confirmed exit. Only an
        // explicit retry or a late exit event can resume this shutdown.
        await waitForRetry(error);
      }
    }
    state.pendingServer = null;
    state.handoff?.release();
    const failure = stopped.find(result => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  })();
}
