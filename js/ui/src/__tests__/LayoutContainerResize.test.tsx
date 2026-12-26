import { PALETTES } from "@yas-run/core";
import type { LayoutNode, LayoutSplit } from "@yas-run/core/layout";
import { createMemo, flush, createSignal } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LayoutContainer } from "../layout/LayoutContainer";
import { terminalWorkspaceRef, type WorkspaceLayout } from "../layout/store";

vi.mock("@yas-run/solid", () => {
  const snapshot = { sessions: [], connections: [], focusedSessionId: null };
  const workspace = { getConnection: () => null, setVisibleSessions: () => {} };
  return {
    createYasWorkspace: () => workspace,
    createYasWorkspaceState: () => () => snapshot,
    createYasSessions: () => () => snapshot.sessions,
    YasTerminal: () => null,
    YasSurfaceView: () => null,
  };
});

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe.each(["horizontal", "vertical"] as const)(
  "%s divider dragging",
  (direction) => {
    it.each([
      { weights: [1, 1], nested: null },
      { weights: [1, 1, 1], nested: null },
      { weights: [1, 2, 3, 4], nested: null },
      {
        weights: [1, 2, 3],
        nested: direction === "horizontal" ? "vertical" : "horizontal",
      },
      { weights: [1, 2, 3], nested: "tabs" },
      { weights: [1, 2, 3], nested: "stacking" },
      { weights: [1, 2, 3], nested: "workspace" },
    ] as const)(
      "tracks the pointer with $weights (nested: $nested)",
      ({ weights, nested }) => {
        const split: LayoutSplit = {
          type: "split",
          direction,
          children: weights.map((weight) => ({
            node: { type: "leaf" },
            weight,
          })),
        };
        const floating = nested === "workspace";
        if (floating)
          vi.stubGlobal(
            "ResizeObserver",
            class {
              observe() {}
              disconnect() {}
            },
          );
        const root: LayoutNode = nested
          ? {
              type: "split",
              direction: nested,
              children: [
                { node: { type: "leaf" }, weight: 1 },
                {
                  node: split,
                  weight: 1,
                  rect: floating
                    ? { x: 10, y: 10, width: 60, height: 60 }
                    : undefined,
                },
              ],
            }
          : split;
        const [layout, setLayout] = createSignal<WorkspaceLayout>({
          name: "Resize regression",
          root,
        });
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
              storedFocusedPaneId={nested ? "1.0" : "0"}
              storedAssignments={
                nested ? { "1.0": terminalWorkspaceRef("dev", 1n) } : {}
              }
              onFocusSession={() => {}}
            />
          ),
          document.body,
        );

        const horizontal = direction === "horizontal";
        const handle = [...document.querySelectorAll<HTMLElement>("div")].find(
          (element) =>
            element.style.cursor === (horizontal ? "col-resize" : "row-resize"),
        )!;
        const container = handle.parentElement!.parentElement!;
        const extent = 900;
        Object.defineProperty(
          container,
          horizontal ? "clientWidth" : "clientHeight",
          {
            value: extent,
          },
        );
        handle.setPointerCapture = vi.fn();
        const axis = horizontal ? "clientX" : "clientY";
        const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
        const initialBoundary = (extent * weights[0]) / totalWeight;
        const origin = 200 + initialBoundary;
        const pointer = (type: string, position: number, pointerId = 7) => {
          const event = new MouseEvent(type, {
            bubbles: true,
            [axis]: position,
          });
          Object.defineProperties(event, {
            pointerId: { value: pointerId },
            pointerType: { value: pointerId === 7 ? "touch" : "mouse" },
          });
          return event;
        };
        handle.dispatchEvent(pointer("pointerdown", origin));

        for (const movement of [90, 45, -30, 0]) {
          const beforeMouse = layout();
          handle.dispatchEvent(pointer("pointerdown", 100, 1));
          document.dispatchEvent(pointer("pointermove", 300, 1));
          document.dispatchEvent(pointer("pointerup", 300, 1));
          expect(layout()).toBe(beforeMouse);

          document.dispatchEvent(pointer("pointermove", origin + movement));
          flush();
          const currentRoot = layout().root as LayoutSplit;
          const current = nested
            ? (currentRoot.children[1].node as LayoutSplit)
            : currentRoot;
          const currentWeights = current.children.map((child) => child.weight);
          const boundary =
            (extent * currentWeights[0]) /
            currentWeights.reduce((sum, weight) => sum + weight, 0);
          expect(boundary - initialBoundary).toBeCloseTo(movement);
          expect(currentWeights.slice(2)).toEqual(weights.slice(2));
        }
      },
    );
  },
);

it.each(["axis", "neighbor", "other sibling", "font size"])(
  "keeps a drag bound to the same divider when a peer changes the %s",
  (edit) => {
    const [changed, setChanged] = createSignal(false);
    const ids = () =>
      !changed() || edit === "axis" || edit === "font size"
        ? [1n, 2n, 3n]
        : edit === "neighbor"
          ? [1n, 3n]
          : [2n, 3n];
    const layout = createMemo<WorkspaceLayout>(() => ({
      name: "Resize",
      root: {
        type: "split",
        direction: changed() && edit === "axis" ? "vertical" : "horizontal",
        children: ids().map((id) => ({
          node: {
            type: "leaf",
            fontSize:
              changed() && edit === "font size" && id === 2n ? 16 : undefined,
          },
          weight: 1,
        })),
      },
    }));
    const change = vi.fn();
    dispose = render(
      () => (
        <LayoutContainer
          layout={layout()}
          restoreKey={String(changed())}
          storedAssignments={Object.fromEntries(
            ids().map((id, i) => [i, terminalWorkspaceRef("dev", id)]),
          )}
          onLayoutChange={change}
          connectionId="dev"
          palette={PALETTES[0]}
          fontFamily="monospace"
          fontSize={14}
          focusedSessionId={null}
          lruSessionIds={[]}
          onFocusSession={() => {}}
        />
      ),
      document.body,
    );
    const handle = [...document.querySelectorAll<HTMLElement>("div")].filter(
      (element) => element.style.cursor === "col-resize",
    )[1];
    Object.defineProperty(handle.parentElement!.parentElement!, "clientWidth", {
      get: () => (changed() ? 600 : 900),
    });
    handle.setPointerCapture = vi.fn();
    const pointer = (type: string, clientX: number) =>
      new PointerEvent(type, { bubbles: true, pointerId: 7, clientX });
    handle.dispatchEvent(pointer("pointerdown", 600));
    setChanged(true);
    flush();
    document.dispatchEvent(pointer("pointermove", 630));
    document.dispatchEvent(pointer("pointerup", 630));
    flush();
    expect(change).toHaveBeenCalledTimes(
      edit === "axis" || edit === "neighbor" ? 0 : 1,
    );
    if (edit === "font size") {
      const root = change.mock.calls[0][0].root as LayoutSplit;
      expect(root.children[1].node).toMatchObject({ fontSize: 16 });
      expect(root.children[1].weight).toBeCloseTo(1.15);
      expect(root.children[2].weight).toBeCloseTo(0.85);
    }
    if (edit === "other sibling") {
      // The enclosing split also shrank during the drag. A 30px move
      // now transfers 5% of its width between the surviving siblings.
      const root = change.mock.calls[0][0].root as LayoutSplit;
      expect(root.children[0].weight).toBeCloseTo(1.1);
      expect(root.children[1].weight).toBeCloseTo(0.9);
    }
  },
);
