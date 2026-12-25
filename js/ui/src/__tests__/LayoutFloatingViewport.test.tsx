import { PALETTES, type WorkspacePanePlacements } from "@yas-run/core";
import type { LayoutRect, WorkspaceLayout } from "@yas-run/core/layout";
import { createSignal, flush } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handlePrefixKey } from "../keyPrefix";
import type { PaneToolActions } from "../PaneTools";
import { LayoutContainer } from "../layout/LayoutContainer";
import { surfaceWorkspaceRef } from "../layout/store";

vi.mock("@yas-run/solid", () => {
  const snapshot = {
    sessions: [],
    connections: [{ id: "dev", status: "connected", ready: true }],
    focusedSessionId: null,
  };
  const workspace = { getConnection: () => null, setVisibleSessions: () => {} };
  return {
    createYasWorkspace: () => workspace,
    createYasWorkspaceState: () => () => snapshot,
    createYasSessions: () => () => snapshot.sessions,
    YasTerminal: () => null,
    YasSurfaceView: () => null,
  };
});

const boxes = new Map<Element, DOMRect>();
let observers: (() => void)[] = [];
let disposers: (() => void)[] = [];

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly notify: () => void) {}
      observe() {
        observers.push(this.notify);
      }
      unobserve() {}
      disconnect() {
        observers = observers.filter((notify) => notify !== this.notify);
      }
    },
  );
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    run(0);
    return 1;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      for (const [host, box] of boxes) if (host.contains(this)) return box;
      return new DOMRect();
    },
  );
});
afterEach(() => {
  for (const dispose of disposers) dispose();
  disposers = [];
  observers = [];
  boxes.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const rect: LayoutRect = { x: 20, y: 30, width: 50, height: 50 };

/** Clients that share one layout but have viewports of their own. */
function workspace() {
  const [layout, setLayout] = createSignal<WorkspaceLayout>({
    name: "Floating",
    root: {
      type: "split",
      direction: "workspace",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1, rect },
      ],
    },
  });
  const [revision, setRevision] = createSignal(0);
  const saved: LayoutRect[] = [];
  const frameOf = (value: WorkspaceLayout) =>
    value.root.type === "split" ? value.root.children[1]?.rect : undefined;
  function client(width: number, height: number) {
    const host = document.createElement("div");
    document.body.append(host);
    boxes.set(host, new DOMRect(0, 0, width, height));
    let actions: PaneToolActions | null = null;
    let parked: WorkspacePanePlacements = {};
    disposers.push(
      render(
        () => (
          <LayoutContainer
            layout={layout()}
            restoreKey={String(revision())}
            onLayoutChange={(next) => {
              if (!next) return;
              const frame = frameOf(next);
              if (frame) saved.push(frame);
              setLayout(next);
              setRevision((value) => value + 1);
            }}
            connectionId="dev"
            palette={PALETTES[0]}
            fontFamily="monospace"
            fontSize={14}
            focusedSessionId={null}
            lruSessionIds={[]}
            liveSurfaceKeys={["dev:7", "dev:9"]}
            storedAssignments={{
              "0": surfaceWorkspaceRef("dev", 9n),
              "1": surfaceWorkspaceRef("dev", 7n),
            }}
            storedFocusedPaneId="1"
            onFocusedPaneActionsChange={(value) => (actions = value)}
            onParkedPlacementsChange={(value) => {
              // The shared record here holds only the tree, so its echo
              // clears the parked window again.
              if (Object.keys(value).length) parked = value;
            }}
            onFocusSession={() => {}}
          />
        ),
        host,
      ),
    );
    flush();
    const frame = () =>
      host.querySelector<HTMLElement>("[data-yas-floating-frame-index]")!;
    return {
      frame,
      parked: () => parked,
      park: () => actions!.onPark!(),
      resize(nextWidth: number, nextHeight: number) {
        boxes.set(host, new DOMRect(0, 0, nextWidth, nextHeight));
        for (const notify of [...observers]) notify();
        flush();
      },
      shown(): LayoutRect {
        const { left, top, width, height } = frame().style;
        return {
          x: Number.parseFloat(left),
          y: Number.parseFloat(top),
          width: Number.parseFloat(width),
          height: Number.parseFloat(height),
        };
      },
    };
  }
  return { client, saved };
}

function pointer(type: string, clientX: number, clientY: number) {
  return Object.assign(
    new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY }),
    { pointerId: 1, pointerType: "touch" },
  );
}

it("keeps a keyboard or dock on one client from moving windows on another", () => {
  const { client, saved } = workspace();
  const phone = client(400, 800);
  const desktop = client(1600, 900);
  phone.resize(400, 400);
  expect(phone.shown()).toEqual({ x: 20, y: 60, width: 50, height: 100 });
  expect(desktop.shown()).toEqual(rect);
  phone.resize(400, 800);
  expect(phone.shown()).toEqual(rect);
  desktop.resize(1200, 900);
  expect(phone.shown()).toEqual(rect);
  expect(saved).toEqual([]);
});

it("shares a keyboard move of a window without its clamped size", async () => {
  const { client, saved } = workspace();
  const desktop = client(1600, 900);
  const phone = client(1000, 800);
  await Promise.resolve();
  phone.resize(1000, 400);
  handlePrefixKey(new KeyboardEvent("keydown", { key: "b", ctrlKey: true }));
  handlePrefixKey(
    new KeyboardEvent("keydown", { key: "ArrowUp", shiftKey: true }),
  );
  flush();
  // Ten CSS pixels up from 240px, saved relative to the full 800px.
  expect(saved).toEqual([{ ...rect, y: 28.75 }]);
  expect(phone.shown()).toEqual({ x: 20, y: 57.5, width: 50, height: 100 });
  expect(desktop.shown()).toEqual({ ...rect, y: 28.75 });
  phone.resize(1000, 800);
  expect(phone.shown()).toEqual({ ...rect, y: 28.75 });
  expect(saved).toHaveLength(1);
});

it("keeps a window under the pointer when the drag dismisses the keyboard", () => {
  const { client, saved } = workspace();
  const phone = client(1000, 800);
  phone.resize(1000, 400);
  const title = phone.frame().firstElementChild as HTMLElement;
  title.setPointerCapture = vi.fn();
  title.dispatchEvent(pointer("pointerdown", 300, 250));
  document.dispatchEvent(pointer("pointermove", 350, 200));
  flush();
  expect(phone.shown()).toEqual({ x: 25, y: 47.5, width: 50, height: 100 });
  phone.resize(1000, 800);
  expect(phone.shown()).toEqual({ ...rect, x: 25, y: 23.75 });
  document.dispatchEvent(pointer("pointerup", 350, 200));
  flush();
  expect(saved.at(-1)).toEqual({ ...rect, x: 25, y: 23.75 });
});

it("parks a window with the bounds and viewport it had on screen", async () => {
  const { client } = workspace();
  const phone = client(1000, 800);
  await Promise.resolve();
  phone.resize(1000, 400);
  phone.park();
  flush();
  expect(phone.parked()).toEqual({
    [surfaceWorkspaceRef("dev", 7n)]: {
      mode: "floating",
      rect: { x: 20, y: 60, width: 50, height: 100 },
      viewport: { left: 0, top: 0, width: 1000, height: 400 },
    },
  });
});
