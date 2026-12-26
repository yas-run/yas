import { PALETTES } from "@yas-run/core";
import type { WorkspaceLayout } from "@yas-run/core/layout";
import { createSignal, onCleanup, createEffect } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LayoutContainer } from "../layout/LayoutContainer";
import {
  surfaceAssignment,
  surfaceWorkspaceRef,
  terminalWorkspaceRef,
} from "../layout/store";

const bindings = vi.hoisted(() => new Map<HTMLCanvasElement, Set<string>>());
const retired = vi.hoisted(() => new Set<HTMLCanvasElement>());

vi.mock("@yas-run/solid", () => {
  const canvasFor = (resource: () => string) => {
    const canvas = document.createElement("canvas");
    const seen = new Set<string>();
    bindings.set(canvas, seen);
    onCleanup(() => retired.add(canvas));
    createEffect(resource, (id) => {
      seen.add(id);
      canvas.dataset.resource = id;
    });
    return canvas;
  };
  const snapshot = {
    sessions: [1n, 2n, 3n].map((ptyId) => ({
      id: `terminal:${ptyId}`,
      connectionId: "dev",
      ptyId,
      state: "active",
    })),
    connections: [{ id: "dev", status: "connected", ready: true }],
    focusedSessionId: null,
  };
  return {
    createYasWorkspace: () => ({
      getConnection: () => null,
      setVisibleSessions: () => {},
    }),
    createYasWorkspaceState: () => () => snapshot,
    createYasSessions: () => () => snapshot.sessions,
    YasTerminal: (props: { sessionId: string }) =>
      canvasFor(() => props.sessionId),
    YasSurfaceView: (props: { surfaceId: bigint }) =>
      canvasFor(() => `surface:${props.surfaceId}`),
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
  dispose = undefined;
  bindings.clear();
  retired.clear();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.replaceChildren();
});

it.each(
  (
    [
      { direction: "horizontal", nested: false },
      { direction: "vertical", nested: false },
      { direction: "horizontal", nested: true },
      { direction: "vertical", nested: true },
      { direction: "tabs", nested: false },
      { direction: "stacking", nested: false },
      { direction: "tabs", nested: true },
      { direction: "stacking", nested: true },
    ] as const
  ).flatMap((layout) => [
    { ...layout, frozenLeaves: false },
    { ...layout, frozenLeaves: true },
  ]),
)(
  "keeps terminal and surface canvases through insertion and removal ($direction, nested: $nested, frozen leaves: $frozenLeaves)",
  async ({ direction, nested, frozenLeaves }) => {
    const prefix = nested ? "0." : "";
    // Backend workspace snapshots freeze their leaves; locally created
    // layouts remain mutable.
    const leaf = () => {
      const node = { type: "leaf" as const };
      return frozenLeaves ? Object.freeze(node) : node;
    };
    const children = Array.from({ length: 4 }, () => ({
      node: leaf(),
      weight: 1,
    }));
    const [layout, setLayout] = createSignal<WorkspaceLayout>({
      name: "Pane continuity",
      root: nested
        ? {
            type: "split",
            direction: direction === "horizontal" ? "vertical" : "horizontal",
            children: [
              { node: { type: "split", direction, children }, weight: 1 },
              { node: leaf(), weight: 1 },
            ],
          }
        : { type: "split", direction, children },
    });
    let remove!: (paneId: string) => void;
    let open!: (assignment: string, paneId: string) => boolean;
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
          liveSurfaceKeys={["dev:7", "dev:9", "dev:11", "dev:13"]}
          storedAssignments={{
            [`${prefix}0`]: terminalWorkspaceRef("dev", 1n),
            [`${prefix}1`]: surfaceWorkspaceRef("dev", 7n),
            [`${prefix}2`]: terminalWorkspaceRef("dev", 2n),
            [`${prefix}3`]: surfaceWorkspaceRef("dev", 9n),
            ...(nested ? { "1": surfaceWorkspaceRef("dev", 13n) } : {}),
          }}
          onFocusSession={() => {}}
          onClearPaneAssignment={(fn) => {
            remove = fn;
          }}
          onOpenInContainer={(fn) => {
            open = fn;
          }}
        />
      ),
      document.body,
    );
    await Promise.resolve();
    const originals = [...document.querySelectorAll("canvas")];
    expect(originals).toHaveLength(nested ? 5 : 4);
    const resources = originals.map((canvas) =>
      canvas.getAttribute("data-resource"),
    );
    const check = () => {
      for (let index = 0; index < originals.length; index++) {
        expect(
          document.querySelector(`canvas[data-resource="${resources[index]}"]`),
        ).toBe(originals[index]);
        expect([...bindings.get(originals[index])!]).toEqual([
          resources[index],
        ]);
      }
    };
    for (const added of ["terminal:3", surfaceAssignment("dev", 11n)]) {
      expect(open(added, `${prefix}0`)).toBe(true);
      await Promise.resolve();
      check();
    }
    // Resize edits replace the split wrappers while retaining their leaves.
    const reweight = (
      node: WorkspaceLayout["root"],
    ): WorkspaceLayout["root"] =>
      node.type === "leaf"
        ? node
        : {
            ...node,
            children: node.children.map((child, index) => ({
              ...child,
              weight: index + 2,
              node: reweight(child.node),
            })),
          };
    setLayout({ ...layout(), root: reweight(layout().root) });
    await Promise.resolve();
    check();
    for (let count = 0; count < 2; count++) {
      remove(`${prefix}1`);
      await Promise.resolve();
      check();
    }
  },
);

it.each(["horizontal", "vertical"] as const)(
  "keeps an idle surface through first sibling, nested %s split, and collapse",
  async (direction) => {
    const [layout, setLayout] = createSignal<WorkspaceLayout>({
      name: "Surface continuity",
      root: { type: "leaf" },
    });
    let remove!: (paneId: string) => void;
    let split!: (
      assignment: string,
      paneId: string,
      direction: "horizontal" | "vertical",
    ) => void;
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
          liveSurfaceKeys={["dev:7", "dev:9"]}
          storedAssignments={{ "0": surfaceWorkspaceRef("dev", 7n) }}
          onFocusSession={() => {}}
          onClearPaneAssignment={(fn) => {
            remove = fn;
          }}
          onSplitPane={(fn) => {
            split = fn;
          }}
        />
      ),
      document.body,
    );
    await Promise.resolve();
    const original = document.querySelector<HTMLCanvasElement>("canvas")!;
    const check = () => {
      expect(document.querySelector('canvas[data-resource="surface:7"]')).toBe(
        original,
      );
      expect(retired.has(original)).toBe(false);
      expect([...bindings.get(original)!]).toEqual(["surface:7"]);
    };
    for (let iteration = 0; iteration < 3; iteration++) {
      split("terminal:1", "0", direction);
      await Promise.resolve();
      check();
      const terminal = document.querySelector<HTMLCanvasElement>(
        'canvas[data-resource="terminal:1"]',
      )!;
      split(
        surfaceAssignment("dev", 9n),
        "0",
        direction === "horizontal" ? "vertical" : "horizontal",
      );
      await Promise.resolve();
      check();
      expect(document.querySelector('canvas[data-resource="terminal:1"]')).toBe(
        terminal,
      );
      remove("0.1");
      await Promise.resolve();
      check();
      remove("1");
      await Promise.resolve();
      check();
      expect(retired.has(terminal)).toBe(true);
      expect(bindings.size).toBe(1 + 2 * (iteration + 1));
    }
    dispose!();
    dispose = undefined;
    expect(retired.has(original)).toBe(true);
    expect(retired.size).toBe(bindings.size);
  },
);

it.each(["stale", "missing"] as const)(
  "keeps both terminals when a peer changes pane paths and the drop source is %s",
  async (source) => {
    const row = (count: number): WorkspaceLayout => ({
      name: "Terminal row",
      root: {
        type: "split",
        direction: "horizontal",
        children: Array.from({ length: count }, () => ({
          node: { type: "leaf" },
          weight: 1,
        })),
      },
    });
    const [layout, setLayout] = createSignal(row(3));
    const [ids, setIds] = createSignal([1n, 2n, 3n]);
    let move!: (value: string, target: string, from?: string) => void;
    let refs: Readonly<Record<string, string>> = {};
    let assignments: Readonly<Record<string, string | null>> = {};
    dispose = render(
      () => (
        <LayoutContainer
          layout={layout()}
          restoreKey={ids().join(",")}
          storedAssignments={Object.fromEntries(
            ids().map((id, i) => [i, terminalWorkspaceRef("dev", id)]),
          )}
          onLayoutChange={(next) => next && setLayout(next)}
          connectionId="dev"
          palette={PALETTES[0]}
          fontFamily="monospace"
          fontSize={14}
          focusedSessionId={null}
          lruSessionIds={[]}
          onFocusSession={() => {}}
          onMoveToPane={(fn) => {
            move = fn;
          }}
          onAssignmentsChange={(next) => {
            assignments = next.assignments;
          }}
          onUnresolvedAssignmentsChange={(next) => {
            refs = next;
          }}
        />
      ),
      document.body,
    );
    await Promise.resolve();
    // Drag terminal 2 from pane 1. A peer parks terminal 1 before the drop.
    expect(assignments["1"]).toBe("terminal:2");
    const canvas = (id: number) =>
      document.querySelector<HTMLCanvasElement>(
        `canvas[data-resource="terminal:${id}"]`,
      )!;
    const dragged = canvas(2);
    const target = canvas(3);
    setLayout(row(2));
    setIds([2n, 3n]);
    await Promise.resolve();
    expect(assignments).toEqual({ "0": "terminal:2", "1": "terminal:3" });

    move("terminal:2", "1", source === "stale" ? "1" : undefined);
    await Promise.resolve();
    expect(assignments).toEqual({ "0": "terminal:3", "1": "terminal:2" });
    expect(refs).toEqual({
      "0": terminalWorkspaceRef("dev", 3n),
      "1": terminalWorkspaceRef("dev", 2n),
    });
    expect(layout().root).toMatchObject({
      direction: source === "stale" ? "tabs" : "horizontal",
    });
    expect(canvas(2)).toBe(dragged);
    expect(canvas(3)).toBe(target);
    expect([...bindings.get(dragged)!]).toEqual(["terminal:2"]);
    expect([...bindings.get(target)!]).toEqual(["terminal:3"]);
  },
);

it.each(
  (
    [
      { direction: "tabs", floating: false },
      { direction: "stacking", floating: false },
      { direction: "tabs", floating: true },
      { direction: "stacking", floating: true },
    ] as const
  ).flatMap((options) => [
    { ...options, visited: true, collapse: false },
    { ...options, visited: false, collapse: false },
    ...(options.floating
      ? []
      : [{ ...options, visited: true, collapse: true }]),
  ]),
)(
  "keeps the active child of unfocused $direction when a peer reorders it (floating: $floating, visited: $visited, collapse: $collapse)",
  async ({ direction, floating, visited, collapse }) => {
    const layout: WorkspaceLayout = {
      name: "Tabs and sibling",
      root: {
        type: "split",
        direction: floating ? "workspace" : "horizontal",
        children: [
          { node: { type: "leaf" }, weight: 1 },
          {
            rect: floating
              ? { x: 10, y: 10, width: 60, height: 50 }
              : undefined,
            node: {
              type: "split",
              direction,
              children: [
                { node: { type: "leaf" }, weight: 1 },
                { node: { type: "leaf" }, weight: 1 },
              ],
            },
            weight: 1,
          },
        ],
      },
    };
    const [reordered, reorder] = createSignal(false);
    let focus!: (paneId: string) => void;
    let split!: (value: string, paneId: string) => void;
    dispose = render(
      () => (
        <LayoutContainer
          layout={layout}
          restoreKey={String(reordered())}
          storedAssignments={{
            "0": terminalWorkspaceRef("dev", 1n),
            "1.0": terminalWorkspaceRef("dev", reordered() ? 3n : 2n),
            "1.1": terminalWorkspaceRef("dev", reordered() ? 2n : 3n),
          }}
          storedFocusedPaneId={collapse ? "1.0" : visited ? "1.1" : "0"}
          liveSurfaceKeys={["dev:7"]}
          onSplitPane={(fn) => {
            split = fn;
          }}
          onLayoutChange={() => {}}
          connectionId="dev"
          palette={PALETTES[0]}
          fontFamily="monospace"
          fontSize={14}
          focusedSessionId={null}
          lruSessionIds={[]}
          onFocusSession={() => {}}
          onFocusPane={(fn) => {
            focus = fn;
          }}
        />
      ),
      document.body,
    );
    await Promise.resolve();
    if (collapse) {
      // The peer also closes the last focused pane of the visible split.
      // Its surviving terminal should stay visible ahead of the older tab.
      split(surfaceAssignment("dev", 7n), "1.1");
      await Promise.resolve();
      expect(
        document.querySelector(
          '[data-yas-pane-focused] canvas[data-resource="surface:7"]',
        ),
      ).toBeTruthy();
    }
    focus("0");
    await Promise.resolve();
    const active = document.querySelector(
      `canvas[data-resource="terminal:${visited ? 3 : 2}"]`,
    )!;
    expect(active.closest('[style*="display: none"]')).toBeNull();
    reorder(true);
    await Promise.resolve();
    expect(
      active.closest(`[data-yas-pane-id="1.${visited ? 0 : 1}"]`),
    ).toBeTruthy();
    expect(active.closest('[style*="display: none"]')).toBeNull();
    if (floating) {
      // Return the same resource to the original tab while the frame is unfocused.
      reorder(false);
      await Promise.resolve();
      const frame = active.closest("[data-yas-floating-frame-index]")!;
      frame.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      await Promise.resolve();
      expect(active.closest('[style*="display: none"]')).toBeNull();
      expect(active.closest("[data-yas-pane-focused]")).toBeTruthy();
    }
  },
);
