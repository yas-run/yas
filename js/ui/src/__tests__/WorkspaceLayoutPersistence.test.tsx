import { onSettled, createSignal } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createDefaultStoredWorkspaceSession,
  type YasWasmModule,
  type WorkspaceSessionPatch,
} from "@yas-run/core";
import type { WorkspaceLayout } from "@yas-run/core/layout";
import { Workspace } from "../Workspace";
import { togglePaneFloating } from "../layout/floatingWindow";
import {
  manageAssignment,
  tabWorkspaceRef,
  webAssignment,
  type LayoutAssignments,
} from "../layout/store";
import { tabId } from "../ide/tabRegistry";
import type { WorkspaceSessionBinding } from "../workspaceSession";

const state = vi.hoisted(() => {
  const snapshot = { connections: [], sessions: [], focusedSessionId: null };
  const connection = {
    onTermAttention: () => () => {},
    surfaceStore: {
      getSurfaces: () => new Map(),
      onChange: () => () => {},
      onActivated: () => () => {},
    },
    setFontSize: () => {},
    setFontFamily: () => {},
  };
  return {
    layoutProps: null as {
      layout: WorkspaceLayout;
      onAssignmentsResolved: (resolved: boolean) => void;
      onAssignmentsChange: (state: LayoutAssignments) => void;
      onCreateInPane: (id: string) => void;
      onReserveTerminalPane: (reserve: () => Promise<null>) => void;
      onLayoutChange: (
        layout: WorkspaceLayout,
        options?: { debounceHistory?: boolean },
      ) => void;
    } | null,
    workspace: {
      activities: { getSnapshot: () => [], subscribe: () => () => {} },
      getSnapshot: () => snapshot,
      getConnection: () => connection,
      addConnection: () => {},
      subscribe: () => () => {},
      dispose: () => {},
      setVisibleSessions: () => {},
      setSurfaceDiagnosticsEnabled: () => {},
      getConnectionDebugStats: () => null,
      focusSession: () => {},
      search: async () => [],
    },
  };
});
vi.mock("@yas-run/core", async (original) => ({
  ...(await original<typeof import("@yas-run/core")>()),
  measureCell: () => ({ w: 8, h: 16, pw: 8, ph: 16 }),
  YasWorkspace: class {
    constructor() {
      return state.workspace;
    }
  },
}));
// Exercise Workspace's actual hydration and persistence effects. Rendering
// and server transport are the boundaries, rather than the persistence queue.
vi.mock("../layout/LayoutContainer", () => ({
  LayoutContainer: (props: NonNullable<typeof state.layoutProps>) => {
    state.layoutProps = props;
    onSettled(() => {
      props.onAssignmentsResolved(true);
    });
    return null;
  },
  EmptyPane: () => null,
}));

let dispose: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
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
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([
  { delay: 0, flush: "timer" },
  { delay: 300, flush: "timer" },
  { delay: 0, flush: "pagehide" },
  { delay: 300, flush: "hidden" },
])(
  "remembers tiling Manage after refresh (edit after $delay ms, flush: $flush)",
  async ({ delay, flush }) => {
    let record = createDefaultStoredWorkspaceSession({
      id: "00000000-0000-4000-8000-000000000001",
    });
    record = {
      ...record,
      workspace: {
        ...record.workspace,
        layout: {
          name: "Manage",
          root: {
            type: "split",
            direction: "workspace",
            children: [
              {
                node: { type: "leaf" },
                weight: 1,
                rect: { x: 10, y: 10, width: 60, height: 60 },
              },
            ],
          },
        },
        assignments: { "0": tabWorkspaceRef("dev", tabId("manage:")) },
      },
    };
    const mount = () => {
      const [restoring, setRestoring] = createSignal(true);
      const binding: WorkspaceSessionBinding = {
        id: record.id,
        current: () => record,
        restoring,
        finishRestoring: () => setRestoring(false),
        patch: vi.fn(async (patch: WorkspaceSessionPatch) => {
          record = {
            ...record,
            workspace: {
              ...record.workspace,
              ...patch.workspace,
              panels: {
                ...record.workspace.panels,
                ...patch.workspace?.panels,
                expandedSections: [
                  ...(patch.workspace?.panels?.expandedSections ??
                    record.workspace.panels.expandedSections),
                ],
              },
            },
          };
        }),
        setRemoteActive: async () => {},
      };
      return render(
        () => (
          <Workspace
            connections={[{ id: "dev", label: "Development" }]}
            wasm={{} as YasWasmModule}
            workspaceSession={binding}
            onAuthError={() => {}}
          />
        ),
        document.body,
      );
    };
    dispose = mount();
    await vi.advanceTimersByTimeAsync(delay);
    const props = state.layoutProps!;
    const mutation = togglePaneFloating(
      props.layout.root,
      { "0": manageAssignment("dev") },
      "0",
      { x: 10, y: 10, width: 60, height: 60 },
    )!;
    expect(mutation.root).toEqual({ type: "leaf" });
    props.onLayoutChange({ ...props.layout, root: mutation.root });
    if (flush === "pagehide") window.dispatchEvent(new Event("pagehide"));
    else if (flush === "hidden") {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    } else await vi.advanceTimersByTimeAsync(1);
    await Promise.resolve();
    expect(record.workspace.layout?.root).toEqual({ type: "leaf" });
    dispose();
    // Reload from the server document, not this page's live layout objects.
    record = JSON.parse(JSON.stringify(record));
    dispose = mount();
    expect(state.layoutProps!.layout.root).toEqual({ type: "leaf" });
  },
);

function mountSplit(restoring: boolean, startEmpty = false) {
  const resize = (weight: number): WorkspaceLayout => ({
    name: "Split",
    root: {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight },
        { node: { type: "leaf" }, weight: 1 },
      ],
    },
  });
  const initial = createDefaultStoredWorkspaceSession({
    id: "00000000-0000-4000-8000-000000000001",
  });
  const record = {
    ...initial,
    workspace: { ...initial.workspace, layout: startEmpty ? null : resize(1) },
  };
  const [current, publish] = createSignal(record);
  const patch = vi.fn<WorkspaceSessionBinding["patch"]>(async () => {});
  const binding: WorkspaceSessionBinding = {
    id: record.id,
    current,
    restoring: () => restoring,
    finishRestoring: () => {},
    patch,
    setRemoteActive: async () => {},
  };
  const [selected, select] = createSignal<WorkspaceSessionBinding | null>(
    binding,
  );
  dispose = render(
    () => (
      <Workspace
        connections={[{ id: "dev", label: "Development" }]}
        wasm={{} as YasWasmModule}
        workspaceSession={selected}
        onAuthError={() => {}}
      />
    ),
    document.body,
  );
  return {
    resize,
    record,
    patch,
    publish,
    detach() {
      // The controller changes attachment before Solid cleans up its old screen.
      restoring = false;
      select(null);
    },
  };
}

it("keeps a peer's first floating window when the local launcher has not been saved", async () => {
  const { record, publish, patch } = mountSplit(false, true);
  const layout: WorkspaceLayout = {
    name: "Floating",
    root: {
      type: "split",
      direction: "workspace",
      children: [
        {
          node: { type: "leaf" },
          weight: 1,
          rect: { x: 10, y: 10, width: 60, height: 60 },
        },
      ],
    },
  };
  publish({
    ...record,
    workspace: {
      ...record.workspace,
      layout,
      assignments: { "0": tabWorkspaceRef("dev", tabId("manage:")) },
    },
  });
  await vi.advanceTimersByTimeAsync(1);
  expect(state.layoutProps!.layout).toEqual(layout);
  for (const [edit] of patch.mock.calls) {
    expect(edit.workspace).not.toHaveProperty("layout");
    expect(edit.workspace).not.toHaveProperty("assignments");
  }
});

it("does not overwrite a peer panel toggle while restoring its layout", async () => {
  const { resize, record, publish, patch } = mountSplit(true);
  await vi.advanceTimersByTimeAsync(1);
  const layout = resize(2);
  publish({
    ...record,
    workspace: {
      ...record.workspace,
      layout,
      panels: { ...record.workspace.panels, debugOpen: true },
    },
  });
  await vi.advanceTimersByTimeAsync(1);
  expect(state.layoutProps!.layout).toEqual(layout);
  state.layoutProps!.onLayoutChange(resize(3));
  await vi.advanceTimersByTimeAsync(1);
  expect(patch).not.toHaveBeenCalled();
  dispose!();
  dispose = undefined;
  expect(patch).toHaveBeenCalledOnce();
  const [{ workspace }] = patch.mock.calls[0];
  expect(workspace?.layout).toEqual(resize(3));
  expect(workspace?.panels?.debugOpen).toBeUndefined();
});

it("saves edits within a second while a pane stays unresolved", async () => {
  const { resize, patch } = mountSplit(false);
  state.layoutProps!.onAssignmentsChange({
    assignments: {
      "0": manageAssignment("dev"),
      "1": webAssignment("dev", "https://example.test/"),
    },
  });
  await vi.advanceTimersByTimeAsync(1_000);
  patch.mockClear();
  state.layoutProps!.onAssignmentsResolved(false);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(patch).not.toHaveBeenCalled();
  // Keep editing, so that a debounce would never fire.
  for (let weight = 2; weight <= 6; weight++) {
    state.layoutProps!.onLayoutChange(resize(weight));
    await vi.advanceTimersByTimeAsync(300);
  }
  expect(patch).toHaveBeenCalledOnce();
  expect(patch.mock.calls[0][0].workspace?.layout).toEqual(resize(5));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(patch).toHaveBeenCalledTimes(2);
  expect(patch.mock.calls[1][0].workspace?.layout).toEqual(resize(6));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(patch).toHaveBeenCalledTimes(2);
});

it.each(["dispose", "detach"])(
  "does not drain a partial layout during restoration (%s)",
  async (event) => {
    const { patch, detach } = mountSplit(true);
    state.layoutProps!.onAssignmentsResolved(false);
    state.layoutProps!.onLayoutChange({
      name: "Partial",
      root: { type: "leaf" },
    });
    await vi.advanceTimersByTimeAsync(1);
    if (event === "detach") {
      detach();
      await vi.advanceTimersByTimeAsync(1);
      expect(document.querySelector("main")).toBeTruthy();
    } else {
      dispose!();
      dispose = undefined;
    }
    expect(patch).not.toHaveBeenCalled();
  },
);

it.each([true, false])(
  "publishes the latest resize at 50 ms (peer updates %s)",
  async (peerUpdates) => {
    const { resize, record, patch, publish } = mountSplit(false);
    await vi.advanceTimersByTimeAsync(300);
    patch.mockClear();
    for (const weight of [2, 3, 4, 5, 6]) {
      state.layoutProps!.onLayoutChange(resize(weight), {
        debounceHistory: true,
      });
      await vi.advanceTimersByTimeAsync(5);
      if (peerUpdates) {
        publish({
          ...record,
          workspace: {
            ...record.workspace,
            parkedPlacements: { [`terminal:dev:${weight}`]: { mode: "tiled" } },
          },
        });
      }
      await vi.advanceTimersByTimeAsync(5);
    }
    expect(patch).toHaveBeenCalledExactlyOnceWith(
      {
        workspace: { layout: resize(6) },
      },
      { layout: record.workspace.layout },
      expect.any(Function),
    );
  },
);

it("keeps the resize deadline when a watched write finishes", async () => {
  const { resize, record, patch, publish } = mountSplit(false);
  await vi.advanceTimersByTimeAsync(300);
  patch.mockClear();
  let finish!: () => void;
  patch.mockImplementationOnce(
    () => new Promise<void>((resolve) => (finish = resolve)),
  );
  state.layoutProps!.onLayoutChange(resize(2));
  await vi.advanceTimersByTimeAsync(1);
  expect(patch).toHaveBeenCalledOnce();
  state.layoutProps!.onLayoutChange(resize(3), { debounceHistory: true });
  await vi.advanceTimersByTimeAsync(10);
  publish({
    ...record,
    workspace: {
      ...record.workspace,
      layout: resize(2),
      parkedPlacements: { "terminal:dev:7": { mode: "tiled" } },
    },
  });
  await vi.advanceTimersByTimeAsync(1);
  finish();
  await vi.advanceTimersByTimeAsync(38);
  expect(patch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(patch).toHaveBeenCalledTimes(2);
  expect(patch.mock.calls[1][0].workspace).toEqual({ layout: resize(3) });
});

it.each([true, false])(
  "saves a pending edit before reserving an incomplete terminal split (resize %s)",
  async (resizeOnly) => {
    const { resize, record, patch } = mountSplit(false);
    const props = state.layoutProps!;
    props.onAssignmentsChange({
      assignments: {
        "0": manageAssignment("dev"),
        "1": webAssignment("dev", "https://example.test/"),
      },
    });
    await vi.advanceTimersByTimeAsync(100);
    patch.mockClear();
    props.onLayoutChange(resize(2), { debounceHistory: resizeOnly });
    if (resizeOnly) await vi.advanceTimersByTimeAsync(10);
    else await Promise.resolve();
    expect(patch).not.toHaveBeenCalled();

    props.onReserveTerminalPane(async () => {
      props.onAssignmentsResolved(false);
      const { name, root } = resize(2);
      if (root.type !== "split") throw new Error("expected a split");
      props.onLayoutChange({
        name,
        root: {
          ...root,
          children: [...root.children, { node: { type: "leaf" }, weight: 1 }],
        },
      });
      return new Promise<null>(() => {});
    });
    props.onCreateInPane("0");
    await vi.advanceTimersByTimeAsync(10);
    window.dispatchEvent(new Event("pagehide"));
    expect(patch).toHaveBeenCalledExactlyOnceWith(
      { workspace: { layout: resize(2) } },
      { layout: record.workspace.layout },
      expect.any(Function),
    );
  },
);

it.each([1, 2, 3])(
  "retries a failed resize with the current divider weight %s",
  async (weight) => {
    const { resize, patch } = mountSplit(false);
    await vi.advanceTimersByTimeAsync(100);
    patch.mockClear();
    patch.mockRejectedValueOnce(new Error("offline"));
    state.layoutProps!.onLayoutChange(resize(2), { debounceHistory: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(patch).toHaveBeenCalledOnce();
    const retry = patch.mock.calls[0][2]!;
    // Retry can beat the next resize timer, including an undo.
    state.layoutProps!.onLayoutChange(resize(weight), {
      debounceHistory: true,
    });
    await retry();
    await vi.advanceTimersByTimeAsync(100);
    expect(patch).toHaveBeenCalledTimes(weight === 1 ? 1 : 2);
    if (weight !== 1)
      expect(patch.mock.calls[1][0].workspace?.layout).toEqual(resize(weight));
  },
);
