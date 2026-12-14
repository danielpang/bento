import { useEffect, type RefObject } from "react";

/** Shorter than a phone keyboard is browser chrome moving: do not lift the sheet. */
export const KEYBOARD_INSET_MIN = 140;

const SHEET_MEDIA = "(max-width: 720px)";

export interface ViewportBox {
  innerHeight: number;
  offsetTop: number;
  height: number;
}

export interface SheetLift {
  bottom: number;
  height: number;
}

/**
 * Where a fixed sheet sits so its bottom edge meets the keyboard, or null.
 * `bottom` is layout viewport bottom to visual viewport bottom; `height` is
 * the visual viewport.
 */
export function sheetLift(box: ViewportBox): SheetLift | null {
  if (box.height < 120) return null;
  const bottom = box.innerHeight - box.height - box.offsetTop;
  if (bottom < KEYBOARD_INSET_MIN) return null;
  return { bottom: Math.round(bottom), height: Math.round(box.height) };
}

export interface ScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

/**
 * Whether to cancel a touch drag so it cannot scroll the page behind a sheet.
 * Not on a field (caret, selection), not when mostly horizontal (a diff), not
 * while its scroller has room.
 */
export function shouldBlockSheetScroll(input: {
  inside: boolean;
  editable: boolean;
  lockOutside: boolean;
  deltaX: number;
  deltaY: number;
  scroller: ScrollMetrics | null;
}): boolean {
  if (input.editable) return false;
  if (Math.abs(input.deltaX) > Math.abs(input.deltaY)) return false;
  // No scroller of our own: the board stays put. A dialog portaled out
  // of the sheet passes its own scroller and is handled below.
  if (!input.scroller) {
    if (input.inside) return input.deltaY !== 0;
    return input.lockOutside && input.deltaY !== 0;
  }
  const { scrollTop, clientHeight, scrollHeight } = input.scroller;
  const atTop = scrollTop <= 0;
  const atBottom = scrollTop + clientHeight >= scrollHeight - 1;
  // Finger moving down scrolls toward the top.
  if (input.deltaY > 0 && atTop) return true;
  if (input.deltaY < 0 && atBottom) return true;
  return false;
}

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("input, textarea, select, [contenteditable='true']") !== null;
}

function isVerticalScroller(el: HTMLElement): boolean {
  const overflowY = getComputedStyle(el).overflowY;
  if (overflowY !== "auto" && overflowY !== "scroll" && overflowY !== "overlay") return false;
  return el.scrollHeight > el.clientHeight + 1;
}

function hasRoom(el: HTMLElement, deltaY: number): boolean {
  if (deltaY === 0) return false;
  const atTop = el.scrollTop <= 0;
  const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  if (deltaY > 0 && atTop) return false;
  if (deltaY < 0 && atBottom) return false;
  return true;
}

/**
 * The scroller a drag should move, or null outside `boundary`: the nearest
 * overflowing box with room, searching outward. With all at their edge the
 * last is returned, and the guard cancels the drag.
 */
export function nearestVerticalScroller<T>(input: {
  start: T | null;
  boundary: T;
  deltaY: number;
  parent: (node: T) => T | null;
  canScroll: (node: T) => boolean;
  hasRoom: (node: T, deltaY: number) => boolean;
}): T | null {
  const { start, boundary, deltaY, parent, canScroll, hasRoom: room } = input;
  if (!start || !insideBoundary(boundary, start, parent)) return null;
  let el: T | null = start;
  let edge: T | null = null;
  while (el) {
    if (canScroll(el)) {
      edge = el;
      if (room(el, deltaY)) return el;
    }
    if (el === boundary) break;
    el = parent(el);
  }
  return edge;
}

function insideBoundary<T>(boundary: T, node: T, parent: (node: T) => T | null): boolean {
  let el: T | null = node;
  while (el) {
    if (el === boundary) return true;
    el = parent(el);
  }
  return false;
}

function findVerticalScroller(target: Node, boundary: HTMLElement, deltaY: number): HTMLElement | null {
  const start = target instanceof HTMLElement ? target : target.parentElement;
  return nearestVerticalScroller({
    start,
    boundary,
    deltaY,
    parent: (node) => node.parentElement,
    canScroll: isVerticalScroller,
    hasRoom,
  });
}

/** A dialog or menu rendered outside the sheet, or the sheet itself. */
function gestureBoundary(target: EventTarget | null, sheet: HTMLElement): HTMLElement {
  if (target instanceof Element) {
    const portal = target.closest("[data-portal-layer]");
    if (portal instanceof HTMLElement) return portal;
  }
  return sheet;
}

function applyLift(el: HTMLElement, lift: SheetLift | null): void {
  if (!lift) {
    el.classList.remove("sheet-lifted");
    el.style.removeProperty("top");
    el.style.removeProperty("bottom");
    el.style.removeProperty("height");
    el.style.removeProperty("max-height");
    return;
  }
  el.classList.add("sheet-lifted");
  el.style.top = "auto";
  el.style.bottom = `${lift.bottom}px`;
  el.style.height = `${lift.height}px`;
  el.style.maxHeight = `${lift.height}px`;
}

/** Pins the backdrop to the visible region; the keyboard hides the layout viewport. */
function fitBackdrops(lift: SheetLift | null, offsetTop: number): void {
  const root = document.documentElement;
  const nodes = document.querySelectorAll<HTMLElement>(".modal-backdrop");
  if (!lift) {
    root.removeAttribute("data-keyboard");
    for (const node of nodes) {
      node.style.removeProperty("top");
      node.style.removeProperty("height");
      node.style.removeProperty("bottom");
    }
    return;
  }
  root.setAttribute("data-keyboard", "");
  const top = Math.max(0, Math.round(offsetTop));
  for (const node of nodes) {
    node.style.top = `${top}px`;
    node.style.bottom = "auto";
    node.style.height = `${lift.height}px`;
  }
}

/** Brings the composer into the sheet without scrolling the page behind it. */
function revealComposer(el: HTMLElement): void {
  const dock = el.querySelector(".composer-dock");
  if (!(dock instanceof HTMLElement)) return;
  const extra = dock.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom;
  if (extra > 1) el.scrollTop += extra + 8;
}

/**
 * Keeps a fixed drawer in the visible region: a drag on the sheet must not
 * scroll the board, and the sheet lifts above the keyboard.
 */
export function useSheetLayer(panel: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const root = document.documentElement;
    const media = window.matchMedia(SHEET_MEDIA);
    let frame = 0;

    const place = () => {
      const el = panel.current;
      if (!el) return;
      const fixed = getComputedStyle(el).position === "fixed";
      const viewport = window.visualViewport;
      const offsetTop = viewport?.offsetTop ?? 0;
      const lift = viewport
        ? sheetLift({
            innerHeight: window.innerHeight,
            offsetTop,
            height: viewport.height,
          })
        : null;
      // A side panel on a wide screen has no keyboard to clear.
      applyLift(el, fixed ? lift : null);
      fitBackdrops(media.matches ? lift : null, offsetTop);
      // Only while a field in the sheet is focused, or scrolling the
      // transcript would be pulled back down.
      const focused = document.activeElement;
      if (lift && focused instanceof HTMLElement && el.contains(focused) && isEditableTarget(focused)) {
        revealComposer(el);
      }
    };

    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };

    const syncLock = () => {
      if (media.matches) root.setAttribute("data-sheet-open", "");
      else root.removeAttribute("data-sheet-open");
    };

    syncLock();
    schedule();

    let gesture: {
      startX: number;
      startY: number;
      inside: boolean;
      editable: boolean;
      boundary: HTMLElement;
      target: Node;
    } | null = null;

    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      const el = panel.current;
      if (!touch || !el || !(event.target instanceof Node)) {
        gesture = null;
        return;
      }
      const boundary = gestureBoundary(event.target, el);
      gesture = {
        startX: touch.clientX,
        startY: touch.clientY,
        inside: boundary === el && el.contains(event.target),
        editable: isEditableTarget(event.target),
        boundary,
        target: event.target,
      };
    };

    const onTouchMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!touch || !gesture) return;
      const deltaY = touch.clientY - gesture.startY;
      const scroller = findVerticalScroller(gesture.target, gesture.boundary, deltaY);
      const block = shouldBlockSheetScroll({
        inside: gesture.inside,
        editable: gesture.editable,
        lockOutside: media.matches,
        deltaX: touch.clientX - gesture.startX,
        deltaY,
        scroller: scroller
          ? {
              scrollTop: scroller.scrollTop,
              clientHeight: scroller.clientHeight,
              scrollHeight: scroller.scrollHeight,
            }
          : null,
      });
      if (block) event.preventDefault();
    };

    const onTouchEnd = () => {
      gesture = null;
    };

    document.addEventListener("touchstart", onTouchStart, { passive: true });
    document.addEventListener("touchmove", onTouchMove, { passive: false });
    document.addEventListener("touchend", onTouchEnd);
    document.addEventListener("touchcancel", onTouchEnd);
    document.addEventListener("focusin", schedule);
    media.addEventListener("change", syncLock);
    media.addEventListener("change", schedule);
    window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);

    return () => {
      cancelAnimationFrame(frame);
      root.removeAttribute("data-sheet-open");
      const el = panel.current;
      if (el) applyLift(el, null);
      fitBackdrops(null, 0);
      document.removeEventListener("touchstart", onTouchStart);
      document.removeEventListener("touchmove", onTouchMove);
      document.removeEventListener("touchend", onTouchEnd);
      document.removeEventListener("touchcancel", onTouchEnd);
      document.removeEventListener("focusin", schedule);
      media.removeEventListener("change", syncLock);
      media.removeEventListener("change", schedule);
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
    };
  }, [panel]);
}
