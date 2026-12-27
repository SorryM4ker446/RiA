/** Only a wheel gesture that reaches the transcript changes its reading intent. */
export function scrollsTranscript(panel: HTMLElement, event: WheelEvent) {
  if (event.defaultPrevented || event.ctrlKey || event.shiftKey || !event.deltaY) return false;

  // Leave scrolling inside a code block, reasoning panel or editor to the browser.
  for (const node of event.composedPath()) {
    if (node === panel) return true;
    if (!(node instanceof HTMLElement)) continue;
    const style = getComputedStyle(node);
    if (style.overflowY !== "auto" && style.overflowY !== "scroll") continue;
    if (style.overscrollBehaviorY !== "auto") return false;
    if (event.deltaY < 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight) return false;
  }
  return false;
}

/** Keep native smooth positioning. Only its first wheel interruption needs
 * a cancelable event, so ordinary scrolling stays on the compositor. */
export function startSendScroll(panel: HTMLElement, top: number, onWheel: (event: WheelEvent) => void) {
  const from = panel.scrollTop;
  let moved = false;
  function listen(passive: boolean) {
    panel.removeEventListener("wheel", onWheel);
    panel.addEventListener("wheel", onWheel, { passive });
  }
  listen(false);
  panel.scrollTo({ top, behavior: "smooth" });
  return {
    kind: "send" as const,
    onScroll(position: number) { if (position !== from) moved = true; },
    finish() {
      // A previous scroll can have an end event queued before our first frame.
      // After movement, even a replacement scroll to another target ends this one.
      if (!moved && Math.abs(panel.scrollTop - Math.min(top, panel.scrollHeight - panel.clientHeight)) > 2) return false;
      listen(true);
      return true;
    },
    cancel(event?: Event) {
      listen(true);
      // Chromium can clamp a wheel delta against the previous animation frame.
      // Cancel and apply the first delta together at the current position.
      const wheel = event instanceof WheelEvent && event.cancelable && !event.deltaX && event.deltaMode === WheelEvent.DOM_DELTA_PIXEL;
      if (wheel) event.preventDefault();
      panel.scrollTo({ top: panel.scrollTop + (wheel ? event.deltaY : 0), behavior: "instant" });
    },
  };
}
