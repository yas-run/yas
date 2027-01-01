import { PALETTES, type WorkspacePanePlacements } from "@yas-run/core";
import type { WorkspaceLayout } from "@yas-run/core/layout";
import { flush, createSignal } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  LayoutContainer,
  type ReserveTerminalPane,
} from "../layout/LayoutContainer";
import {
  surfaceAssignment,
  surfaceWorkspaceRef,
  terminalWorkspaceRef,
  tabWorkspaceRef,
  webAssignment,
} from "../layout/store";
import { TILE_DND_MIME } from "../ide/tileDrag";
import { tabId } from "../ide/tabRegistry";
import { handlePrefixKey } from "../keyPrefix";

const closeSession = vi.hoisted(() => vi.fn());

const snapshot = vi.hoisted(() => ({
  sessions: [] as Array<{
    id: string;
    connectionId: string;
    state: string;
    ptyId: bigint;
    bootGeneration?: bigint;
  }>,
  connections: [
    { id: "dev", status: "connected", ready: true, bootGeneration: 1n },
  ],
  focusedSessionId: null as string | null,
}));

vi.mock("@yas-run/solid", () => {
  const workspace = {
    getConnection: () => null,
    getSession: (id: string) =>
      snapshot.sessions.find((session) => session.id === id),
    closeSession,
    setVisibleSessions: () => {},
    focusSession: () => {},
  };
  return {
    createYasWorkspace: () => workspace,
    createYasWorkspaceState: () => () => snapshot,
    createYasSessions: () => () => snapshot.sessions,
    YasTerminal: () => null,
    YasSurfaceView: () => null,
  };
});

let dispose: (() => void) | undefined;

beforeEach(() => {
  snapshot.sessions.splice(0);
  closeSession.mockClear();
  snapshot.connections[0].bootGeneration = 1n;
  snapshot.focusedSessionId = null;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    font: "",
    measureText: (text: string) => ({
      width: text === "Mg" ? 20 : text.length * 10,
      fontBoundingBoxAscent: 15,
      fontBoundingBoxDescent: 5,
    }),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
    function (this: HTMLElement) {
      if (!this.hasAttribute("data-yas-pane-id")) return 800;
      const count = document.querySelectorAll("[data-yas-pane-id]").length;
      return count > 1 ? 400 : 800;
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.replaceChildren();
});

function mountLayout(
  occupied: boolean,
  initial?: { layout: WorkspaceLayout; refs: Record<string, string> },
) {
  if (occupied) {
    snapshot.sessions.push({
      id: "old",
      connectionId: "dev",
      state: "running",
      ptyId: 1n,
    });
    snapshot.focusedSessionId = "old";
  }
  const [layout, setLayout] = createSignal<WorkspaceLayout>(
    initial?.layout ?? {
      name: "Spawn sizing",
      root: { type: "leaf" },
    },
  );
  const [stored, setStored] = createSignal<Record<string, string> | undefined>(
    initial?.refs,
  );
  const [revision, setRevision] = createSignal(0);
  const [surfaces, setSurfaces] = createSignal<string[]>([]);
  const create = vi.fn();
  let resolved = false;
  let reserve: ReserveTerminalPane | undefined;
  let open!: (value: string, paneId: string) => boolean;
  let group!: (value: string, paneId: string) => boolean;
  let move!: (value: string, paneId: string, from?: string) => void;
  let split!: (value: string, paneId: string) => void;
  let addFloating!: (value: string) => boolean;
  let addManaged!: (value: string) => boolean;
  let park!: (paneId: string) => void;
  let assignments: Readonly<Record<string, string | null>> = {};
  let refs: Readonly<Record<string, string>> = {};
  let parked: WorkspacePanePlacements = {};
  dispose = render(
    () => (
      <LayoutContainer
        layout={layout()}
        liveSurfaceKeys={surfaces()}
        storedAssignments={stored()}
        restoreKey={String(revision())}
        onCreateInPane={create}
        registerWebPaneHost={() => {}}
        onLayoutChange={(next) => next && setLayout(next)}
        connectionId="dev"
        palette={PALETTES[0]}
        fontFamily="monospace"
        fontSize={14}
        focusedSessionId={occupied ? "old" : null}
        lruSessionIds={occupied ? ["old"] : []}
        onFocusSession={() => {}}
        onAssignmentsResolved={(value) => {
          resolved = value;
        }}
        onAssignmentsChange={(next) => {
          assignments = next.assignments;
        }}
        onUnresolvedAssignmentsChange={(next) => {
          refs = next;
        }}
        onParkedPlacementsChange={(next) => {
          parked = next;
        }}
        onReserveTerminalPane={(fn) => {
          reserve = fn;
        }}
        onOpenInContainer={(fn) => {
          open = fn;
        }}
        onOpenTabInPane={(fn) => {
          group = fn;
        }}
        onDropTile={(value, paneId) => group(value, paneId)}
        onMoveToPane={(fn) => {
          move = fn;
        }}
        onSplitPane={(fn) => {
          split = fn;
        }}
        onAddFloatingWindow={(fn) => {
          addFloating = fn;
        }}
        onAddManagedWindow={(fn) => {
          addManaged = fn;
        }}
        onClearPaneAssignment={(fn) => {
          park = fn;
        }}
      />
    ),
    document.body,
  );
  return {
    reserve: () => {
      if (!reserve) throw new Error("reservation callback was not registered");
      return reserve;
    },
    resolved: () => resolved,
    assignments: () => assignments,
    refs: () => refs,
    parked: () => parked,
    applyPreset(next: WorkspaceLayout) {
      setLayout(next);
      flush();
    },
    create,
    layout,
    group,
    move,
    open,
    split,
    addFloating,
    addManaged,
    park,
    close(id: bigint) {
      setSurfaces((keys) => keys.filter((key) => key !== `dev:${id}`));
      flush();
    },
    arrive(id: bigint, connection = "dev") {
      setSurfaces((keys) => [...keys, `${connection}:${id}`]);
      flush();
    },
    restore(refs: Record<string, string>, next?: WorkspaceLayout) {
      if (next) setLayout(next);
      setStored(refs);
      setRevision((value) => value + 1);
      flush();
    },
  };
}

it("measures an existing empty pane before terminal CREATE", async () => {
  const mounted = mountLayout(false);
  const reservation = await mounted.reserve()("0");

  expect(reservation?.size).toEqual({ rows: 20, cols: 80 });
  reservation?.cancel();
  flush();
  expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(1);
});

it("reserves at least two columns when spawning in a narrow pane", async () => {
  const mounted = mountLayout(false);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1);
  const reservation = await mounted.reserve()("0");
  expect(reservation?.size).toEqual({ rows: 20, cols: 2 });
  reservation?.cancel();
});

it("measures the final split and rolls it back when CREATE fails", async () => {
  const mounted = mountLayout(true);
  const reservation = await mounted.reserve()("0", "split");

  expect(reservation?.size).toEqual({ rows: 20, cols: 40 });
  expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(2);
  expect(Object.values(mounted.assignments())).toEqual(["old", null]);

  reservation?.cancel();
  flush();
  expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(1);
  expect(mounted.assignments()).toEqual({ "0": "old" });
});

it.each(["row", "tabs", "floating", "peer swap", "changed focus"])(
  "restores split focus after CREATE fails without overriding a later selection (%s)",
  async (mode) => {
    const mounted = mountLayout(true);
    await Promise.resolve();
    mounted.arrive(2n);
    const surface = surfaceAssignment("dev", 2n);
    if (mode === "floating") mounted.addFloating(surface);
    else if (mode === "tabs") mounted.group(surface, "0");
    else mounted.open(surface, "0");
    flush();
    const target = mode === "floating" ? "1" : "0";
    const original = mode === "floating" ? surface : "old";
    mounted.open(original, target);
    flush();
    const focused = () =>
      document
        .querySelector("[data-yas-pane-focused]")!
        .getAttribute("data-yas-pane-id")!;
    expect(focused()).toBe(target);
    const reservation = await mounted.reserve()(target, "split");
    expect(mounted.assignments()[focused()]).toBeNull();
    if (mode === "peer swap") {
      mounted.restore({
        "0": surfaceWorkspaceRef("dev", 2n),
        "2": terminalWorkspaceRef("dev", 1n),
      });
    } else if (mode === "changed focus") {
      mounted.open(surface, "2");
      flush();
    }

    reservation!.cancel();
    flush();
    expect(mounted.assignments()[focused()]).toBe(
      mode === "changed focus" ? surface : original,
    );
  },
);

function commandBeside(command: string, floating = false): WorkspaceLayout {
  return {
    name: "Command",
    root: {
      type: "split",
      direction: floating ? "workspace" : "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        {
          node: { type: "leaf", command },
          weight: 1,
          rect: floating ? { x: 10, y: 10, width: 40, height: 50 } : undefined,
        },
      ],
    },
  };
}

it.each(["tiled", "floating"] as const)(
  "releases a watched %s command pane after CREATE fails",
  async (mode) => {
    const mounted = mountLayout(true);
    await Promise.resolve();
    mounted.restore(
      { "0": terminalWorkspaceRef("dev", 1n) },
      commandBeside("top", mode === "floating"),
    );
    expect(mounted.create).toHaveBeenCalledExactlyOnceWith("1", "top");
    const reservation = await mounted.reserve()("1");
    expect(reservation).not.toBeNull();
    reservation!.cancel();
    flush();
    expect(mounted.resolved()).toBe(true);
    expect(mounted.assignments()).toEqual({ "0": "old" });
    expect(mounted.layout().root).toEqual({ type: "leaf" });
    expect(mounted.create).toHaveBeenCalledTimes(1);
  },
);

it("keeps a command reservation while its pane has no measurable size", async () => {
  const mounted = mountLayout(true);
  await Promise.resolve();
  mounted.restore(
    { "0": terminalWorkspaceRef("dev", 1n) },
    commandBeside("top"),
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(0);
  const reservation = await mounted.reserve()("1");
  flush();
  expect(mounted.resolved()).toBe(false);
  expect(reservation?.size).toBeNull();
  expect(reservation?.commit("new")).toBe(true);
  flush();
  expect(mounted.resolved()).toBe(true);
  expect(mounted.assignments()).toEqual({ "0": "old", "1": "new" });
  expect(mounted.layout()).toEqual(commandBeside("top"));
});

it("commits the created terminal into the pane that was measured", async () => {
  const mounted = mountLayout(true);
  const reservation = await mounted.reserve()("0", "split");

  expect(reservation?.commit("new")).toBe(true);
  flush();
  expect(Object.values(mounted.assignments())).toEqual(["old", "new"]);
  expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(2);
});

it("measures a new floating terminal before its assignment arrives", async () => {
  const mounted = mountLayout(false);
  mounted.arrive(2n);
  const surface = surfaceAssignment("dev", 2n);
  mounted.addFloating(surface);
  flush();
  const reservation = await mounted.reserve()("0");
  expect(reservation?.size).toEqual({ rows: 20, cols: 40 });
  expect(reservation?.commit("new")).toBe(true);
  flush();
  expect(mounted.assignments()).toEqual({ "0": surface, "1": "new" });
});

it("keeps a measured split through a watched update while CREATE is pending", async () => {
  const mounted = mountLayout(true);
  const reservation = await mounted.reserve()("0", "split");
  mounted.restore({ "0": terminalWorkspaceRef("dev", 1n) });

  expect(reservation?.commit("new")).toBe(true);
  flush();
  expect(mounted.assignments()).toEqual({ "0": "old", "1": "new" });
});

it("splits beside the survivor when a peer removes the CREATE target", async () => {
  const mounted = mountLayout(true);
  await Promise.resolve();
  mounted.arrive(2n);
  mounted.open(surfaceAssignment("dev", 2n), "0");
  flush();
  const reservation = await mounted.reserve()("1", "split");
  expect(mounted.resolved()).toBe(false);
  const terminal = terminalWorkspaceRef("dev", 1n);
  mounted.restore(
    { "0": terminal },
    {
      name: "Survivor",
      root: { type: "leaf" },
    },
  );

  // The pending CREATE no longer owns a pane. Edits to the surviving tree
  // can be saved before its response arrives.
  expect(mounted.resolved()).toBe(true);
  expect(reservation?.commit("new")).toBe(false);
  mounted.split("new", "1");
  flush();
  expect(mounted.assignments()).toEqual({ "0": "old", "1": "new" });
  expect(mounted.refs()).toEqual({ "0": terminal });
});

it("keeps a peer's assignment when the split falls back after CREATE", async () => {
  snapshot.sessions.push({
    id: "new",
    connectionId: "dev",
    state: "running",
    ptyId: 2n,
  });
  const mounted = mountLayout(true);
  const reservation = await mounted.reserve()("0", "split");
  // The peer placed the new terminal before this browser received CREATE.
  mounted.restore({
    "0": terminalWorkspaceRef("dev", 1n),
    "1": terminalWorkspaceRef("dev", 2n),
  });
  expect(reservation?.commit("new")).toBe(false);
  mounted.split("new", "0");
  flush();
  expect(mounted.assignments()).toEqual({ "0": "old", "1": "new" });
});

it("keeps a peer's floating placement when the measured command pane survives CREATE", async () => {
  snapshot.sessions.push({
    id: "new",
    connectionId: "dev",
    state: "running",
    ptyId: 2n,
  });
  const command = { type: "leaf" as const, command: "top" };
  const mounted = mountLayout(false, {
    layout: { name: "Command", root: command },
    refs: {},
  });
  expect(mounted.create).toHaveBeenCalledExactlyOnceWith("0", "top");
  const reservation = await mounted.reserve()("0");
  const ref = terminalWorkspaceRef("dev", 2n);
  const rect = { x: 10, y: 10, width: 40, height: 50 };
  mounted.restore(
    { "1": ref },
    {
      name: "Command",
      root: {
        type: "split",
        direction: "workspace",
        children: [
          { node: { ...command }, weight: 1 },
          { node: { type: "leaf" }, weight: 1, rect },
        ],
      },
    },
  );
  expect(mounted.resolved()).toBe(false);
  expect(mounted.assignments()).toEqual({ "0": null, "1": "new" });
  expect(reservation?.commit("new")).toBe(true);
  flush();
  expect(mounted.resolved()).toBe(true);
  expect(mounted.assignments()).toEqual({ "0": "new" });
  expect(mounted.refs()).toEqual({ "0": ref });
  expect(mounted.layout().root).toMatchObject({
    direction: "workspace",
    children: [{ rect }],
  });
});

it.each(["old", "new"])("keeps %s focused on peer placement", async (who) => {
  snapshot.sessions.push({
    id: "new",
    connectionId: "dev",
    state: "running",
    ptyId: 2n,
  });
  const command = { type: "leaf" as const, command: "top" };
  const mounted = mountLayout(true, {
    layout: { name: "Command", root: command },
    refs: {},
  });
  const reservation = await mounted.reserve()("0");
  const refs = {
    "1": terminalWorkspaceRef("dev", 1n),
    "2": terminalWorkspaceRef("dev", 2n),
  };
  mounted.restore(refs, {
    name: "Command",
    root: {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { ...command }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    },
  });
  // The user can leave focus on the command or return to its sibling.
  if (who === "old") {
    document
      .querySelector('[data-yas-pane-id="1"]')!
      .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    flush();
  }
  expect(reservation?.commit("new")).toBe(true);
  flush();
  expect(mounted.assignments()).toEqual({ "0": "old", "1": "new" });
  const selected = document.querySelector("[data-yas-pane-focused]")!;
  expect(
    mounted.assignments()[selected.getAttribute("data-yas-pane-id")!],
  ).toBe(who);
});

function addWatchedTerminal() {
  const [state, setState] = createSignal("running");
  snapshot.sessions.push({
    id: "new",
    connectionId: "dev",
    get state() {
      return state();
    },
    ptyId: 2n,
  });
  return setState;
}

it("does not relaunch a command if a peer closes its terminal before the layout arrives", async () => {
  const setState = addWatchedTerminal();
  const mounted = mountLayout(false);
  await Promise.resolve();
  mounted.restore(
    { "0": terminalWorkspaceRef("dev", 2n) },
    { name: "Command", root: { type: "leaf", command: "top" } },
  );
  expect(mounted.assignments()).toEqual({ "0": "new" });
  expect(mounted.create).not.toHaveBeenCalled();
  setState("closed");
  flush();
  expect(mounted.create).not.toHaveBeenCalled();
  expect(mounted.layout().root).toEqual({ type: "leaf" });
});

it("drops a terminal already closed before its watched command pane arrives", async () => {
  const setState = addWatchedTerminal();
  const mounted = mountLayout(true);
  await Promise.resolve();
  setState("closed");
  flush();
  const live = terminalWorkspaceRef("dev", 1n);
  const closed = terminalWorkspaceRef("dev", 2n);
  // A placement and a resize can both trail the terminal catalogue.
  for (const weight of [1, 2]) {
    mounted.restore(
      { "0": live, "1": closed },
      {
        name: "Command",
        root: {
          type: "split",
          direction: "horizontal",
          children: [
            { node: { type: "leaf" }, weight: 1 },
            { node: { type: "leaf", command: "top" }, weight },
          ],
        },
      },
    );
    expect(mounted.create).not.toHaveBeenCalled();
    expect(mounted.refs()).toEqual({ "0": live });
    expect(mounted.assignments()).toEqual({ "0": "old" });
    expect(mounted.layout().root).toEqual({ type: "leaf" });
  }
});

it.each([
  { update: "attach", boot: 1n },
  { update: "watch", boot: 1n },
  { update: "watch", boot: 2n },
])(
  "recognizes a closed terminal on $update only on its original boot (current boot $boot)",
  async ({ update, boot }) => {
    snapshot.sessions.push({
      id: "gone",
      connectionId: "dev",
      state: "closed",
      ptyId: 2n,
      bootGeneration: 1n,
    });
    snapshot.connections[0].bootGeneration = boot;
    const refs = { "0": terminalWorkspaceRef("dev", 2n) };
    const layout: WorkspaceLayout = {
      name: "Command",
      root: { type: "leaf", command: "top" },
    };
    const mounted = mountLayout(
      false,
      update === "attach" ? { layout, refs } : undefined,
    );
    await Promise.resolve();
    if (update === "watch") mounted.restore(refs, layout);
    flush();
    expect(mounted.refs()).toEqual(boot === 1n ? {} : refs);
    expect(mounted.create).not.toHaveBeenCalled();
  },
);

it("keeps a watched terminal reservation when an earlier boot closed the same handle", async () => {
  const setState = addWatchedTerminal();
  const mounted = mountLayout(false);
  await Promise.resolve();
  snapshot.connections[0].bootGeneration = 2n;
  setState("closed");
  flush();
  const refs = { "0": terminalWorkspaceRef("dev", 2n) };
  mounted.restore(refs, {
    name: "Command",
    root: { type: "leaf", command: "top" },
  });
  expect(mounted.refs()).toEqual(refs);
  expect(mounted.create).not.toHaveBeenCalled();
  setState("running");
  flush();
  expect(mounted.assignments()).toEqual({ "0": "new" });
});

it.each(["resize", "collapse", "reorder"])(
  "keeps a pending command launch through a watched %s",
  async (edit) => {
    const mounted = mountLayout(true);
    const layout = (weight: number): WorkspaceLayout => ({
      name: "Command",
      root: {
        type: "split",
        direction: "horizontal",
        children: [
          { node: { type: "leaf" }, weight: 1 },
          { node: { type: "leaf", command: "top" }, weight },
        ],
      },
    });
    const refs = { "0": terminalWorkspaceRef("dev", 1n) };
    mounted.restore(refs, layout(1));
    expect(mounted.create).toHaveBeenCalledExactlyOnceWith("1", "top");
    const commandPane = document.querySelector('[data-yas-pane-id="1"]')!;
    commandPane.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true }),
    );
    const reservation = await mounted.reserve()("1");

    if (edit === "resize") mounted.restore(refs, layout(2));
    else if (edit === "reorder") {
      const reordered = layout(1);
      if (reordered.root.type === "split") reordered.root.children.reverse();
      mounted.restore({ "1": refs["0"] }, reordered);
    } else
      mounted.restore(
        {},
        { name: "Command", root: { type: "leaf", command: "top" } },
      );
    expect(mounted.create).toHaveBeenCalledTimes(1);
    expect(commandPane.hasAttribute("data-yas-pane-focused")).toBe(true);
    expect(reservation?.commit("new")).toBe(true);
    flush();
    expect(mounted.assignments()).toEqual(
      edit === "resize"
        ? { "0": "old", "1": "new" }
        : edit === "reorder"
          ? { "0": "new", "1": "old" }
          : { "0": "new" },
    );
  },
);

it("does not launch a watched pane's command ahead of its assigned terminal", () => {
  const mounted = mountLayout(false);
  const layout: WorkspaceLayout = {
    name: "Command",
    root: { type: "leaf", command: "top" },
  };
  mounted.restore({ "0": terminalWorkspaceRef("dev", 2n) }, layout);
  expect(mounted.create).not.toHaveBeenCalled();

  mounted.restore({}, layout);
  expect(mounted.create).toHaveBeenCalledExactlyOnceWith("0", "top");
});

it.each(["tiled", "floating"] as const)(
  "keeps a watched %s command's destination when another window arrives first",
  async (mode) => {
    const mounted = mountLayout(false);
    await Promise.resolve();
    mounted.arrive(2n);
    const command = { type: "leaf" as const, command: "top" };
    const rect = { x: 10, y: 10, width: 40, height: 50 };
    mounted.restore(
      {},
      {
        name: "Command",
        root:
          mode === "tiled"
            ? command
            : {
                type: "split",
                direction: "workspace",
                children: [{ node: command, weight: 1, rect }],
              },
      },
    );
    expect(mounted.create).toHaveBeenCalledExactlyOnceWith("0", "top");
    const surface = surfaceAssignment("dev", 2n);
    if (mode === "tiled") mounted.addManaged(surface);
    else mounted.addFloating(surface);
    flush();
    expect(mounted.assignments()).toEqual({ "0": null, "1": surface });
    const reservation = await mounted.reserve()("0");
    expect(reservation?.commit("new")).toBe(true);
    flush();
    expect(mounted.assignments()).toEqual({ "0": "new", "1": surface });
  },
);

it("releases a command pane when its saved terminal is absent on initial restore", async () => {
  const mounted = mountLayout(false, {
    layout: { name: "Command", root: { type: "leaf", command: "top" } },
    refs: { "0": terminalWorkspaceRef("dev", 2n) },
  });
  await Promise.resolve();
  flush();
  expect(mounted.refs()).toEqual({});
  expect(mounted.create).toHaveBeenCalledExactlyOnceWith("0", "top");
});

it.each(["create", "open", "managed window"])(
  "keeps a watched pane occupied during %s before its surface arrives",
  async (operation) => {
    const mounted = mountLayout(false);
    mounted.restore({ "0": surfaceWorkspaceRef("dev", 2n) });
    const value =
      operation === "managed window" ? surfaceAssignment("dev", 3n) : "new";
    if (operation === "create") {
      const reservation = await mounted.reserve()("0");
      expect(reservation?.size).toEqual({ rows: 20, cols: 40 });
      expect(reservation?.commit(value)).toBe(true);
    } else if (operation === "open") {
      expect(mounted.open(value, "0")).toBe(true);
    } else {
      mounted.arrive(3n);
      expect(mounted.addManaged(value)).toBe(true);
    }
    flush();
    expect(mounted.assignments()).toEqual({ "0": null, "1": value });
    mounted.arrive(2n);
    expect(mounted.assignments()).toEqual({
      "0": surfaceAssignment("dev", 2n),
      "1": value,
    });
  },
);

it.each(["dock", "pane"])(
  "groups a %s drop with a watched pane before its surface arrives",
  async (source) => {
    const mounted = mountLayout(true);
    await Promise.resolve();
    const first = surfaceWorkspaceRef("dev", 2n);
    const second = terminalWorkspaceRef("dev", 1n);
    mounted.restore({ "0": first });
    if (source === "pane") {
      mounted.open("old", "0");
      flush();
      mounted.move("old", "0", "1");
    } else {
      expect(mounted.group("old", "0")).toBe(true);
    }
    flush();
    expect(mounted.layout().root).toMatchObject({ direction: "tabs" });
    expect(mounted.refs()).toEqual({ "0": first, "1": second });
    expect(mounted.assignments()).toEqual({ "0": null, "1": "old" });
    mounted.arrive(2n);
    expect(mounted.assignments()).toEqual({
      "0": surfaceAssignment("dev", 2n),
      "1": "old",
    });
  },
);

it.each(["live", "reserved"])(
  "groups a dragged pane parked by a peer with a %s drop target",
  async (target) => {
    const mounted = mountLayout(true);
    await Promise.resolve();
    const ref = surfaceWorkspaceRef("dev", 2n);
    const surface = surfaceAssignment("dev", 2n);
    if (target === "live") mounted.arrive(2n);
    // While dragging the terminal from 0, a peer replaces it with a
    // surface. The original source marker is still present at drop time.
    mounted.restore({ "0": ref });
    mounted.move("old", "0", "0");
    flush();
    expect(mounted.layout().root).toMatchObject({ direction: "tabs" });
    expect(mounted.refs()).toEqual({
      "0": ref,
      "1": terminalWorkspaceRef("dev", 1n),
    });
    if (target === "reserved") mounted.arrive(2n);
    expect(mounted.assignments()).toEqual({ "0": surface, "1": "old" });
  },
);

function dockDrag(
  target: HTMLElement,
  assignment: string,
  clientX: number,
  clientY: number,
) {
  return (type: "dragover" | "drop") => {
    const event = new MouseEvent(type, {
      bubbles: true,
      clientX,
      clientY,
    });
    Object.defineProperty(event, "dataTransfer", {
      value: {
        types: [TILE_DND_MIME],
        getData: (key: string) => (key === TILE_DND_MIME ? assignment : ""),
      },
    });
    target.dispatchEvent(event);
    flush();
  };
}

it("uses the current drop edge after a watched split shrinks the target", () => {
  const mounted = mountLayout(true);
  mounted.arrive(2n);
  mounted.arrive(3n);
  const target = document.querySelector<HTMLElement>('[data-yas-pane-id="0"]')!;
  target.getBoundingClientRect = () =>
    new DOMRect(0, 0, target.clientWidth, 400);
  const assignment = surfaceAssignment("dev", 3n);
  const drag = dockDrag(target, assignment, 390, 200);
  drag("dragover");
  mounted.restore(
    {
      "0": terminalWorkspaceRef("dev", 1n),
      "1": surfaceWorkspaceRef("dev", 2n),
    },
    commandBeside(""),
  );
  expect(target.isConnected).toBe(true);
  // The pointer is now on the right edge of the original pane.
  drag("drop");
  expect(mounted.assignments()).toEqual({
    "0": "old",
    "1": assignment,
    "2": surfaceAssignment("dev", 2n),
  });
});

it("releases a duplicate web command when a peer already reserved its URL", async () => {
  const mounted = mountLayout(false);
  await Promise.resolve();
  const url = "localhost:8080";
  const web = webAssignment("dev", url);
  mounted.restore(
    { "0": tabWorkspaceRef("dev", tabId(`web:${url}`)) },
    commandBeside(url),
  );
  expect(mounted.create).toHaveBeenCalledExactlyOnceWith("1", url);
  if (!mounted.group(web, "1")) mounted.move(web, "1");
  flush();
  expect(mounted.assignments()).toEqual({ "0": web });
  expect(mounted.layout().root).toEqual({ type: "leaf" });
});

it("groups a dock drop with a command before its reservation begins", () => {
  const mounted = mountLayout(true);
  mounted.restore(
    {},
    {
      name: "Command",
      root: { type: "leaf", command: "top" },
    },
  );
  expect(mounted.create).toHaveBeenCalledExactlyOnceWith("0", "top");
  expect(mounted.group("old", "0")).toBe(true);
  flush();
  expect(mounted.assignments()).toEqual({ "0": null, "1": "old" });
});

it.each([
  { source: "CREATE", key: "ArrowLeft" },
  { source: "CREATE", key: "Space" },
  { source: "watch", key: "ArrowLeft" },
  { source: "watch", key: "Space" },
])(
  "moves a reserved pane with Shift+$key during $source",
  async ({ source, key }) => {
    const mounted = mountLayout(true);
    await Promise.resolve();
    const reservation =
      source === "CREATE" ? await mounted.reserve()("0") : null;
    if (source === "watch") {
      mounted.restore(
        {
          "0": terminalWorkspaceRef("dev", 1n),
          "1": surfaceWorkspaceRef("dev", 2n),
        },
        commandBeside(""),
      );
      document
        .querySelector('[data-yas-pane-id="1"]')!
        .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    }
    flush();
    const selected = document.querySelector("[data-yas-pane-focused]")!;
    expect(selected.getAttribute("data-yas-pane-id")).toBe("1");
    handlePrefixKey(new KeyboardEvent("keydown", { key: "b", ctrlKey: true }));
    const floating = key === "Space";
    handlePrefixKey(
      new KeyboardEvent("keydown", {
        key: floating ? " " : key,
        shiftKey: true,
      }),
    );
    flush();
    // A watch can refresh the moved layout before the resource arrives.
    mounted.restore({ ...mounted.refs() }, structuredClone(mounted.layout()));
    expect(selected.getAttribute("data-yas-pane-id")).toBe(
      floating ? "1" : "0",
    );
    expect(!!selected.closest("[data-yas-floating-frame-index]")).toBe(
      floating,
    );
    expect(selected.hasAttribute("data-yas-pane-focused")).toBe(true);
    if (source === "CREATE") expect(reservation?.commit("new")).toBe(true);
    else mounted.arrive(2n);
    flush();
    const value = source === "CREATE" ? "new" : surfaceAssignment("dev", 2n);
    expect(mounted.assignments()).toEqual(
      floating ? { "0": "old", "1": value } : { "0": value, "1": "old" },
    );
  },
);

it("keeps a view mounted when swapping with an unresolved pane", async () => {
  const mounted = mountLayout(true);
  await Promise.resolve();
  const surface = surfaceWorkspaceRef("dev", 2n);
  mounted.restore({ "0": surface });
  mounted.open("old", "0");
  flush();
  const original = document.querySelector('[data-yas-pane-id="1"]');
  mounted.move("old", "0");
  flush();
  expect(document.querySelector('[data-yas-pane-id="0"]')).toBe(original);
  expect(mounted.refs()).toEqual({
    "0": terminalWorkspaceRef("dev", 1n),
    "1": surface,
  });
  mounted.arrive(2n);
  expect(mounted.assignments()).toEqual({
    "0": "old",
    "1": surfaceAssignment("dev", 2n),
  });
});

it.each(["layout", "catalogue"])(
  "keeps the active tab visible after a %s update closes its focused split pane",
  async (source) => {
    const mounted = mountLayout(true);
    await Promise.resolve();
    mounted.arrive(2n);
    mounted.arrive(3n);
    expect(mounted.group(surfaceAssignment("dev", 2n), "0")).toBe(true);
    flush();
    const tabs = mounted.layout();
    mounted.split(surfaceAssignment("dev", 3n), "1");
    flush();
    const focus = () =>
      document
        .querySelector("[data-yas-pane-focused]")
        ?.getAttribute("data-yas-pane-id");
    expect(focus()).toBe("1.1");

    if (source === "layout") {
      mounted.restore(
        {
          "0": terminalWorkspaceRef("dev", 1n),
          "1": surfaceWorkspaceRef("dev", 2n),
        },
        tabs,
      );
    } else mounted.close(3n);
    expect(mounted.assignments()).toEqual({
      "0": "old",
      "1": surfaceAssignment("dev", 2n),
    });
    expect(focus()).toBe("1");
  },
);

it.each([
  { floating: false, pending: false },
  { floating: false, pending: true },
  { floating: true, pending: false },
  { floating: true, pending: true },
])(
  "keeps the active tab when parking its watched split pane (floating: $floating, pending: $pending)",
  async ({ floating, pending }) => {
    addWatchedTerminal();
    const mounted = floating ? mountWatchedFrame().mounted : mountLayout(true);
    await Promise.resolve();
    mounted.arrive(2n);
    if (!floating) {
      mounted.group(surfaceAssignment("dev", 2n), "0");
      flush();
    }
    const source = floating ? "1.0" : "0";
    mounted.open(floating ? surfaceAssignment("dev", 2n) : "old", source);
    flush();
    const selected = document.querySelector("[data-yas-pane-focused]")!;
    expect(selected.getAttribute("data-yas-pane-id")).toBe(source);
    const reservation = await mounted.reserve()(source, "split");
    if (!pending) {
      expect(reservation?.commit("new")).toBe(true);
      flush();
    }
    mounted.restore({ ...mounted.refs() }, structuredClone(mounted.layout()));
    expect(selected.hasAttribute("data-yas-pane-focused")).toBe(false);

    handlePrefixKey(new KeyboardEvent("keydown", { key: "b", ctrlKey: true }));
    handlePrefixKey(new KeyboardEvent("keydown", { key: "q" }));
    flush();
    if (pending) expect(reservation?.commit("new")).toBe("removed");
    expect(selected.hasAttribute("data-yas-pane-focused")).toBe(true);
    expect(selected.closest('[style*="display: none"]')).toBeNull();
  },
);

it.each(["surface", "command"])(
  "keeps the active tab when a peer moves a %s to a closed pane's path from another tab",
  async (kind) => {
    const mounted = mountLayout(true);
    await Promise.resolve();
    for (const id of [2n, 3n, 4n]) mounted.arrive(id);
    mounted.group(surfaceAssignment("dev", 2n), "0");
    flush();
    mounted.split(surfaceAssignment("dev", 3n), "0");
    flush();
    const collapsed = structuredClone(mounted.layout());
    if (kind === "command" && collapsed.root.type === "split") {
      const group = collapsed.root.children[0].node;
      if (group.type !== "split") throw new Error("Missing split");
      group.children[1].node = { type: "leaf", command: "top" };
      mounted.restore(
        {
          "0.0": terminalWorkspaceRef("dev", 1n),
          "1": surfaceWorkspaceRef("dev", 2n),
        },
        structuredClone(collapsed),
      );
      expect(mounted.create).toHaveBeenCalledExactlyOnceWith("0.1", "top");
      expect(await mounted.reserve()("0.1")).not.toBeNull();
    }
    mounted.split(surfaceAssignment("dev", 4n), "1");
    flush();
    const survivor = document.querySelector('[data-yas-pane-id="1.0"]')!;
    expect(
      document.querySelector('[data-yas-pane-id="1.1"][data-yas-pane-focused]'),
    ).toBeTruthy();

    // The watch coalesced a close and a tab reorder. The old focus path
    // now belongs to the last pane of the previously hidden split.
    if (collapsed.root.type === "split") collapsed.root.children.reverse();
    mounted.restore(
      {
        "0": surfaceWorkspaceRef("dev", 2n),
        "1.0": terminalWorkspaceRef("dev", 1n),
        ...(kind === "surface"
          ? { "1.1": surfaceWorkspaceRef("dev", 3n) }
          : {}),
      },
      collapsed,
    );
    expect(survivor.getAttribute("data-yas-pane-id")).toBe("0");
    expect(survivor.closest('[style*="display: none"]')).toBeNull();
    expect(survivor.hasAttribute("data-yas-pane-focused")).toBe(true);
  },
);

it("keeps a sibling soloed while a watched command finishes launching", async () => {
  const mounted = mountLayout(true);
  await Promise.resolve();
  mounted.restore(
    { "0": terminalWorkspaceRef("dev", 1n) },
    commandBeside("top"),
  );
  const reservation = await mounted.reserve()("1");
  handlePrefixKey(new KeyboardEvent("keydown", { key: "b", ctrlKey: true }));
  handlePrefixKey(new KeyboardEvent("keydown", { key: "z" }));
  flush();
  const command = document.querySelector('[data-yas-pane-id="1"]')!;
  expect(command.closest('[style*="display: none"]')).toBeTruthy();
  expect(reservation?.commit("new")).toBe(true);
  flush();
  expect(mounted.assignments()).toEqual({ "0": "old", "1": "new" });
  expect(command.closest('[style*="display: none"]')).toBeTruthy();
});

it("preserves a terminal destination when a dock item becomes a tab", async () => {
  const mounted = mountLayout(true);
  const reservation = await mounted.reserve()("0");
  mounted.arrive(2n);
  const surface = surfaceAssignment("dev", 2n);
  expect(mounted.group(surface, "1")).toBe(true);
  flush();
  const selected = document.querySelector('[data-yas-pane-id="1.1"]')!;
  expect(selected.hasAttribute("data-yas-pane-focused")).toBe(true);
  expect(reservation?.commit("new")).toBe(true);
  flush();
  expect(selected.hasAttribute("data-yas-pane-focused")).toBe(true);
  expect(mounted.assignments()).toEqual({
    "0": "old",
    "1.0": "new",
    "1.1": surface,
  });
});

it.each([
  { occupied: false, simultaneous: false },
  { occupied: false, simultaneous: true },
  { occupied: true, simultaneous: true },
])(
  "reserves separate terminal destinations (occupied: $occupied, simultaneous: $simultaneous)",
  async ({ occupied, simultaneous }) => {
    const mounted = mountLayout(occupied);
    const pending = mounted.reserve()("0");
    if (!simultaneous) await pending;
    const [first, second] = await Promise.all([
      pending,
      mounted.reserve()("0"),
    ]);
    expect(second?.commit("second")).toBe(true);
    expect(first?.commit("first")).toBe(true);
    flush();
    expect(mounted.assignments()).toEqual(
      occupied
        ? { "0": "old", "1": "second", "2": "first" }
        : { "0": "first", "1": "second" },
    );
  },
);

it("follows a sibling moved by a simultaneous terminal split", async () => {
  const mounted = mountLayout(true);
  mounted.arrive(2n);
  const surface = surfaceAssignment("dev", 2n);
  mounted.open(surface, "0");
  flush();
  const [first, second] = await Promise.all([
    mounted.reserve()("0"),
    mounted.reserve()("1"),
  ]);
  expect(first?.commit("first")).toBe(true);
  expect(second?.commit("second")).toBe(true);
  flush();
  expect(mounted.assignments()).toEqual({
    "0": "old",
    "1": "first",
    "2": surface,
    "3": "second",
  });
});

it.each(["before", "after"])(
  "commits a reserved pane when a sibling CREATE fails %s it in the same turn",
  async (order) => {
    const mounted = mountLayout(true);
    const first = await mounted.reserve()("0");
    const second = await mounted.reserve()("0");
    if (order === "before") second?.cancel();
    expect(first?.commit("first")).toBe(true);
    if (order === "after") second?.cancel();
    flush();
    expect(mounted.assignments()).toEqual({ "0": "old", "1": "first" });
  },
);

it.each(["close", "park"])(
  "retains an unresolved pane in place during a sibling %s",
  async (operation) => {
    const mounted = mountLayout(false);
    await Promise.resolve();
    mounted.arrive(2n);
    mounted.arrive(3n);
    const refs = [1n, 2n, 3n].map((id) => surfaceWorkspaceRef("dev", id));
    mounted.restore(Object.fromEntries(refs.entries()), {
      name: "Three",
      root: {
        type: "split",
        direction: "horizontal",
        children: refs.map(() => ({ node: { type: "leaf" }, weight: 1 })),
      },
    });
    if (operation === "park") mounted.park("1");
    else mounted.close(2n);
    flush();
    expect(mounted.assignments()).toEqual({
      "0": null,
      "1": surfaceAssignment("dev", 3n),
    });
    mounted.arrive(1n);
    expect(mounted.assignments()).toEqual({
      "0": surfaceAssignment("dev", 1n),
      "1": surfaceAssignment("dev", 3n),
    });
  },
);

it.each(["tiled", "floating"])(
  "releases the launcher when its last %s surface closes",
  async (mode) => {
    const mounted = mountLayout(false);
    await Promise.resolve();
    const ref = surfaceWorkspaceRef("dev", 2n);
    mounted.restore(
      { "0": ref },
      mode === "floating"
        ? {
            name: "Floating",
            root: {
              type: "split",
              direction: "workspace",
              children: [
                {
                  node: { type: "leaf" },
                  weight: 1,
                  rect: { x: 10, y: 10, width: 40, height: 50 },
                },
              ],
            },
          }
        : undefined,
    );
    expect(mounted.refs()).toEqual({ "0": ref });
    mounted.arrive(2n);
    expect(mounted.assignments()).toEqual({
      "0": surfaceAssignment("dev", 2n),
    });

    mounted.close(2n);
    expect(mounted.assignments()).toEqual({ "0": null });
    expect(mounted.refs()).toEqual({});
    expect(document.querySelector('[data-yas-pane-id="0"]')).toBeTruthy();
    const reservation = await mounted.reserve()("0");
    expect(reservation?.size).toEqual({ rows: 20, cols: 80 });
    reservation?.cancel();
  },
);

it("carries a late first pane and a live sibling together through a preset", async () => {
  const mounted = mountLayout(false);
  await Promise.resolve();
  mounted.arrive(2n);
  const first = surfaceWorkspaceRef("dev", 1n);
  const second = surfaceWorkspaceRef("dev", 2n);
  mounted.restore(
    { "0": first, "1": second },
    {
      name: "Watched",
      root: {
        type: "split",
        direction: "horizontal",
        children: [
          { node: { type: "leaf" }, weight: 1 },
          { node: { type: "leaf" }, weight: 1 },
        ],
      },
    },
  );

  mounted.applyPreset({
    name: "Preset",
    root: {
      type: "split",
      direction: "vertical",
      children: [
        { node: { type: "leaf", command: "top" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    },
  });
  expect(mounted.refs()).toEqual({ "1": first, "2": second });
  expect(mounted.assignments()).toEqual({
    "0": null,
    "1": null,
    "2": surfaceAssignment("dev", 2n),
  });
  mounted.arrive(1n);
  expect(mounted.assignments()).toEqual({
    "0": null,
    "1": surfaceAssignment("dev", 1n),
    "2": surfaceAssignment("dev", 2n),
  });
});

it.each(["CREATE", "watch"])(
  "keeps the tiled pane reserved during %s when adding a floating window",
  async (source) => {
    const mounted = mountLayout(false);
    await Promise.resolve();
    mounted.arrive(3n);
    const reservation =
      source === "CREATE" ? await mounted.reserve()("0") : null;
    if (source === "watch")
      mounted.restore({ "0": surfaceWorkspaceRef("dev", 2n) });

    const floating = surfaceAssignment("dev", 3n);
    expect(mounted.addFloating(floating)).toBe(true);
    flush();
    expect(mounted.assignments()).toEqual({ "0": null, "1": floating });

    if (source === "CREATE") expect(reservation?.commit("new")).toBe(true);
    else mounted.arrive(2n);
    flush();
    expect(mounted.assignments()).toEqual({
      "0": source === "CREATE" ? "new" : surfaceAssignment("dev", 2n),
      "1": floating,
    });
  },
);

it("keeps a watched floating frame when parking before catalogue arrival", async () => {
  const mounted = mountLayout(false);
  await Promise.resolve();
  const ref = surfaceWorkspaceRef("dev", 2n);
  const rect = { x: 10, y: 10, width: 40, height: 50 };
  mounted.restore(
    { "0": ref },
    {
      name: "Floating",
      root: {
        type: "split",
        direction: "workspace",
        children: [{ node: { type: "leaf" }, weight: 1, rect }],
      },
    },
  );
  mounted.park("0");
  flush();
  expect(mounted.parked()).toEqual({ [ref]: { mode: "floating", rect } });
  mounted.arrive(2n);
  expect(mounted.assignments()).toEqual({ "0": null });
});

it.each(["tiled", "floating"] as const)(
  "removes a watched %s command without relaunching it when parked",
  async (mode) => {
    const mounted = mountLayout(true);
    await Promise.resolve();
    const ref = terminalWorkspaceRef("dev", 1n);
    const command = { type: "leaf" as const, command: "top" };
    const rect = { x: 10, y: 10, width: 40, height: 50 };
    if (mode === "tiled") {
      mounted.restore({ "0": ref }, { name: "Command", root: command });
    } else {
      mounted.arrive(2n);
      mounted.restore(
        { "0": ref, "1": surfaceWorkspaceRef("dev", 2n) },
        {
          name: "Floating",
          root: {
            type: "split",
            direction: "workspace",
            children: [
              { node: command, weight: 1, rect },
              { node: { type: "leaf" }, weight: 1 },
            ],
          },
        },
      );
    }
    expect(mounted.assignments()["0"]).toBe("old");
    expect(mounted.create).not.toHaveBeenCalled();
    mounted.park("0");
    flush();
    expect(mounted.parked()).toEqual({
      [ref]: mode === "tiled" ? { mode } : { mode, rect },
    });
    expect(mounted.assignments()).toEqual({
      "0": mode === "tiled" ? null : surfaceAssignment("dev", 2n),
    });
    expect(mounted.create).not.toHaveBeenCalled();
  },
);

function mountWatchedFrame(direction: "tabs" | "horizontal" = "tabs") {
  const mounted = mountLayout(false);
  mounted.arrive(1n);
  mounted.arrive(3n);
  const refs = {
    "0": surfaceWorkspaceRef("dev", 1n),
    "1.0": surfaceWorkspaceRef("dev", 2n),
    "1.1": surfaceWorkspaceRef("dev", 3n),
  };
  mounted.restore(refs, {
    name: "Floating tabs",
    root: {
      type: "split",
      direction: "workspace",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        {
          node: {
            type: "split",
            direction,
            children: [
              { node: { type: "leaf" }, weight: 1 },
              { node: { type: "leaf" }, weight: 1 },
            ],
          },
          rect: { x: 10, y: 10, width: 40, height: 50 },
          weight: 1,
        },
      ],
    },
  });
  return { mounted, refs };
}

it.each(["parked", "live", "reserved"])(
  "uses the current owner of a %s dock item dropped on a floating tab",
  async (source) => {
    const { mounted, refs } = mountWatchedFrame();
    await Promise.resolve();
    if (source !== "reserved") mounted.arrive(4n);
    const target = document.querySelector<HTMLElement>(
      '[data-yas-pane-id="1.0"]',
    )!;
    target.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
    const url = "https://example.test/";
    const assignment =
      source === "reserved"
        ? webAssignment("dev", url)
        : surfaceAssignment("dev", 4n);
    const drag = dockDrag(target, assignment, 200, 150);
    drag("dragover");
    if (source !== "parked")
      mounted.restore({
        ...refs,
        "0":
          source === "reserved"
            ? tabWorkspaceRef("dev", tabId(`web:${url}`))
            : surfaceWorkspaceRef("dev", 4n),
      });
    drag("drop");
    mounted.arrive(2n);
    const second = surfaceAssignment("dev", 2n);
    const third = surfaceAssignment("dev", 3n);
    expect(mounted.assignments()).toEqual(
      source === "parked"
        ? {
            "0": surfaceAssignment("dev", 1n),
            "1.0": second,
            "1.1": third,
            "2": assignment,
          }
        : { "0.0": second, "0.1": third, "0.2": assignment },
    );
    expect(
      document
        .querySelector("[data-yas-pane-focused]")
        ?.getAttribute("data-yas-pane-id"),
    ).toBe(source === "parked" ? "2" : "0.2");
  },
);

it("focuses a floating group's visible reserved tab before its surface arrives", () => {
  const { mounted } = mountWatchedFrame();
  const selected = document.querySelector('[data-yas-pane-id="1.0"]')!;
  expect(selected.closest('[style*="display: none"]')).toBeNull();
  const frame = selected.closest("[data-yas-floating-frame-index]")!;
  frame.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  flush();
  expect(selected.hasAttribute("data-yas-pane-focused")).toBe(true);
  mounted.arrive(2n);
  expect(selected.closest('[style*="display: none"]')).toBeNull();
});

it("keeps a reserved tab focused when a floating sibling is parked", async () => {
  const { mounted } = mountWatchedFrame();
  await Promise.resolve();
  const selected = document.querySelector('[data-yas-pane-id="1.0"]')!;
  const frame = selected.closest("[data-yas-floating-frame-index]")!;
  frame.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  flush();
  expect(selected.hasAttribute("data-yas-pane-focused")).toBe(true);
  mounted.park("1.1");
  flush();
  expect(selected.hasAttribute("data-yas-pane-focused")).toBe(true);
  mounted.arrive(2n);
  expect(selected.hasAttribute("data-yas-pane-focused")).toBe(true);
});

it("remembers a peer replacement at the focused path when focus leaves the group", () => {
  const { mounted, refs } = mountWatchedFrame();
  mounted.arrive(2n);
  mounted.arrive(4n);
  mounted.open(surfaceAssignment("dev", 3n), "0");
  flush();
  mounted.restore({ ...refs, "1.1": surfaceWorkspaceRef("dev", 4n) });
  const selected = document.querySelector('[data-yas-pane-id="1.1"]')!;
  expect(selected.hasAttribute("data-yas-pane-focused")).toBe(true);
  mounted.open(surfaceAssignment("dev", 1n), "0");
  flush();
  expect(selected.closest('[style*="display: none"]')).toBeNull();
});

it("focuses the clicked pane inside a watched split floating frame", () => {
  const { mounted } = mountWatchedFrame("horizontal");
  mounted.arrive(2n);
  const selected = document.querySelector('[data-yas-pane-id="1.1"]')!;
  selected.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  flush();
  expect(selected.hasAttribute("data-yas-pane-focused")).toBe(true);
});

it.each(["group", "extract"])(
  "keeps a floating group's stacking order when a peer moves a view to an earlier frame (%s)",
  (edit) => {
    const mounted = mountLayout(false);
    for (const id of [1n, 2n, 3n]) mounted.arrive(id);
    const a = surfaceWorkspaceRef("dev", 1n);
    const b = surfaceWorkspaceRef("dev", 2n);
    const c = surfaceWorkspaceRef("dev", 3n);
    function layout(tabs: number | null, frames = [0, 1]): WorkspaceLayout {
      const leaf = () => ({ node: { type: "leaf" as const }, weight: 1 });
      return {
        name: "Floating tabs",
        root: {
          type: "split",
          direction: "workspace",
          children: frames.map((i) => ({
            weight: 1,
            rect: { x: 10 + i * 10, y: 10, width: 40, height: 50 },
            node:
              i === tabs
                ? {
                    type: "split",
                    direction: "tabs",
                    children: [leaf(), leaf()],
                  }
                : leaf().node,
          })),
        },
      };
    }
    const grouping = edit === "group";
    mounted.restore(
      grouping ? { "0": a, "1.0": b, "1.1": c } : { "0.0": b, "0.1": c },
      layout(1, grouping ? [0, 1] : [1]),
    );
    const frame = (i: number) =>
      document.querySelector<HTMLElement>(
        `[data-yas-floating-frame-index="${i}"]`,
      )!;
    const raised = frame(grouping ? 1 : 0);
    raised.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    flush();
    if (grouping) {
      mounted.open(surfaceAssignment("dev", 1n), "0");
      flush();
      mounted.restore({ "0.0": a, "0.1": b, "1": c }, layout(0));
    } else mounted.restore({ "0": b, "1": c }, layout(null));
    expect(frame(1).style.zIndex).toBe("1");
    expect(frame(0).style.zIndex).toBe("1000");
    expect(frame(1)).toBe(raised);
  },
);

it.each(["local", "peer"])(
  "keeps a pending launch through a %s swap of identical command panes",
  async (source) => {
    const mounted = mountLayout(true);
    await Promise.resolve();
    const live = terminalWorkspaceRef("dev", 1n);
    const layout: WorkspaceLayout = {
      name: "Two commands",
      root: {
        type: "split",
        direction: "horizontal",
        children: [
          { node: { type: "leaf", command: "top" }, weight: 1 },
          { node: { type: "leaf", command: "top" }, weight: 1 },
        ],
      },
    };
    mounted.restore({ "0": live }, layout);
    expect(mounted.create).toHaveBeenCalledExactlyOnceWith("1", "top");
    const reservation = await mounted.reserve()("1");
    if (source === "local") {
      mounted.move("old", "1");
      flush();
    } else mounted.restore({ "1": live });
    expect(mounted.create).toHaveBeenCalledTimes(1);
    expect(reservation?.commit("new")).toBe(true);
    flush();
    expect(mounted.assignments()).toEqual({ "0": "new", "1": "old" });
  },
);

it("keeps a measured split through a local swap with its pending terminal", async () => {
  const mounted = mountLayout(true);
  await Promise.resolve();
  const reservation = await mounted.reserve()("0");
  mounted.move("old", "1");
  flush();
  expect(mounted.resolved()).toBe(false);
  mounted.restore({ "1": terminalWorkspaceRef("dev", 1n) });
  expect(mounted.resolved()).toBe(false);
  expect(reservation?.commit("new")).toBe(true);
  flush();
  expect(mounted.assignments()).toEqual({ "0": "new", "1": "old" });
});

it("releases a measured split when a peer replaces it with an empty launcher", async () => {
  const mounted = mountLayout(true);
  await Promise.resolve();
  const reservation = await mounted.reserve()("0");
  mounted.restore({}, { name: "Launcher", root: { type: "leaf" } });
  expect(mounted.resolved()).toBe(true);
  expect(reservation?.commit("new")).toBe(false);
  expect(mounted.assignments()).toEqual({ "0": null });
});

it.each(["empty", "measured", "command"])(
  "moves a running command into a %s pane without launching it again",
  async (target) => {
    const running = { type: "leaf" as const, command: "top" };
    const pending = {
      type: "leaf" as const,
      command: target === "command" ? "htop" : undefined,
    };
    const live = terminalWorkspaceRef("dev", 1n);
    const mounted = mountLayout(true, {
      layout: {
        name: "Command",
        root: {
          type: "split",
          direction: "horizontal",
          children: [
            { node: running, weight: 1 },
            { node: pending, weight: 1 },
          ],
        },
      },
      refs: { "0": live },
    });
    // Before the initial compaction an empty pane can still receive a move.
    const reservation =
      target === "empty" ? null : await mounted.reserve()("1");
    mounted.move("old", "1");
    flush();
    await Promise.resolve();
    flush();
    if (target === "empty") {
      expect(mounted.create).not.toHaveBeenCalled();
      expect(mounted.layout().root).toEqual(running);
      expect(mounted.assignments()).toEqual({ "0": "old" });
      return;
    }
    expect(mounted.layout().root).toEqual({
      type: "split",
      direction: "horizontal",
      children: [
        { node: pending, weight: 1 },
        { node: running, weight: 1 },
      ],
    });
    mounted.restore({ "1": live }, structuredClone(mounted.layout()));
    expect(mounted.create.mock.calls).toEqual(
      pending.command ? [["1", pending.command]] : [],
    );
    expect(mounted.resolved()).toBe(false);
    expect(reservation?.commit("new")).toBe(true);
    flush();
    expect(mounted.assignments()).toEqual({ "0": "new", "1": "old" });
  },
);

it.each(["tiled", "floating"] as const)(
  "parks a pending %s terminal without reopening its destination on CREATE",
  async (mode) => {
    const updateSession = addWatchedTerminal();
    updateSession("closed");
    const mounted = mountLayout(false);
    mounted.arrive(2n);
    const surface = surfaceAssignment("dev", 2n);
    if (mode === "tiled") mounted.open(surface, "0");
    else mounted.addFloating(surface);
    flush();
    const reservation = await mounted.reserve()("0");
    expect(mounted.resolved()).toBe(false);
    mounted.park("1");
    flush();
    expect(mounted.resolved()).toBe(true);
    expect(mounted.assignments()).toEqual({ "0": surface });

    updateSession("running");
    expect(reservation?.commit("new")).toBe("removed");
    flush();
    expect(mounted.assignments()).toEqual({ "0": surface });
    expect(mounted.parked()[terminalWorkspaceRef("dev", 2n)]).toEqual(
      mode === "tiled" ? { mode } : { mode, rect: expect.any(Object) },
    );
  },
);

it("keeps a pending command launch when a peer changes its font size", async () => {
  const mounted = mountLayout(true);
  const layout = (size: number): WorkspaceLayout => ({
    name: "Command",
    root: {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf", command: "top", fontSize: size }, weight: 1 },
      ],
    },
  });
  const refs = { "0": terminalWorkspaceRef("dev", 1n) };
  mounted.restore(refs, layout(12));
  expect(mounted.create).toHaveBeenCalledExactlyOnceWith("1", "top");
  const reservation = await mounted.reserve()("1");

  mounted.restore(refs, layout(14));
  mounted.restore(refs, layout(16));
  expect(mounted.resolved()).toBe(false);
  expect(mounted.create).toHaveBeenCalledTimes(1);
  expect(reservation?.commit("new")).toBe(true);
  flush();
  expect(mounted.layout()).toEqual(layout(16));
  expect(mounted.assignments()).toEqual({ "0": "old", "1": "new" });
});

it("keeps a pending command when a peer changes its font and collapses the split", async () => {
  const mounted = mountLayout(true);
  mounted.restore(
    { "0": terminalWorkspaceRef("dev", 1n) },
    commandBeside("top"),
  );
  const reservation = await mounted.reserve()("1");

  mounted.restore(
    {},
    {
      name: "Command",
      root: { type: "leaf", command: "top", fontSize: 16 },
    },
  );
  expect(mounted.create).toHaveBeenCalledExactlyOnceWith("1", "top");
  expect(mounted.resolved()).toBe(false);
  expect(reservation?.commit("new")).toBe(true);
  flush();
  expect(mounted.assignments()).toEqual({ "0": "new" });
  expect(mounted.layout().root).toMatchObject({ fontSize: 16 });
});

it.each(["pending", "q", "x"])(
  "honors the terminal action after switching workspaces before CREATE completes (%s)",
  async (action) => {
    const mounted = mountLayout(true);
    const reservation = await mounted.reserve()("0");
    if (action !== "pending") {
      handlePrefixKey(
        new KeyboardEvent("keydown", { key: "b", ctrlKey: true }),
      );
      handlePrefixKey(new KeyboardEvent("keydown", { key: action }));
      flush();
    }

    // Changing the selected workspace disposes the pane tree while the
    // protocol workspace and the CREATE request remain alive.
    dispose!();
    dispose = undefined;
    addWatchedTerminal();
    const result = reservation?.commit("new");
    if (action === "x")
      expect(closeSession).toHaveBeenCalledExactlyOnceWith("new");
    else expect(closeSession).not.toHaveBeenCalled();
    expect(result).toBe("removed");
  },
);

it.each([0, 2])(
  "focuses the pane under an Alt-drag in a watched floating split (button %s)",
  async (button) => {
    const { mounted, refs } = mountWatchedFrame("horizontal");
    mounted.arrive(2n);
    await Promise.resolve();
    mounted.open(surfaceAssignment("dev", 2n), "0");
    flush();
    mounted.open(surfaceAssignment("dev", 1n), "0");
    flush();
    // A peer moves the frame's last focused view to its second pane.
    mounted.restore({ ...refs, "1.0": refs["1.1"], "1.1": refs["1.0"] });
    const clicked = document.querySelector('[data-yas-pane-id="1.0"]')!;
    const layer = clicked.closest(
      "[data-yas-floating-frame-index]",
    )!.parentElement!;
    layer.setPointerCapture = vi.fn();
    clicked.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        pointerId: 7,
        altKey: true,
        button,
      }),
    );
    flush();
    document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 7 }));
    expect(layer.setPointerCapture).toHaveBeenCalledWith(7);
    expect(clicked.hasAttribute("data-yas-pane-focused")).toBe(true);
  },
);

it.each(["terminal", "surface"])(
  "releases a closed %s while a peer's other pane waits for its remote",
  async (kind) => {
    const setState = addWatchedTerminal();
    const mounted = mountLayout(false);
    await Promise.resolve();
    mounted.arrive(2n);
    const pending = surfaceWorkspaceRef("remote", 7n);
    const live =
      kind === "terminal"
        ? terminalWorkspaceRef("dev", 2n)
        : surfaceWorkspaceRef("dev", 2n);
    const remote = {
      id: "remote",
      status: "connecting",
      ready: false,
      bootGeneration: 1n,
    };
    snapshot.connections.push(remote);
    try {
      mounted.restore({ "0": pending, "1": live }, commandBeside("top"));
      expect(mounted.resolved()).toBe(false);
      expect(mounted.assignments()["1"]).toBe(
        kind === "terminal" ? "new" : surfaceAssignment("dev", 2n),
      );
      if (kind === "terminal") setState("closed");
      else mounted.close(2n);
      flush();

      expect(mounted.assignments()).toEqual({ "0": null });
      expect(mounted.refs()).toEqual({ "0": pending });
      expect(mounted.create).not.toHaveBeenCalled();
      expect(mounted.resolved()).toBe(false);

      remote.ready = true;
      remote.status = "connected";
      mounted.arrive(7n, "remote");
      expect(mounted.assignments()).toEqual({
        "0": surfaceAssignment("remote", 7n),
      });
      expect(mounted.resolved()).toBe(true);
    } finally {
      snapshot.connections.pop();
    }
  },
);
