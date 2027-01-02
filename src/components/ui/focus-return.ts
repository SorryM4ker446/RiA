import { useCallback, useRef } from "react";

/**
 * A menu or a list of options shrinks away for a moment when it closes, and only then hands focus back to its
 * trigger. If focus has gone somewhere by that time (another menu, a dialog one of its items opened, the field
 * the user went on to type in), it stays there: pulling it back would close that menu or send the next key press
 * to the trigger. Focus that would otherwise be lost, on the page itself or inside the popup that is going, still
 * returns to the trigger.
 */
export function focusHasMovedOn() {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body
    && !active.closest(".ui-dropdown-content[data-state='closed'], .ui-select-content[data-state='closed']");
}

/** An `onCloseAutoFocus` handler that keeps focus where it went, around whatever handler the popup already has. */
export function keepMovedFocus(handler?: (event: Event) => void) {
  return (event: Event) => {
    handler?.(event);
    if (!event.defaultPrevented && focusHasMovedOn()) event.preventDefault();
  };
}

const closingLayer = ":is([role=dialog], [role=alertdialog])[data-state=closed]";

/** A menu item disappears when another surface takes focus. Its trigger stays. */
export function focusReturnOrigin(active: Element | null = document.activeElement) {
  const element = active instanceof HTMLElement && active !== document.body ? active : null;
  const trigger = element?.closest('[role="menu"]')?.getAttribute("aria-labelledby");
  const target = (trigger && document.getElementById(trigger)) || element;
  return { target, parent: target?.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]') ?? null };
}

/** Controlled dialogs often have no Radix Trigger. Capture the opener when
 * the scrim mounts, before a form field's React autoFocus can replace it. */
export function useDialogFocus(onCloseAutoFocus?: (event: Event) => void) {
  const origin = useRef<({ scrim: HTMLElement } & ReturnType<typeof focusReturnOrigin>) | null>(null);
  const capture = useCallback((scrim: HTMLElement | null, from?: HTMLElement | null) => {
    if (!scrim || origin.current?.scrim === scrim) return;
    origin.current = { scrim, ...focusReturnOrigin(from ?? document.activeElement) };
  }, []);

  function restore(event: Event, alternative?: () => HTMLElement | null) {
    const saved = origin.current;
    // The old focus scope can finish tearing down after a quick reopen.
    if (saved?.scrim.isConnected && saved.scrim.dataset.state === "open") { event.preventDefault(); return; }
    origin.current = null;
    // While a child exits, Radix can focus the parent container if a
    // descendant disappears. Still return to the opener in that case.
    // A different control, even inside the same parent, keeps its focus.
    const active = document.activeElement;
    if (active !== saved?.parent && focusHasMovedOn() && !active?.closest(closingLayer)) { event.preventDefault(); return; }
    if (!saved?.target && !alternative) return;
    event.preventDefault();
    // Discarding an edit can close both layers together. Only the outer
    // layer should return focus to the page in that case.
    if (saved?.parent && (!saved.parent.isConnected || saved.parent.closest(closingLayer))) return;
    const target = saved?.target;
    if (target?.isConnected && !target.closest("[inert], [hidden], :disabled") && target.getClientRects().length) {
      target.focus({ preventScroll: true });
      if (document.activeElement === target) return;
    }
    const fallback = saved?.parent ?? alternative?.() ?? document.querySelector<HTMLElement>(".rail-toggle[tabindex='0']")
      ?? document.querySelector<HTMLElement>(".workspace-navigation [aria-current=page]");
    fallback?.focus({ preventScroll: true });
  }
  return { capture: onCloseAutoFocus ? undefined : capture, restore: onCloseAutoFocus ?? restore };
}
