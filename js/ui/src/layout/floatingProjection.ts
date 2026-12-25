import { clampRect, type LayoutRect } from "@yas-run/core/layout";
import { rebaseFloatingRect, type FloatingViewport } from "./floatingWindow";

/** Lets keyboard commands and parking use the frames as drawn here. */
export interface FloatingScene {
  /** Percentages of this client's current viewport. */
  shown(index: number): LayoutRect;
  /** Convert a frame edited in that viewport to its shared percentages. */
  stored(index: number, next: LayoutRect): LayoutRect;
}

function empty(box: FloatingViewport): boolean {
  return box.width <= 0 || box.height <= 0;
}

export function sameViewport(
  left: FloatingViewport,
  right: FloatingViewport,
): boolean {
  return (
    left.left === right.left &&
    left.top === right.top &&
    left.width === right.width &&
    left.height === right.height
  );
}

function contains(outer: FloatingViewport, inner: FloatingViewport): boolean {
  const slack = 0.5;
  return (
    inner.left >= outer.left - slack &&
    inner.top >= outer.top - slack &&
    inner.left + inner.width <= outer.left + outer.width + slack &&
    inner.top + inner.height <= outer.top + outer.height + slack
  );
}

function sameRect(left: LayoutRect, right: LayoutRect): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

/**
 * Keep each floating window's pixel geometry when only this client's viewport
 * changes. An on-screen keyboard, a dock or a browser resize is local, so the
 * shared percentages must stay as they are.
 *
 * Every frame remembers the viewport its percentages refer to. While the
 * current viewport fits inside that one, edits are converted back to it. A
 * larger viewport can place a window outside it, so the next edit starts from
 * the larger one.
 */
export function createFrameProjection() {
  const references = new WeakMap<
    object,
    { rect: LayoutRect; box: FloatingViewport }
  >();

  function reference(
    key: object,
    rect: LayoutRect,
    live: FloatingViewport,
  ): FloatingViewport {
    if (empty(live)) return live;
    const known = references.get(key);
    if (known && sameRect(known.rect, rect)) return known.box;
    const box = known && contains(known.box, live) ? known.box : live;
    references.set(key, { rect, box });
    return box;
  }

  function show(
    key: object,
    rect: LayoutRect,
    live: FloatingViewport,
  ): LayoutRect {
    const box = reference(key, rect, live);
    return sameViewport(box, live)
      ? clampRect(rect)
      : rebaseFloatingRect(rect, box, live);
  }

  function store(
    key: object,
    rect: LayoutRect,
    next: LayoutRect,
    live: FloatingViewport,
  ): LayoutRect {
    const box = reference(key, rect, live);
    if (sameViewport(box, live) || !contains(box, live)) return next;
    const shown = show(key, rect, live);
    const converted = rebaseFloatingRect(next, live, box);
    // The viewport can hide part of a window. Moving it must not save the
    // clamped size, nor override a size a peer is changing.
    return {
      x: next.x === shown.x ? rect.x : converted.x,
      y: next.y === shown.y ? rect.y : converted.y,
      width: next.width === shown.width ? rect.width : converted.width,
      height: next.height === shown.height ? rect.height : converted.height,
    };
  }

  return { show, store };
}
