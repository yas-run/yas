import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  startTouchDrag,
  startPanePointerDrag,
  startPaneTileDrag,
  fillTileDrag,
  tileDragAssignment,
  paneDragSource,
  type TouchDragActivation,
} from "../ide/tileDrag";

/** jsdom has no DataTransfer; the drag only ever uses it as a MIME map. */
class FakeDataTransfer {
  private store = new Map<string, string>();
  effectAllowed = "";
  setData(type: string, value: string): void {
    this.store.set(type, value);
  }
  getData(type: string): string {
    return this.store.get(type) ?? "";
  }
  get types(): string[] {
    return [...this.store.keys()];
  }
}

/** Nor DragEvent; a MouseEvent that carries the transfer is all fire()
 *  builds. */
class FakeDragEvent extends MouseEvent {
  dataTransfer: FakeDataTransfer | null;
  constructor(
    type: string,
    init: MouseEventInit & { dataTransfer?: FakeDataTransfer },
  ) {
    super(type, init);
    this.dataTransfer = init.dataTransfer ?? null;
  }
}

/** Nor PointerEvent; a MouseEvent carries the same fields. */
function pointerEvent(
  type: string,
  x: number,
  y: number,
  pointerType = "touch",
  button = 0,
  pointerId = 1,
): Event {
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button,
  });
  Object.defineProperty(ev, "pointerId", { value: pointerId });
  Object.defineProperty(ev, "pointerType", { value: pointerType });
  return ev;
}

describe("pointer drag bridge", () => {
  const realDataTransfer = globalThis.DataTransfer;
  const realDragEvent = globalThis.DragEvent;
  const realElementFromPoint = document.elementFromPoint;
  let el: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as Record<string, unknown>).DataTransfer = FakeDataTransfer;
    (globalThis as Record<string, unknown>).DragEvent = FakeDragEvent;
    el = document.createElement("div");
    document.body.appendChild(el);
  });

  afterEach(() => {
    window.dispatchEvent(new Event("blur"));
    vi.unstubAllGlobals();
    vi.useRealTimers();
    (globalThis as Record<string, unknown>).DataTransfer = realDataTransfer;
    (globalThis as Record<string, unknown>).DragEvent = realDragEvent;
    document.elementFromPoint = realElementFromPoint;
    el.remove();
  });

  /** Press on the row; startTouchDrag reads currentTarget, so the call has
   *  to happen inside a real dispatch. */
  function press(fill: ((data: DataTransfer) => void) | null): void {
    el.addEventListener("pointerdown", (e) =>
      startTouchDrag(e as PointerEvent, fill, "long-press", {
        holdMenu: true,
      }),
    );
    el.dispatchEvent(pointerEvent("pointerdown", 10, 10));
  }

  it.each([
    { platform: "MacIntel", activate: "swipe-left", x: 40, y: 10 },
    { platform: "iPad", activate: "swipe-left", x: 10, y: 40 },
    { platform: "MacIntel", activate: "long-press", x: 40, y: 40 },
  ] as const)(
    "drags an iPad mouse sidebar source on movement: $platform $activate",
    ({ platform, activate, x, y }) => {
      vi.stubGlobal("navigator", { platform, maxTouchPoints: 5 });
      const target = document.body.appendChild(document.createElement("div"));
      document.elementFromPoint = () => target;
      el.draggable = true;
      const started = vi.fn();
      const dropped = vi.fn();
      const ended = vi.fn();
      const clicked = vi.fn();
      const menu = vi.fn();
      el.addEventListener("dragstart", started);
      el.addEventListener("dragend", ended);
      el.addEventListener("click", clicked);
      el.addEventListener("contextmenu", menu);
      target.addEventListener("drop", (event) => {
        const drag = event as DragEvent;
        dropped(tileDragAssignment(drag), paneDragSource(drag));
      });
      el.addEventListener("pointerdown", (event) =>
        startTouchDrag(event, (data) => fillTileDrag(data, "dev:7"), activate, {
          holdMenu: true,
        }),
      );

      const down = pointerEvent("pointerdown", 10, 10, "mouse");
      el.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
      expect(el.draggable).toBe(false);
      window.dispatchEvent(pointerEvent("pointermove", 13, 10, "mouse"));
      expect(started).not.toHaveBeenCalled();
      window.dispatchEvent(pointerEvent("pointermove", x, y, "mouse"));
      window.dispatchEvent(pointerEvent("pointerup", x, y, "mouse"));
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));

      expect(started).toHaveBeenCalledOnce();
      expect(dropped).toHaveBeenCalledExactlyOnceWith("dev:7", null);
      expect(ended).toHaveBeenCalledOnce();
      expect(clicked).not.toHaveBeenCalled();
      expect(menu).not.toHaveBeenCalled();
      expect(el.draggable).toBe(true);
      target.remove();
    },
  );

  it.each<TouchDragActivation>(["swipe-left", "long-press"])(
    "leaves a stationary iPad mouse click alone for %s sources",
    (activate) => {
      vi.stubGlobal("navigator", { platform: "MacIntel", maxTouchPoints: 5 });
      const started = vi.fn();
      const clicked = vi.fn();
      const menu = vi.fn();
      el.addEventListener("dragstart", started);
      el.addEventListener("click", clicked);
      el.addEventListener("contextmenu", menu);
      el.addEventListener("pointerdown", (event) =>
        startTouchDrag(event, (data) => fillTileDrag(data, "dev:7"), activate, {
          holdMenu: true,
        }),
      );
      el.dispatchEvent(pointerEvent("pointerdown", 10, 10, "mouse"));
      vi.advanceTimersByTime(700);
      window.dispatchEvent(pointerEvent("pointerup", 10, 10, "mouse"));
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(started).not.toHaveBeenCalled();
      expect(menu).not.toHaveBeenCalled();
      expect(clicked).toHaveBeenCalledOnce();
    },
  );

  it("leaves iPad mouse input alone on menu-only rows", () => {
    vi.stubGlobal("navigator", { platform: "MacIntel", maxTouchPoints: 5 });
    const started = vi.fn();
    const menu = vi.fn();
    el.addEventListener("dragstart", started);
    el.addEventListener("contextmenu", menu);
    el.addEventListener("pointerdown", (event) =>
      startTouchDrag(event, null, "long-press", { holdMenu: true }),
    );
    const down = pointerEvent("pointerdown", 10, 10, "mouse");
    el.dispatchEvent(down);
    window.dispatchEvent(pointerEvent("pointermove", 50, 50, "mouse"));
    vi.advanceTimersByTime(700);
    window.dispatchEvent(pointerEvent("pointerup", 50, 50, "mouse"));
    expect(down.defaultPrevented).toBe(false);
    expect(started).not.toHaveBeenCalled();
    expect(menu).not.toHaveBeenCalled();
  });

  it.each(["MacIntel", "iPad"])(
    "drops an iPad mouse grip once with the pane payload (%s)",
    (platform) => {
      vi.stubGlobal("navigator", { platform, maxTouchPoints: 5 });
      const target = document.body.appendChild(document.createElement("div"));
      document.elementFromPoint = () => target;
      const dropped = vi.fn();
      const started = vi.fn();
      const ended = vi.fn();
      target.addEventListener("drop", (event) => {
        const drag = event as DragEvent;
        dropped(tileDragAssignment(drag), paneDragSource(drag));
      });
      el.addEventListener("dragstart", started);
      el.addEventListener("dragend", ended);
      el.addEventListener("pointerdown", (event) =>
        startPanePointerDrag(event, "surface:dev:7", "0.1"),
      );

      const down = pointerEvent("pointerdown", 10, 10, "mouse");
      el.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
      window.dispatchEvent(pointerEvent("pointermove", 13, 10, "mouse"));
      expect(started).not.toHaveBeenCalled();
      window.dispatchEvent(pointerEvent("pointermove", 40, 40, "mouse"));
      window.dispatchEvent(pointerEvent("pointerup", 40, 40, "mouse"));
      expect(started).toHaveBeenCalledOnce();
      expect(dropped).toHaveBeenCalledExactlyOnceWith("surface:dev:7", "0.1");
      expect(ended).toHaveBeenCalledOnce();
      target.remove();
    },
  );

  it.each(["changes", "removes"])(
    "keeps the pressed pane when a peer %s the tab before the first move",
    (edit) => {
      const target = document.body.appendChild(document.createElement("div"));
      document.elementFromPoint = () => target;
      el.setPointerCapture = vi.fn();
      const dropped = vi.fn();
      // A nested split collapses between the press and synthetic dragstart.
      el.addEventListener("pointerdown", (event) =>
        startPanePointerDrag(event, "surface:dev:7", "0.0"),
      );
      el.addEventListener("dragstart", (event) =>
        startPaneTileDrag(event, "surface:dev:8", "0"),
      );
      target.addEventListener("drop", (event) =>
        dropped(tileDragAssignment(event), paneDragSource(event)),
      );

      el.dispatchEvent(pointerEvent("pointerdown", 10, 10));
      if (edit === "removes") el.remove();
      window.dispatchEvent(pointerEvent("pointermove", 50, 50));
      window.dispatchEvent(pointerEvent("pointerup", 50, 50));

      target.remove();
      expect(el.setPointerCapture).toHaveBeenCalledTimes(
        edit === "removes" ? 0 : 1,
      );
      expect(dropped).toHaveBeenCalledExactlyOnceWith("surface:dev:7", "0.0");
    },
  );

  it("clears the old drop preview when a peer swaps panes under a stationary finger", () => {
    const first = el.appendChild(document.createElement("div"));
    const next = el.appendChild(document.createElement("div"));
    const seen: string[] = [];
    first.addEventListener("dragleave", () => seen.push("leave"));
    next.addEventListener("dragenter", () => seen.push("enter"));
    next.addEventListener("drop", () => seen.push("drop"));
    el.addEventListener("pointerdown", (event) =>
      startPanePointerDrag(event, "surface:dev:7", "0"),
    );

    document.elementFromPoint = () => first;
    el.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    window.dispatchEvent(pointerEvent("pointermove", 50, 50));
    document.elementFromPoint = () => next;
    window.dispatchEvent(pointerEvent("pointerup", 50, 50));

    expect(seen).toEqual(["enter", "leave", "drop"]);
  });

  it("claims a touch grip before a hold can start native dragging or move focus", () => {
    const target = document.body.appendChild(document.createElement("div"));
    document.elementFromPoint = () => target;
    el.draggable = true;
    const dropped = vi.fn();
    target.addEventListener("drop", dropped);
    el.addEventListener("pointerdown", (event) =>
      startPanePointerDrag(event, "surface:dev:7", "0.1"),
    );
    const down = pointerEvent("pointerdown", 10, 10);
    el.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    const touchStart = new Event("touchstart", {
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(touchStart);
    expect(touchStart.defaultPrevented).toBe(true);
    vi.advanceTimersByTime(700);
    expect(el.draggable).toBe(false);
    window.dispatchEvent(pointerEvent("pointermove", 50, 50));
    window.dispatchEvent(pointerEvent("pointerup", 50, 50));
    expect(dropped).toHaveBeenCalledOnce();
    expect(el.draggable).toBe(true);
    const nextTouch = new Event("touchstart", { cancelable: true });
    el.dispatchEvent(nextTouch);
    expect(nextTouch.defaultPrevented).toBe(false);
    target.remove();
  });

  it("does not start a second bridge when another finger presses the grip", () => {
    document.elementFromPoint = () => el;
    el.draggable = true;
    const dropped = vi.fn();
    el.addEventListener("drop", dropped);
    el.addEventListener("pointerdown", (event) =>
      startPanePointerDrag(event, "surface:dev:7", "0.1"),
    );
    el.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    const second = pointerEvent("pointerdown", 20, 20, "touch", 0, 2);
    // A second press must not snapshot draggable=false and restore it later.
    el.dispatchEvent(second);
    window.dispatchEvent(pointerEvent("pointermove", 90, 90, "touch", 0, 2));
    window.dispatchEvent(pointerEvent("pointerup", 90, 90, "touch", 0, 2));
    expect(dropped).not.toHaveBeenCalled();
    window.dispatchEvent(pointerEvent("pointermove", 50, 50));
    window.dispatchEvent(pointerEvent("pointerup", 50, 50));
    expect(dropped).toHaveBeenCalledOnce();
    expect(el.draggable).toBe(true);
  });

  it.each([
    {
      platform: "MacIntel",
      maxTouchPoints: 0,
      pointerType: "mouse",
      button: 0,
    },
    { platform: "MacIntel", maxTouchPoints: 5, pointerType: "pen", button: 0 },
    {
      platform: "MacIntel",
      maxTouchPoints: 5,
      pointerType: "mouse",
      button: 2,
    },
    {
      platform: "MacIntel",
      maxTouchPoints: 5,
      pointerType: "mouse",
      button: 1,
    },
  ])(
    "leaves native/non-primary input alone: $pointerType $button $maxTouchPoints",
    (input) => {
      vi.stubGlobal("navigator", input);
      const started = vi.fn();
      el.addEventListener("dragstart", started);
      el.addEventListener("pointerdown", (event) => {
        startPanePointerDrag(event, "surface:dev:7", "0");
        startTouchDrag(
          event,
          (data) => fillTileDrag(data, "surface:dev:7"),
          "swipe-left",
        );
      });
      const down = pointerEvent(
        "pointerdown",
        10,
        10,
        input.pointerType,
        input.button,
      );
      el.dispatchEvent(down);
      window.dispatchEvent(
        pointerEvent("pointermove", 50, 50, input.pointerType),
      );
      window.dispatchEvent(
        pointerEvent("pointerup", 50, 50, input.pointerType),
      );
      expect(down.defaultPrevented).toBe(false);
      expect(started).not.toHaveBeenCalled();
    },
  );

  it.each(["blur", "Escape"])(
    "cancels an iPad mouse grip on %s without dropping",
    (reason) => {
      vi.stubGlobal("navigator", { platform: "MacIntel", maxTouchPoints: 5 });
      const target = document.body.appendChild(document.createElement("div"));
      document.elementFromPoint = () => target;
      const dropped = vi.fn();
      const ended = vi.fn();
      target.addEventListener("drop", dropped);
      el.addEventListener("dragend", ended);
      el.addEventListener("pointerdown", (event) =>
        startPanePointerDrag(event, "surface:dev:7", "0"),
      );
      el.dispatchEvent(pointerEvent("pointerdown", 10, 10, "mouse"));
      window.dispatchEvent(pointerEvent("pointermove", 50, 50, "mouse"));
      window.dispatchEvent(
        reason === "blur"
          ? new Event("blur")
          : new KeyboardEvent("keydown", { key: "Escape" }),
      );
      window.dispatchEvent(pointerEvent("pointerup", 50, 50, "mouse"));
      expect(dropped).not.toHaveBeenCalled();
      expect(ended).toHaveBeenCalledOnce();
      target.remove();
    },
  );

  it("opens the menu when a hold releases without moving", () => {
    const menus: { x: number; y: number }[] = [];
    let drags = 0;
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      menus.push({
        x: (e as MouseEvent).clientX,
        y: (e as MouseEvent).clientY,
      });
    });
    el.addEventListener("dragstart", () => drags++);

    press(null); // a row with nothing to drag still has a menu
    vi.advanceTimersByTime(500); // past the 450ms hold
    window.dispatchEvent(pointerEvent("pointerup", 10, 10));

    expect(menus).toEqual([{ x: 10, y: 10 }]);
    expect(drags).toBe(0);

    // The release also produces a click; the row must never see it.
    let clicks = 0;
    el.addEventListener("click", () => clicks++);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    el.dispatchEvent(click);
    expect(clicks).toBe(0);
    expect(click.defaultPrevented).toBe(true);
  });

  it("does not drop on itself when a held drag never moved", () => {
    const seen: string[] = [];
    el.addEventListener("dragstart", () => seen.push("dragstart"));
    el.addEventListener("drop", () => seen.push("drop"));
    el.addEventListener("dragend", () => seen.push("dragend"));
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      seen.push("contextmenu");
    });
    document.elementFromPoint = () => el;

    press((dt) => dt.setData("text/plain", "x"));
    vi.advanceTimersByTime(500); // the hold begins the drag
    window.dispatchEvent(pointerEvent("pointerup", 10, 10));

    // The drag is balanced, but the payload is not dropped on the row it
    // lifted from — the release is a right-click instead.
    expect(seen).toEqual(["dragstart", "dragend", "contextmenu"]);
  });

  it("drags as before when the held finger moves", () => {
    const seen: string[] = [];
    el.addEventListener("dragstart", () => seen.push("dragstart"));
    el.addEventListener("drop", () => seen.push("drop"));
    el.addEventListener("dragend", () => seen.push("dragend"));
    el.addEventListener("contextmenu", () => seen.push("contextmenu"));
    document.elementFromPoint = () => el;

    press((dt) => dt.setData("text/plain", "x"));
    vi.advanceTimersByTime(500);
    window.dispatchEvent(pointerEvent("pointermove", 40, 40));
    window.dispatchEvent(pointerEvent("pointerup", 40, 40));

    expect(seen).toEqual(["dragstart", "drop", "dragend"]);
  });

  it("settles the source lifecycle before the synthetic drop", () => {
    const seen: string[] = [];
    el.addEventListener("dragstart", () => seen.push("dragstart"));
    el.addEventListener("drop", () => seen.push("drop"));
    el.addEventListener("dragend", () => seen.push("dragend"));
    document.elementFromPoint = () => el;
    el.addEventListener("pointerdown", (e) =>
      startTouchDrag(
        e as PointerEvent,
        (dt) => dt.setData("text/plain", "x"),
        "move",
        {
          onDragBegin: () => seen.push("begin"),
          onDragMove: () => seen.push("move"),
          onDragFinish: () => seen.push("finish"),
          onDragCancel: () => seen.push("cancel"),
        },
      ),
    );

    el.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    window.dispatchEvent(pointerEvent("pointermove", 30, 30));
    window.dispatchEvent(pointerEvent("pointerup", 30, 30));

    expect(seen).toEqual([
      "begin",
      "dragstart",
      "move",
      "finish",
      "drop",
      "dragend",
    ]);
  });

  it("keeps the source lifecycle alive when drag UI replaces the handle", () => {
    const seen: string[] = [];
    const replacement = document.createElement("div");
    document.body.appendChild(replacement);
    el.addEventListener("dragstart", () => seen.push("dragstart"));
    el.addEventListener("dragend", () => seen.push("dragend"));
    replacement.addEventListener("dragenter", () => seen.push("dragenter"));
    replacement.addEventListener("dragover", () => seen.push("dragover"));
    replacement.addEventListener("drop", () => seen.push("drop"));
    document.elementFromPoint = () => replacement;
    el.addEventListener("pointerdown", (e) =>
      startTouchDrag(
        e as PointerEvent,
        (dt) => dt.setData("text/plain", "x"),
        "move",
        {
          onDragBegin: () => {
            seen.push("begin");
            // Drag-target UI can synchronously replace the source chrome.
            // The window-owned gesture and its source lifecycle must survive.
            el.remove();
          },
          onDragMove: () => seen.push("move"),
          onDragFinish: () => seen.push("finish"),
        },
      ),
    );

    el.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    window.dispatchEvent(pointerEvent("pointermove", 30, 30));
    window.dispatchEvent(pointerEvent("pointerup", 30, 30));
    replacement.remove();

    expect(seen).toEqual([
      "begin",
      "dragstart",
      "dragenter",
      "dragover",
      "move",
      "finish",
      "drop",
      "dragend",
    ]);
  });

  it("cancels the source before balancing target and drag events", () => {
    const seen: string[] = [];
    const target = document.createElement("div");
    document.body.appendChild(target);
    el.addEventListener("dragstart", () => seen.push("dragstart"));
    el.addEventListener("dragend", () => seen.push("dragend"));
    target.addEventListener("dragenter", () => seen.push("dragenter"));
    target.addEventListener("dragover", () => seen.push("dragover"));
    target.addEventListener("dragleave", () => seen.push("dragleave"));
    document.elementFromPoint = () => target;
    el.addEventListener("pointerdown", (e) =>
      startTouchDrag(
        e as PointerEvent,
        (dt) => dt.setData("text/plain", "x"),
        "move",
        {
          onDragBegin: () => seen.push("begin"),
          onDragMove: () => seen.push("move"),
          onDragCancel: () => seen.push("cancel"),
        },
      ),
    );

    el.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    window.dispatchEvent(pointerEvent("pointermove", 30, 30));
    window.dispatchEvent(pointerEvent("pointercancel", 30, 30));
    target.remove();

    expect(seen).toEqual([
      "begin",
      "dragstart",
      "dragenter",
      "dragover",
      "move",
      "cancel",
      "dragleave",
      "dragend",
    ]);
  });

  it("leaves a scrolled press alone", () => {
    const seen: string[] = [];
    el.addEventListener("contextmenu", () => seen.push("contextmenu"));

    press(null);
    window.dispatchEvent(pointerEvent("pointermove", 10, 40)); // a scroll
    vi.advanceTimersByTime(500);
    window.dispatchEvent(pointerEvent("pointerup", 10, 40));

    expect(seen).toEqual([]);
  });
});
