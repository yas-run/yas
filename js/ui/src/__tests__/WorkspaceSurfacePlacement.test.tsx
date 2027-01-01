import { createSignal, flush } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createDefaultStoredWorkspaceSession,
  rebaseWorkspacePatch,
  SurfaceStore,
  type YasWasmModule,
  type YasWorkspaceConnection,
} from "@yas-run/core";
import { Workspace } from "../Workspace";
import { SURFACE_STREAMING_KEY } from "../storage";
import { handlePrefixKey } from "../keyPrefix";
import { PANE_SOURCE_DND_MIME, TILE_DND_MIME } from "../ide/tileDrag";
import { surfaceAssignment, surfaceWorkspaceRef } from "../layout/store";
import {
  emptyWorkspace,
  type WorkspaceSessionBinding,
} from "../workspaceSession";

vi.mock("@yas-run/solid", async (original) => ({
  ...(await original<typeof import("@yas-run/solid")>()),
  YasSurfaceView: (props: { surfaceId: bigint }) => (
    <div tabindex={0} data-surface-id={String(props.surfaceId)} />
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

function mount(bootGeneration: bigint | null = 1n) {
  const surfaceStore = new SurfaceStore();
  surfaceStore.setConnectionId("dev");
  const listeners = new Set<() => void>();
  const connection = {
    id: "dev",
    surfaceStore,
    getSnapshot: () => ({
      id: "dev",
      status: "connected",
      ready: bootGeneration != null,
      bootGeneration,
      sessions: [],
    }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onTermCwd: () => () => {},
    onTermAttention: () => () => {},
    setFontSize() {},
    setFontFamily() {},
    setSurfaceMaxFpsCap() {},
    setSurfaceStreamingEnabled() {},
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
    destroy: (id: bigint) => surfaceStore.handleSurfaceDestroyed(id),
    boot: (generation: bigint) => {
      surfaceStore.reset();
      bootGeneration = generation;
      for (const listener of listeners) listener();
    },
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

it("keeps live assignments on a client that hides app windows", async () => {
  localStorage.setItem(SURFACE_STREAMING_KEY, "0");
  const { select, arrive, destroy } = mount();
  arrive(7n);
  const session = binding(7n);
  select(session);
  await vi.advanceTimersByTimeAsync(300);
  expect(windowIds("[data-yas-pane-id]")).toEqual([]);
  for (const [patch] of vi.mocked(session.patch).mock.calls) {
    expect(patch.workspace?.assignments).toBeUndefined();
  }
  vi.mocked(session.patch).mockClear();

  document.querySelector<HTMLElement>('[aria-label="More"]')?.click();
  flush();
  document.querySelector<HTMLElement>('[data-status-tool="media"]')!.click();
  flush();
  const options = document.querySelectorAll<HTMLButtonElement>(
    '[aria-label="Show app windows"] button',
  );
  for (const shown of [true, false, true, false]) {
    options[Number(shown)].click();
    await vi.advanceTimersByTimeAsync(300);
    expect(windowIds("[data-yas-pane-id]")).toEqual(shown ? [7n] : []);
    expect(session.patch).not.toHaveBeenCalled();
  }

  destroy(7n);
  await vi.advanceTimersByTimeAsync(300);
  expect(
    vi.mocked(session.patch).mock.calls.at(-1)?.[0].workspace?.assignments,
  ).toEqual({});
});

it("places the first new window after an empty initial catalogue", () => {
  const { select, arrive } = mount();
  select(binding());
  flush();
  arrive(7n);
  flush();
  expect(windowIds("[data-yas-pane-id]")).toEqual([7n]);
});

it("settles focus when several app windows arrive together", () => {
  const { select, arrive } = mount();
  select(binding());
  flush();
  const ids = [7n, 9n, 11n, 13n];
  let moves = 0;
  // Bound the old feedback loop so a regression fails instead of hanging.
  function count(event: FocusEvent) {
    if (++moves > 10) event.stopPropagation();
  }
  document.addEventListener("focusin", count, true);
  try {
    for (const id of ids) arrive(id);
    flush();
    expect(moves).toBeLessThanOrEqual(ids.length);
    expect(windowIds("[data-yas-pane-focused]")).toEqual([13n]);
    expect(document.activeElement?.getAttribute("data-surface-id")).toBe("13");

    // A real handoff to another pane must still update layout focus.
    document
      .querySelector<HTMLElement>('[data-yas-pane-id] [data-surface-id="7"]')!
      .focus();
    flush();
    expect(windowIds("[data-yas-pane-focused]")).toEqual([7n]);
  } finally {
    document.removeEventListener("focusin", count, true);
  }
});

it("starts a new workspace with live windows parked and places later arrivals", async () => {
  const { select, arrive } = mount();
  arrive(7n);
  arrive(9n);
  select(binding(7n));
  flush();
  const next = binding();
  const record = { ...next.current(), workspace: emptyWorkspace() };
  select({ ...next, current: () => record });
  await vi.advanceTimersByTimeAsync(300);
  expect(windowIds("[data-yas-pane-id]")).toEqual([]);
  expect(next.patch).not.toHaveBeenCalled();

  arrive(11n);
  flush();
  expect(windowIds("[data-yas-pane-id]")).toEqual([11n]);
});

it("keeps all existing windows parked for a saved layout with no assignments", () => {
  const { select, arrive } = mount();
  arrive(7n);
  select(binding());
  flush();
  expect(windowIds("[data-yas-pane-id]")).toEqual([]);
  expect(windowIds("[data-yas-preview-assignment]")).toEqual([7n]);
});

it("applies watched splits, moves and parking without remounting or writing back", async () => {
  const { select, arrive } = mount();
  arrive(7n);
  arrive(9n);
  const session = binding(7n, 9n);
  const [current, publish] = createSignal(session.current());
  select({ ...session, current });
  await vi.advanceTimersByTimeAsync(300);
  vi.mocked(session.patch).mockClear();
  const pane = "[data-yas-pane-id]";
  const survivor = document.querySelector(`${pane} [data-surface-id="7"]`);
  expect(survivor).toBeTruthy();
  const first = surfaceWorkspaceRef("dev", 7n);
  const second = surfaceWorkspaceRef("dev", 9n);
  const initial = current().workspace;
  const update = (workspace: typeof initial) => {
    publish({ ...current(), workspace: structuredClone(workspace) });
    flush();
    expect(document.querySelector(`${pane} [data-surface-id="7"]`)).toBe(
      survivor,
    );
  };
  update({
    ...initial,
    layout: {
      name: "Split",
      root: {
        type: "split",
        direction: "horizontal",
        children: [
          { node: { type: "leaf" }, weight: 1 },
          { node: { type: "leaf" }, weight: 2 },
        ],
      },
    },
    assignments: { "0": second, "1": first },
    parkedPlacements: {},
  });
  expect(windowIds(pane)).toEqual([9n, 7n]);
  expect(windowIds("[data-yas-pane-focused]")).toEqual([7n]);
  update({ ...current().workspace, assignments: { "0": first, "1": second } });
  expect(windowIds(pane)).toEqual([7n, 9n]);
  expect(windowIds("[data-yas-pane-focused]")).toEqual([7n]);
  update({ ...current().workspace, soloedPaneId: "1" });
  expect(survivor!.closest('[style*="display: none"]')).toBeTruthy();
  await vi.advanceTimersByTimeAsync(300);
  update({ ...current().workspace, soloedPaneId: null });
  expect(survivor!.closest('[style*="display: none"]')).toBeNull();
  // The KV update can precede a newly opened window's catalogue entry.
  update({
    ...current().workspace,
    assignments: { "0": surfaceWorkspaceRef("dev", 11n), "1": first },
  });
  await vi.advanceTimersByTimeAsync(300);
  expect(document.querySelectorAll(pane)).toHaveLength(2);
  expect(session.patch).not.toHaveBeenCalled();
  expect(windowIds("[data-yas-pane-focused]")).toEqual([7n]);
  arrive(11n);
  flush();
  expect(windowIds(pane)).toEqual([11n, 7n]);
  expect(windowIds("[data-yas-pane-focused]")).toEqual([7n]);
  update(initial);
  expect(windowIds(pane)).toEqual([7n]);
  expect(windowIds("[data-yas-preview-assignment]")).toContain(9n);
  await vi.advanceTimersByTimeAsync(300);
  window.dispatchEvent(new Event("pagehide"));
  expect(session.patch).not.toHaveBeenCalled();
});

it.each([1n, null])(
  "keeps a late surface parked only for the matching boot (initial boot %s)",
  async (initialBoot) => {
    const { select, arrive, boot } = mount(initialBoot);
    const session = binding();
    const [current, publish] = createSignal(session.current());
    select({ ...session, current });
    await vi.advanceTimersByTimeAsync(300);
    vi.mocked(session.patch).mockClear();

    // The workspace watch can deliver a park before this client has seen
    // either the window or its earlier assignment.
    publish({
      ...current(),
      workspace: {
        ...current().workspace,
        parkedPlacements: {
          [surfaceWorkspaceRef("dev", 11n)]: { mode: "tiled" },
        },
      },
    });
    flush();
    if (initialBoot === null) {
      boot(1n);
      flush();
    }
    arrive(11n);
    await vi.advanceTimersByTimeAsync(300);
    expect(windowIds("[data-yas-pane-id]")).toEqual([]);
    expect(windowIds("[data-yas-preview-assignment]")).toEqual([11n]);
    expect(session.patch).not.toHaveBeenCalled();

    boot(2n);
    flush();
    arrive(11n);
    flush();
    expect(windowIds("[data-yas-pane-id]")).toEqual([11n]);
  },
);

async function mountSurfacePair(
  soloedPaneId: string | null = null,
  parked?: bigint,
) {
  const { select, arrive, boot, destroy } = mount();
  arrive(7n);
  arrive(9n);
  if (parked) arrive(parked);
  const session = binding(7n, parked);
  const record = session.current();
  record.workspace.layout = {
    name: "Split",
    root: {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 2 },
      ],
    },
  };
  const first = surfaceWorkspaceRef("dev", 7n);
  const second = surfaceWorkspaceRef("dev", 9n);
  record.workspace.assignments["1"] = second;
  record.workspace.soloedPaneId = soloedPaneId;
  const [current, publish] = createSignal(record);
  select({ ...session, current });
  await vi.advanceTimersByTimeAsync(300);
  expect(windowIds("[data-yas-pane-id]")).toEqual([7n, 9n]);
  if (soloedPaneId) {
    for (const [edit] of vi.mocked(session.patch).mock.calls) {
      expect(edit.workspace).not.toHaveProperty("soloedPaneId");
    }
    expect(
      document
        .querySelector("[data-yas-pane-focused]")
        ?.getAttribute("data-yas-pane-id"),
    ).toBe(soloedPaneId);
  }
  vi.mocked(session.patch).mockClear();

  function swap() {
    publish({
      ...current(),
      workspace: {
        ...current().workspace,
        assignments: { "0": second, "1": first },
      },
    });
    flush();
  }
  return { boot, arrive, destroy, current, publish, swap, session };
}

it.each(["watch", "catalogue"])(
  "keeps a surface parked when the watch and catalogue arrive together (%s first)",
  async (first) => {
    const { arrive, session, current, publish } = await mountSurfacePair("1");

    if (first === "catalogue") {
      arrive(11n);
      flush();
    }
    publish({
      ...current(),
      workspace: {
        ...current().workspace,
        parkedPlacements: {
          [surfaceWorkspaceRef("dev", 11n)]: { mode: "tiled" },
        },
      },
    });
    if (first === "watch") arrive(11n);
    await vi.advanceTimersByTimeAsync(300);
    expect(windowIds("[data-yas-pane-id]")).toEqual([7n, 9n]);
    expect(windowIds("[data-yas-pane-focused]")).toEqual([9n]);
    expect(windowIds("[data-yas-preview-assignment]")).toEqual([11n]);
    expect(session.patch).not.toHaveBeenCalled();
  },
);

it.each(["watch", "catalogue", "catalogue after reboot"])(
  "respects a peer's layout when a new surface arrives with the watch (first event: %s)",
  async (first) => {
    const { select, arrive, boot } = mount();
    arrive(7n);
    const reboot = first === "catalogue after reboot";
    const session = binding(7n, reboot ? 11n : undefined);
    const [current, publish] = createSignal(session.current());
    select({ ...session, current });
    await vi.advanceTimersByTimeAsync(300);
    if (reboot) {
      // The restarted compositor can reuse a parked handle. Its placement
      // is a new decision even though the previous record also named it.
      boot(2n);
      arrive(7n);
      await vi.advanceTimersByTimeAsync(300);
    }
    vi.mocked(session.patch).mockClear();

    if (first !== "watch") {
      arrive(11n);
      flush();
    }
    publish({
      ...current(),
      workspace: {
        ...current().workspace,
        layout: {
          name: "Split",
          root: {
            type: "split",
            direction: "vertical",
            children: [
              { node: { type: "leaf" }, weight: 1 },
              { node: { type: "leaf" }, weight: 2 },
            ],
          },
        },
        parkedPlacements: {},
        assignments: {
          "0": surfaceWorkspaceRef("dev", 11n),
          "1": surfaceWorkspaceRef("dev", 7n),
        },
      },
    });
    if (first === "watch") arrive(11n);
    await vi.advanceTimersByTimeAsync(300);
    expect(windowIds("[data-yas-pane-id]")).toEqual([11n, 7n]);
    expect(windowIds("[data-yas-pane-focused]")).toEqual([7n]);
    expect(session.patch).not.toHaveBeenCalled();
  },
);

it("respects a parked surface that arrives after initial restore", async () => {
  const { select, arrive, boot } = mount();
  const session = binding(undefined, 11n);
  const [current, publish] = createSignal(session.current());
  select({ ...session, current });
  await vi.advanceTimersByTimeAsync(300);
  vi.mocked(session.patch).mockClear();
  arrive(11n);
  await vi.advanceTimersByTimeAsync(300);
  expect(windowIds("[data-yas-pane-id]")).toEqual([]);
  expect(windowIds("[data-yas-preview-assignment]")).toEqual([11n]);
  expect(session.patch).not.toHaveBeenCalled();

  boot(2n);
  flush();
  arrive(11n);
  flush();
  // An unrelated watch still contains the original boot's parked handle.
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      layout: { ...current().workspace.layout!, name: "Renamed" },
    },
  });
  flush();
  expect(windowIds("[data-yas-pane-id]")).toEqual([11n]);
});

it.each(["both placed", "one placed", "one still loading"])(
  "respects a peer's layout across consecutive surface arrivals (%s)",
  async (scenario) => {
    const both = scenario === "both placed";
    const late = scenario === "one still loading";
    const { select, arrive } = mount();
    arrive(7n);
    const session = binding(7n);
    const [current, publish] = createSignal(session.current());
    select({ ...session, current });
    await vi.advanceTimersByTimeAsync(300);
    vi.mocked(session.patch).mockClear();

    // Our catalogue can deliver 13 even before the peer's 11 arrives.
    if (!late) {
      arrive(11n);
      flush();
    }
    arrive(13n);
    flush();
    expect(windowIds("[data-yas-pane-focused]")).toEqual([13n]);
    const placed = both ? [11n, 7n, 13n] : [11n, 7n];
    publish({
      ...current(),
      workspace: {
        ...current().workspace,
        layout: {
          name: "Split",
          root: {
            type: "split",
            direction: "vertical",
            children: placed.map(() => ({
              node: { type: "leaf" as const },
              weight: 1,
            })),
          },
        },
        assignments: Object.fromEntries(
          placed.map((id, index) => [index, surfaceWorkspaceRef("dev", id)]),
        ),
      },
    });
    await vi.advanceTimersByTimeAsync(300);
    if (late) {
      expect(windowIds("[data-yas-pane-id]")).toEqual([7n, 13n]);
      arrive(11n);
      flush();
    }
    expect(windowIds("[data-yas-pane-id]")).toEqual([11n, 7n, 13n]);
    expect(windowIds("[data-yas-pane-focused]")).toEqual([both ? 7n : 13n]);
    if (both) expect(session.patch).not.toHaveBeenCalled();
    else {
      expect(session.patch).toHaveBeenCalledOnce();
      expect(vi.mocked(session.patch).mock.calls[0][0].workspace).toMatchObject(
        {
          layout: { root: { direction: "vertical" } },
          assignments: {
            "0": surfaceWorkspaceRef("dev", 11n),
            "1": surfaceWorkspaceRef("dev", 7n),
            "2": surfaceWorkspaceRef("dev", 13n),
          },
        },
      );
    }
  },
);

it("respects a peer parking a new surface that reused a restored handle", async () => {
  const { select, arrive, boot } = mount();
  arrive(7n);
  const session = binding(7n);
  const [current, publish] = createSignal(session.current());
  select({ ...session, current });
  await vi.advanceTimersByTimeAsync(300);
  expect(windowIds("[data-yas-pane-id]")).toEqual([7n]);

  boot(2n);
  publish({
    ...current(),
    workspace: { ...current().workspace, assignments: {} },
  });
  await vi.advanceTimersByTimeAsync(300);
  vi.mocked(session.patch).mockClear();

  arrive(7n);
  flush();
  expect(windowIds("[data-yas-pane-id]")).toEqual([7n]);
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      parkedPlacements: {
        [surfaceWorkspaceRef("dev", 7n)]: { mode: "tiled" },
      },
    },
  });
  await vi.advanceTimersByTimeAsync(300);
  expect(windowIds("[data-yas-pane-id]")).toEqual([]);
  expect(windowIds("[data-yas-preview-assignment]")).toEqual([7n]);
  expect(session.patch).not.toHaveBeenCalled();
});

it.each(["watch", "catalogue"])(
  "keeps a reused handle parked when a peer changes its frame (%s first)",
  async (first) => {
    const { select, arrive, boot } = mount();
    const session = binding(undefined, 11n);
    const [current, publish] = createSignal(session.current());
    select({ ...session, current });
    await vi.advanceTimersByTimeAsync(300);
    vi.mocked(session.patch).mockClear();

    boot(2n);
    flush();
    if (first === "catalogue") {
      arrive(11n);
      flush();
    }
    publish({
      ...current(),
      workspace: {
        ...current().workspace,
        parkedPlacements: {
          [surfaceWorkspaceRef("dev", 11n)]: {
            mode: "floating",
            rect: { x: 10, y: 10, width: 40, height: 50 },
          },
        },
      },
    });
    flush();
    if (first === "watch") arrive(11n);
    await vi.advanceTimersByTimeAsync(300);
    expect(windowIds("[data-yas-pane-id]")).toEqual([]);
    expect(windowIds("[data-yas-preview-assignment]")).toEqual([11n]);
    expect(session.patch).not.toHaveBeenCalled();
  },
);

it("respects a peer moving a surface while the compositor reuses assigned handles", async () => {
  const { boot, arrive, swap, session } = await mountSurfacePair();
  boot(2n);
  arrive(7n);
  arrive(9n);
  flush();
  swap();
  await vi.advanceTimersByTimeAsync(300);
  expect(windowIds("[data-yas-pane-id]")).toEqual([9n, 7n]);
  expect(session.patch).not.toHaveBeenCalled();
});

it("groups a dock drop after a peer restores the dragged surface", async () => {
  const { current, publish, session } = await mountSurfacePair(null, 11n);
  const dragged = surfaceAssignment("dev", 11n);
  // A dock drag has no pane source, even if a peer has since restored it.
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      assignments: {
        "0": surfaceWorkspaceRef("dev", 7n),
        "1": surfaceWorkspaceRef("dev", 11n),
      },
      parkedPlacements: {},
    },
  });
  flush();
  const pane = document.querySelector<HTMLElement>('[data-yas-pane-id="0"]')!;
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 500, 300);
  const event = new MouseEvent("drop", {
    bubbles: true,
    clientX: 250,
    clientY: 150,
  });
  Object.defineProperty(event, "dataTransfer", {
    value: { getData: (key: string) => (key === TILE_DND_MIME ? dragged : "") },
  });
  pane.dispatchEvent(event);
  flush();
  expect(windowIds("[data-yas-pane-id]")).toEqual([7n, 11n]);
  expect(windowIds("[data-yas-pane-focused]")).toEqual([11n]);
  await vi.advanceTimersByTimeAsync(1);
  expect(
    vi.mocked(session.patch).mock.calls.at(-1)?.[0].workspace?.layout?.root,
  ).toMatchObject({ type: "split", direction: "tabs" });
});

it("parks a dragged surface when a peer swaps the panes before the drop", async () => {
  const { swap, session } = await mountSurfacePair();
  const data = new Map([
    [PANE_SOURCE_DND_MIME, "0"],
    [TILE_DND_MIME, surfaceAssignment("dev", 7n)],
  ]);
  const drag = (type: string) =>
    Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
      dataTransfer: {
        types: [...data.keys()],
        getData: (key: string) => data.get(key),
      },
    });
  window.dispatchEvent(drag("dragenter"));
  flush();
  swap();
  expect(windowIds("[data-yas-pane-id]")).toEqual([9n, 7n]);
  document
    .querySelector("[data-yas-preview-panel]")!
    .dispatchEvent(drag("drop"));
  await vi.advanceTimersByTimeAsync(100);
  expect(windowIds("[data-yas-pane-id]")).toEqual([9n]);
  expect(windowIds("[data-yas-preview-assignment]")).toEqual([7n]);
  expect(session.patch).toHaveBeenCalledOnce();
});

it.each(["together", "separately"])(
  "keeps every pane when new surfaces arrive %s in the middle of a row",
  async (order) => {
    const { arrive, session } = await mountSurfacePair();
    arrive(11n);
    if (order === "separately") flush();
    arrive(13n);
    await vi.advanceTimersByTimeAsync(100);
    expect(windowIds("[data-yas-pane-id]")).toEqual([7n, 11n, 13n, 9n]);
    expect(windowIds("[data-yas-pane-focused]")).toEqual([13n]);
    expect(session.patch).toHaveBeenCalledOnce();
    expect(
      vi.mocked(session.patch).mock.calls[0][0].workspace?.assignments,
    ).toEqual({
      "0": surfaceWorkspaceRef("dev", 7n),
      "1": surfaceWorkspaceRef("dev", 11n),
      "2": surfaceWorkspaceRef("dev", 13n),
      "3": surfaceWorkspaceRef("dev", 9n),
    });
  },
);

it.each(["1", "0", null])(
  "retains a peer's solo (%s) when it parks two new surfaces in separate updates",
  async (soloedPaneId) => {
    const { arrive, session, current, publish } = await mountSurfacePair("1");
    arrive(11n);
    flush();
    arrive(13n);
    flush();
    for (const id of [11n, 13n]) {
      publish({
        ...current(),
        workspace: {
          ...current().workspace,
          soloedPaneId,
          parkedPlacements: {
            ...current().workspace.parkedPlacements,
            [surfaceWorkspaceRef("dev", id)]: { mode: "tiled" },
          },
        },
      });
      flush();
    }
    await vi.advanceTimersByTimeAsync(300);
    expect(windowIds("[data-yas-pane-id]")).toEqual([7n, 9n]);
    if (soloedPaneId)
      expect(windowIds("[data-yas-pane-focused]")).toEqual([
        soloedPaneId === "1" ? 9n : 7n,
      ]);
    expect(session.patch).not.toHaveBeenCalled();
  },
);

async function queueSurfaceBehindResize() {
  const { arrive, session, current, publish } = await mountSurfacePair();
  const patch = vi.mocked(session.patch);
  let finish!: () => void;
  patch.mockImplementationOnce(
    () => new Promise<void>((resolve) => (finish = resolve)),
  );
  handlePrefixKey(new KeyboardEvent("keydown", { key: "b", ctrlKey: true }));
  handlePrefixKey(
    new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true }),
  );
  await vi.advanceTimersByTimeAsync(100);
  expect(patch).toHaveBeenCalledOnce();
  const layout = patch.mock.calls[0][0].workspace!.layout!;
  expect(layout).toBeTruthy();

  arrive(11n);
  await vi.advanceTimersByTimeAsync(50);
  expect(windowIds("[data-yas-pane-id]")).toEqual([7n, 11n, 9n]);
  expect(patch).toHaveBeenCalledOnce();

  return {
    patch,
    arrive,
    async echo(parked = false) {
      publish({
        ...current(),
        workspace: {
          ...current().workspace,
          layout: structuredClone(layout),
          parkedPlacements: parked
            ? { [surfaceWorkspaceRef("dev", 11n)]: { mode: "tiled" } }
            : {},
        },
      });
      // The store publishes before its promise resolves. A queued write
      // can drain before the next timer picks up the updated layout.
      flush();
      finish();
      await vi.advanceTimersByTimeAsync(100);
    },
  };
}

it("keeps a queued surface focused when the watch echoes our own resize", async () => {
  const { echo, patch } = await queueSurfaceBehindResize();
  await echo();
  expect(windowIds("[data-yas-pane-id]")).toEqual([7n, 11n, 9n]);
  expect(windowIds("[data-yas-pane-focused]")).toEqual([11n]);
  expect(patch).toHaveBeenCalledTimes(2);
  expect(patch.mock.calls[1][0].workspace?.assignments?.["1"]).toBe(
    surfaceWorkspaceRef("dev", 11n),
  );
});

it.each([false, true])(
  "honors a peer parking a queued surface (another arrival pending: %s)",
  async (another) => {
    const { echo, patch, arrive } = await queueSurfaceBehindResize();
    if (another) {
      arrive(13n);
      flush();
    }
    await echo(true);
    expect(windowIds("[data-yas-pane-id]")).toEqual(
      another ? [7n, 13n, 9n] : [7n, 9n],
    );
    expect(windowIds("[data-yas-preview-assignment]")).toEqual([11n]);
    expect(patch).toHaveBeenCalledTimes(another ? 2 : 1);
    if (another)
      expect(patch.mock.calls[1][0].workspace?.assignments).toEqual({
        "0": surfaceWorkspaceRef("dev", 7n),
        "1": surfaceWorkspaceRef("dev", 13n),
        "2": surfaceWorkspaceRef("dev", 9n),
      });
  },
);

it("returns focus to a reserved pane when a peer parks a new arrival", async () => {
  const { arrive, session, current, publish } = await mountSurfacePair();
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      assignments: {
        "0": surfaceWorkspaceRef("dev", 15n),
        "1": surfaceWorkspaceRef("dev", 9n),
      },
    },
  });
  flush();
  expect(
    document
      .querySelector("[data-yas-pane-focused]")
      ?.getAttribute("data-yas-pane-id"),
  ).toBe("0");
  arrive(11n);
  flush();
  expect(windowIds("[data-yas-pane-focused]")).toEqual([11n]);
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      parkedPlacements: {
        [surfaceWorkspaceRef("dev", 11n)]: { mode: "tiled" },
      },
    },
  });
  flush();
  arrive(15n);
  await vi.advanceTimersByTimeAsync(100);
  expect(windowIds("[data-yas-pane-id]")).toEqual([15n, 9n]);
  expect(windowIds("[data-yas-pane-focused]")).toEqual([15n]);
  expect(session.patch).not.toHaveBeenCalled();
});

it("keeps parked previews mounted during peer resizes and swaps", async () => {
  const { current, publish, swap } = await mountSurfacePair(null, 11n);
  const preview = () =>
    document.querySelector(
      '[data-yas-preview-assignment] [data-surface-id="11"]',
    );
  const parked = preview();
  expect(parked).toBeTruthy();
  const next = structuredClone(current());
  const root = next.workspace.layout!.root;
  if (root.type !== "split") throw new Error("expected a split");
  root.children[0].weight = 2;
  publish(next);
  flush();
  expect(preview()).toBe(parked);
  swap();
  expect(windowIds("[data-yas-preview-assignment]")).toEqual([11n]);
  expect(preview()).toBe(parked);
});

it.each([9n, 11n])(
  "preserves local focus on surface %s while reapplying arrivals after a peer swap",
  async (focus) => {
    const { arrive, swap } = await mountSurfacePair();
    arrive(11n);
    flush();
    arrive(13n);
    flush();
    expect(windowIds("[data-yas-pane-focused]")).toEqual([13n]);
    handlePrefixKey(new KeyboardEvent("keydown", { key: "b", ctrlKey: true }));
    handlePrefixKey(
      new KeyboardEvent("keydown", { key: focus === 9n ? "4" : "2" }),
    );
    flush();
    expect(windowIds("[data-yas-pane-focused]")).toEqual([focus]);
    swap();
    await vi.advanceTimersByTimeAsync(100);
    expect(windowIds("[data-yas-pane-focused]")).toEqual([focus]);
    expect(windowIds("[data-yas-pane-id]")).toEqual([9n, 7n, 11n, 13n]);
  },
);

it("samples a resize during peer assignment changes", async () => {
  const { session, swap } = await mountSurfacePair();
  handlePrefixKey(new KeyboardEvent("keydown", { key: "b", ctrlKey: true }));
  handlePrefixKey(
    new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true }),
  );
  await vi.advanceTimersByTimeAsync(10);
  expect(session.patch).not.toHaveBeenCalled();
  swap();
  await vi.advanceTimersByTimeAsync(39);
  expect(session.patch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(session.patch).toHaveBeenCalledOnce();
  expect(
    vi.mocked(session.patch).mock.calls[0][0].workspace,
  ).not.toHaveProperty("assignments");
});

it.each(["before", "after"])(
  "releases the reserved pane when a surface closes %s the layout update",
  async (timing) => {
    const { current, publish, session, arrive, destroy } =
      await mountSurfacePair();
    // A short-lived window can disappear between two Solid renders.
    const close = () => {
      arrive(11n);
      destroy(11n);
      flush();
    };
    if (timing === "before") close();
    publish({
      ...current(),
      workspace: {
        ...current().workspace,
        parkedPlacements: {},
        assignments: {
          "0": surfaceWorkspaceRef("dev", 7n),
          "1": surfaceWorkspaceRef("dev", 11n),
        },
      },
    });
    flush();
    if (timing === "after") {
      expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(2);
      close();
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(1);
    expect(windowIds("[data-yas-pane-id]")).toEqual([7n]);
    expect(session.patch).toHaveBeenCalledOnce();
    expect(
      vi.mocked(session.patch).mock.calls[0][0].workspace?.assignments,
    ).toEqual({ "0": surfaceWorkspaceRef("dev", 7n) });
  },
);

it.each([
  { decision: "park", another: false },
  { decision: "place", another: false },
  { decision: "park", another: true },
  { decision: "place", another: true },
  { decision: "swap", another: false },
])(
  "honors the store's earlier surface placement before the watch (%j)",
  async ({ decision, another }) => {
    const { arrive, session, current, publish } = await mountSurfacePair();
    const ref = surfaceWorkspaceRef("dev", 11n);
    const initial = current().workspace;
    const peer = { ...initial };
    if (decision === "park")
      peer.parkedPlacements = { [ref]: { mode: "tiled" } };
    else if (decision === "swap")
      peer.assignments = {
        "0": initial.assignments["1"],
        "1": initial.assignments["0"],
      };
    else peer.assignments = { ...initial.assignments, "1": ref };
    const patch = vi.mocked(session.patch);
    patch.mockImplementationOnce(async ({ workspace }, base) => {
      // The store fetches the latest document and publishes the rebased
      // result to the attachment before the write promise settles.
      publish({
        ...current(),
        workspace: {
          ...peer,
          ...rebaseWorkspacePatch(base ?? {}, workspace!, peer),
          panels: peer.panels,
        },
      });
      flush();
    });
    arrive(11n);
    if (another) arrive(13n);
    await vi.advanceTimersByTimeAsync(100);
    expect(current().workspace).toEqual(peer);
    const last = decision === "park" ? 9n : 11n;
    const expected =
      decision === "swap"
        ? [9n, 7n, 11n]
        : another
          ? [7n, 13n, last]
          : [7n, last];
    expect(windowIds("[data-yas-pane-id]")).toEqual(expected);
    const replay = another || decision === "swap";
    expect(patch).toHaveBeenCalledTimes(replay ? 2 : 1);
    if (replay)
      expect(patch.mock.calls[1][0].workspace?.assignments).toEqual(
        Object.fromEntries(
          expected.map((id, i) => [i, surfaceWorkspaceRef("dev", id)]),
        ),
      );
  },
);

it("keeps a local resize and a peer park when a new window beats the resize timer", async () => {
  const { arrive, session, current, publish } = await mountSurfacePair();
  const ref = surfaceWorkspaceRef("dev", 11n);
  const initial = current().workspace;
  const parkedPlacements = { [ref]: { mode: "tiled" as const } };
  const patch = vi.mocked(session.patch);
  patch.mockImplementation(async ({ workspace }, base) => {
    const stored = { ...current().workspace, parkedPlacements };
    publish({
      ...current(),
      workspace: {
        ...stored,
        ...rebaseWorkspacePatch(base ?? {}, workspace!, stored),
        panels: stored.panels,
      },
    });
    flush();
  });
  handlePrefixKey(new KeyboardEvent("keydown", { key: "b", ctrlKey: true }));
  handlePrefixKey(
    new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true }),
  );
  await vi.advanceTimersByTimeAsync(10);
  expect(patch).not.toHaveBeenCalled();
  arrive(11n);
  await vi.advanceTimersByTimeAsync(150);
  expect(windowIds("[data-yas-pane-id]")).toEqual([7n, 9n]);
  expect(windowIds("[data-yas-preview-assignment]")).toEqual([11n]);
  expect(current().workspace.assignments).toEqual(initial.assignments);
  expect(current().workspace.parkedPlacements).toEqual(parkedPlacements);
  expect(current().workspace.layout).not.toEqual(initial.layout);
  expect(patch).toHaveBeenCalledTimes(1);
});

it.each(["before", "after", "with another arrival"])(
  "honors a peer parking a new surface around a failed save (%s)",
  async (timing) => {
    const { arrive, session, current, publish } = await mountSurfacePair();
    const patch = vi.mocked(session.patch);
    let fail!: (error: Error) => void;
    patch.mockImplementationOnce(
      () => new Promise<void>((_, reject) => (fail = reject)),
    );
    arrive(11n);
    await vi.advanceTimersByTimeAsync(100);
    expect(windowIds("[data-yas-pane-id]")).toEqual([7n, 11n, 9n]);
    expect(patch).toHaveBeenCalledOnce();
    const retry = patch.mock.calls[0][2]!;
    if (timing === "after") {
      fail(new Error("disconnected"));
      await vi.advanceTimersByTimeAsync(100);
    }
    const another = timing === "with another arrival";
    if (another) {
      arrive(13n);
      await vi.advanceTimersByTimeAsync(100);
    }
    publish({
      ...current(),
      workspace: {
        ...current().workspace,
        parkedPlacements: {
          [surfaceWorkspaceRef("dev", 11n)]: { mode: "tiled" },
        },
      },
    });
    flush();
    if (timing !== "after") fail(new Error("disconnected"));
    await vi.advanceTimersByTimeAsync(100);
    expect(windowIds("[data-yas-pane-id]")).toEqual(
      another ? [7n, 13n, 9n] : [7n, 9n],
    );
    expect(windowIds("[data-yas-preview-assignment]")).toEqual([11n]);
    await retry();
    expect(patch).toHaveBeenCalledTimes(another ? 2 : 1);
    if (another) {
      expect(patch.mock.calls[1][0].workspace?.assignments).toEqual({
        "0": surfaceWorkspaceRef("dev", 7n),
        "1": surfaceWorkspaceRef("dev", 13n),
        "2": surfaceWorkspaceRef("dev", 9n),
      });
    }
  },
);

it("reapplies a failed automatic split beside the same view after a peer swap", async () => {
  const { arrive, session, swap } = await mountSurfacePair();
  const patch = vi.mocked(session.patch);
  let fail!: (error: Error) => void;
  patch.mockImplementationOnce(
    () => new Promise<void>((_, reject) => (fail = reject)),
  );
  arrive(11n);
  await vi.advanceTimersByTimeAsync(100);
  expect(windowIds("[data-yas-pane-id]")).toEqual([7n, 11n, 9n]);
  swap();
  fail(new Error("disconnected"));
  await vi.advanceTimersByTimeAsync(100);
  expect(windowIds("[data-yas-pane-id]")).toEqual([9n, 7n, 11n]);
  expect(windowIds("[data-yas-pane-focused]")).toEqual([11n]);
  await patch.mock.calls[0][2]!();
  expect(patch).toHaveBeenCalledTimes(2);
  expect(patch.mock.calls[1][0].workspace?.assignments).toEqual({
    "0": surfaceWorkspaceRef("dev", 9n),
    "1": surfaceWorkspaceRef("dev", 7n),
    "2": surfaceWorkspaceRef("dev", 11n),
  });
});

it.each([
  { change: "park", save: "failed" },
  { change: "resize", save: "failed" },
  { change: "park", save: "pending" },
  { change: "resize", save: "pending" },
  { change: "park sibling", save: "pending" },
  { change: "park sibling", save: "failed" },
  { change: "park sibling", save: "detached" },
  { change: "resize", save: "detached" },
  { change: "park", save: "detached" },
])(
  "keeps an explicit move of an unsaved arrival through a peer $change ($save save)",
  async ({ change, save }) => {
    const { arrive, session, current, publish } = await mountSurfacePair();
    const patch = vi.mocked(session.patch);
    let finish!: (value?: ReturnType<typeof current>["workspace"]) => void;
    if (save !== "failed")
      patch.mockImplementationOnce(
        () => new Promise((resolve) => (finish = resolve)),
      );
    else patch.mockRejectedValueOnce(new Error("offline"));
    const sibling = change === "park sibling";
    if (sibling) arrive(13n);
    arrive(11n);
    await vi.advanceTimersByTimeAsync(100);
    expect(windowIds("[data-yas-pane-id]")).toEqual(
      sibling ? [7n, 13n, 11n, 9n] : [7n, 11n, 9n],
    );
    expect(patch).toHaveBeenCalledOnce();
    handlePrefixKey(new KeyboardEvent("keydown", { key: "b", ctrlKey: true }));
    handlePrefixKey(
      new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true }),
    );
    flush();
    expect(windowIds("[data-yas-pane-id]")).toEqual(
      sibling ? [7n, 13n, 9n, 11n] : [7n, 9n, 11n],
    );
    const next = structuredClone(current());
    const root = next.workspace.layout!.root;
    if (root.type !== "split") throw new Error("expected split");
    if (change === "resize") root.children[0].weight = 2;
    else
      next.workspace.parkedPlacements = {
        [surfaceWorkspaceRef("dev", sibling ? 13n : 11n)]: { mode: "tiled" },
      };
    if (save === "detached") {
      dispose!();
      dispose = undefined;
      finish(next.workspace);
    } else {
      publish(next);
      flush();
      if (save === "pending") finish();
    }
    await vi.advanceTimersByTimeAsync(100);
    if (save !== "detached")
      expect(windowIds("[data-yas-pane-id]")).toEqual([7n, 9n, 11n]);
    const [edit, base] = patch.mock.calls.at(-1)!;
    const saved = {
      ...next.workspace,
      ...rebaseWorkspacePatch(base ?? {}, edit.workspace!, next.workspace),
    };
    expect(saved.parkedPlacements ?? {}).toEqual(
      sibling ? next.workspace.parkedPlacements : {},
    );
    expect(saved.assignments).toEqual({
      "0": surfaceWorkspaceRef("dev", 7n),
      "1": surfaceWorkspaceRef("dev", 9n),
      "2": surfaceWorkspaceRef("dev", 11n),
    });
  },
);
