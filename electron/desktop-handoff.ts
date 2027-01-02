import type { runtime as state } from "./runtime-state";

export const DESKTOP_COOKIE_NAME = "desktop_session";

export type DesktopHandoff = {
  kind: "settings" | "move" | "update";
  assertCurrent(): void;
  acquire(): Promise<void>;
  release(): void;
};

export class DesktopBusy extends Error {
  constructor(locale?: string) {
    super(locale === "zh-CN"
      ? "当前有工作尚未结束，或正在准备重启。请稍后重试。"
      : "Work is still in progress or a restart is pending. Try again when it finishes.");
  }
}

const HANDOFF_TIMEOUT_MS = 10_000;

function requestHandoff(runtime: typeof state, origin: string, signal: AbortSignal, action?: "required-update") {
  return fetch(origin + "/api/desktop/handoff", {
    method: "POST", redirect: "error", signal,
    headers: {
      Origin: origin, Cookie: DESKTOP_COOKIE_NAME + "=" + runtime.desktopSessionToken,
      "X-RiA-Desktop-Handoff": runtime.desktopHandoffToken,
      ...(action && { "X-RiA-Desktop-Action": action }),
    },
  });
}

/** Stop admission in this service for the rest of its life. Existing work still
 * has to finish before the installer can take the usual exclusive reservation. */
export async function pauseForRequiredUpdate(runtime: typeof state): Promise<void> {
  const server = runtime.nextServer;
  if (!server) return;
  const response = await requestHandoff(runtime, server.origin, AbortSignal.timeout(HANDOFF_TIMEOUT_MS), "required-update");
  if (response.status !== 204 || runtime.nextServer !== server) {
    void response.body?.cancel().catch(() => {});
    throw new DesktopBusy(runtime.settingsStore?.getLocale());
  }
}

/** Reserve the next transition synchronously. Keep the service available during
 * expensive validation, then fence new work immediately before committing. */
export function reserveDesktopHandoff(runtime: typeof state, kind: DesktopHandoff["kind"]): DesktopHandoff {
  const server = runtime.nextServer;
  // A required update can own startup before any workspace service has started.
  const canReserve = () => {
    if (runtime.isQuitting || runtime.restartInProgress || runtime.nextServer !== server) return false;
    if (kind !== "update") return !!server && !runtime.updateWindow && runtime.updateService?.getState().phase !== "installing";
    return !!server || (!runtime.pendingServer && !!runtime.updateService?.getState().minimumSupportedVersion);
  };
  if (!canReserve() || runtime.handoff) throw new DesktopBusy(runtime.settingsStore?.getLocale());
  const controller = new AbortController();
  const assertCurrent = () => {
    if (runtime.handoff !== reservation || !canReserve() || controller.signal.aborted) throw new DesktopBusy(runtime.settingsStore?.getLocale());
  };
  const reservation = {
    kind,
    assertCurrent,
    async acquire() {
      assertCurrent();
      if (!server) return;
      // A failed or stalled handshake must not delay a later explicit quit.
      const deadline = setTimeout(() => controller.abort(), HANDOFF_TIMEOUT_MS);
      try {
        const response = await requestHandoff(runtime, server.origin, controller.signal);
        if (response.status !== 200 || !response.body) throw new DesktopBusy(runtime.settingsStore?.getLocale());
        const reader = response.body.getReader();
        const { value } = await reader.read();
        if (value?.[0] !== 0x31) throw new DesktopBusy(runtime.settingsStore?.getLocale());
        // Losing the reservation during a later asynchronous check invalidates the write.
        void reader.closed.then(() => controller.abort(), () => controller.abort());
        assertCurrent();
      } catch {
        controller.abort();
        throw new DesktopBusy(runtime.settingsStore?.getLocale());
      } finally {
        clearTimeout(deadline);
      }
    },
    release() {
      controller.abort();
      if (runtime.handoff === reservation) runtime.handoff = null;
    },
  };
  runtime.handoff = reservation;
  return reservation;
}
