import { createSignal, flush } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createDefaultStoredWorkspaceSession,
  SurfaceStore,
  type YasWasmModule,
  type YasWorkspaceConnection,
} from "@yas-run/core";
import { Workspace } from "../Workspace";
import { surfaceWorkspaceRef } from "../layout/store";
import type { WorkspaceSessionBinding } from "../workspaceSession";

vi.mock("@yas-run/solid", async (original) => ({
  ...(await original<typeof import("@yas-run/solid")>()),
  YasSurfaceView: (props: { surfaceId: bigint }) => (
    <div data-surface-id={String(props.surfaceId)} />
  ),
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
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mount() {
  const surfaceStore = new SurfaceStore();
  surfaceStore.setConnectionId("dev");
  const connection = {
    id: "dev",
    surfaceStore,
    getSnapshot: () => ({
      id: "dev",
      status: "connected",
      ready: true,
      bootGeneration: 1n,
      sessions: [],
    }),
    subscribe: () => () => {},
    onTermCwd: () => () => {},
    onTermAttention: () => () => {},
    setFontSize() {},
    setFontFamily() {},
    setSurfaceMaxFpsCap() {},
    setVisibleSessionIds() {},
    getDebugStats: () => null,
    close() {},
    dispose: () => surfaceStore.destroy(),
  } as unknown as YasWorkspaceConnection;
  // The protocol workspace is connected before the first session is selected
  // and keeps the same surface catalogue across tab switches.
  const [selected, select] = createSignal<WorkspaceSessionBinding | null>(null);
  dispose = render(
    () => (
      <Workspace
        connections={[{ id: "dev", label: "Development", connection }]}
        wasm={{} as YasWasmModule}
        workspaceSession={selected}
        onAuthError={() => {}}
      />
    ),
    document.body,
  );
  return {
    select,
    arrive: (id: bigint) =>
      surfaceStore.handleSurfaceCreated(
        id,
        0n,
        800,
        600,
        `Window ${id}`,
        "app",
      ),
  };
}

function binding(shown?: bigint, parked?: bigint): WorkspaceSessionBinding {
  const record = createDefaultStoredWorkspaceSession({
    id: `00000000-0000-4000-8000-${String(shown ?? 0n).padStart(12, "0")}`,
  });
  const workspace = structuredClone(record.workspace);
  workspace.layout = { name: "Single", root: { type: "leaf" } };
  workspace.panels.previewOpen = true;
  if (shown) workspace.assignments["0"] = surfaceWorkspaceRef("dev", shown);
  if (parked) {
    workspace.parkedPlacements = {
      [surfaceWorkspaceRef("dev", parked)]: { mode: "tiled" },
    };
  }
  const [restoring, setRestoring] = createSignal(true);
  return {
    id: record.id,
    current: () => ({ ...record, workspace }),
    restoring,
    finishRestoring: () => setRestoring(false),
    patch: vi.fn(async () => {}),
    setRemoteActive: async () => {},
  };
}

function windowIds(selector: string) {
  return [
    ...document.querySelectorAll<HTMLElement>(`${selector} [data-surface-id]`),
  ].map((el) => BigInt(el.dataset.surfaceId!));
}

it("keeps each workspace's parked windows when switching over a ready connection", async () => {
  const { select, arrive } = mount();
  arrive(7n);
  arrive(9n);
  for (const [shown, parked] of [
    [7n, 9n],
    [9n, 7n],
    [7n, 9n],
  ]) {
    const session = binding(shown, parked);
    select(session);
    await vi.advanceTimersByTimeAsync(300);
    expect(windowIds("[data-yas-pane-id]")).toEqual([shown]);
    expect(windowIds("[data-yas-preview-assignment]")).toEqual([parked]);
    for (const [patch] of vi.mocked(session.patch).mock.calls) {
      expect(patch.workspace?.layout).toBeUndefined();
      expect(patch.workspace?.assignments).toBeUndefined();
      expect(patch.workspace?.parkedPlacements).toBeUndefined();
    }
  }

  arrive(11n);
  flush();
  expect(windowIds("[data-yas-pane-id]")).toContain(11n);
  expect(windowIds("[data-yas-preview-assignment]")).toEqual([9n]);
});

it("places the first new window after an empty initial catalogue", () => {
  const { select, arrive } = mount();
  select(binding());
  flush();
  arrive(7n);
  flush();
  expect(windowIds("[data-yas-pane-id]")).toEqual([7n]);
});

it("keeps all existing windows parked for a saved layout with no assignments", () => {
  const { select, arrive } = mount();
  arrive(7n);
  select(binding());
  flush();
  expect(windowIds("[data-yas-pane-id]")).toEqual([]);
  expect(windowIds("[data-yas-preview-assignment]")).toEqual([7n]);
});
