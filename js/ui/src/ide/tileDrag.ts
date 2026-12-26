/**
 * Drag-and-drop of pane assignments.
 *
 * Any element that opens a tile on click (an explorer file, a changed file, a
 * problem, a commit, a reference) can also be *dragged* onto a pane to open
 * there instead of the default target. Sources call {@link startTileDrag} with
 * the same assignment they'd pass to `onOpenTile`; pane drop zones read it with
 * {@link tileDragAssignment} and route it to that specific pane.
 *
 * The payload is a pane assignment, not strictly an IDE tile: the preview
 * panel's parked cards drag terminals (a bare session id) and surfaces the
 * same way, since a pane assignment holds any of them and LayoutContainer's
 * moveToPane is agnostic. Hence the deliberately dumb payload — one opaque
 * string, interpreted only where it lands.
 */

import { createSignal } from "solid-js";
import { isIOS } from "@yas-run/core";
import { paneToolCornerAtPoint, type PaneToolCorner } from "../paneToolCorner";

/** Custom MIME so we only accept our own tile drags (not arbitrary text). */
export const TILE_DND_MIME = "application/x-yas-tile";

/** Write a tile assignment into a transfer. Shared by the native path and the
 *  touch bridge, which has a `DataTransfer` but no `DragEvent`. */
export function fillTileDrag(dt: DataTransfer, assignment: string): void {
  dt.setData(TILE_DND_MIME, assignment);
  dt.setData("text/plain", assignment); // harmless fallback for other targets
  dt.effectAllowed = "copyMove";
}

/** Mark a drag as carrying a tile assignment. Attach to `onDragStart`. */
export function startTileDrag(e: DragEvent, assignment: string): void {
  if (e.dataTransfer) fillTileDrag(e.dataTransfer, assignment);
}

/** The tile assignment a drag carries, or null if it isn't one of ours. */
export function tileDragAssignment(e: DragEvent): string | null {
  return e.dataTransfer?.getData(TILE_DND_MIME) || null;
}

/** True if the drag carries a tile assignment (checked in `onDragOver`, where
 *  the payload isn't readable — so we look at the offered types instead). */
export function isTileDrag(e: DragEvent): boolean {
  return e.dataTransfer?.types.includes(TILE_DND_MIME) ?? false;
}

/** Custom MIME naming the pane a drag started from. A drag whose source
 *  is a pane is a *move* of that pane's content, not another open: the drop
 *  swaps the two panes' assignments, so the content lands in exactly one
 *  place (a swap with an empty pane is a plain move). */
export const PANE_SOURCE_DND_MIME = "application/x-yas-pane-source";

/** Mark a drag as carrying a pane's own assignment: the tile payload plus
 *  the pane it is leaving. Attach to `onDragStart`. */
export function startPaneTileDrag(
  e: DragEvent,
  assignment: string,
  sourcePaneId: string,
): void {
  // The touch bridge captured this pane at pointerdown. A watched split
  // can give the same button a different occupant before dragstart.
  if (paneDragSource(e)) return;
  startTileDrag(e, assignment);
  e.dataTransfer?.setData(PANE_SOURCE_DND_MIME, sourcePaneId);
}

/** The pane a drag left, or null when the drag is not a pane's content
 *  (readable only on `drop`). */
export function paneDragSource(e: DragEvent): string | null {
  return e.dataTransfer?.getData(PANE_SOURCE_DND_MIME) || null;
}

/** True if the drag is a pane's content (checked in `onDragOver`, where the
 *  payload isn't readable — so we look at the offered types instead). */
export function isPaneDrag(e: DragEvent): boolean {
  return e.dataTransfer?.types.includes(PANE_SOURCE_DND_MIME) ?? false;
}

/** The `paneDragSource` of the single-view main view. pane ids are index
 *  paths ("0", "1.0") from enumeratePanes, so this cannot collide. */
export const MAIN_PANE_SOURCE = "main-view";

export interface PaneToolDragSource {
  assignment: string;
  paneId: string;
}

type DragPoint = Pick<MouseEvent, "clientX" | "clientY">;

interface PaneToolDropPreview extends PaneToolDragSource {
  corner: PaneToolCorner | null;
}

// Both the saved corner and the in-flight preview are page-lifetime state.
// Revealing a drag target can structurally replace the source PaneTools for a
// frame; component-local signals and cleanup would strand the gesture on that
// disposed instance. The source key prevents another pane containing the same
// assignment from displaying the source pane's transient preview.
const cornerByAssignment = new Map<string, PaneToolCorner>();
const [cornerRevision, setCornerRevision] = createSignal(0);
const [paneToolDropPreview, setPaneToolDropPreview] =
  createSignal<PaneToolDropPreview | null>(null);
let activePaneToolDropPreview: PaneToolDragSource | null = null;

const samePaneToolDragSource = (
  a: PaneToolDragSource,
  b: PaneToolDragSource,
): boolean => a.assignment === b.assignment && a.paneId === b.paneId;

/** Find a replacement toolbar without interpolating opaque assignments into
 *  a selector. Hidden workspace copies have no HTMLElement offsetParent and
 *  are skipped. */
const livePaneForSource = (source: PaneToolDragSource): HTMLElement | null => {
  for (const toolbar of document.querySelectorAll<HTMLElement>(
    "[data-yas-pane-tools-assignment]",
  )) {
    if (
      toolbar.dataset.yasPaneToolsAssignment !== source.assignment ||
      toolbar.dataset.yasPaneToolsPaneId !== source.paneId
    ) {
      continue;
    }
    const pane = toolbar.offsetParent;
    if (pane instanceof HTMLElement) return pane;
  }
  return null;
};

const activePaneToolPreviewPane = (): HTMLElement | null => {
  return activePaneToolDropPreview
    ? livePaneForSource(activePaneToolDropPreview)
    : null;
};

const updatePaneToolDropPreview = (e: DragPoint): void => {
  const active = activePaneToolDropPreview;
  if (!active) return;
  const pane = activePaneToolPreviewPane();
  if (!pane) return;
  const corner = paneToolCornerAtPoint(
    pane.getBoundingClientRect(),
    e.clientX,
    e.clientY,
  );
  setPaneToolDropPreview((current) =>
    current &&
    samePaneToolDragSource(current, active) &&
    current.corner === corner
      ? current
      : { ...active, corner },
  );
};

const stopPaneToolDropPreview = (): void => {
  window.removeEventListener("dragover", updatePaneToolDropPreview);
  window.removeEventListener("dragend", finishActivePaneToolDropPreview);
  activePaneToolDropPreview = null;
  setPaneToolDropPreview(null);
};

const rememberPaneToolCorner = (
  assignment: string,
  corner: PaneToolCorner,
): void => {
  cornerByAssignment.set(assignment, corner);
  setCornerRevision((revision) => revision + 1);
};

const rememberedPaneToolCorner = (
  assignment: string | undefined,
): PaneToolCorner => {
  cornerRevision();
  return assignment
    ? (cornerByAssignment.get(assignment) ?? "top-right")
    : "top-right";
};

function finishActivePaneToolDropPreview(e: DragPoint): void {
  const active = activePaneToolDropPreview;
  if (!active) return;
  const pane = activePaneToolPreviewPane();
  const corner = pane
    ? paneToolCornerAtPoint(pane.getBoundingClientRect(), e.clientX, e.clientY)
    : null;
  if (corner) rememberPaneToolCorner(active.assignment, corner);
  stopPaneToolDropPreview();
}

const startPaneToolDropPreview = (
  source: PaneToolDragSource,
  e: DragPoint,
): void => {
  // The touch bridge dispatches the same dragstart the native path consumes.
  // Its source hook has already started this controller, so treat that second
  // start as a refresh rather than clearing the valid pre-reflow pane.
  if (
    activePaneToolDropPreview &&
    samePaneToolDragSource(activePaneToolDropPreview, source)
  ) {
    updatePaneToolDropPreview(e);
    return;
  }

  if (!livePaneForSource(source)) return;
  stopPaneToolDropPreview();
  activePaneToolDropPreview = { ...source };
  window.addEventListener("dragover", updatePaneToolDropPreview);
  window.addEventListener("dragend", finishActivePaneToolDropPreview);
  updatePaneToolDropPreview(e);
};

const finishPaneToolDropPreview = (
  source: PaneToolDragSource,
  e: DragPoint,
): void => {
  if (
    !activePaneToolDropPreview ||
    !samePaneToolDragSource(activePaneToolDropPreview, source)
  ) {
    return;
  }
  finishActivePaneToolDropPreview(e);
};

const cancelPaneToolDropPreview = (source: PaneToolDragSource): void => {
  if (
    activePaneToolDropPreview &&
    samePaneToolDragSource(activePaneToolDropPreview, source)
  ) {
    stopPaneToolDropPreview();
  }
};

const displayedPaneToolCorner = (
  source: PaneToolDragSource | undefined,
): PaneToolCorner => {
  const active = rememberedPaneToolCorner(source?.assignment);
  const preview = paneToolDropPreview();
  return source && preview && samePaneToolDragSource(source, preview)
    ? (preview.corner ?? active)
    : active;
};

/** Shared controller consumed by every PaneTools instance. It is exported so
 *  the non-rendering UI suite can prove that a replacement reactive owner
 *  observes both an in-flight preview and the subsequent commit. */
export const paneToolDropPreviewController = {
  start: startPaneToolDropPreview,
  update: updatePaneToolDropPreview,
  finish: finishPaneToolDropPreview,
  finishActive: finishActivePaneToolDropPreview,
  cancel: cancelPaneToolDropPreview,
  displayedCorner: displayedPaneToolCorner,
  remember: rememberPaneToolCorner,
  rememberedCorner: rememberedPaneToolCorner,
};

/**
 * Travel before a press becomes a drag rather than a tap.
 *
 * Deliberately looser than dragReorder's 4px, which measures a press on a
 * whole list row. This handle is one ~24px button whose tap means something
 * else — cycle the toolbar's corner — and a drag swallows that click, so
 * treating a wobbling finger as a drag makes the tap look broken. Erring
 * toward "that was a tap" is the cheaper mistake here.
 */
const TOUCH_DRAG_THRESHOLD_PX = 6;

/**
 * How a touch drag starts.
 *
 * `move` suits a dedicated handle: it can carry `touch-action: none` and has
 * no competing gesture, so any movement means the drag.
 *
 * `long-press` suits anything living in a scrollable list — explorer rows,
 * commits. Those must keep scrolling, so a drag cannot begin on movement
 * without stealing it. Holding still is the one gesture none of them claim.
 *
 * `swipe-left` suits the dock card, whose horizontal swipes are directional:
 * rightward is the card's own swipe-to-dismiss, so a leftward swipe can start
 * the drag immediately. A hold still works too, and a swipe that starts
 * rightward and reverses through the origin becomes a drag as well — only
 * vertical movement (scrolling) stays unclaimed.
 */
export type TouchDragActivation = "move" | "long-press" | "swipe-left";

/** Hold before a press on a list row becomes a drag. Long enough not to fire
 *  during a flick, short enough not to feel broken. */
const LONG_PRESS_MS = 450;
/** Movement during the hold that means "this is a scroll, not a drag". */
const LONG_PRESS_SLOP_PX = 10;

/**
 * Drag anything with a finger or an iPad mouse.
 *
 * HTML5 drag-and-drop never fires from touch, so every `draggable` in this app
 * was mouse-only: pane grips, explorer rows, changed files, search hits,
 * problems, commits, dock cards. `dragReorder` hit this first and solved it
 * for the remotes and roots lists, but the rest cannot borrow that solution —
 * their drop targets are scattered across LayoutContainer, Workspace's main view,
 * the dock and the explorer's own directory rows, each already wired to
 * `dragover`/`drop`.
 *
 * So rather than a second drop protocol, this synthesises the first: one
 * `DataTransfer` — filled by the caller, exactly as its `onDragStart` would —
 * carried across real `DragEvent`s dispatched at whatever `elementFromPoint`
 * reports under the finger. Every existing handler runs unchanged, including
 * the window-level listeners that reveal the dock as a park target. They
 * cannot tell the difference, which is the point.
 *
 * Desktop mouse and pen keep the native path (real drag image, edge
 * autoscroll). iPad mouse/trackpad input uses this bridge on movement in any
 * direction, since native dragging can fail to start there. Touch keeps the
 * gestures in {@link TouchDragActivation} so lists still scroll and swipe.
 */
/** Optional behaviours for {@link startTouchDrag}. */
export interface TouchDragOptions {
  /** A hold released without travel is a right-click: rather than dropping
   *  the payload back on the element it lifted from, dispatch a contextmenu
   *  where the finger rises (and swallow the click the release also
   *  produces). Pair with a `null` fill on elements that have a menu but
   *  nothing to drag. */
  holdMenu?: boolean;
  /** Source-owned lifecycle. Synthetic DragEvents still drive every drop
   *  target; these hooks cover source UI that must preview/commit before a
   *  touch drop can synchronously replace or unmount it. */
  onDragBegin?: (event: PointerEvent) => void;
  onDragMove?: (event: PointerEvent) => void;
  onDragFinish?: (event: PointerEvent) => void;
  onDragCancel?: (event: PointerEvent) => void;
}

export function startTouchDrag(
  e: PointerEvent,
  fill: ((data: DataTransfer) => void) | null,
  activate: TouchDragActivation = "move",
  options?: TouchDragOptions,
): void {
  if (e.pointerType === "touch") {
    startPointerDrag(e, fill, activate, options);
  } else if (isIOSMouseDrag(e) && fill) {
    // Mouse movement has no competing scroll/swipe gesture and a stationary
    // hold remains a click. Menu-only rows have no payload to drag.
    startPointerDrag(e, fill, "move", options);
  }
}

// Claim only primary iPad mouse input. Pen input retains native dragging;
// running both paths would let one dragend tear down the other's drop zones.
const isIOSMouseDrag = (e: PointerEvent): boolean =>
  e.pointerType === "mouse" && e.button === 0 && isIOS();

let pointerDragActive = false;

function startPointerDrag(
  e: PointerEvent,
  fill: ((data: DataTransfer) => void) | null,
  activate: TouchDragActivation,
  options?: TouchDragOptions,
): void {
  const handle = e.currentTarget as HTMLElement | null;
  if (!handle || pointerDragActive || typeof DataTransfer !== "function")
    return;

  const data = new DataTransfer();
  fill?.(data);
  pointerDragActive = true;
  // Suppress compatibility mousedown/text selection while preserving the
  // click from a press released before the drag threshold.
  if (e.pointerType === "mouse") e.preventDefault();

  // iPad supports native touch dragging too. Disable it for the whole press,
  // including a hold before our movement threshold: native drag takeover
  // cancels the pointer stream the bridge needs to deliver its drop.
  const draggable = handle.getAttribute("draggable");
  handle.draggable = false;
  const blockNativeDrag = (event: DragEvent) => {
    if (!event.isTrusted) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  handle.addEventListener("dragstart", blockNativeDrag, true);

  const startX = e.clientX;
  const startY = e.clientY;
  let dragging = false;
  /** The hold completed (long-press / swipe-left only). */
  let held = false;
  /** The drag travelled past the tap threshold. */
  let dragMoved = false;
  let over: Element | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let last: PointerEvent = e;

  const blockTouch = (ev: Event) => {
    if (!dragging) return;
    if (ev.cancelable) ev.preventDefault();
    ev.stopPropagation();
  };
  // A long press is also how Android offers text selection and a context
  // menu; neither is what the finger asked for once a drag is under way.
  // `stopPropagation` as well as `preventDefault`, for the same reason
  // `blockTouch` needs it: preventDefault only suppresses the *browser's*
  // menu, and an explorer row carries its own `onContextMenu` on the very
  // element this drag started from — Android fires the event at ~500ms,
  // inside the drag, so without this the rename/delete menu opens mid-drag.
  const blockMenu = (ev: Event) => {
    if (!dragging) return;
    ev.preventDefault();
    ev.stopPropagation();
  };

  const fire = (target: EventTarget | null, type: string, ev: PointerEvent) => {
    target?.dispatchEvent(
      new DragEvent(type, {
        dataTransfer: data,
        bubbles: true,
        cancelable: true,
        clientX: ev.clientX,
        clientY: ev.clientY,
      }),
    );
  };

  const moved = (ev: PointerEvent, by: number) =>
    Math.abs(ev.clientX - startX) > by || Math.abs(ev.clientY - startY) > by;

  const begin = (ev: PointerEvent) => {
    dragging = true;
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    // A watch can remove the pressed tab before movement starts. Capture
    // would throw on a detached handle; the window listeners still work.
    if (handle.isConnected) handle.setPointerCapture?.(ev.pointerId);
    // Only now does the page stop scrolling under the finger. A row cannot
    // carry `touch-action: none` the way a dedicated handle can — that would
    // cost the list its scrolling — so the block goes on for the drag's
    // duration instead. Capture-phase and non-passive: passive listeners
    // cannot preventDefault, and stopping propagation keeps a row's own touch
    // gestures (the dock card's swipe-to-dismiss) from reading the same move.
    window.addEventListener("touchmove", blockTouch, {
      passive: false,
      capture: true,
    });
    window.addEventListener("contextmenu", blockMenu, { capture: true });
    options?.onDragBegin?.(ev);
    // Match a native dragstart handler's ordering: source-owned setup runs
    // while the handle is still mounted, before the synthetic event bubbles
    // to workspace listeners that can reveal panels and reflow the source.
    fire(handle, "dragstart", ev);
  };

  const updateTarget = (ev: PointerEvent) => {
    // Capture routes the pointer events here, but hit-testing is ours to do.
    const el = document.elementFromPoint(ev.clientX, ev.clientY);
    if (el !== over) {
      // Enter the new target before leaving the old, as the real sequence
      // does. The order is not cosmetic: listeners depth-count enter/leave to
      // decide a drag is in flight, and leaving first drops that count to
      // zero — which unmounts the dock, the very target being dragged to.
      if (el) fire(el, "dragenter", ev);
      if (over) fire(over, "dragleave", ev);
      over = el;
    }
    return el;
  };

  const onMove = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    last = ev;
    if (!dragging) {
      if (activate === "swipe-left") {
        // Leftward and horizontal-dominant: the drag. Rightward is the
        // card's swipe-to-dismiss and vertical its scroll — but either can
        // reverse into a leftward drag mid-gesture, so only the hold timer
        // is cancelled; the listeners stay armed until the finger lifts.
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (dx <= -TOUCH_DRAG_THRESHOLD_PX && Math.abs(dx) >= Math.abs(dy)) {
          begin(ev);
        } else {
          if (holdTimer !== null && moved(ev, LONG_PRESS_SLOP_PX)) {
            clearTimeout(holdTimer);
            holdTimer = null;
          }
          return;
        }
      } else if (activate === "long-press") {
        // Moving before the hold completes means this was a scroll or a
        // swipe, which the page is entitled to handle instead.
        if (moved(ev, LONG_PRESS_SLOP_PX)) stop();
        return;
      } else {
        if (!moved(ev, TOUCH_DRAG_THRESHOLD_PX)) return;
        begin(ev);
      }
    }
    if (!dragMoved && moved(ev, TOUCH_DRAG_THRESHOLD_PX)) dragMoved = true;
    const el = updateTarget(ev);
    if (el) fire(el, "dragover", ev);
    options?.onDragMove?.(ev);
  };

  // The release also produces a click, which on this handle means "move the
  // toolbar to the next corner" — not what a completed drag or a menu asked
  // for. The native path gets this for free; here it has to be swallowed.
  const swallowClick = () => {
    const swallow = (click: Event) => {
      click.stopPropagation();
      click.preventDefault();
    };
    handle.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(
      () => handle.removeEventListener("click", swallow, { capture: true }),
      0,
    );
  };

  const onUp = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    stop();
    if (options?.holdMenu && held && !dragMoved) {
      // A hold that went nowhere is a right-click, not a drop on the element
      // the press started from. Balance the drag the hold began, then open
      // the context menu where the finger lifts.
      if (dragging) {
        options?.onDragCancel?.(ev);
        fire(handle, "dragend", ev);
      }
      handle.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: ev.clientX,
          clientY: ev.clientY,
        }),
      );
      swallowClick();
      return;
    }
    if (!dragging) return; // a tap: leave the click alone
    // Source state must settle before a drop handler can synchronously move or
    // unmount it. The target still receives the canonical synthetic drop.
    options?.onDragFinish?.(ev);
    // A peer can move a different pane under a stationary finger.
    const el = updateTarget(ev);
    if (el) fire(el, "drop", ev);
    fire(handle, "dragend", ev);
    swallowClick();
  };

  const onCancel = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    stop();
    if (!dragging) return;
    options?.onDragCancel?.(ev);
    if (over) fire(over, "dragleave", ev);
    fire(handle, "dragend", ev);
  };
  const onBlur = () => onCancel(last);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    onCancel(last);
  };

  const stop = () => {
    pointerDragActive = false;
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("touchmove", blockTouch, { capture: true });
    window.removeEventListener("contextmenu", blockMenu, { capture: true });
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("keydown", onKeyDown);
    handle.removeEventListener("dragstart", blockNativeDrag, true);
    if (draggable === null) handle.removeAttribute("draggable");
    else handle.setAttribute("draggable", draggable);
    handle.removeEventListener("touchstart", preventGripTouch, true);
    if (handle.hasPointerCapture?.(e.pointerId))
      handle.releasePointerCapture(e.pointerId);
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  window.addEventListener("blur", onBlur);
  window.addEventListener("keydown", onKeyDown);
  if (activate === "long-press" || activate === "swipe-left") {
    holdTimer = setTimeout(() => {
      holdTimer = null;
      held = true;
      // Still down and still still: the press was a request to drag, not to
      // scroll past. Everything after this point is the same as a handle's.
      // A null fill means the element has nothing to drag — the hold only
      // arms the menu a stationary release asks for.
      if (!dragging && fill) begin(last);
    }, LONG_PRESS_MS);
  }
}

// Installed on the element, non-passive, because cancelling pointerdown alone
// does not consistently suppress iPad's compatibility mouse/focus handling.
const preventGripTouch = (event: TouchEvent) => event.preventDefault();

/**
 * Drag a pane's content with a finger or an iPad mouse.
 *
 * A dedicated handle, so it activates on movement rather than on a hold: it
 * carries `touch-action: none` and its only other gesture is a tap.
 */
export function startPanePointerDrag(
  e: PointerEvent,
  assignment: string,
  sourcePaneId: string,
  options?: TouchDragOptions,
): void {
  // iPad mouse/trackpad input emits mouse pointers, but native HTML dragging
  // can fail to start from the tab-bar button. Desktop mouse and pen input
  // keep native dragging; the explicit mouse fallback must not claim a pen.
  if (e.pointerType !== "touch" && !isIOSMouseDrag(e)) return;
  const handle = e.currentTarget as HTMLElement | null;
  if (!handle || pointerDragActive || typeof DataTransfer !== "function")
    return;
  // This dedicated grip owns the press; it has no scrolling or text-selection
  // gesture. Keep focus on the pane while either a finger or mouse drags it.
  e.preventDefault();
  handle.addEventListener("touchstart", preventGripTouch, {
    capture: true,
    passive: false,
  });
  startPointerDrag(
    e,
    (data) => {
      fillTileDrag(data, assignment);
      data.setData(PANE_SOURCE_DND_MIME, sourcePaneId);
    },
    "move",
    options,
  );
}

/** Custom MIME for explorer move drags: a file/dir dragged onto a directory
 *  row moves it there (docs/design/fs-write.md: rename and move are one op). */
export const FS_MOVE_DND_MIME = "application/x-yas-fs-move";

export interface FsMovePayload {
  connectionId: string;
  /** The session root the path is relative to — drops only apply within
   *  the same tree. */
  root: string;
  relPath: string;
}

/** Write an explorer path into a transfer (see {@link fillTileDrag}). */
export function fillFsMoveDrag(dt: DataTransfer, payload: FsMovePayload): void {
  dt.setData(FS_MOVE_DND_MIME, JSON.stringify(payload));
}

/** Mark a drag as carrying an explorer path (alongside any tile payload). */
export function addFsMoveDrag(e: DragEvent, payload: FsMovePayload): void {
  if (e.dataTransfer) fillFsMoveDrag(e.dataTransfer, payload);
}

/** The move payload a drop carries, or null (readable only on `drop`). */
export function fsMovePayload(e: DragEvent): FsMovePayload | null {
  const raw = e.dataTransfer?.getData(FS_MOVE_DND_MIME);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as FsMovePayload;
  } catch {
    return null;
  }
}

/** True if the drag carries an explorer path (checked in `onDragOver`). */
export function isFsMoveDrag(e: DragEvent): boolean {
  return e.dataTransfer?.types.includes(FS_MOVE_DND_MIME) ?? false;
}
