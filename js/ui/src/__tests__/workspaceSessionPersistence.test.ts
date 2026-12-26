import { describe, expect, it, vi } from "vitest";
import {
  rebaseWorkspacePatch,
  type WorkspaceSessionWorkspace,
} from "@yas-run/core";
import { enumeratePanes } from "@yas-run/core/layout";
import { rebaseFloatingRect } from "../layout/floatingWindow";
import {
  projectReservedPanes,
  withoutReservedPanes,
  WorkspaceSessionPatchSequencer,
  type WorkspaceSessionPatchTarget,
  workspaceSessionPatch,
} from "../workspaceSessionPersistence";

function state(): WorkspaceSessionWorkspace {
  return {
    layout: null,
    assignments: { "1": "pty:dev:2", "0": "pty:dev:1" },
    focusedPaneId: null,
    main: null,
    panels: {
      leftOpen: false,
      previewOpen: true,
      expandedSections: ["log", "explorer"],
      project: { kind: "focused" },
      musterExpanded: false,
      debugOpen: false,
    },
  };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("workspace semantic persistence", () => {
  it("restores a nested launch slot around a peer's updated pane and solo selection", () => {
    const slot = { type: "leaf" } as const;
    const projection = projectReservedPanes({
      ...state(),
      layout: {
        name: "Split",
        root: {
          type: "split",
          direction: "horizontal",
          children: [
            {
              weight: 1,
              node: {
                type: "split",
                direction: "vertical",
                children: [
                  { weight: 1, node: slot },
                  { weight: 1, node: { type: "leaf" } },
                ],
              },
            },
            { weight: 1, node: { type: "leaf" } },
          ],
        },
      },
      assignments: { "0.1": "a", "1": "b" },
    })!;
    const peer: WorkspaceSessionWorkspace = {
      ...projection.shared,
      layout: {
        name: "Split",
        root: {
          type: "split",
          direction: "horizontal",
          children: [
            { weight: 2, node: { type: "leaf", fontSize: 16 } },
            { weight: 1, node: { type: "leaf" } },
          ],
        },
      },
      soloedPaneId: "0",
    };
    const display = projection.restore(peer);
    expect(display.soloedPaneId).toBe("0.1");
    expect(enumeratePanes(display.layout!.root)[0].leaf).toBe(slot);
    expect(withoutReservedPanes(display)).toEqual(peer);
  });

  it("keeps a watch received after the save echo but before the reply settles", async () => {
    const saved = { ...state(), assignments: { "0": "b" } };
    const peer = { ...state(), assignments: { "0": "c" } };
    let ui: WorkspaceSessionWorkspace = saved;
    const receive = (stored: WorkspaceSessionWorkspace) => {
      ui = sequencer.receiveLayout(stored, ui) ?? ui;
    };
    const sequencer = new WorkspaceSessionPatchSequencer(undefined, receive);
    const target = {
      patch: vi.fn(async () => {
        receive(saved);
        queueMicrotask(() => receive(peer));
        return saved;
      }),
    };
    sequencer.reset(target, { ...state(), assignments: { "0": "a" } });
    await sequencer.submit(target, ui);
    expect(ui.assignments).toEqual(peer.assignments);
    await sequencer.submit(target, ui);
    expect(target.patch).toHaveBeenCalledOnce();
  });

  it.each([
    { first: 0.5, later: false },
    { first: 1.5, later: false },
    { first: 0.5, later: true },
  ])(
    "shows the latest split after a peer balances it during a drag (first $first, later edit $later)",
    async ({ first, later }) => {
      const split = (weights: number[]): WorkspaceSessionWorkspace => ({
        ...state(),
        layout: {
          name: "Split",
          root: {
            type: "split",
            direction: "horizontal",
            children: weights.map((weight) => ({
              node: { type: "leaf" },
              weight,
            })),
          },
        },
        assignments: { "0": "a", "1": "b", "2": "c" },
      });
      const initial = split([first, 1, 1]);
      let ui = split([first, 0.75, 1.25]);
      let server = split([1, 1, 1]);
      const receive = (stored: WorkspaceSessionWorkspace) => {
        ui = sequencer.receiveLayout(stored, ui) ?? ui;
      };
      const sequencer = new WorkspaceSessionPatchSequencer(undefined, receive);
      const target: WorkspaceSessionPatchTarget = {
        current: () => server,
        patch: async (patch, base) => {
          server = {
            ...server,
            ...rebaseWorkspacePatch(base!, patch.workspace!, server),
          } as WorkspaceSessionWorkspace;
          receive(server);
          if (later)
            queueMicrotask(() => {
              server = split([1, 0.625, 1.375]);
              receive(server);
            });
          return server;
        },
      };
      sequencer.reset(target, initial);
      await sequencer.submit(target, ui);
      expect(server.layout).toEqual(
        split(later ? [1, 0.625, 1.375] : [1, 0.75, 1.25]).layout,
      );
      expect(ui.layout).toEqual(server.layout);
    },
  );

  it("persists solo and an explicit restore-all without changing other fields", () => {
    const stored = state();
    const soloed = { ...stored, soloedPaneId: "1" };
    expect(workspaceSessionPatch(stored, soloed)).toEqual({
      workspace: { soloedPaneId: "1" },
    });
    expect(workspaceSessionPatch(soloed, stored)).toEqual({
      workspace: { soloedPaneId: null },
    });
    expect(
      workspaceSessionPatch(stored, { ...stored, soloedPaneId: null }),
    ).toBeNull();
  });

  it("persists and clears parked frames while ignoring reference order", () => {
    const stored = state();
    const current = state();
    current.parkedPlacements = {
      "surface:dev:7": {
        mode: "floating",
        rect: { x: 17, y: 23, width: 43, height: 51 },
      },
      "terminal:dev:9": { mode: "tiled" },
    };
    expect(workspaceSessionPatch(stored, current)).toEqual({
      workspace: { parkedPlacements: current.parkedPlacements },
    });
    expect(
      workspaceSessionPatch(current, {
        ...current,
        parkedPlacements: Object.fromEntries(
          Object.entries(current.parkedPlacements).reverse(),
        ),
      }),
    ).toBeNull();
    expect(workspaceSessionPatch(current, stored)).toEqual({
      workspace: { parkedPlacements: {} },
    });
  });
  it("does not patch reordered maps or set-like panel arrays", () => {
    const stored = state();
    const current = state();
    current.assignments = { "0": "pty:dev:1", "1": "pty:dev:2" };
    current.panels.expandedSections = ["explorer", "log"];
    expect(workspaceSessionPatch(stored, current)).toBeNull();
  });

  it("patches only independently changed workspace and panel fields", () => {
    const stored = state();
    const current = state();
    current.layout = {
      name: "Dev",
      root: {
        type: "split",
        direction: "horizontal",
        children: [
          { node: { type: "leaf" }, weight: 1 },
          { node: { type: "leaf" }, weight: 1 },
        ],
      },
    };
    current.panels.debugOpen = true;
    expect(workspaceSessionPatch(stored, current)).toEqual({
      workspace: {
        layout: {
          name: "Dev",
          root: {
            type: "split",
            direction: "horizontal",
            children: [
              { node: { type: "leaf" }, weight: 1 },
              { node: { type: "leaf" }, weight: 1 },
            ],
          },
        },
        panels: { debugOpen: true },
      },
    });
  });

  it("can explicitly clear nullable fields", () => {
    const stored = state();
    stored.main = "pty:dev:1";
    stored.focusedPaneId = "0";
    expect(workspaceSessionPatch(stored, state())).toEqual({
      workspace: { main: null },
    });
  });

  it("does not publish client-local focus", () => {
    const stored = state();
    const current = state();
    current.focusedPaneId = "1.0";
    expect(workspaceSessionPatch(stored, current)).toBeNull();
  });

  it.each(["terminal:dev:1", "tab:dev:editor"])(
    "guards only the original auto-fill when saving %s after the peer publishes the launcher",
    (ref) => {
      const target = { patch: vi.fn(async () => {}) };
      const sequencer = new WorkspaceSessionPatchSequencer();
      const baseline = { ...state(), assignments: {} };
      const layout = { name: "Single", root: { type: "leaf" as const } };
      const launcher = { ...baseline, layout };
      const autoFill = "terminal:dev:1";
      sequencer.reset(target, baseline);
      expect(
        sequencer.receiveLayout(launcher, {
          ...launcher,
          assignments: { "0": autoFill },
        }),
      ).toBeNull();
      const assignments = { "0": ref };
      sequencer.submit(target, { ...launcher, assignments });
      expect(target.patch).toHaveBeenCalledExactlyOnceWith(
        { workspace: { assignments } },
        { layout, assignments: {}, ...(ref === autoFill ? { autoFill } : {}) },
      );
    },
  );

  it("rebases a queued panel edit on a peer layout included in a write response", async () => {
    const baseline = state();
    const first = state();
    first.panels.leftOpen = true;
    const latest = structuredClone(first);
    latest.panels.debugOpen = true;
    const gate = deferred();
    const target = { patch: vi.fn(() => gate.promise) };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);
    sequencer.submit(target, first);
    sequencer.submit(target, latest);

    const watched = structuredClone(first);
    watched.assignments = { "0": "terminal:dev:7" };
    watched.focusedPaneId = "0";
    const merged = sequencer.receiveLayout(watched, latest);
    expect(merged).toEqual({ ...latest, assignments: watched.assignments });
    gate.resolve();
    await gate.promise;
    expect(target.patch).toHaveBeenNthCalledWith(2, {
      workspace: { panels: { debugOpen: true } },
    });
    sequencer.submit(target, merged!);
    await Promise.resolve();
    expect(target.patch).toHaveBeenCalledTimes(2);
  });

  it("ignores the echo of a write when the user has already undone it", async () => {
    const baseline = state();
    const sent = { ...baseline, soloedPaneId: "1" };
    const gate = deferred();
    const target = { patch: vi.fn(() => gate.promise) };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);
    sequencer.submit(target, sent);
    expect(sequencer.receiveLayout(structuredClone(sent), baseline)).toBeNull();
    sequencer.submit(target, baseline);
    gate.resolve();
    await gate.promise;
    expect(target.patch).toHaveBeenNthCalledWith(
      2,
      {
        workspace: { soloedPaneId: null },
      },
      { layout: baseline.layout },
    );
  });

  it("keeps an unsent local change while applying unrelated watched fields", () => {
    const baseline = state();
    const local = { ...baseline, assignments: { "0": "terminal:dev:2" } };
    const peer = {
      ...baseline,
      assignments: { "0": "terminal:dev:3" },
      parkedPlacements: { "terminal:dev:1": { mode: "tiled" as const } },
    };
    const target = { patch: vi.fn(async () => {}) };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);
    const merged = sequencer.receiveLayout(peer, local);
    expect(merged).toEqual({
      ...local,
      parkedPlacements: peer.parkedPlacements,
    });
    sequencer.submit(target, merged!);
    expect(target.patch).toHaveBeenCalledExactlyOnceWith(
      {
        workspace: { assignments: local.assignments },
      },
      // Pane 0 is still based on its original owner. Both clients cleared pane 1.
      {
        layout: baseline.layout,
        assignments: { "0": baseline.assignments["0"] },
      },
    );
  });

  it.each(["unsent", "queued", "in flight"])(
    "merges a peer removal with an independent %s assignment without echoing it",
    async (timing) => {
      const baseline = state();
      const editing = {
        ...baseline,
        panels: { ...baseline.panels, debugOpen: timing === "queued" },
      };
      const local = {
        ...editing,
        assignments: { "0": "pty:dev:3", "1": "pty:dev:2" },
      };
      const peer = { ...baseline, assignments: { "0": "pty:dev:1" } };
      const expected = { ...local, assignments: { "0": "pty:dev:3" } };
      const gate = deferred();
      const target = { patch: vi.fn(() => gate.promise) };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      if (timing === "queued") sequencer.submit(target, editing);
      if (timing !== "unsent") sequencer.submit(target, local);

      const merged = sequencer.receiveLayout(peer, local);
      expect(merged).toEqual(expected);
      sequencer.submit(target, merged!);
      gate.resolve();
      await gate.promise;
      expect(target.patch).toHaveBeenLastCalledWith(
        {
          workspace: {
            assignments:
              timing === "in flight" ? local.assignments : expected.assignments,
          },
        },
        {
          layout: baseline.layout,
          assignments:
            timing === "in flight" ? baseline.assignments : peer.assignments,
        },
      );
      expect(sequencer.receiveLayout(expected, expected)).toBeNull();
      sequencer.submit(target, expected);
      expect(target.patch).toHaveBeenCalledTimes(timing === "queued" ? 2 : 1);
    },
  );

  it.each(["unsent", "in flight"])(
    "keeps both restored windows out of parked placements during an %s edit",
    async (timing) => {
      const first = "surface:dev:7";
      const second = "surface:dev:8";
      const tiled = { mode: "tiled" as const };
      const baseline = {
        ...state(),
        assignments: {},
        parkedPlacements: { [first]: tiled, [second]: tiled },
      };
      const local = {
        ...baseline,
        assignments: { "0": first },
        parkedPlacements: { [second]: tiled },
      };
      const peer = {
        ...baseline,
        assignments: { "1": second },
        parkedPlacements: { [first]: tiled },
      };
      const gate = deferred();
      const target = { patch: vi.fn(() => gate.promise) };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      if (timing === "in flight") sequencer.submit(target, local);
      const merged = sequencer.receiveLayout(peer, local);
      expect(merged).toEqual({
        ...baseline,
        assignments: { "0": first, "1": second },
        parkedPlacements: {},
      });
      sequencer.submit(target, merged!);
      gate.resolve();
      await gate.promise;
      const base = timing === "in flight" ? baseline : peer;
      expect(target.patch).toHaveBeenCalledExactlyOnceWith(
        {
          workspace: {
            assignments:
              timing === "in flight" ? local.assignments : merged!.assignments,
            parkedPlacements:
              timing === "in flight" ? local.parkedPlacements : {},
          },
        },
        {
          layout: base.layout,
          assignments: base.assignments,
          parkedPlacements: base.parkedPlacements,
        },
      );
    },
  );

  it("does not keep a parked frame for a window retained by a conflicting move", () => {
    const baseline = state();
    const local = {
      ...baseline,
      assignments: { "0": "pty:dev:2", "1": "pty:dev:1" },
    };
    const peer = {
      ...baseline,
      assignments: { "0": "pty:dev:1" },
      parkedPlacements: { "pty:dev:2": { mode: "tiled" as const } },
    };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset({ patch: vi.fn() }, baseline);
    expect(sequencer.receiveLayout(peer, local)).toBeNull();
  });

  const frames = (
    ...positions: (number | null)[]
  ): WorkspaceSessionWorkspace => ({
    ...state(),
    assignments: { ...state().assignments, "2": "pty:dev:3" },
    layout: {
      name: "Floating",
      root: {
        type: "split",
        direction: "workspace",
        children: positions.map((x) => ({
          node: { type: "leaf" },
          weight: 1,
          ...(x === null ? {} : { rect: { x, y: 10, width: 30, height: 40 } }),
        })),
      },
    },
  });

  it.each(["single", "split"])(
    "keeps unsaved bounds through a second drag when both clients float a pane (%s)",
    (kind) => {
      const single = kind === "single";
      const assignments = single ? { "0": "a" } : state().assignments;
      const baseline: WorkspaceSessionWorkspace = {
        ...state(),
        assignments,
        layout: {
          name: "Floating",
          root: single ? { type: "leaf" } : row(1, 1).layout!.root,
        },
      };
      const floating = (x: number, y: number, width: number, height = 40) => {
        const scene = single ? frames(x) : frames(null, x);
        const root = scene.layout!.root;
        if (root.type !== "split") throw new Error("expected a frame");
        root.children[single ? 0 : 1].rect = { x, y, width, height };
        return { ...scene, assignments };
      };
      const target = {
        patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      const peer = floating(20, 10, 30);
      expect(sequencer.receiveLayout(peer, floating(10, 10, 40))).toBeNull();
      const current = floating(10, 15, 40);
      const moved = floating(20, 10, 30, 50);
      const expected = floating(10, 15, 40, 50);
      sequencer.submit(target, current);
      const [{ workspace }, base] = target.patch.mock.calls[0];
      expect({
        ...moved,
        ...rebaseWorkspacePatch(base!, workspace!, moved),
      }).toEqual(expected);
      expect(sequencer.receiveLayout(moved, current)).toEqual(expected);
    },
  );

  it("keeps a peer's repositioned frame when resizing a restored window", () => {
    const ref = "pty:dev:7";
    const viewport = { left: 0, top: 0, width: 1200, height: 800 };
    const rect = { x: 10, y: 10, width: 30, height: 40 };
    const baseline: WorkspaceSessionWorkspace = {
      ...state(),
      layout: { name: "Floating", root: { type: "leaf" } },
      assignments: {},
      parkedPlacements: { [ref]: { mode: "floating", rect, viewport } },
    };
    const restore = (bounds: typeof rect): WorkspaceSessionWorkspace => ({
      ...baseline,
      layout: {
        name: "Floating",
        root: {
          type: "split",
          direction: "workspace",
          children: [{ node: { type: "leaf" }, weight: 1, rect: bounds }],
        },
      },
      assignments: { "0": ref },
      parkedPlacements: {},
    });
    const peerRect = rebaseFloatingRect(rect, viewport, {
      ...viewport,
      width: 800,
    });
    const local = restore({ ...rect, width: 40 });
    const peer = restore(peerRect);
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset({ patch: vi.fn() }, baseline);
    const merged = sequencer.receiveLayout(peer, local)!;
    expect(merged).toEqual(restore({ ...peerRect, width: 40 }));
    // Drag vertically before the resize has been sent. A second horizontal
    // move by the peer must preserve both of our edits.
    const current = restore({ ...peerRect, width: 40, y: 15 });
    const moved = { ...peerRect, x: 25 };
    expect(sequencer.receiveLayout(restore(moved), current)).toEqual(
      restore({ ...moved, width: 40, y: 15 }),
    );
  });

  it.each([false, true])(
    "keeps a restored window's resize while another frame moves (pending replacement %s)",
    (replace) => {
      // The new width happens to match the old occupant of the slot.
      const ref = "pty:dev:7";
      const baseline = frames(50, 30, 40);
      baseline.parkedPlacements = {
        [ref]: {
          mode: "floating",
          rect: { x: 10, y: 10, width: 20, height: 40 },
        },
      };
      const restore = (x: number, local: boolean) => {
        const next = frames(x, 30, local ? 45 : 40);
        next.assignments["0"] = ref;
        if (replace && local) next.assignments["1"] = "pty:dev:8";
        const root = next.layout!.root;
        if (root.type !== "split") throw new Error("expected floating frames");
        root.children[0].rect!.width = local ? 30 : 20;
        return { ...next, parkedPlacements: {} };
      };
      const target = {
        patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      const merged = sequencer.receiveLayout(
        restore(20, false),
        restore(10, true),
      )!;
      expect(merged).toEqual(restore(20, true));
      sequencer.submit(target, merged);
      const [{ workspace }, base] = target.patch.mock.calls[0];
      const peer = restore(25, false);
      expect({
        ...peer,
        ...rebaseWorkspacePatch(base!, workspace!, peer),
      }).toEqual(restore(25, true));
      expect(sequencer.receiveLayout(peer, merged)).toEqual(restore(25, true));
    },
  );

  it.each([
    {
      scenario: "the peer moved B before the first update",
      baseline: frames(10, 30, 50),
      // Tiling C shifts A and B one slot to the right. The peer tiles A
      // and moves B in the slot that now belongs to A on this client.
      assignments: { "0": "pty:dev:3", "1": "pty:dev:1", "2": "pty:dev:2" },
      local: frames(null, 10, 30),
      first: frames(null, 35, 50),
      latest: { ...frames(null, 35, 50), soloedPaneId: "0" },
      expected: { ...frames(null, 10, 30), soloedPaneId: "0" },
    },
    {
      scenario: "the frames initially coincide",
      baseline: frames(10, 10, 50),
      // We tile B while a peer tiles A. The geometry is identical until
      // the peer drags B and C. Only C still occupies the same slot.
      assignments: { "0": "pty:dev:2", "1": "pty:dev:1", "2": "pty:dev:3" },
      local: frames(null, 10, 50),
      first: frames(null, 10, 50),
      latest: frames(null, 25, 60),
      expected: frames(null, 10, 60),
    },
  ])(
    "keeps the winning frames through a watch or save when $scenario",
    ({ baseline, assignments, local, first, latest, expected }) => {
      const current = { ...local, assignments };
      const target = {
        patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      expect(sequencer.receiveLayout(first, current)).toBeNull();
      sequencer.submit(target, current);
      const [{ workspace }, base] = target.patch.mock.calls[0];
      const saved = {
        ...latest,
        ...rebaseWorkspacePatch(base!, workspace!, latest),
      };
      expect(saved).toEqual({ ...expected, assignments });
      expect(sequencer.receiveLayout(latest, current)).toEqual(saved);
    },
  );

  it.each([
    { localX: 10, expectedX: 25 },
    { localX: 30, expectedX: 30 },
  ])(
    "rebases a drag to $localX after both clients tile the same window",
    ({ localX, expectedX }) => {
      const baseline = frames(10, 30, 50);
      const { "0": a, "1": b, "2": c } = baseline.assignments;
      // Tiling B puts A at index 1. Only this client also replaces C.
      // A drag to 30 matches B's old frame, not A's starting position.
      const assignments = { "0": b, "1": a, "2": "x" };
      const local = { ...frames(null, localX, 50), assignments };
      const peer = (x: number) => ({
        ...frames(null, x, 50),
        assignments: { "0": b, "1": a, "2": c },
      });
      const target = {
        patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      expect(sequencer.receiveLayout(peer(10), local)).toBeNull();
      const latest = peer(25);
      const expected = { ...frames(null, expectedX, 50), assignments };
      sequencer.submit(target, local);
      const [{ workspace }, base] = target.patch.mock.calls[0];
      expect({
        ...latest,
        ...rebaseWorkspacePatch(base!, workspace!, latest),
      }).toEqual(expected);
      expect(sequencer.receiveLayout(latest, local) ?? local).toEqual(expected);
    },
  );

  it("keeps following peer resizes while a move of the same frame awaits a save", () => {
    const target = {
      patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
    };
    const scene = (x: number, width: number) => {
      const next = frames(x, 30, 50);
      const root = next.layout!.root;
      if (root.type !== "split") throw new Error("expected floating frames");
      root.children[0].rect!.width = width;
      return next;
    };
    const queue = new WorkspaceSessionPatchSequencer();
    queue.reset(target, scene(10, 30));
    const local = scene(20, 30);
    const first = queue.receiveLayout(scene(10, 40), local);
    expect(first).toEqual(scene(20, 40));
    queue.submit(target, first!);
    const [{ workspace }, base] = target.patch.mock.calls[0];
    const latest = scene(10, 45);
    expect({
      ...latest,
      ...rebaseWorkspacePatch(base!, workspace!, latest),
    }).toEqual(scene(20, 45));
    expect(queue.receiveLayout(latest, first!)).toEqual(scene(20, 45));
  });

  it("follows repeated moves of a frame shifted by two competing tiling changes", () => {
    const baseline = frames(10, 30, 50);
    const { "0": a, "1": b, "2": c } = baseline.assignments;
    // We tile C and move B. The peer tiles B and moves A twice.
    // Both clients now have A at index 1, originally occupied by B.
    const local = {
      ...frames(null, 10, 35),
      assignments: { "0": c, "1": a, "2": b },
    };
    const peer = (x: number) => ({
      ...frames(null, x, 50),
      assignments: { "0": b, "1": a, "2": c },
    });
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset({ patch: vi.fn() }, baseline);
    const first = sequencer.receiveLayout(peer(15), local)!;
    expect(first).toEqual({ ...local, layout: frames(null, 15, 35).layout });
    expect(sequencer.receiveLayout(peer(20), first)).toEqual({
      ...local,
      layout: frames(null, 20, 35).layout,
    });
  });

  it.each(["watch", "save"])(
    "does not move the new occupant of a reused floating frame on %s",
    (timing) => {
      const baseline = frames(10, 30, 50);
      const local = frames(20, 35, 50);
      // The peer parked the second window and restored another window
      // in its slot. Only the first of our two drags still applies.
      const assignments = { ...baseline.assignments, "1": "pty:dev:4" };
      const peer = { ...frames(10, 70, 50), assignments };
      const expected = { ...frames(20, 70, 50), assignments };
      const target = {
        patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      if (timing === "watch") {
        expect(sequencer.receiveLayout(peer, local)).toEqual(expected);
        const next = { ...frames(10, 75, 50), assignments };
        expect(sequencer.receiveLayout(next, expected)).toEqual({
          ...frames(20, 75, 50),
          assignments,
        });
      } else {
        sequencer.submit(target, local);
        const [{ workspace }, base] = target.patch.mock.calls[0];
        expect({
          ...peer,
          ...rebaseWorkspacePatch(base!, workspace!, peer),
        }).toEqual(expected);
      }
    },
  );

  it("ignores a drag of the previous occupant when a replacement reuses the same bounds", () => {
    const baseline = frames(10, 30, 50);
    const assignments = { ...baseline.assignments, "1": "pty:dev:4" };
    const local = { ...baseline, assignments };
    const peer = frames(20, 35, 50);
    const expected = { ...frames(20, 30, 50), assignments };
    const target = {
      patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
    };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);
    sequencer.submit(target, local);
    // Reusing the frame only changed assignments. The peer moved this
    // frame's former occupant and an independent window before the save.
    const [{ workspace }, base] = target.patch.mock.calls[0];
    expect({
      ...peer,
      ...rebaseWorkspacePatch(base!, workspace!, peer),
    }).toEqual(expected);
    expect(sequencer.receiveLayout(peer, local)).toEqual(expected);
  });

  it.each([false, true])(
    "keeps a pending frame move when only its new occupant matches the peer (second restore %s)",
    (another) => {
      const baseline = frames(10, 30, 50);
      const local = {
        ...frames(20, another ? 40 : 30, 50),
        assignments: {
          ...baseline.assignments,
          "0": "x",
          ...(another ? { "1": "y" } : {}),
        },
      };
      // Both clients restored x in the first slot, at different positions.
      // Any second restore is still pending only on this client.
      const peer = {
        ...frames(70, 30, 50),
        assignments: { ...baseline.assignments, "0": "x" },
      };
      const target = {
        patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      expect(sequencer.receiveLayout(peer, local)).toBeNull();

      const latest = { ...peer, soloedPaneId: "2" };
      const merged = sequencer.receiveLayout(latest, local)!;
      expect(merged).toEqual({ ...local, soloedPaneId: "2" });
      sequencer.submit(target, merged);
      const [{ workspace }, base] = target.patch.mock.calls[0];
      expect({
        ...latest,
        ...rebaseWorkspacePatch(base!, workspace!, latest),
      }).toEqual(merged);
    },
  );

  it("keeps a third frame move while two clients tile different windows", () => {
    const target = { patch: vi.fn(async () => {}) };
    const sequencer = new WorkspaceSessionPatchSequencer();
    const baseline = frames(10, 30, 50);
    const local = frames(null, 30, 60);
    const assignments = {
      "0": "pty:dev:2",
      "1": "pty:dev:1",
      "2": "pty:dev:3",
    };
    const peer = { ...frames(null, 10, 50), assignments };
    sequencer.reset(target, baseline);
    sequencer.submit(target, local);
    expect(target.patch).toHaveBeenCalledExactlyOnceWith(
      { workspace: { layout: local.layout } },
      { layout: baseline.layout, assignments: baseline.assignments },
    );
    expect(sequencer.receiveLayout(peer, local)).toEqual({
      ...frames(null, 10, 60),
      assignments,
    });
  });

  const row = (...weights: number[]): WorkspaceSessionWorkspace => ({
    ...state(),
    layout: {
      name: "Row",
      root: {
        type: "split",
        direction: "horizontal",
        children: weights.map((weight) => ({
          node: { type: "leaf" },
          weight,
        })),
      },
    },
  });

  const grouped = (
    order: string,
    tiled: boolean,
    { divider = 1, second = 1, font = 14, x = 50, outer = 0 } = {},
  ) => {
    const workspace = frames(tiled ? null : 10, x);
    const root = workspace.layout!.root;
    if (root.type !== "split") throw new Error("expected frames");
    if (outer) {
      root.direction = "vertical";
      delete root.children[1].rect;
      root.children[0].weight = outer;
      root.children[1].weight = 2 - outer;
    }
    workspace.assignments = {};
    for (const [i, child] of root.children.entries()) {
      const weight = i ? second : divider;
      child.node = row(weight, 2 - weight).layout!.root;
      if (child.node.type !== "split") throw new Error("expected row");
      for (const [j, pane] of child.node.children.entries()) {
        const ref = order[i * 2 + j];
        if (ref === "_") pane.node = { type: "leaf", command: "top" };
        else workspace.assignments[i + "." + j] = ref;
        if (ref === "a" && font) pane.node = { type: "leaf", fontSize: font };
      }
    }
    return workspace;
  };

  const tiledGroups = (
    order: string,
    { outer = 1, divider = 1, second = 1 } = {},
  ) => grouped(order, true, { outer, divider, second, font: 0 });

  it.each([
    ...["a_", "_a"].flatMap((group) => {
      const tile = grouped("cd" + group, true, { x: 10 });
      const drag = grouped(group + "cd", false, { divider: 1.25 });
      return ["local", "peer"].map((client) => ({
        scenario:
          "the " +
          client +
          " client moves a group with a pending command in slot " +
          group.indexOf("_"),
        baseline: grouped(group + "cd", false),
        local: client === "local" ? tile : drag,
        peer: client === "local" ? drag : tile,
        expected: grouped("cd" + group, true, { second: 1.25, x: 10 }),
      }));
    }),
    {
      scenario: "replacing a group during a resize of the parent split",
      baseline: tiledGroups("abcd"),
      local: tiledGroups("efcd"),
      peer: tiledGroups("abcd", { outer: 1.2 }),
      expected: tiledGroups("efcd", { outer: 1.2 }),
    },
    {
      scenario: "both clients move the same two unequal tiled groups",
      baseline: tiledGroups("abcd", { divider: 0.75 }),
      local: tiledGroups("cdab", { second: 0.75 }),
      peer: tiledGroups("cdab", { divider: 1.2, second: 0.75 }),
      expected: tiledGroups("cdab", { divider: 1.2, second: 0.75 }),
    },
    {
      scenario: "only some panes move together when both clients float a group",
      baseline: grouped("abcd", true, { outer: 1, divider: 0.75 }),
      local: grouped("cbad", true, { divider: 0.75 }),
      peer: grouped("cdab", true, { divider: 1.2, second: 1.2 }),
      expected: grouped("cdab", true, { divider: 1.2, second: 1.2 }),
    },
    {
      scenario: "a moved group is resized to match the old slot",
      baseline: grouped("abcd", true, { outer: 1, divider: 0.75 }),
      local: grouped("cdab", true, { divider: 0.75 }),
      peer: grouped("cdab", true, { divider: 1.2, second: 1.2 }),
      expected: grouped("cdab", true, { divider: 0.75 }),
    },
    ...["local", "peer"].map((client) => {
      const move = tiledGroups("cdab");
      const resize = tiledGroups("abcd", { outer: 1.2, divider: 1.25 });
      return {
        scenario: "the " + client + " client moves a tiled group",
        baseline: tiledGroups("abcd"),
        local: client === "local" ? move : resize,
        peer: client === "local" ? resize : move,
        expected: tiledGroups("cdab", { outer: 1.2, second: 1.25 }),
      };
    }),
    ...["local", "peer"].map((client) => {
      // Tiling CD moves the floating AB split from frame 0 to frame 1.
      const tile = grouped("cdab", true, { x: 10 });
      const drag = grouped("abcd", false, { divider: 1.2 });
      return {
        scenario: "the " + client + " client tiles the other split",
        baseline: grouped("abcd", false),
        local: client === "local" ? tile : drag,
        peer: client === "local" ? drag : tile,
        expected: grouped("cdab", true, { second: 1.2, x: 10 }),
      };
    }),
    {
      scenario: "a replacement group brings its own divider",
      baseline: grouped("abcd", false),
      local: grouped("abcd", true),
      peer: grouped("efcd", false, { divider: 1.2 }),
      expected: grouped("efcd", true, { divider: 1.2 }),
    },
    {
      scenario: "both clients exchange panes while tiling the first group",
      baseline: grouped("abcd", false),
      local: grouped("acbd", true, { x: 55 }),
      peer: grouped("acbd", true, { font: 18 }),
      expected: grouped("acbd", true, { font: 18, x: 55 }),
    },
    {
      scenario: "one tab moves out of a group with a pending drag",
      baseline: grouped("abcd", true),
      // C moves to the first group on both clients. Its old frame
      // still holds D and has been dragged to the first frame's old x.
      local: grouped("acbd", false, { x: 10 }),
      peer: grouped("bcda", false),
      expected: grouped("acbd", false, { x: 10 }),
    },
  ])(
    "keeps the displayed layout through a watch and save when $scenario",
    ({ baseline, local, peer, expected }) => {
      const queue = new WorkspaceSessionPatchSequencer();
      const latest = { ...peer, soloedPaneId: "0.0" };
      let saved: WorkspaceSessionWorkspace = latest;
      const target: WorkspaceSessionPatchTarget = {
        async patch({ workspace }, base) {
          const edit = rebaseWorkspacePatch(base!, workspace!, latest);
          saved = { ...latest, ...edit, panels: latest.panels };
        },
      };
      queue.reset(target, baseline);
      queue.submit(target, local);
      expect(saved).toEqual({ ...expected, soloedPaneId: "0.0" });
      queue.reset(target, baseline);
      saved = latest;
      const first = queue.receiveLayout(peer, local) ?? local;
      expect(first).toEqual(expected);
      const second = queue.receiveLayout(latest, first)!;
      expect(second).toEqual({ ...expected, soloedPaneId: "0.0" });
      queue.submit(target, second);
      expect(saved).toEqual(second);
    },
  );

  it.each(["watch", "save"])(
    "follows a peer's second divider drag when both clients tile different groups (%s)",
    (timing) => {
      const remote = (divider: number) => grouped("abcd", true, { divider });
      const local = (second: number) =>
        grouped("cdab", true, { second, x: 10 });
      const latest = remote(1.5);
      let saved = latest;
      const target: WorkspaceSessionPatchTarget = {
        async patch({ workspace }, base) {
          const edit = rebaseWorkspacePatch(base!, workspace!, latest);
          saved = { ...latest, ...edit, panels: latest.panels };
        },
      };
      const queue = new WorkspaceSessionPatchSequencer();
      queue.reset(target, grouped("abcd", false));
      const first = queue.receiveLayout(remote(1.25), local(1))!;
      expect(first).toEqual(local(1.25));
      const current =
        timing === "watch"
          ? (queue.receiveLayout(latest, first) ?? first)
          : first;
      if (timing === "watch") expect(current).toEqual(local(1.5));
      queue.submit(target, current);
      expect(saved).toEqual(local(1.5));
    },
  );

  it.each(["horizontal", "vertical"] as const)(
    "saves the divider and font when a peer also tiles the last frame (%s)",
    (direction) => {
      const baseline = frames(null, 30);
      baseline.layout!.name = "Row";
      baseline.assignments = state().assignments;
      const local = row(1.25, 0.75);
      const peer = row(1, 1);
      const ours = local.layout!.root;
      const theirs = peer.layout!.root;
      if (ours.type !== "split" || theirs.type !== "split")
        throw new Error("expected splits");
      ours.children[0].node = { type: "leaf", fontSize: 18 };
      theirs.direction = direction;
      const target = {
        patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      expect(sequencer.receiveLayout(peer, local)).toBeNull();
      sequencer.submit(target, local);
      const [{ workspace }, base] = target.patch.mock.calls[0];
      expect({
        ...peer,
        ...rebaseWorkspacePatch(base!, workspace!, peer),
      }).toEqual(local);
    },
  );

  it.each([false, true])(
    "keeps a queued move when the save reply discards an automatic insertion (detached: %s)",
    async (detached) => {
      const original = row(1, 1);
      const added = {
        ...row(1, 1, 1),
        assignments: {
          "0": "pty:dev:1",
          "1": "surface:dev:3",
          "2": "pty:dev:2",
        },
      };
      const moved = {
        ...added,
        assignments: { ...original.assignments, "2": "surface:dev:3" },
      };
      const gate = deferred();
      let ui: WorkspaceSessionWorkspace = added;
      const onStored = vi.fn((stored: WorkspaceSessionWorkspace) => {
        ui = sequencer.receiveLayout(stored, ui) ?? ui;
      });
      const sequencer = new WorkspaceSessionPatchSequencer(
        (sent) =>
          sent === added ? { autoPlace: {}, settle: () => {} } : undefined,
        onStored,
      );
      const target = {
        current: detached ? () => added : undefined,
        patch: vi
          .fn<WorkspaceSessionPatchTarget["patch"]>()
          .mockImplementationOnce(async () => {
            await gate.promise;
            return row(2, 1);
          })
          .mockResolvedValue(undefined),
      };
      sequencer.reset(target, original);
      const save = sequencer.submit(target, ui);
      sequencer.markPlacementEdited();
      ui = moved;
      sequencer.submit(target, ui);
      if (detached) sequencer.finishAfterDrain();
      gate.resolve();
      await save;
      expect(onStored).toHaveBeenCalledTimes(detached ? 0 : 1);
      expect(ui.assignments).toEqual(moved.assignments);
      expect(target.patch.mock.calls[1][0].workspace?.assignments).toEqual(
        moved.assignments,
      );
      const [followUp, base] = target.patch.mock.calls[1];
      const stored = row(2, 1);
      const result = {
        ...stored,
        ...rebaseWorkspacePatch(base ?? {}, followUp.workspace!, stored),
      };
      expect(result.layout).toEqual(moved.layout);
      expect(result.assignments).toEqual(moved.assignments);
    },
  );

  it.each(["watch", "save"])(
    "keeps command settings with the winning panes after overlapping swaps on %s",
    (timing) => {
      const configured = (pane: number, left = 1) => {
        const workspace = row(left, 2 - left, 1, 1);
        const root = workspace.layout!.root;
        if (root.type !== "split") throw new Error("expected a row");
        root.children[pane].node = {
          type: "leaf",
          command: "top",
          fontSize: 18,
        };
        return workspace;
      };
      const baseline = {
        ...configured(0),
        assignments: { "0": "a", "1": "b", "2": "c", "3": "d" },
      };
      // Swapping two plain terminals only changes assignments. A peer
      // swaps a command into one of those panes and resizes the row.
      const local = {
        ...baseline,
        assignments: { ...baseline.assignments, "1": "c", "2": "b" },
      };
      const peer = {
        ...configured(1, 1.25),
        assignments: { ...baseline.assignments, "0": "b", "1": "a" },
      };
      const target = {
        patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      const expected = { ...local, layout: configured(0, 1.25).layout };
      if (timing === "save") {
        sequencer.submit(target, local);
        const [{ workspace }, base] = target.patch.mock.calls[0];
        expect({
          ...peer,
          ...rebaseWorkspacePatch(base!, workspace!, peer),
        }).toEqual(expected);
        return;
      }
      expect(sequencer.receiveLayout(peer, local)).toEqual(expected);
      // The peer changes the swap to A/D. Our pending B/C swap no
      // longer conflicts and must leave the command in its new pane.
      const moved = {
        ...configured(3, 1.25),
        assignments: { ...baseline.assignments, "0": "d", "3": "a" },
      };
      expect(sequencer.receiveLayout(moved, expected)).toEqual({
        ...moved,
        assignments: { ...local.assignments, "0": "d", "3": "a" },
      });
    },
  );

  it.each(["float", "tile"])(
    "keeps command settings with a peer swap during a local %s",
    (action) => {
      const pair = (floating: boolean, swapped: boolean) => {
        const workspace = floating ? frames(null, 30) : row(1, 1);
        const layout = workspace.layout!;
        layout.name = "Working";
        if (layout.root.type !== "split") throw new Error("expected a pair");
        layout.root.children[swapped ? 0 : 1].node = {
          type: "leaf",
          command: "top",
          fontSize: 18,
        };
        workspace.assignments = swapped
          ? { "0": "b", "1": "a" }
          : { "0": "a", "1": "b" };
        return workspace;
      };
      const floating = action === "float";
      const baseline = pair(!floating, false);
      const local = pair(floating, false);
      const peer = pair(!floating, true);
      const expected = pair(floating, true);
      const target = {
        patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      sequencer.submit(target, local);
      const [{ workspace }, base] = target.patch.mock.calls[0];
      expect({
        ...peer,
        ...rebaseWorkspacePatch(base!, workspace!, peer),
      }).toEqual(expected);
      expect(sequencer.receiveLayout(peer, local)).toEqual(expected);
    },
  );

  it.each([
    ["font", "row"],
    ["swap", "row"],
    ["swap and font", "row"],
    ["font", "floating"],
    ["swap", "floating"],
    ["swap and font", "floating"],
  ])(
    "keeps a terminal's font through a peer's %s edit and undo (%s)",
    (operation, mode) => {
      function scene(swapped: boolean, fontSize: number) {
        const workspace = mode === "row" ? row(1, 1) : frames(10, 30);
        const root = workspace.layout!.root;
        if (root.type !== "split") throw new Error("expected a row");
        root.children[swapped ? 1 : 0].node = { type: "leaf", fontSize };
        workspace.assignments = swapped
          ? { "0": "b", "1": "a" }
          : { "0": "a", "1": "b" };
        return workspace;
      }
      const baseline = scene(false, 14);
      const swapped = scene(true, operation === "swap and font" ? 16 : 14);
      const resized = scene(false, 18);
      const local = operation === "font" ? swapped : resized;
      const peer = operation === "font" ? resized : swapped;
      const target = {
        patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      sequencer.submit(target, local);
      const [{ workspace }, base] = target.patch.mock.calls[0];
      expect({
        ...peer,
        ...rebaseWorkspacePatch(base!, workspace!, peer),
      }).toEqual(scene(true, 18));
      expect(sequencer.receiveLayout(peer, local)).toEqual(scene(true, 18));
      // The peer can undo its edit before this client saves.
      sequencer.reset(target, baseline);
      const merged = sequencer.receiveLayout(peer, local)!;
      expect(merged).toEqual(scene(true, 18));
      expect(sequencer.receiveLayout(baseline, merged)).toEqual(local);
    },
  );

  it.each([
    { local: "bacd", peer: "bacd", merged: "bacd", peerFont: "a" },
    { local: "bacd", peer: "cbad", merged: "bacd", peerFont: "a" },
    { local: "bacd", peer: "abdc", merged: "badc", localFont: "d" },
    { local: "badc", peer: "abdc", merged: "badc", localFont: "d" },
  ])(
    "keeps font edits through concurrent swaps ($local and $peer)",
    (order) => {
      function scene(refs: string, edited?: string) {
        const workspace = frames(10, 25, 40, 55);
        const root = workspace.layout!.root;
        if (root.type !== "split") throw new Error("expected frames");
        // A resize can match the old occupant of the destination pane.
        const fonts: Record<string, number> = { a: 14, b: 24, c: 24, d: 20 };
        if (edited) fonts[edited] = 24;
        for (const [i, ref] of [...refs].entries())
          root.children[i].node = { type: "leaf", fontSize: fonts[ref] };
        workspace.assignments = Object.fromEntries(
          [...refs].map((ref, i) => [i, ref]),
        );
        return workspace;
      }
      const baseline = scene("abcd");
      const local = scene(order.local, order.localFont);
      const peer = scene(order.peer, order.peerFont);
      const expected = scene(order.merged, order.localFont ?? order.peerFont);
      let stored = peer;
      const target: WorkspaceSessionPatchTarget = {
        async patch({ workspace }, base) {
          const edit = rebaseWorkspacePatch(base!, workspace!, peer);
          stored = { ...peer, ...edit, panels: peer.panels };
        },
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      sequencer.submit(target, local);
      expect(stored).toEqual(expected);
      expect(sequencer.receiveLayout(peer, local) ?? local).toEqual(expected);
      // The watch can also arrive before our first write. The next save
      // must preserve the same settings the browser just displayed.
      sequencer.reset(target, baseline);
      stored = peer;
      const merged = sequencer.receiveLayout(peer, local) ?? local;
      expect(merged).toEqual(expected);
      sequencer.submit(target, merged);
      expect(stored).toEqual(expected);
    },
  );

  it.each([
    { timing: "watch", matching: "peer", original: 18, changed: 16 },
    { timing: "save", matching: "peer", original: 18, changed: 16 },
    { timing: "watch", matching: "local", original: 20, changed: 14 },
    { timing: "save", matching: "baseline", original: 18, changed: 20 },
    { timing: "watch", matching: "unchanged tree", original: 18, changed: 16 },
  ])(
    "keeps following a peer font edit after swaps with matching settings ($matching, $timing)",
    ({ timing, matching, original, changed }) => {
      const scene = (order: string, size: number, a = 16) => {
        const workspace = row(1, 1, 1);
        const root = workspace.layout!.root;
        if (root.type !== "split") throw new Error("expected a row");
        workspace.assignments = {};
        const fonts: Record<string, number> = { a, b: size, c: 20 };
        for (const [i, ref] of [...order].entries()) {
          workspace.assignments[i] = ref;
          root.children[i].node = { type: "leaf", fontSize: fonts[ref] };
        }
        return workspace;
      };
      const baseline = scene("abc", original);
      const local = scene("acb", original);
      const unchanged = matching === "unchanged tree";
      const peer = unchanged
        ? { ...baseline, assignments: { "0": "b", "1": "a", "2": "c" } }
        : scene("bca", changed);
      const latest = scene("abc", 15);
      let saved = latest;
      const target: WorkspaceSessionPatchTarget = {
        async patch({ workspace }, base) {
          saved = {
            ...latest,
            ...rebaseWorkspacePatch(base!, workspace!, latest),
            panels: latest.panels,
          };
        },
      };
      const queue = new WorkspaceSessionPatchSequencer();
      queue.reset(target, baseline);
      // A swap can leave the same fonts at every path while the terminals differ.
      const first = queue.receiveLayout(peer, local)!;
      expect(first).toEqual(scene("acb", changed, unchanged ? 18 : 16));
      const current =
        timing === "watch"
          ? (queue.receiveLayout(latest, first) ?? first)
          : first;
      if (timing === "watch") expect(current).toEqual(scene("acb", 15));
      queue.submit(target, current);
      expect(saved).toEqual(scene("acb", 15));
    },
  );

  it.each(["watch", "save"])(
    "keeps following a moved terminal's font after both clients tile windows (%s)",
    (timing) => {
      const scene = (tiled: string, fontSize: number) => {
        const local = tiled === "c";
        const workspace = local
          ? frames(null, 10, 30)
          : frames(tiled ? null : 10, 30, 50);
        const root = workspace.layout!.root;
        if (root.type !== "split") throw new Error("expected frames");
        const fonts: Record<string, number> = { a: 14, b: fontSize, c: 18 };
        for (const [i, ref] of [...(local ? "cab" : "abc")].entries()) {
          workspace.assignments[i] = ref;
          root.children[i].node = { type: "leaf", fontSize: fonts[ref] };
        }
        return workspace;
      };
      const latest = scene("a", 13);
      let saved = latest;
      const target: WorkspaceSessionPatchTarget = {
        async patch({ workspace }, base) {
          saved = {
            ...latest,
            ...rebaseWorkspacePatch(base!, workspace!, latest),
            panels: latest.panels,
          };
        },
      };
      const queue = new WorkspaceSessionPatchSequencer();
      queue.reset(target, scene("", 16));
      const first = queue.receiveLayout(scene("a", 14), scene("c", 16))!;
      expect(first).toEqual(scene("c", 14));
      const current =
        timing === "watch"
          ? (queue.receiveLayout(latest, first) ?? first)
          : first;
      if (timing === "watch") expect(current).toEqual(scene("c", 13));
      queue.submit(target, current);
      expect(saved).toEqual(scene("c", 13));
    },
  );

  it("keeps a pending swap when both clients tile and move a terminal into a group", () => {
    const scene = (order: string, fontSize: number, tiled = true) => {
      const workspace = frames(tiled ? null : 10, 30);
      const root = workspace.layout!.root;
      if (root.type !== "split") throw new Error("expected frames");
      workspace.assignments = {
        "0": order[0],
        "1.0": order[1],
        "1.1": order[2],
      };
      const leaf = (ref: string) => ({
        type: "leaf" as const,
        ...(ref === "a" ? { fontSize } : {}),
      });
      root.children[0].node = leaf(order[0]);
      root.children[1].node = {
        type: "split",
        direction: "tabs",
        children: [
          { node: leaf(order[1]), weight: 1 },
          { node: leaf(order[2]), weight: 1 },
        ],
      };
      return workspace;
    };
    const initial = scene("abc", 14, false);
    const local = scene("bac", 18);
    const peer = scene("cab", 12);
    const queue = new WorkspaceSessionPatchSequencer();
    queue.reset({ patch: vi.fn() }, initial);
    // Both clients moved A to the first tab. Its former frame remains a
    // single pane even though its new frame also contains another tab.
    const first = queue.receiveLayout(peer, local) ?? local;
    expect(first).toEqual(local);
    expect(queue.receiveLayout(scene("abc", 14), first) ?? first).toEqual(
      local,
    );
  });

  it.each(["single", "split"])(
    "keeps font edits when a terminal switches modes in a %s layout",
    (kind) => {
      const scene = (floating: boolean, fontSize: number) => {
        const single = kind === "single";
        const workspace = floating
          ? single
            ? frames(30)
            : frames(null, 30)
          : row(1, 1);
        const layout = workspace.layout!;
        layout.name = "Working";
        workspace.assignments = single ? { "0": "a" } : { "0": "a", "1": "b" };
        const leaf = { type: "leaf" as const, fontSize };
        if (single && !floating) layout.root = leaf;
        else if (layout.root.type === "split")
          layout.root.children[single ? 0 : 1].node = leaf;
        return workspace;
      };
      for (const floating of [true, false]) {
        const baseline = scene(floating, 14);
        const switched = scene(!floating, 14);
        const resized = scene(floating, 18);
        for (const [local, peer] of [
          [switched, resized],
          [resized, switched],
        ]) {
          const sequencer = new WorkspaceSessionPatchSequencer();
          sequencer.reset({ patch: vi.fn() }, baseline);
          expect(sequencer.receiveLayout(peer, local) ?? local).toEqual(
            scene(!floating, 18),
          );
        }
      }
    },
  );

  it("releases a divider the peer has matched while another stays pending", () => {
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset({ patch: vi.fn() }, row(1, 1, 1, 1));
    const local = row(1.5, 0.5, 0.75, 1.25);
    expect(sequencer.receiveLayout(row(1, 1, 0.75, 1.25), local)).toBeNull();
    expect(sequencer.receiveLayout(row(1, 1, 1, 1), local)).toEqual(
      row(1.5, 0.5, 1, 1),
    );
  });

  it("writes the original resize with independent peer weights already applied", () => {
    const target = { patch: vi.fn(async () => {}) };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, row(1, 1, 1, 1, 1));
    const local = row(1.5, 0.5, 1, 1, 1);
    const peer = row(1, 0.75, 1.25, 0.75, 1.25);
    const merged = sequencer.receiveLayout(peer, local);
    expect(merged?.layout).toEqual(row(1.5, 0.5, 1, 0.75, 1.25).layout);
    sequencer.submit(target, merged!);
    expect(target.patch).toHaveBeenCalledExactlyOnceWith(
      { workspace: { layout: merged!.layout } },
      { layout: row(1, 1, 1, 0.75, 1.25).layout },
    );
  });

  it.each(["unsent", "queued"])(
    "keeps a temporary overlapping drag out of a pending divider resize (%s)",
    async (timing) => {
      const baseline = row(1, 1, 1, 1);
      const local = row(1.5, 0.5, 1, 1);
      const gate = deferred();
      const target = { patch: vi.fn(() => gate.promise) };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      if (timing === "queued") {
        local.panels.debugOpen = true;
        sequencer.submit(target, { ...baseline, panels: local.panels });
        sequencer.submit(target, local);
      }

      // The middle divider overlaps our left one. The peer resets it
      // and then drags the independent right divider before we write.
      expect(sequencer.receiveLayout(row(1, 0.75, 1.25, 1), local)).toBeNull();
      const peer = row(1, 1, 0.75, 1.25);
      const merged = sequencer.receiveLayout(peer, local);
      expect(merged?.layout).toEqual(row(1.5, 0.5, 0.75, 1.25).layout);
      if (timing === "unsent") sequencer.submit(target, merged!);
      gate.resolve();
      await gate.promise;
      expect(target.patch).toHaveBeenLastCalledWith(
        { workspace: { layout: merged!.layout } },
        { layout: peer.layout },
      );
    },
  );

  it.each([
    {
      edit: "assignment",
      initial: {
        ...row(1, 1, 1, 1),
        assignments: { "0": "a", "1": "b", "2": "c", "3": "d" },
      },
      queued: { assignments: { "0": "x", "1": "b", "2": "c", "3": "d" } },
      live: { assignments: { "0": "x", "1": "b", "2": "y", "3": "d" } },
      conflict: { assignments: { "0": "a", "1": "b", "2": "d", "3": "c" } },
      latest: { assignments: { "0": "x", "1": "b", "2": "c", "3": "w" } },
      expected: { assignments: { "0": "x", "1": "b", "2": "y", "3": "w" } },
    },
    {
      edit: "resize",
      initial: row(1, 1, 1, 1, 1, 1),
      queued: { layout: row(1.5, 0.5, 1, 1, 1, 1).layout },
      live: { layout: row(1.5, 0.5, 1.5, 0.5, 1, 1).layout },
      conflict: { layout: row(1, 1, 1, 0.75, 1.25, 1).layout },
      latest: { layout: row(1.5, 0.5, 1, 1, 0.75, 1.25).layout },
      expected: { layout: row(1.5, 0.5, 1.5, 0.5, 0.75, 1.25).layout },
    },
  ])(
    "keeps a temporary conflict out of an unsent $edit when an earlier save drains",
    async ({ initial, queued, live, conflict, latest, expected }) => {
      const gate = deferred();
      const target = {
        patch: vi.fn(async () => {}).mockReturnValueOnce(gate.promise),
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, initial);

      // The panel save holds one edit in the queue. A second edit is
      // already on screen but still waiting for its save timer.
      const editing = {
        ...initial,
        panels: { ...initial.panels, debugOpen: true },
      };
      const current = { ...editing, ...live };
      sequencer.submit(target, editing);
      sequencer.submit(target, { ...editing, ...queued });
      expect(
        sequencer.receiveLayout({ ...editing, ...conflict }, current),
      ).toBeNull();
      gate.resolve();
      await gate.promise;
      expect(target.patch).toHaveBeenCalledTimes(2);

      // The peer undoes the conflict and changes a neighboring pane.
      // Only the second local edit is still pending.
      expect(
        sequencer.receiveLayout({ ...editing, ...latest }, current),
      ).toEqual({ ...editing, ...expected });
    },
  );

  it.each(["watch", "save"])(
    "keeps both pending resizes after a peer matches the new split direction on %s",
    (timing) => {
      const nested = (
        direction: "horizontal" | "vertical",
        outer: number,
        inner: number,
      ): WorkspaceSessionWorkspace => {
        const layout = row(outer, 2 - outer).layout!;
        if (layout.root.type !== "split") throw new Error("expected a row");
        layout.root.direction = direction;
        layout.root.children[0].node = row(inner, 2 - inner).layout!.root;
        return {
          ...state(),
          layout,
          assignments: { "0.0": "a", "0.1": "b", "1": "c" },
        };
      };
      const target = {
        patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, nested("horizontal", 1, 1));
      const local = nested("vertical", 1.25, 1.5);
      const peer = nested("vertical", 1, 1);
      expect(sequencer.receiveLayout(peer, local)).toBeNull();

      // The peer changed only the direction. An unrelated solo toggle
      // must not acknowledge either of our two divider drags.
      const latest = { ...peer, soloedPaneId: "1" };
      if (timing === "watch") {
        expect(sequencer.receiveLayout(latest, local)).toEqual({
          ...local,
          soloedPaneId: "1",
        });
      } else {
        sequencer.submit(target, local);
        const [{ workspace }, base] = target.patch.mock.calls[0];
        expect(rebaseWorkspacePatch(base!, workspace!, latest).layout).toEqual(
          local.layout,
        );
      }
    },
  );

  it("merges nested resizes while a newer local drag position is queued", async () => {
    const split = (
      outer: number,
      inner: number,
    ): WorkspaceSessionWorkspace => ({
      ...state(),
      assignments: { "0.0": "pty:dev:1", "0.1": "pty:dev:2", "1": "pty:dev:3" },
      layout: {
        name: "Nested",
        root: {
          type: "split",
          direction: "horizontal",
          children: [
            {
              weight: outer,
              node: {
                type: "split",
                direction: "vertical",
                children: [
                  { node: { type: "leaf" }, weight: inner },
                  { node: { type: "leaf" }, weight: 1 },
                ],
              },
            },
            { node: { type: "leaf" }, weight: 1 },
          ],
        },
      },
    });
    const gate = deferred();
    const target = { patch: vi.fn(() => gate.promise) };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, split(1, 1));
    sequencer.submit(target, split(2, 1));
    const latest = split(3, 1);
    sequencer.submit(target, latest);
    const saved = split(2, 4);
    expect(sequencer.receiveLayout(saved, latest)).toEqual(split(3, 4));
    gate.resolve();
    await gate.promise;
    expect(target.patch).toHaveBeenNthCalledWith(
      2,
      { workspace: { layout: split(3, 4).layout } },
      { layout: saved.layout },
    );
  });

  it.each(["unsent", "queued"])(
    "keeps a temporary peer swap out of a pending assignment edit (%s)",
    async (timing) => {
      const baseline = state();
      const gate = deferred();
      const target = { patch: vi.fn(() => gate.promise) };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      const editing = {
        ...baseline,
        panels: { ...baseline.panels, debugOpen: timing === "queued" },
      };
      const local = {
        ...editing,
        assignments: { "0": "pty:dev:3", "1": "pty:dev:2" },
      };
      if (timing === "queued") {
        sequencer.submit(target, editing);
        sequencer.submit(target, local);
      }

      const swap = {
        ...baseline,
        assignments: { "0": "pty:dev:2", "1": "pty:dev:1" },
      };
      expect(sequencer.receiveLayout(swap, local)).toBeNull();
      // The local replacement only touched pane 0. A second watch update
      // before the write starts should still be able to change pane 1.
      const peer = {
        ...baseline,
        assignments: { "0": "pty:dev:1", "1": "pty:dev:4" },
      };
      const expected = {
        ...editing,
        assignments: { "0": "pty:dev:3", "1": "pty:dev:4" },
      };
      const merged = sequencer.receiveLayout(peer, structuredClone(local));
      expect(merged).toEqual(expected);
      if (timing === "unsent") sequencer.submit(target, merged!);
      gate.resolve();
      await gate.promise;
      expect(target.patch).toHaveBeenLastCalledWith(
        { workspace: { assignments: expected.assignments } },
        { layout: baseline.layout, assignments: peer.assignments },
      );
    },
  );

  it.each(["watch", "save"])(
    "keeps a peer's temporary occupant when it moves to an independent pane before the next %s",
    (timing) => {
      const baseline = { ...row(1, 1), assignments: { "0": "a", "1": "b" } };
      const local = { ...baseline, assignments: { "0": "x", "1": "b" } };
      const target = {
        patch: vi.fn<WorkspaceSessionPatchTarget["patch"]>(async () => {}),
      };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);

      // Both clients replace a. We never owned y, so a later move of y
      // to pane 1 cannot make pane 1 part of our replacement.
      const first = { ...baseline, assignments: { "0": "y", "1": "b" } };
      expect(sequencer.receiveLayout(first, local)).toBeNull();
      const latest = { ...baseline, assignments: { "0": "a", "1": "y" } };
      const expected = { "0": "x", "1": "y" };
      if (timing === "watch") {
        expect(sequencer.receiveLayout(latest, local)?.assignments).toEqual(
          expected,
        );
      } else {
        sequencer.submit(target, local);
        const [{ workspace }, base] = target.patch.mock.calls[0];
        expect(
          rebaseWorkspacePatch(base!, workspace!, latest).assignments,
        ).toEqual(expected);
      }
    },
  );

  it("keeps both sides of a pending swap when a peer matches just one side", () => {
    const baseline = {
      ...row(1, 1, 1),
      assignments: { "0": "a", "1": "b", "2": "c" },
    };
    const local = {
      ...baseline,
      assignments: { "0": "b", "1": "a", "2": "c" },
    };
    const target = { patch: vi.fn(async () => {}) };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);

    // The peer also moved b into pane 0, but replaced a with x.
    const partial = {
      ...baseline,
      assignments: { "0": "b", "1": "x", "2": "c" },
    };
    expect(sequencer.receiveLayout(partial, local)).toBeNull();

    // Changing that pane again cannot split the swap. Pane 2 is independent.
    const peer = { ...baseline, assignments: { "0": "y", "1": "x", "2": "z" } };
    const merged = sequencer.receiveLayout(peer, local)!;
    expect(merged.assignments).toEqual({ "0": "b", "1": "a", "2": "z" });
    sequencer.submit(target, merged);
    expect(target.patch).toHaveBeenCalledExactlyOnceWith(
      { workspace: { assignments: merged.assignments } },
      {
        layout: baseline.layout,
        assignments: { ...baseline.assignments, "2": "z" },
      },
    );
  });

  it("releases a matched assignment while a peer swap still conflicts elsewhere", () => {
    const baseline = {
      ...row(1, 1, 1),
      assignments: { "0": "a", "1": "b", "2": "c" },
    };
    const local = {
      ...baseline,
      assignments: { "0": "x", "1": "b", "2": "y" },
    };
    const swapped = {
      ...baseline,
      assignments: { "0": "b", "1": "a", "2": "y" },
    };
    const target = { patch: vi.fn(async () => {}) };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);
    expect(sequencer.receiveLayout(swapped, local)).toBeNull();

    // Both clients chose y. The peer can now replace it without the
    // pending replacement of a in pane 0 writing y back over that change.
    const peer = {
      ...baseline,
      assignments: { ...swapped.assignments, "2": "z" },
    };
    const merged = sequencer.receiveLayout(peer, local)!;
    expect(merged?.assignments).toEqual({ ...local.assignments, "2": "z" });
    sequencer.submit(target, merged);
    expect(target.patch).toHaveBeenCalledExactlyOnceWith(
      { workspace: { assignments: merged.assignments } },
      {
        layout: baseline.layout,
        assignments: { ...baseline.assignments, "2": "z" },
      },
    );
  });

  it("keeps a peer swap out of the write when another local pane changes", () => {
    const baseline = state();
    const local = {
      ...baseline,
      assignments: { "0": "pty:dev:3", "1": "pty:dev:2" },
    };
    const swap = {
      ...baseline,
      assignments: { "0": "pty:dev:2", "1": "pty:dev:1", "2": "pty:dev:4" },
    };
    const target = { patch: vi.fn(async () => {}) };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);
    const merged = sequencer.receiveLayout(swap, local)!;
    expect(merged.assignments).toEqual({
      ...local.assignments,
      "2": "pty:dev:4",
    });
    const assignments = { ...merged.assignments, "2": "pty:dev:5" };
    sequencer.submit(target, { ...merged, assignments });
    expect(target.patch).toHaveBeenCalledExactlyOnceWith(
      { workspace: { assignments } },
      {
        layout: baseline.layout,
        assignments: { ...baseline.assignments, "2": "pty:dev:4" },
      },
    );
  });

  it("does not turn a temporary peer swap into a second local edit", async () => {
    const baseline = state();
    const local = {
      ...baseline,
      assignments: { "0": "pty:dev:3", "1": "pty:dev:2" },
    };
    const gate = deferred();
    const target = { patch: vi.fn(() => gate.promise) };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);
    sequencer.submit(target, local);

    // The local replacement conflicts with the swap, so both panes keep
    // their local occupants until the store sees the peer's next edit.
    const swapped = {
      ...baseline,
      assignments: { "0": "pty:dev:2", "1": "pty:dev:1" },
    };
    expect(sequencer.receiveLayout(swapped, local)).toBeNull();
    // The peer then replaces both occupants before the CAS. Only pane 0
    // was edited here, so the committed result includes the peer's pane 1.
    const saved = {
      ...baseline,
      assignments: { "0": "pty:dev:3", "1": "pty:dev:4" },
    };
    expect(sequencer.receiveLayout(saved, local)).toEqual(saved);
    gate.resolve();
    await gate.promise;
    sequencer.submit(target, saved);
    expect(target.patch).toHaveBeenCalledTimes(1);
  });

  it.each(["before", "during"])(
    "keeps a peer swap %s a failed write out of the next edit",
    async (timing) => {
      const baseline = row(1, 1, 1);
      const local = {
        ...baseline,
        assignments: { ...baseline.assignments, "0": "pty:dev:3" },
      };
      const swapped = {
        ...baseline,
        assignments: { "0": "pty:dev:2", "1": "pty:dev:1" },
      };
      const gate = deferred();
      const target = { patch: vi.fn(() => gate.promise) };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      if (timing === "before")
        expect(sequencer.receiveLayout(swapped, local)).toBeNull();
      sequencer.submit(target, local);
      if (timing === "during")
        expect(sequencer.receiveLayout(swapped, local)).toBeNull();
      gate.reject(new Error("offline"));
      await expect(gate.promise).rejects.toThrow("offline");
      expect(target.patch).toHaveBeenCalledTimes(1);

      // Only pane 0 changed locally. The peer can still replace pane 1.
      const peer = {
        ...baseline,
        assignments: { "0": "pty:dev:1", "1": "pty:dev:4" },
      };
      expect(sequencer.receiveLayout(peer, local)?.assignments).toEqual({
        "0": "pty:dev:3",
        "1": "pty:dev:4",
      });
    },
  );

  it("retries only the original divider drag when a later panel edit is queued", async () => {
    const baseline = row(1, 1, 1, 1);
    const local = row(1.5, 0.5, 1, 1);
    const gate = deferred();
    const target = {
      patch: vi.fn(async () => {}).mockReturnValueOnce(gate.promise),
    };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);
    sequencer.submit(target, local);
    expect(sequencer.receiveLayout(row(1, 0.75, 1.25, 1), local)).toBeNull();
    sequencer.submit(target, {
      ...local,
      panels: { ...local.panels, debugOpen: true },
    });
    gate.reject(new Error("conflict"));
    await expect(gate.promise).rejects.toThrow("conflict");
    expect(target.patch).toHaveBeenNthCalledWith(
      2,
      { workspace: { layout: local.layout, panels: { debugOpen: true } } },
      { layout: baseline.layout },
    );
  });

  it("recovers both assignment edits when a peer swaps panes during a failed write", async () => {
    const baseline = {
      ...row(1, 1, 1, 1),
      assignments: { "0": "a", "1": "b", "2": "c", "3": "d" },
    };
    const first = {
      ...baseline,
      assignments: { ...baseline.assignments, "0": "x" },
    };
    const second = {
      ...first,
      assignments: { ...first.assignments, "2": "y" },
    };
    const gate = deferred();
    const target = {
      patch: vi.fn(async () => {}).mockReturnValueOnce(gate.promise),
    };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);
    sequencer.submit(target, first);
    sequencer.submit(target, second);
    const swapped = {
      ...baseline,
      assignments: { "0": "b", "1": "a", "2": "d", "3": "c" },
    };
    expect(sequencer.receiveLayout(swapped, second)).toBeNull();
    gate.reject(new Error("conflict"));
    await expect(gate.promise).rejects.toThrow("conflict");
    expect(target.patch).toHaveBeenNthCalledWith(
      2,
      { workspace: { assignments: second.assignments } },
      { layout: baseline.layout, assignments: baseline.assignments },
    );
  });

  it("adopts a later peer assignment after the local echo but before the write resolves", async () => {
    const baseline = state();
    const local = { ...baseline, assignments: { "0": "pty:dev:3" } };
    const peer = { ...baseline, assignments: { "0": "pty:dev:4" } };
    const gate = deferred();
    const target = { patch: vi.fn(() => gate.promise) };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);
    sequencer.submit(target, local);
    expect(sequencer.receiveLayout(local, local)).toBeNull();
    expect(sequencer.receiveLayout(peer, local)).toEqual(peer);
    gate.resolve();
    await gate.promise;
    sequencer.submit(target, peer);
    expect(target.patch).toHaveBeenCalledTimes(1);
  });

  it.each(["unsent", "queued", "in flight"])(
    "adopts a peer split as a whole during a stale %s resize",
    async (timing) => {
      const split = (weight: number): WorkspaceSessionWorkspace => ({
        ...state(),
        layout: {
          name: "Working",
          root: {
            type: "split",
            direction: "horizontal",
            children: [
              { node: { type: "leaf" }, weight },
              { node: { type: "leaf" }, weight: 1 },
            ],
          },
        },
      });
      const baseline = split(1);
      const local = split(2);
      const peer = split(1);
      if (peer.layout?.root.type !== "split") throw new Error("expected split");
      peer.layout.root.children[0].node = {
        type: "split",
        direction: "vertical",
        children: [
          { node: { type: "leaf" }, weight: 1 },
          { node: { type: "leaf" }, weight: 1 },
        ],
      };
      peer.assignments = {
        "0.0": "pty:dev:1",
        "0.1": "pty:dev:3",
        "1": "pty:dev:2",
      };
      const gate = deferred();
      const target = { patch: vi.fn(() => gate.promise) };
      const sequencer = new WorkspaceSessionPatchSequencer();
      sequencer.reset(target, baseline);
      if (timing === "queued") sequencer.submit(target, split(1.5));
      if (timing !== "unsent") sequencer.submit(target, local);
      const merged = sequencer.receiveLayout(peer, local);
      expect(merged).toEqual(peer);
      gate.resolve();
      await gate.promise;
      sequencer.submit(target, merged!);
      expect(target.patch).toHaveBeenCalledTimes(timing === "unsent" ? 0 : 1);
    },
  );

  it("keeps a local collapse together when a peer changes the old pane assignments", () => {
    const baseline = state();
    baseline.layout = {
      name: "Split",
      root: {
        type: "split",
        direction: "vertical",
        children: [
          { node: { type: "leaf" }, weight: 1 },
          { node: { type: "leaf" }, weight: 1 },
        ],
      },
    };
    const local: WorkspaceSessionWorkspace = {
      ...baseline,
      layout: { name: "Single", root: { type: "leaf" } },
      assignments: { "0": "pty:dev:1" },
    };
    const peer = {
      ...baseline,
      soloedPaneId: "1",
      assignments: { "0": "pty:dev:2", "1": "pty:dev:1" },
    };
    const target = { patch: vi.fn(async () => {}) };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);
    expect(sequencer.receiveLayout(peer, local)).toBeNull();
    sequencer.submit(target, local);
    expect(target.patch).toHaveBeenCalledExactlyOnceWith({
      workspace: {
        layout: local.layout,
        assignments: local.assignments,
        soloedPaneId: null,
      },
    });
  });

  it("serializes same-field changes so an older CAS cannot land last", async () => {
    const baseline = state();
    const first = state();
    first.panels.debugOpen = true;
    const latest = state();
    latest.panels.debugOpen = false;
    const gates = [deferred(), deferred()];
    const calls: unknown[] = [];
    let active = 0;
    let maxActive = 0;
    const target = {
      patch: (patch: unknown) => {
        calls.push(patch);
        active++;
        maxActive = Math.max(maxActive, active);
        return gates[calls.length - 1]!.promise.finally(() => active--);
      },
    };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);

    sequencer.submit(target, first);
    sequencer.submit(target, latest);
    expect(calls).toHaveLength(1);

    gates[0]!.resolve();
    await gates[0]!.promise;
    await vi.waitFor(() =>
      expect(calls).toEqual([
        { workspace: { panels: { debugOpen: true } } },
        { workspace: { panels: { debugOpen: false } } },
      ]),
    );
    expect(maxActive).toBe(1);

    gates[1]!.resolve();
    await gates[1]!.promise;
    sequencer.dispose();
  });

  it("coalesces a newer UI state after a stale patch failure", async () => {
    const baseline = state();
    const first = state();
    first.panels.leftOpen = true;
    const latest = state();
    latest.panels.previewOpen = false;
    const gates = [deferred(), deferred()];
    const calls: unknown[] = [];
    const target = {
      patch: (patch: unknown) => {
        calls.push(patch);
        return gates[calls.length - 1]!.promise;
      },
    };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, baseline);
    sequencer.submit(target, first);
    sequencer.submit(target, latest);

    gates[0]!.reject(new Error("stale conflict"));
    await expect(gates[0]!.promise).rejects.toThrow("stale conflict");
    await vi.waitFor(() =>
      expect(calls).toEqual([
        { workspace: { panels: { leftOpen: true } } },
        { workspace: { panels: { previewOpen: false } } },
      ]),
    );

    gates[1]!.resolve();
    await gates[1]!.promise;
    sequencer.dispose();
  });

  it("retains the stored baseline while restoration stages user edits", async () => {
    const stored = state();
    const edited = state();
    edited.panels.leftOpen = true;
    const calls: unknown[] = [];
    const target = {
      patch: async (patch: unknown) => {
        calls.push(patch);
      },
    };
    const sequencer = new WorkspaceSessionPatchSequencer();

    sequencer.stage(target, stored, stored);
    sequencer.stage(target, stored, edited);
    expect(calls).toEqual([]);
    sequencer.submit(target, edited);
    await vi.waitFor(() =>
      expect(calls).toEqual([{ workspace: { panels: { leftOpen: true } } }]),
    );
    sequencer.dispose();
  });

  it("drains a newer snapshot after unmount instead of abandoning it", async () => {
    const stored = state();
    const first = state();
    first.panels.leftOpen = true;
    const latest = state();
    latest.panels.leftOpen = true;
    latest.panels.debugOpen = true;
    const gates = [deferred(), deferred()];
    const calls: unknown[] = [];
    const target = {
      patch: (patch: unknown) => {
        calls.push(patch);
        return gates[calls.length - 1]!.promise;
      },
    };
    const sequencer = new WorkspaceSessionPatchSequencer();
    sequencer.reset(target, stored);
    sequencer.submit(target, first);
    sequencer.submit(target, latest);
    sequencer.finishAfterDrain();

    gates[0]!.resolve();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({
      workspace: { panels: { debugOpen: true } },
    });
    gates[1]!.resolve();
    await gates[1]!.promise;
  });
});
