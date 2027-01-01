/**
 * Drags that start in the browser UI's own view (tabs, groups, bookmarks, the page's address).
 *
 * Chromium fires "dragstart" and then refuses the system's drag when the mouse is already outside the
 * view, as in a fast move out of the tab strip: the view is a hundred pixels high. It says so to nobody
 * ("dragend" never comes), and it goes on believing a drag is under way: the next one never ends, and
 * the view hears the mouse no more until Corvus restarts (WebContentsViewAura::StartDragging, Chromium
 * 152). So those drags are stopped here, before Chromium gets them, and tabs are carried by hand.
 */

/** Whether a mouse position in the view (CSS px) is outside it. The last pixel counts as outside: Chromium rounds on its own. */
export function leftView(mouse: { x: number; y: number }, view: { innerWidth: number; innerHeight: number }): boolean {
  return mouse.x < 0 || mouse.y < 0 || mouse.x >= view.innerWidth - 1 || mouse.y >= view.innerHeight - 1;
}

/** Stops every drag Chromium would refuse. Its "dragstart" is then already prevented when the element's own handler runs. */
export function guardDrags(view: EventTarget & { innerWidth: number; innerHeight: number }): void {
  // "dragstart" carries where the button went down, not where the mouse is: the mouse event just before
  // it does. Forgotten once the button is up: an old position says nothing of a drag by touch.
  let mouse: { x: number; y: number } | null = null;
  const track = (e: Event): void => {
    const { buttons, clientX, clientY } = e as Event & { buttons: number; clientX: number; clientY: number };
    mouse = buttons & 1 ? { x: clientX, y: clientY } : null;
  };
  for (const type of ["mousedown", "mousemove", "mouseup"]) view.addEventListener(type, track, true);
  view.addEventListener(
    "dragstart",
    (e) => {
      if (mouse && leftView(mouse, view)) e.preventDefault();
    },
    true,
  );
}

export interface StripDragCalls {
  /** `byHand`: there is no system drag; the mouse's release ends it. */
  start(byHand: boolean): void;
  /** `accepted`: a strip or the new window's preview took the drop. */
  end(accepted: boolean): void;
}

let listening: AbortController | null = null;

/** Follows a tab or group drag from its "dragstart" to its end, which is told once. */
export function trackStripDrag(e: { currentTarget: EventTarget; isDefaultPrevented(): boolean }, view: EventTarget, calls: StripDragCalls): void {
  listening?.abort();
  const { signal } = (listening = new AbortController());
  const byHand = e.isDefaultPrevented();
  calls.start(byHand);
  if (byHand) {
    view.addEventListener(
      "mouseup",
      (up) => {
        if ((up as Event & { button: number }).button !== 0) return;
        listening?.abort();
        calls.end(false);
      },
      { capture: true, signal },
    );
    return;
  }
  // On the element itself: when its tab has left the strip (the drop moved it, its page closed it), the
  // event no longer reaches the document, where React listens.
  e.currentTarget.addEventListener(
    "dragend",
    (end) => {
      const { dataTransfer } = end as Event & { dataTransfer: { dropEffect: string } | null };
      calls.end((dataTransfer?.dropEffect ?? "none") !== "none");
    },
    { once: true, signal },
  );
}
