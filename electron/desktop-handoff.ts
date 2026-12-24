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

/** Reserve the next transition synchronously. Keep the service available during
 * expensive validation, then fence new work immediately before committing. */
export function reserveDesktopHandoff(runtime: typeof state, kind: DesktopHandoff["kind"]): DesktopHandoff {
  const server = runtime.nextServer;
  if (!server || runtime.handoff || runtime.isQuitting || runtime.restartInProgress
    || (kind !== "update" && runtime.updateService?.getState().phase === "installing")) throw new DesktopBusy(runtime.settingsStore?.getLocale());
  const controller = new AbortController();
  const assertCurrent = () => {
    if (runtime.handoff !== reservation || runtime.isQuitting || runtime.nextServer !== server || controller.signal.aborted) throw new DesktopBusy(runtime.settingsStore?.getLocale());
  };
  const reservation = {
    kind,
    assertCurrent,
    async acquire() {
      assertCurrent();
      // A failed or stalled handshake must not delay a later explicit quit.
      const deadline = setTimeout(() => controller.abort(), 10_000);
      try {
        const response = await fetch(server.origin + "/api/desktop/handoff", {
          method: "POST", redirect: "error", signal: controller.signal,
          headers: {
            Origin: server.origin, Cookie: DESKTOP_COOKIE_NAME + "=" + runtime.desktopSessionToken,
            "X-RiA-Desktop-Handoff": runtime.desktopHandoffToken,
          },
        });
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
