import { expect, it } from "vitest";
import { createFrameProjection } from "../layout/floatingProjection";

const full = { left: 0, top: 0, width: 1000, height: 800 };
const keyboard = { ...full, height: 400 };
const rect = { x: 20, y: 30, width: 50, height: 50 };

it("restores the exact frame after a keyboard closes", () => {
  const { show } = createFrameProjection();
  const key = {};
  expect(show(key, rect, full)).toEqual(rect);
  // 240-640px of 800 is 60-160% of 400.
  expect(show(key, rect, keyboard)).toEqual({ ...rect, y: 60, height: 100 });
  expect(show(key, rect, full)).toEqual(rect);
});

it("interprets a peer's edit against the full viewport while a keyboard is open", () => {
  const { show } = createFrameProjection();
  const key = {};
  show(key, rect, full);
  show(key, rect, keyboard);
  const moved = { ...rect, y: 10 };
  expect(show(key, moved, keyboard)).toEqual({ ...rect, y: 20, height: 100 });
  expect(show(key, moved, full)).toEqual(moved);
});

it("saves a move without the size hidden by a smaller viewport", () => {
  const { show, store } = createFrameProjection();
  const key = {};
  show(key, rect, full);
  const shown = show(key, rect, keyboard);
  const next = store(key, rect, { ...shown, y: 10 }, keyboard);
  expect(next).toEqual({ ...rect, y: 5 });
  expect(show(key, next, keyboard)).toEqual({ ...shown, y: 10 });
});

it("keeps a window anchored to the right when a dock takes space", () => {
  const { show, store } = createFrameProjection();
  const key = {};
  const docked = { ...full, width: 800 };
  const right = { x: 60, y: 30, width: 40, height: 50 };
  show(key, right, full);
  expect(show(key, right, docked)).toEqual({ ...right, x: 50, width: 50 });
  // Snap a different window to the edge while the dock is open.
  show(rect, rect, full);
  const shown = show(rect, rect, docked);
  const next = store(rect, rect, { ...shown, x: 100 - shown.width }, docked);
  expect(next).toEqual({ ...rect, x: 50 });
  expect(show(rect, next, full)).toEqual({ ...rect, x: 50 });
});

it("starts from a larger viewport once a window is edited there", () => {
  const { show, store } = createFrameProjection();
  const key = {};
  const large = { ...full, width: 2000 };
  show(key, rect, full);
  const shown = show(key, rect, large);
  expect(shown).toEqual({ ...rect, x: 10, width: 25 });
  // This position does not exist in the original viewport.
  const next = { ...shown, x: 70 };
  expect(store(key, rect, next, large)).toEqual(next);
  expect(show(key, next, large)).toEqual(next);
});

it("ignores a hidden scene", () => {
  const { show } = createFrameProjection();
  const key = {};
  const hidden = { ...full, width: 0, height: 0 };
  expect(show(key, rect, hidden)).toEqual(rect);
  expect(show(key, rect, full)).toEqual(rect);
  show(key, rect, hidden);
  expect(show(key, rect, keyboard)).toEqual({ ...rect, y: 60, height: 100 });
});
