import type { LayoutNode, WorkspaceLayout } from "@yas-run/core/layout";
import { PALETTES } from "@yas-run/core";
import { createSignal, flush } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handlePrefixKey } from "../keyPrefix";
import { LayoutContainer } from "../layout/LayoutContainer";
import {
  surfaceWorkspaceRef,
  tabWorkspaceRef,
  terminalWorkspaceRef,
} from "../layout/store";

const host = vi.hoisted(() => {
  const dev = {
    id: "dev",
    status: "connected",
    ready: true,
    supportsKv: true,
    generation: 1,
    bootGeneration: 1n as bigint | null,
  };
  type Session = {
    id: string;
    connectionId: string;
    state: string;
    ptyId: bigint;
  };
  type Snapshot = {
    sessions: Session[];
    connections: (typeof dev)[];
    focusedSessionId: string | null;
  };
  const initial = (): Snapshot => ({
    sessions: [
      { id: "dev:1", connectionId: "dev", state: "running", ptyId: 1n },
    ],
    connections: [dev],
    focusedSessionId: "dev:1",
  });
  const surfaces = new Map<bigint, object>();
  const listeners = new Set<() => void>();
  const connection = {
    surfaceStore: {
      getSurfaces: () => surfaces,
      wasSurfaceDestroyed: () => false,
      onChange: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  return {
    dev,
    initial,
    surfaces,
    listeners,
    snapshot: null! as () => Snapshot,
    set: null! as (next: Snapshot) => void,
    workspace: {
      getConnection: () => connection,
      setVisibleSessions: () => {},
      focusSession: () => {},
      closeSession: vi.fn(async (_id: string) => {}),
      closeSurface: vi.fn(),
      kvFetch: async () => null,
      kvDelete: vi.fn(async () => {}),
    },
  };
});

vi.mock("@yas-run/solid", async () => {
  const { createSignal } = await import("solid-js");
  const [snapshot, set] = createSignal(host.initial());
  host.snapshot = snapshot;
  host.set = set;
  return {
    createYasWorkspace: () => host.workspace,
    createYasWorkspaceState: () => snapshot,
    createYasSessions: () => () => snapshot().sessions,
    YasTerminal: () => null,
    YasSurfaceView: () => null,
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
  host.set(host.initial());
  flush();
});
afterEach(() => {
  dispose?.();
  host.surfaces.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve));
  flush();
};
const row = (count: number, weight = 1): WorkspaceLayout => ({
  name: "Row",
  root:
    count === 1
      ? { type: "leaf" }
      : ({
          type: "split",
          direction: "horizontal",
          children: Array.from({ length: count }, (_, index) => ({
            node: { type: "leaf" },
            weight: index ? 1 : weight,
          })),
        } satisfies LayoutNode),
});
const refsFor = (refs: string[]) =>
  Object.fromEntries(refs.map((ref, index) => [String(index), ref]));
const local = terminalWorkspaceRef("dev", 1n);

/** A client whose layout can also change through a peer's save. */
async function mount(...initial: string[]) {
  const [layout, setLayout] = createSignal(row(initial.length));
  const [refs, setRefs] = createSignal(refsFor(initial));
  const [revision, setRevision] = createSignal(0);
  const [liveSurfaceKeys, setLiveSurfaceKeys] = createSignal<string[]>([]);
  let assignments: Readonly<Record<string, string | null>> = {};
  let resolved = false;
  dispose = render(
    () => (
      <LayoutContainer
        layout={layout()}
        restoreKey={String(revision())}
        onLayoutChange={(next) => next && setLayout(next)}
        connectionId="dev"
        palette={PALETTES[0]}
        fontFamily="monospace"
        fontSize={14}
        focusedSessionId="dev:1"
        lruSessionIds={["dev:1"]}
        liveSurfaceKeys={liveSurfaceKeys()}
        storedAssignments={refs()}
        onAssignmentsChange={(state) => (assignments = state!.assignments)}
        onAssignmentsResolved={(value) => (resolved = value)}
        onFocusSession={() => {}}
      />
    ),
    document.body,
  );
  await settle();
  return {
    assignments: () => assignments,
    resolved: () => resolved,
    panes: () => document.querySelectorAll("[data-yas-pane-id]").length,
    async peer(next: string[], weight = 1) {
      setLayout(row(next.length, weight));
      setRefs(refsFor(next));
      setRevision((value) => value + 1);
      flush();
      await settle();
    },
    async close(pane: string) {
      const element = document.querySelector(`[data-yas-pane-id="${pane}"]`)!;
      element.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      flush();
      expect(element.hasAttribute("data-yas-pane-focused")).toBe(true);
      handlePrefixKey(
        new KeyboardEvent("keydown", { key: "b", ctrlKey: true }),
      );
      handlePrefixKey(new KeyboardEvent("keydown", { key: "x" }));
      flush();
      await settle();
    },
    async addSurface(id: bigint) {
      host.surfaces.set(id, {});
      setLiveSurfaceKeys([`dev:${id}`]);
      for (const listener of [...host.listeners]) listener();
      flush();
      await settle();
    },
  };
}

async function connect(...connections: Partial<typeof host.dev>[]) {
  host.set({
    ...host.snapshot(),
    connections: [
      host.dev,
      ...connections.map((connection) => ({ ...host.dev, ...connection })),
    ],
  });
  flush();
  await settle();
}
const offline = {
  id: "remote",
  status: "connecting",
  ready: false,
  supportsKv: false,
  generation: 0,
  bootGeneration: null,
};
const online = { id: "remote", bootGeneration: 2n };
const terminal = (connectionId: string, ptyId: bigint) => ({
  id: `${connectionId}:${ptyId}`,
  connectionId,
  state: "running",
  ptyId,
});

it.each(["connecting", "attached later", "changed by a peer"])(
  "restores a slow remote's pane once its terminals are listed (%s)",
  async (when) => {
    const refs = [local, terminalWorkspaceRef("remote", 9n)];
    if (when !== "attached later") await connect(offline);
    const client = await mount(...refs);
    if (when === "changed by a peer") await client.peer(refs, 2);
    expect(client.panes()).toBe(2);
    // Ready is published along with the first complete terminal catalogue.
    host.set({
      ...host.snapshot(),
      sessions: [...host.snapshot().sessions, terminal("remote", 9n)],
      connections: [host.dev, { ...host.dev, ...online }],
    });
    flush();
    await settle();
    expect(client.assignments()).toEqual({ "0": "dev:1", "1": "remote:9" });
    expect(client.panes()).toBe(2);
  },
);

it.each([
  { peer: "before connecting", restart: false },
  { peer: "after connecting", restart: true },
])(
  "drops a dead remote terminal's pane (peer edit $peer, restart: $restart)",
  async ({ peer, restart }) => {
    const refs = [local, terminalWorkspaceRef("remote", 9n)];
    await connect(offline);
    const client = await mount(...(restart ? [local] : refs));
    if (restart) {
      await connect(online);
      // The layout can be ahead of the terminal catalogue it refers to.
      await client.peer(refs);
      expect(client.panes()).toBe(2);
      await connect(offline);
      expect(client.panes()).toBe(2);
    } else await client.peer(refs, 2);
    expect(client.panes(), peer).toBe(2);
    await connect(online);
    expect(client.panes()).toBe(1);
    expect(client.assignments()).toEqual({ "0": "dev:1" });
    expect(client.resolved()).toBe(true);
  },
);

it("closes a peer's terminal whose pane was closed before it was listed", async () => {
  const client = await mount(local);
  await client.peer([local, terminalWorkspaceRef("dev", 8n)]);
  expect(client.panes()).toBe(2);
  await client.close("1");
  expect(client.panes()).toBe(1);
  expect(host.workspace.closeSession).not.toHaveBeenCalled();
  host.set({
    ...host.snapshot(),
    sessions: [...host.snapshot().sessions, terminal("dev", 8n)],
  });
  flush();
  await settle();
  expect(host.workspace.closeSession).toHaveBeenCalledExactlyOnceWith("dev:8");
});

it("does not close a terminal that reuses the handle after a reboot", async () => {
  const client = await mount(local);
  await client.peer([local, terminalWorkspaceRef("dev", 8n)]);
  await client.close("1");
  host.set({
    ...host.snapshot(),
    sessions: [terminal("dev", 1n), terminal("dev", 8n)],
    connections: [{ ...host.dev, bootGeneration: 2n }],
  });
  flush();
  await settle();
  expect(host.workspace.closeSession).not.toHaveBeenCalled();
});

it("closes a peer's app window whose pane was closed before it was listed", async () => {
  const client = await mount(local);
  await client.peer([local, surfaceWorkspaceRef("dev", 7n)]);
  await client.close("1");
  expect(client.panes()).toBe(1);
  expect(host.workspace.closeSurface).not.toHaveBeenCalled();
  await client.addSurface(7n);
  expect(host.workspace.closeSurface).toHaveBeenCalledExactlyOnceWith(
    "dev",
    7n,
  );
});

it("unregisters a peer's tab whose pane was closed before it resolved", async () => {
  const client = await mount(local);
  await client.peer([local, tabWorkspaceRef("dev", "aaaa1111")]);
  await client.close("1");
  expect(client.panes()).toBe(1);
  expect(host.workspace.kvDelete).toHaveBeenCalledExactlyOnceWith(
    "dev",
    "tabs/aaaa1111",
  );
});
