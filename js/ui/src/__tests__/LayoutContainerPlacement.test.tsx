import {
  PALETTES,
  createDefaultStoredWorkspaceSession,
  parseStoredWorkspaceSession,
  type WorkspacePanePlacements,
} from "@yas-run/core";
import type {
  LayoutChild,
  LayoutRect,
  WorkspaceLayout,
} from "@yas-run/core/layout";
import { createMemo, flush, createSignal } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handlePrefixKey } from "../keyPrefix";
import type { PaneToolActions } from "../PaneTools";
import { LayoutContainer } from "../layout/LayoutContainer";
import { workspaceSessionPatch } from "../workspaceSessionPersistence";
import {
  surfaceAssignment,
  surfaceWorkspaceRef,
  saveActiveLayoutState,
  loadActiveLayoutState,
} from "../layout/store";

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
    YasSurfaceView: (props: { surfaceId: bigint }) => (
      <div data-surface-id={String(props.surfaceId)} />
    ),
  };
});

let dispose: (() => void) | undefined;
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  dispose?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.replaceChildren();
});

it("restores solo from the workspace record and persists restoring all panes", async () => {
  const [layout, setLayout] = createSignal<WorkspaceLayout>({
    name: "Two panes",
    root: {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    },
  });
  let record = createDefaultStoredWorkspaceSession({
    id: "00000000-0000-4000-8000-000000000001",
  });
  let actions: PaneToolActions | null = null;
  let focus: string | null = null;
  let storedFocus = "1";
  const mount = () =>
    render(
      () => (
        <LayoutContainer
          layout={layout()}
          onLayoutChange={(next) => next && setLayout(next)}
          connectionId="dev"
          palette={PALETTES[0]}
          fontFamily="monospace"
          fontSize={14}
          focusedSessionId={null}
          lruSessionIds={[]}
          liveSurfaceKeys={["dev:7", "dev:9"]}
          storedAssignments={{
            "0": surfaceWorkspaceRef("dev", 7n),
            "1": surfaceWorkspaceRef("dev", 9n),
          }}
          storedFocusedPaneId={storedFocus}
          storedSoloedPaneId={record.workspace.soloedPaneId}
          onSoloedPaneChange={(soloedPaneId) => {
            const patch = workspaceSessionPatch(record.workspace, {
              ...record.workspace,
              soloedPaneId,
            });
            record = parseStoredWorkspaceSession(
              JSON.parse(
                JSON.stringify({
                  ...record,
                  workspace: { ...record.workspace, ...patch?.workspace },
                }),
              ),
            );
          }}
          onFocusedPaneActionsChange={(value) => {
            actions = value;
          }}
          onFocusedPaneChange={(value) => {
            focus = value;
          }}
          onFocusSession={() => {}}
        />
      ),
      document.body,
    );
  dispose = mount();
  await Promise.resolve();
  actions!.solo!.onToggle();
  flush();
  expect(record.workspace.soloedPaneId).toBe("1");
  dispose();
  storedFocus = "0";
  dispose = mount();
  await Promise.resolve();
  expect(focus).toBe("1");
  expect(actions!.solo!.active).toBe(true);
  actions!.solo!.onToggle();
  flush();
  expect(record.workspace.soloedPaneId).toBeNull();
  dispose();
  dispose = mount();
  await Promise.resolve();
  expect(actions!.solo!.active).toBe(false);
  actions!.solo!.onToggle();
  flush();
  setLayout({ ...layout(), root: { type: "leaf" } });
  flush();
  expect(record.workspace.soloedPaneId).toBeNull();
});

it.each(["0", "1"])(
  "keeps pane %s soloed while a viewport resize updates the floating bounds",
  async (paneId) => {
    let viewport = new DOMRect(0, 0, 1000, 800);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => viewport,
    );
    let resize!: () => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("requestAnimationFrame", (paint: FrameRequestCallback) => {
      paint(0);
      return 1;
    });
    const [layout, setLayout] = createSignal<WorkspaceLayout>({
      name: "Floating",
      root: {
        type: "split",
        direction: "workspace",
        children: [
          { node: { type: "leaf" }, weight: 1 },
          {
            node: { type: "leaf" },
            weight: 1,
            rect: { x: 10, y: 10, width: 30, height: 40 },
          },
        ],
      },
    });
    const selection = vi.fn();
    dispose = render(
      () => (
        <LayoutContainer
          layout={layout()}
          onLayoutChange={(next) => next && setLayout(next)}
          connectionId="dev"
          palette={PALETTES[0]}
          fontFamily="monospace"
          fontSize={14}
          focusedSessionId={null}
          lruSessionIds={[]}
          liveSurfaceKeys={["dev:1", "dev:2"]}
          storedAssignments={{
            "0": surfaceWorkspaceRef("dev", 1n),
            "1": surfaceWorkspaceRef("dev", 2n),
          }}
          storedSoloedPaneId={paneId}
          onSoloedPaneChange={selection}
          onFocusSession={() => {}}
        />
      ),
      document.body,
    );
    await Promise.resolve();
    expect(selection).toHaveBeenLastCalledWith(paneId);
    viewport = new DOMRect(0, 0, 500, 800);
    resize();
    flush();
    expect(layout().root).toMatchObject({
      children: [{}, { rect: { x: 20, width: 60 } }],
    });
    expect(selection).toHaveBeenLastCalledWith(paneId);
  },
);

it.each([
  { reload: false, sole: false, resize: false },
  { reload: true, sole: false, resize: false },
  { reload: false, sole: true, resize: false },
  { reload: true, sole: true, resize: false },
  { reload: true, sole: false, resize: true },
])(
  "restores a parked floating surface (reload: $reload, sole window: $sole, resize: $resize)",
  async ({ reload, sole, resize }) => {
    let viewport = new DOMRect(0, 0, 1000, 800);
    if (resize)
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect",
      ).mockImplementation(() => viewport);
    const rect: LayoutRect = { x: 17, y: 23, width: 43, height: 51 };
    const [layout, setLayout] = createSignal<WorkspaceLayout>({
      name: "Floating surface",
      root: {
        type: "split",
        direction: "workspace",
        children: [
          ...(!sole
            ? [{ node: { type: "leaf" }, weight: 1 } as LayoutChild]
            : []),
          { node: { type: "leaf" }, weight: 1, rect },
        ],
      },
    });
    let actions: PaneToolActions | null = null;
    const currentActions = () => actions as PaneToolActions | null;
    let addManagedWindow: (assignment: string) => boolean;
    let assignments: Readonly<Record<string, string>> = sole
      ? {
          "0": surfaceWorkspaceRef("dev", 7n),
        }
      : {
          "0": surfaceWorkspaceRef("dev", 9n),
          "1": surfaceWorkspaceRef("dev", 7n),
        };
    let placements: WorkspacePanePlacements = {};
    const mount = () =>
      render(
        () => (
          <LayoutContainer
            layout={layout()}
            onLayoutChange={(next) => next && setLayout(next)}
            connectionId="dev"
            palette={PALETTES[0]}
            fontFamily="monospace"
            fontSize={14}
            focusedSessionId={null}
            lruSessionIds={[]}
            liveSurfaceKeys={["dev:7", "dev:9"]}
            storedAssignments={assignments}
            onUnresolvedAssignmentsChange={(value) => {
              assignments = value;
            }}
            storedParkedPlacements={placements}
            onParkedPlacementsChange={(value) => {
              placements = value;
            }}
            storedFocusedPaneId={sole ? "0" : "1"}
            onCollapseToSingle={() =>
              setLayout({ name: "Empty", root: { type: "leaf" } })
            }
            onFocusedPaneActionsChange={(value) => (actions = value)}
            onAddManagedWindow={(fn) => {
              addManagedWindow = fn;
            }}
            onFocusSession={() => {}}
          />
        ),
        document.body,
      );
    dispose = mount();
    await Promise.resolve();
    const reloadWorkspace = async () => {
      saveActiveLayoutState(
        layout(),
        assignments,
        sole ? "0" : "1",
        placements,
      );
      dispose!();
      const saved = loadActiveLayoutState()!;
      setLayout(saved.layout);
      flush();
      assignments = saved.assignments;
      placements = saved.parkedPlacements!;
      dispose = mount();
      await Promise.resolve();
    };
    if (reload) await reloadWorkspace();
    expect(currentActions()?.floating?.active).toBe(true);
    const expectedRoot = structuredClone(layout().root);
    actions!.onPark!();
    await Promise.resolve();
    expect(document.querySelector('[data-surface-id="7"]')).toBeNull();
    expect(placements).toEqual({
      [surfaceWorkspaceRef("dev", 7n)]: {
        mode: "floating",
        rect,
        ...(resize
          ? { viewport: { left: 0, top: 0, width: 1000, height: 800 } }
          : {}),
      },
    });
    if (resize) viewport = new DOMRect(0, 0, 760, 800);
    if (reload) {
      await reloadWorkspace();
      expect(document.querySelector('[data-surface-id="7"]')).toBeNull();
    }
    expect(addManagedWindow!(surfaceAssignment("dev", 7n))).toBe(true);
    flush();
    expect(currentActions()?.floating?.active).toBe(true);
    if (resize) {
      const root = layout().root;
      expect(root.type).toBe("split");
      if (root.type !== "split") throw new Error("missing floating workspace");
      const restored = root.children.find((child) => child.rect)?.rect;
      expect(restored).toBeDefined();
      expect((restored!.x * 760) / 100).toBeCloseTo(170);
      expect((restored!.y * 800) / 100).toBeCloseTo(184);
      expect((restored!.width * 760) / 100).toBeCloseTo(430);
      expect((restored!.height * 800) / 100).toBeCloseTo(408);
    } else expect(layout().root).toEqual(expectedRoot);
    expect(placements).toEqual({});
  },
);

it.each([
  { edit: 1n, grouped: null },
  { edit: 1n, grouped: "tabs" },
  { edit: 1n, grouped: "horizontal" },
  { edit: 2n, grouped: null },
  { edit: "all", grouped: null },
  { edit: { solo: "0" }, grouped: null },
  { edit: { solo: "1" }, grouped: null },
] as const)(
  "continues a drag only while frame 2 stays movable (peer edit: $edit, grouped: $grouped)",
  async ({ edit, grouped }) => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 1000, 800),
    );
    const [frames, setFrames] = createSignal([1n, 2n, 3n]);
    const [solo, setSolo] = createSignal<string | null>(null);
    const selection = vi.fn();
    // The peer also resizes the grouped frame and its inner split.
    const resized = () => grouped === "horizontal" && frames().length === 2;
    const layout = createMemo<WorkspaceLayout>(() => ({
      name: "Floating",
      root:
        frames().length === 0
          ? { type: "leaf" }
          : {
              type: "split",
              direction: "workspace",
              children: frames().map(
                (id): LayoutChild => ({
                  node:
                    grouped && id === 2n
                      ? {
                          type: "split",
                          direction: grouped,
                          children: [
                            { node: { type: "leaf" }, weight: 1 },
                            {
                              node: { type: "leaf" },
                              weight: resized() ? 2 : 1,
                            },
                          ],
                        }
                      : { type: "leaf" },
                  weight: 1,
                  rect: {
                    x: Number(id) * 20,
                    y: 10,
                    width: id === 2n && resized() ? 20 : 12,
                    height: 20,
                  },
                }),
              ),
            },
    }));
    const change = vi.fn<(next: WorkspaceLayout | null) => void>();
    dispose = render(
      () => (
        <LayoutContainer
          layout={layout()}
          restoreKey={solo() ?? frames().join(",")}
          storedSoloedPaneId={solo()}
          onSoloedPaneChange={selection}
          onLayoutChange={change}
          connectionId="dev"
          palette={PALETTES[0]}
          fontFamily="monospace"
          fontSize={14}
          focusedSessionId={null}
          lruSessionIds={[]}
          liveSurfaceKeys={["dev:1", "dev:2", "dev:3", "dev:4"]}
          storedAssignments={Object.fromEntries(
            frames().flatMap((id, i) =>
              grouped && id === 2n
                ? [
                    [`${i}.0`, surfaceWorkspaceRef("dev", 2n)],
                    [`${i}.1`, surfaceWorkspaceRef("dev", 4n)],
                  ]
                : [[String(i), surfaceWorkspaceRef("dev", id)]],
            ),
          )}
          onFocusSession={() => {}}
        />
      ),
      document.body,
    );
    await Promise.resolve();
    const frame = (id: number) =>
      document
        .querySelector(`[data-surface-id="${id}"]`)!
        .closest<HTMLElement>("[data-yas-floating-frame-index]")!;
    const title = frame(2).querySelector<HTMLElement>('[role="presentation"]')!;
    title.setPointerCapture = vi.fn();
    const pointer = (type: string, clientX: number) =>
      new PointerEvent(type, { bubbles: true, pointerId: 7, clientX });
    title.dispatchEvent(pointer("pointerdown", 400));
    document.dispatchEvent(pointer("pointermove", 450));
    flush();
    expect(frame(2).style.left).toBe("45%");

    if (typeof edit === "object") setSolo(edit.solo);
    else setFrames(edit === "all" ? [] : frames().filter((id) => id !== edit));
    flush();
    if (edit !== "all") expect(frame(3).style.left).toBe("60%");
    if (edit === 1n) {
      expect(frame(2).style.left).toBe("45%");
      expect(frame(3).style.zIndex).toBe("0");
      if (grouped === "horizontal") expect(frame(2).style.width).toBe("20%");
    }
    // A small move must not snap the dragged frame to its own edge.
    document.dispatchEvent(pointer("pointermove", 455));
    flush();
    document.dispatchEvent(pointer("pointerup", 455));
    flush();
    if (edit !== 1n) {
      if (solo()) expect(selection).toHaveBeenLastCalledWith(solo());
      expect(change).not.toHaveBeenCalled();
    } else {
      expect(change).toHaveBeenCalledTimes(1);
      const root = change.mock.calls[0][0]!.root;
      if (root.type !== "split") throw new Error("missing floating workspace");
      expect(root.children.map(({ rect }) => rect?.x)).toEqual([45.5, 60]);
      if (grouped === "horizontal") {
        expect(root.children[0].rect?.width).toBe(20);
        expect(root.children[0].node).toMatchObject({
          children: [{ weight: 1 }, { weight: 2 }],
        });
      }
    }
  },
);

it.each([
  ["move right", '[role="presentation"]', 50, 0, { x: 25 }],
  ["move down", '[role="presentation"]', 0, 40, { y: 25 }],
  ["resize east", '[style*="cursor: ew-resize"]', 50, 10, { width: 26.3 }],
  [
    "resize north",
    '[style*="cursor: ns-resize"]',
    10,
    40,
    { y: 25, height: 16.3 },
  ],
] as const)(
  "keeps the local %s on its original axis while a peer edits the same frame",
  async (_action, selector, dx, dy, expected) => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 1000, 800),
    );
    const [rect, setRect] = createSignal({
      x: 20,
      y: 20,
      // Fractional dimensions can round when calculated from the edges.
      width: 21.3,
      height: 21.3,
    });
    const layout = createMemo<WorkspaceLayout>(() => ({
      name: "Floating",
      root: {
        type: "split",
        direction: "workspace",
        children: [{ node: { type: "leaf" }, weight: 1, rect: rect() }],
      },
    }));
    const change = vi.fn();
    dispose = render(
      () => (
        <LayoutContainer
          layout={layout()}
          restoreKey={JSON.stringify(rect())}
          onLayoutChange={change}
          connectionId="dev"
          palette={PALETTES[0]}
          fontFamily="monospace"
          fontSize={14}
          focusedSessionId={null}
          lruSessionIds={[]}
          liveSurfaceKeys={["dev:1"]}
          storedAssignments={{ "0": surfaceWorkspaceRef("dev", 1n) }}
          onFocusSession={() => {}}
        />
      ),
      document.body,
    );
    await Promise.resolve();
    const frame = document.querySelector<HTMLElement>(
      "[data-yas-floating-frame-index]",
    )!;
    const handle = frame.querySelector<HTMLElement>(selector)!;
    handle.setPointerCapture = vi.fn();
    const pointer = (type: string, clientX = dx, clientY = dy) =>
      new PointerEvent(type, { bubbles: true, pointerId: 7, clientX, clientY });
    handle.dispatchEvent(pointer("pointerdown", 0, 0));
    document.dispatchEvent(pointer("pointermove"));
    flush();
    // Only the dragged axis should snap, even near the viewport edges.
    setRect({ x: 1, y: 1, width: 45, height: 40 });
    flush();
    document.dispatchEvent(pointer("pointerup"));
    flush();
    expect(change.mock.calls[0][0].root.children[0].rect).toEqual({
      ...rect(),
      ...expected,
    });
  },
);

it.each([
  { key: "ArrowLeft", shiftKey: false, target: "0" },
  { key: "ArrowRight", shiftKey: false, target: "3" },
  { key: "Tab", shiftKey: true, target: "0" },
  { key: "Tab", shiftKey: false, target: "3" },
])(
  "navigates from a reserved pane to the nearest live view ($key, shift: $shiftKey)",
  async ({ key, shiftKey, target }) => {
    const live = [1n, 2n, 3n, 4n, 5n];
    const [ids, replace] = createSignal(live);
    const layout: WorkspaceLayout = {
      name: "Row",
      root: {
        type: "split",
        direction: "horizontal",
        children: live.map(() => ({
          node: { type: "leaf" },
          weight: 1,
        })),
      },
    };
    dispose = render(
      () => (
        <LayoutContainer
          layout={layout}
          restoreKey={ids().join(",")}
          onLayoutChange={() => {}}
          connectionId="dev"
          palette={PALETTES[0]}
          fontFamily="monospace"
          fontSize={14}
          focusedSessionId={null}
          lruSessionIds={[]}
          liveSurfaceKeys={live.map((id) => `dev:${id}`)}
          storedAssignments={Object.fromEntries(
            ids().map((id, i) => [i, surfaceWorkspaceRef("dev", id)]),
          )}
          storedFocusedPaneId="1"
          onFocusSession={() => {}}
        />
      ),
      document.body,
    );
    await Promise.resolve();
    // A peer replaces the focused pane and its right neighbor before
    // either surface appears in the local catalogue.
    replace([1n, 6n, 7n, 4n, 5n]);
    flush();
    for (const pane of document.querySelectorAll<HTMLElement>(
      "[data-yas-pane-id]",
    ))
      pane.getBoundingClientRect = () =>
        new DOMRect(Number(pane.dataset.yasPaneId) * 100, 0, 100, 100);
    const focused = () =>
      document.querySelector<HTMLElement>("[data-yas-pane-focused]")?.dataset
        .yasPaneId;
    expect(focused()).toBe("1");
    handlePrefixKey(new KeyboardEvent("keydown", { key: "b", ctrlKey: true }));
    handlePrefixKey(new KeyboardEvent("keydown", { key, shiftKey }));
    flush();
    expect(focused()).toBe(target);
  },
);
