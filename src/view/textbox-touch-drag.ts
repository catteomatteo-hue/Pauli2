/**
 * Touch drag-vs-tap controller for `TextBoxElement`s when an InkLayer is active.
 *
 * A finger (`pointerType === "touch"`) pressing on an unfocused text box:
 * - Dragging past `TEXTBOX_FINGER_DRAG_SLOP_PX` (~5px) smoothly moves the box
 *   following the finger without panning/scrolling the canvas (`stopPropagation` +
 *   `touch-action: none`), and commits the frame change to `History`.
 * - A quick single tap (< 5px) enters edit mode (`focusTextBox`).
 *
 * Interactive sub-targets (resize handles, links, task checkboxes, ruler,
 * selection frame) and active multi-touch / Apple Pencil events are left alone.
 */

export const TEXTBOX_FINGER_DRAG_SLOP_PX = 5;

export function isFingerDragOverThreshold(
  dx: number,
  dy: number,
  slop = TEXTBOX_FINGER_DRAG_SLOP_PX,
): boolean {
  return Math.hypot(dx, dy) >= slop;
}

const INTERACTIVE_SELECTOR = [
  ".goodobsidian-page-textbox-handle",
  ".goodobsidian-textbox-link",
  ".goodobsidian-textbox-check",
  ".goodobsidian-textbox-hit",
  "a",
  ".goodobsidian-ruler",
  ".goodobsidian-selection-frame",
  ".goodobsidian-image-frame",
  ".goodobsidian-selection-bar",
  ".goodobsidian-press-menu",
  ".goodobsidian-toolbar",
  ".goodobsidian-sticky-note-badge",
  ".goodobsidian-comment-marker",
].join(", ");

export function isTextBoxInteractiveTarget(target: EventTarget | null): boolean {
  const el = target as { closest?: (selector: string) => unknown } | null;
  if (!el || typeof el.closest !== "function") return false;
  return Boolean(el.closest(INTERACTIVE_SELECTOR));
}

export interface TouchDragBoxTarget {
  key: string;
  root: HTMLElement;
}

export interface TextBoxTouchDragHost<T extends TouchDragBoxTarget> {
  win: Window;
  touchCount(): number;
  resolveTarget(event: PointerEvent): T | null;
  onStartDrag(target: T, downEvent: PointerEvent, moveEvent: PointerEvent): void;
  onQuickTap(target: T): void;
  swallowClick(root: HTMLElement): void;
}

export interface PointerDragOrTapCallbacks {
  win: Window;
  downEvent: PointerEvent;
  root: HTMLElement;
  slopPx: number;
  touchCount?: () => number;
  swallowClick: (root: HTMLElement) => void;
  onDrag: (downEvent: PointerEvent, moveEvent: PointerEvent) => void;
  onTap: (upEvent: PointerEvent) => void;
  onAbort?: () => void;
}

/**
 * Tracks a pointer after `downEvent`: invokes `onDrag` once movement exceeds
 * `slopPx`, or `onTap` on lift. Prevents iOS touch-scroll and focus-on-lift
 * once a drag begins. Returns a cancel function.
 */
export function trackPointerDragOrTap(opts: PointerDragOrTapCallbacks): () => void {
  const { win, downEvent, root, slopPx, touchCount, swallowClick, onDrag, onTap, onAbort } = opts;
  const startX = downEvent.clientX;
  const startY = downEvent.clientY;
  let active = true;

  const onTouchMove = (tEvent: TouchEvent): void => {
    tEvent.stopPropagation();
    if (tEvent.cancelable) tEvent.preventDefault();
  };
  const cleanup = (): void => {
    if (!active) return;
    active = false;
    win.removeEventListener("pointermove", onMove, true);
    win.removeEventListener("pointerup", onUp, true);
    win.removeEventListener("pointercancel", onCancel, true);
    win.removeEventListener("touchmove", onTouchMove, true);
  };
  const onMove = (e: PointerEvent): void => {
    if (touchCount && touchCount() > 1) {
      cleanup();
      onAbort?.();
      return;
    }
    if (e.pointerId !== downEvent.pointerId) return;
    if (!isFingerDragOverThreshold(e.clientX - startX, e.clientY - startY, slopPx)) return;
    cleanup();
    swallowClick(root);
    root.addEventListener("touchend", (t) => t.preventDefault(), { once: true, passive: false });
    onDrag(downEvent, e);
  };
  const onUp = (e: PointerEvent): void => {
    if (e.pointerId !== downEvent.pointerId) return;
    cleanup();
    onTap(e);
  };
  const onCancel = (e: PointerEvent): void => {
    if (e.pointerId !== downEvent.pointerId) return;
    cleanup();
    onAbort?.();
  };

  win.addEventListener("pointermove", onMove, true);
  win.addEventListener("pointerup", onUp, true);
  win.addEventListener("pointercancel", onCancel, true);
  if (downEvent.pointerType === "touch") {
    win.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
  }
  return () => {
    if (!active) return;
    cleanup();
    onAbort?.();
  };
}

export class TextBoxTouchDragController<T extends TouchDragBoxTarget> {
  private cancelActive: (() => void) | null = null;

  constructor(private readonly host: TextBoxTouchDragHost<T>) {}

  get isActive(): boolean {
    return this.cancelActive !== null;
  }

  cancel(): void {
    const cancel = this.cancelActive;
    this.cancelActive = null;
    cancel?.();
  }

  onPointerDown(event: PointerEvent): boolean {
    if (event.pointerType !== "touch" || event.isPrimary === false) return false;
    if (this.cancelActive || this.host.touchCount() > 1) {
      this.cancel();
      return false;
    }
    if (isTextBoxInteractiveTarget(event.target)) return false;
    const target = this.host.resolveTarget(event);
    if (!target) return false;

    event.stopPropagation();
    event.stopImmediatePropagation();
    target.root.addClass("is-touch-tracking");
    const clearTrack = (): void => target.root.removeClass("is-touch-tracking");

    this.cancelActive = trackPointerDragOrTap({
      win: this.host.win,
      downEvent: event,
      root: target.root,
      slopPx: TEXTBOX_FINGER_DRAG_SLOP_PX,
      touchCount: () => this.host.touchCount(),
      swallowClick: (r) => this.host.swallowClick(r),
      onDrag: (down, move) => {
        this.cancelActive = null;
        clearTrack();
        this.host.onStartDrag(target, down, move);
      },
      onTap: (up) => {
        this.cancelActive = null;
        clearTrack();
        up.preventDefault();
        this.host.onQuickTap(target);
      },
      onAbort: () => {
        this.cancelActive = null;
        clearTrack();
      },
    });
    return true;
  }
}

export function findTopmostTouchTextBox<
  TBox extends { id: string },
  TView extends { input: HTMLTextAreaElement; root: HTMLElement },
>(
  pageId: string,
  textBoxes: readonly TBox[],
  inputs: ReadonlyMap<string, TView>,
  activeElement: Element | null,
  canUse: (tb: TBox) => boolean,
): { view: TView; key: string; root: HTMLElement } | null {
  for (let i = textBoxes.length - 1; i >= 0; i--) {
    const tb = textBoxes[i];
    if (!canUse(tb)) continue;
    const key = `${pageId}:${tb.id}`;
    const view = inputs.get(key);
    if (!view || activeElement === view.input) return null;
    return { view, key, root: view.root };
  }
  return null;
}

export function bindTapPointer(el: HTMLElement, onTap: () => void): void {
  let pressed: number | null = null;
  el.addEventListener("pointerdown", (event) => {
    event.stopPropagation();
    event.preventDefault();
    pressed = event.pointerId;
  });
  el.addEventListener("pointerup", (event) => {
    event.stopPropagation();
    if (pressed !== event.pointerId) return;
    pressed = null;
    onTap();
  });
  el.addEventListener("pointercancel", () => {
    pressed = null;
  });
}
