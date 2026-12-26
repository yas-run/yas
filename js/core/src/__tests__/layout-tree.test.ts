import type { LayoutNode } from "@yas-run/core/layout";
import { describe, it, expect } from "vitest";
import {
  enumeratePanes,
  assignSessionsToPanes,
  carryAssignmentsToPanes,
  assignmentsAfterDrop,
  buildCandidateOrder,
  reconcileAssignments,
  adjustWeights,
  surfaceAssignment,
  parseSurfaceAssignment,
  editorAssignment,
  webAssignment,
} from "../layout/tree";
import type { LayoutSplit, LayoutLeaf } from "../layout/model";

describe("enumeratePanes", () => {
  it("returns single pane for a leaf", () => {
    const root: LayoutNode = { type: "leaf" };
    const panes = enumeratePanes(root);
    expect(panes).toHaveLength(1);
    expect(panes[0].id).toBe("0");
    expect(panes[0].leaf.type).toBe("leaf");
  });

  it("returns panes with dot-separated IDs for a split", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    expect(panes).toHaveLength(2);
    expect(panes[0].id).toBe("0");
    expect(panes[1].id).toBe("1");
  });

  it("generates nested IDs for deep splits", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        {
          node: {
            type: "split",
            direction: "vertical",
            children: [
              { node: { type: "leaf" }, weight: 1 },
              { node: { type: "leaf" }, weight: 1 },
            ],
          },
          weight: 1,
        },
      ],
    };
    const panes = enumeratePanes(root);
    expect(panes).toHaveLength(3);
    expect(panes[0].id).toBe("0");
    expect(panes[1].id).toBe("1.0");
    expect(panes[2].id).toBe("1.1");
  });

  it("handles grid layout", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "vertical",
      children: [
        {
          node: {
            type: "split",
            direction: "horizontal",
            children: [
              { node: { type: "leaf" }, weight: 1 },
              { node: { type: "leaf" }, weight: 1 },
            ],
          },
          weight: 1,
        },
        {
          node: {
            type: "split",
            direction: "horizontal",
            children: [
              { node: { type: "leaf" }, weight: 1 },
              { node: { type: "leaf" }, weight: 1 },
            ],
          },
          weight: 1,
        },
      ],
    };
    const panes = enumeratePanes(root);
    expect(panes).toHaveLength(4);
    expect(panes.map((p) => p.id)).toEqual(["0.0", "0.1", "1.0", "1.1"]);
  });
});

describe("surface assignments", () => {
  it("round-trips opaque surface handles across the entire u64 range", () => {
    const value = surfaceAssignment(
      "remote:unicode-界",
      0xffff_ffff_ffff_ffffn,
    );
    expect(value).toBe("surface:remote:unicode-界:18446744073709551615");
    expect(parseSurfaceAssignment(value)).toEqual({
      connectionId: "remote:unicode-界",
      surfaceId: 0xffff_ffff_ffff_ffffn,
    });
  });

  it("rejects zero, overflow, signs, and padded overflow", () => {
    expect(parseSurfaceAssignment("surface:local:0")).toBeNull();
    expect(parseSurfaceAssignment("surface:local:-1")).toBeNull();
    expect(parseSurfaceAssignment("surface:local:+1")).toBeNull();
    expect(
      parseSurfaceAssignment("surface:local:18446744073709551616"),
    ).toBeNull();
    expect(
      parseSurfaceAssignment("surface:local:018446744073709551615"),
    ).toBeNull();
  });
});

describe("assignSessionsToPanes", () => {
  it("assigns sessions in order", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    const result = assignSessionsToPanes(panes, ["s1", "s2"]);
    expect(result.assignments["0"]).toBe("s1");
    expect(result.assignments["1"]).toBe("s2");
  });

  it("assigns null when sessions run out", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    const result = assignSessionsToPanes(panes, ["s1"]);
    expect(result.assignments["0"]).toBe("s1");
    expect(result.assignments["1"]).toBeNull();
    expect(result.assignments["2"]).toBeNull();
  });

  it("skips panes with commands", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf", command: "htop" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    const result = assignSessionsToPanes(panes, ["s1"]);
    expect(result.assignments["0"]).toBeNull();
    expect(result.assignments["1"]).toBe("s1");
  });

  it("handles zero sessions", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    const result = assignSessionsToPanes(panes, []);
    expect(result.assignments["0"]).toBeNull();
    expect(result.assignments["1"]).toBeNull();
  });
});

describe("carryAssignmentsToPanes", () => {
  it("leaves added panes empty instead of filling them with other live sessions", () => {
    const currentPanes = enumeratePanes({
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    } as LayoutNode);
    const nextPanes = enumeratePanes({
      type: "split",
      direction: "vertical",
      children: [
        {
          node: {
            type: "split",
            direction: "horizontal",
            children: [
              { node: { type: "leaf" }, weight: 1 },
              { node: { type: "leaf" }, weight: 1 },
            ],
          },
          weight: 1,
        },
        {
          node: {
            type: "split",
            direction: "horizontal",
            children: [
              { node: { type: "leaf" }, weight: 1 },
              { node: { type: "leaf" }, weight: 1 },
            ],
          },
          weight: 1,
        },
      ],
    } as LayoutNode);
    const editor = editorAssignment("local", "/src/main.ts");

    const result = carryAssignmentsToPanes({
      currentPanes,
      nextPanes,
      previous: { assignments: { "0": "session-1", "1": editor } },
      liveSessionIds: ["session-1", "session-2", "session-3"],
    });

    expect(result.assignments).toEqual({
      "0.0": "session-1",
      "0.1": editor,
      "1.0": null,
      "1.1": null,
    });
  });

  it("carries every content kind across a layout change", () => {
    const currentPanes = enumeratePanes({
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    } as LayoutNode);
    const nextPanes = enumeratePanes({
      type: "split",
      direction: "vertical",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    } as LayoutNode);
    const surface = surfaceAssignment("local", 7n);
    const editor = editorAssignment("local", "/src/main.ts");
    const web = webAssignment("local", "http://localhost:3000");

    const result = carryAssignmentsToPanes({
      currentPanes,
      nextPanes,
      previous: {
        assignments: { "0": surface, "1": editor, "2": web },
      },
      liveSessionIds: [],
    });

    expect(result.assignments).toEqual({
      "0": surface,
      "1": editor,
      "2": web,
    });
  });

  it("reserves only one slot for duplicate unresolved references", () => {
    const currentPanes = enumeratePanes({
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    });
    const ref = "terminal:offline:7";
    const result = carryAssignmentsToPanes({
      currentPanes,
      nextPanes: currentPanes.slice(0, 2),
      previous: { assignments: { "0": null, "1": null, "2": "session-1" } },
      stableRefs: { "0": ref, "1": ref, "2": "terminal:local:1" },
      liveSessionIds: ["session-1"],
    });

    expect(result.stableRefs).toEqual({ "0": ref, "1": "terminal:local:1" });
    expect(result.assignments).toEqual({ "0": null, "1": "session-1" });
  });

  it("collapses duplicate restored windows to one owner", () => {
    const currentPanes = enumeratePanes({
      type: "split",
      direction: "workspace",
      children: [
        {
          node: { type: "leaf" },
          weight: 1,
          rect: { x: 6, y: 6, width: 58, height: 58 },
        },
        {
          node: { type: "leaf" },
          weight: 1,
          rect: { x: 10, y: 10, width: 58, height: 58 },
        },
        {
          node: { type: "leaf" },
          weight: 1,
          rect: { x: 14, y: 14, width: 58, height: 58 },
        },
      ],
    } as LayoutNode);
    const nextPanes = enumeratePanes({
      type: "split",
      direction: "workspace",
      children: [
        {
          node: { type: "leaf" },
          weight: 1,
          rect: { x: 6, y: 6, width: 58, height: 58 },
        },
        {
          node: { type: "leaf" },
          weight: 1,
          rect: { x: 10, y: 10, width: 58, height: 58 },
        },
        {
          node: { type: "leaf" },
          weight: 1,
          rect: { x: 14, y: 14, width: 58, height: 58 },
        },
      ],
    } as LayoutNode);
    const surface = surfaceAssignment("local", 7n);

    const result = carryAssignmentsToPanes({
      currentPanes,
      nextPanes,
      previous: {
        assignments: { "0": surface, "1": surface, "2": "session-1" },
      },
      liveSessionIds: ["session-1"],
    });

    expect(result.assignments).toEqual({
      "0": surface,
      "1": "session-1",
      "2": null,
    });
  });
});

describe("buildCandidateOrder", () => {
  it("puts focused session first", () => {
    const order = buildCandidateOrder({
      liveSessionIds: ["a", "b", "c"],
      focusedSessionId: "b",
    });
    expect(order[0]).toBe("b");
    expect(order).toContain("a");
    expect(order).toContain("c");
  });

  it("deduplicates across sources", () => {
    const order = buildCandidateOrder({
      liveSessionIds: ["a", "b"],
      focusedSessionId: "a",
      currentAssignedInPaneOrder: ["a", "b"],
      lruSessionIds: ["b", "a"],
    });
    expect(order).toEqual(["a", "b"]);
  });

  it("excludes focused session if not live", () => {
    const order = buildCandidateOrder({
      liveSessionIds: ["a"],
      focusedSessionId: "dead",
    });
    expect(order).toEqual(["a"]);
  });

  it("returns empty for empty inputs", () => {
    const order = buildCandidateOrder({
      liveSessionIds: [],
      focusedSessionId: null,
    });
    expect(order).toEqual([]);
  });

  it("preserves LRU order after focused and current", () => {
    const order = buildCandidateOrder({
      liveSessionIds: ["a", "b", "c", "d"],
      focusedSessionId: null,
      currentAssignedInPaneOrder: ["c"],
      lruSessionIds: ["d", "b"],
    });
    expect(order).toEqual(["c", "d", "b", "a"]);
  });
});

describe("assignmentsAfterDrop", () => {
  const PANES = ["0", "1", "2"];

  it("opens into the target when the drag has no source pane", () => {
    const next = assignmentsAfterDrop(
      { "0": "s1", "1": "s2", "2": null },
      "editor:c1:/x",
      "2",
      undefined,
      PANES,
    );
    expect(next).toEqual({ "0": "s1", "1": "s2", "2": "editor:c1:/x" });
  });

  it("swaps with the source pane: a pane drag is a move, not a copy", () => {
    const next = assignmentsAfterDrop(
      { "0": "surface:c1:7", "1": "s2" },
      "surface:c1:7",
      "1",
      "0",
      PANES,
    );
    expect(next).toEqual({ "0": "s2", "1": "surface:c1:7" });
  });

  it("moves onto an empty pane, leaving the source empty", () => {
    const next = assignmentsAfterDrop(
      { "0": "surface:c1:7", "1": null },
      "surface:c1:7",
      "1",
      "0",
      PANES,
    );
    expect(next).toEqual({ "0": null, "1": "surface:c1:7" });
  });

  it("recovers a surface source when the drop loses its source marker", () => {
    const next = assignmentsAfterDrop(
      { "0": "surface:c1:7", "1": "s2" },
      "surface:c1:7",
      "1",
      undefined,
      PANES,
    );
    expect(next).toEqual({ "0": "s2", "1": "surface:c1:7" });
  });

  it("recovers terminal and panel sources when drag metadata is missing", () => {
    expect(
      assignmentsAfterDrop(
        { "0": "s1", "1": "s2" },
        "s1",
        "1",
        undefined,
        PANES,
      ),
    ).toEqual({ "0": "s2", "1": "s1" });
    expect(
      assignmentsAfterDrop(
        { "0": "manage:local:", "1": "s2" },
        "manage:local:",
        "1",
        undefined,
        PANES,
      ),
    ).toEqual({ "0": "s2", "1": "manage:local:" });
  });

  it("recovers a surface source when the marked pane is stale", () => {
    const next = assignmentsAfterDrop(
      { "0": "surface:c1:7", "1": "s2", "2": "s3" },
      "surface:c1:7",
      "1",
      "2",
      PANES,
    );
    expect(next).toEqual({
      "0": "s2",
      "1": "surface:c1:7",
      "2": "s3",
    });
  });

  it("is a no-op when dropped back on its own pane", () => {
    expect(
      assignmentsAfterDrop({ "0": "s1" }, "s1", "0", "0", PANES),
    ).toBeNull();
  });

  it("does not evict the source when it no longer holds the value", () => {
    // The layout changed mid-drag: the source pane shows something else now.
    const next = assignmentsAfterDrop(
      { "0": "s3", "1": "s2" },
      "s1",
      "1",
      "0",
      PANES,
    );
    expect(next).toEqual({ "0": "s3", "1": "s1" });
  });

  it("ignores a source pane that left the layout", () => {
    const next = assignmentsAfterDrop(
      { gone: "s1", "1": "s2" },
      "s1",
      "1",
      "gone",
      PANES,
    );
    expect(next).toEqual({ gone: "s1", "1": "s1" });
  });
});

describe("reconcileAssignments", () => {
  it("clears duplicate restored assignments after their first owner", () => {
    const panes = enumeratePanes({
      type: "split",
      direction: "workspace",
      children: [
        {
          node: { type: "leaf" },
          weight: 1,
          rect: { x: 6, y: 6, width: 58, height: 58 },
        },
        {
          node: { type: "leaf" },
          weight: 1,
          rect: { x: 10, y: 10, width: 58, height: 58 },
        },
        {
          node: { type: "leaf" },
          weight: 1,
          rect: { x: 14, y: 14, width: 58, height: 58 },
        },
      ],
    } as LayoutNode);
    const surf = surfaceAssignment("conn", 42n);
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": surf, "1": surf, "2": "s1" } },
      liveSessionIds: ["s1"],
      knownSessionIds: ["s1"],
      liveSurfaceKeys: ["conn:42"],
    });
    expect(result.assignments).toEqual({ "0": surf, "1": null, "2": "s1" });
  });

  it("keeps live sessions", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s1", "1": "s2" } },
      liveSessionIds: ["s1", "s2"],
      knownSessionIds: ["s1", "s2"],
    });
    expect(result.assignments["0"]).toBe("s1");
    expect(result.assignments["1"]).toBe("s2");
  });

  it("nulls out dead known sessions", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s1", "1": "s2" } },
      liveSessionIds: ["s1"],
      knownSessionIds: ["s1", "s2"],
    });
    expect(result.assignments["0"]).toBe("s1");
    expect(result.assignments["1"]).toBeNull();
  });

  it("retains unknown sessions", () => {
    const root: LayoutNode = { type: "leaf" };
    const panes = enumeratePanes(root);
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "unknown-id" } },
      liveSessionIds: [],
      knownSessionIds: ["other"],
    });
    expect(result.assignments["0"]).toBe("unknown-id");
  });

  it("handles pane not in previous assignments", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    const result = reconcileAssignments({
      panes,
      previous: { assignments: {} },
      liveSessionIds: ["s1"],
      knownSessionIds: ["s1"],
    });
    expect(result.assignments["0"]).toBeNull();
    expect(result.assignments["1"]).toBeNull();
  });

  it("replaces dead sessions using sessionReplacements", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    // Simulate reconnect: old sessions s1/s2 are closed, new sessions s3/s4
    // are live replacements for the same PTYs.
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s1", "1": "s2" } },
      liveSessionIds: ["s3", "s4"],
      knownSessionIds: ["s1", "s2", "s3", "s4"],
      sessionReplacements: new Map([
        ["s1", "s3"],
        ["s2", "s4"],
      ]),
    });
    expect(result.assignments["0"]).toBe("s3");
    expect(result.assignments["1"]).toBe("s4");
  });

  it("falls back to null when replacement is not live", () => {
    const root: LayoutNode = { type: "leaf" };
    const panes = enumeratePanes(root);
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s1" } },
      liveSessionIds: [],
      knownSessionIds: ["s1", "s2"],
      sessionReplacements: new Map([["s1", "s2"]]),
    });
    expect(result.assignments["0"]).toBeNull();
  });

  it("keeps assignment unchanged when session is still live", () => {
    const root: LayoutNode = { type: "leaf" };
    const panes = enumeratePanes(root);
    // s1 is still live, so no replacement needed even though one exists.
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s1" } },
      liveSessionIds: ["s1", "s3"],
      knownSessionIds: ["s1", "s3"],
      sessionReplacements: new Map([["s1", "s3"]]),
    });
    expect(result.assignments["0"]).toBe("s1");
  });

  it("keeps surface assignments when surface is live", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    const surf = surfaceAssignment("conn", 42n);
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s1", "1": surf } },
      liveSessionIds: ["s1"],
      knownSessionIds: ["s1"],
      liveSurfaceKeys: ["conn:42"],
    });
    expect(result.assignments["0"]).toBe("s1");
    expect(result.assignments["1"]).toBe(surf);
  });

  it("clears surface assignments when surface is not live", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    const surf = surfaceAssignment("conn", 42n);
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s1", "1": surf } },
      liveSessionIds: ["s1"],
      knownSessionIds: ["s1"],
      liveSurfaceKeys: [],
    });
    expect(result.assignments["0"]).toBe("s1");
    expect(result.assignments["1"]).toBeNull();
  });

  it("preserves surface assignments when liveSurfaceKeys is not provided", () => {
    const root: LayoutNode = { type: "leaf" };
    const panes = enumeratePanes(root);
    const surf = surfaceAssignment("conn", 42n);
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": surf } },
      liveSessionIds: [],
      knownSessionIds: [],
    });
    expect(result.assignments["0"]).toBe(surf);
  });

  it("preserves surface assignments when their connection is absent from readyConnectionIds", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    const surf = surfaceAssignment("remote1", 42n);
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s1", "1": surf } },
      liveSessionIds: ["s1"],
      knownSessionIds: ["s1"],
      liveSurfaceKeys: [],
      // remote1 is not in readyConnectionIds — it was removed.
      readyConnectionIds: new Set(["local"]),
    });
    expect(result.assignments["0"]).toBe("s1");
    // Surface assignment preserved because remote1 is absent.
    expect(result.assignments["1"]).toBe(surf);
  });

  it("preserves surface assignments when their connection is present but not ready (reconnecting)", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    const surf = surfaceAssignment("remote1", 42n);
    // Simulate: remote1 is reconnecting — present in the workspace but
    // not yet ready.  Its surface list is temporarily empty.
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s1", "1": surf } },
      liveSessionIds: ["s1"],
      knownSessionIds: ["s1"],
      liveSurfaceKeys: [],
      // remote1 is present but NOT in readyConnectionIds (not ready yet).
      readyConnectionIds: new Set(["local"]),
    });
    expect(result.assignments["0"]).toBe("s1");
    // Surface preserved — remote1 is reconnecting, not genuinely gone.
    expect(result.assignments["1"]).toBe(surf);
  });

  it("clears surface assignments when their connection is ready but surface is gone", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    const surf = surfaceAssignment("remote1", 42n);
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s1", "1": surf } },
      liveSessionIds: ["s1"],
      knownSessionIds: ["s1"],
      liveSurfaceKeys: ["remote1:99"],
      // remote1 IS ready — surface 42 is genuinely gone.
      readyConnectionIds: new Set(["local", "remote1"]),
    });
    expect(result.assignments["0"]).toBe("s1");
    expect(result.assignments["1"]).toBeNull();
  });

  it("remaps sessions using sessionReplacements for removed-then-readded connections", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    // Simulate: remote was removed (old sessions s1/s2 are gone), then
    // re-added with new sessions s3/s4 for the same PTYs.
    // sessionReplacements was built from a durable key map.
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s1", "1": "s2" } },
      liveSessionIds: ["s3", "s4"],
      // s1/s2 are NOT in knownSessionIds — they were fully destroyed.
      knownSessionIds: ["s3", "s4"],
      sessionReplacements: new Map([
        ["s1", "s3"],
        ["s2", "s4"],
      ]),
    });
    expect(result.assignments["0"]).toBe("s3");
    expect(result.assignments["1"]).toBe("s4");
  });

  it("preserves terminal assignments when their connection is absent from readyConnectionIds", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    // Simulate: remote1 was removed — its sessions are closed.
    // The primary connection (local) is ready.
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s-local", "1": "s-remote" } },
      liveSessionIds: ["s-local"],
      knownSessionIds: ["s-local", "s-remote"],
      readyConnectionIds: new Set(["local"]),
      sessionConnectionIds: new Map([
        ["s-local", "local"],
        ["s-remote", "remote1"],
      ]),
    });
    expect(result.assignments["0"]).toBe("s-local");
    // Terminal assignment preserved because remote1 is absent.
    expect(result.assignments["1"]).toBe("s-remote");
  });

  it("preserves terminal assignments when their connection is present but not ready (reconnecting)", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    // Simulate: remote1 is reconnecting — present in the workspace but
    // not yet ready.  Its sessions are momentarily closed.
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s-local", "1": "s-remote" } },
      liveSessionIds: ["s-local"],
      knownSessionIds: ["s-local", "s-remote"],
      // remote1 is present but NOT in readyConnectionIds (not ready yet).
      readyConnectionIds: new Set(["local"]),
      sessionConnectionIds: new Map([
        ["s-local", "local"],
        ["s-remote", "remote1"],
      ]),
    });
    expect(result.assignments["0"]).toBe("s-local");
    // Terminal preserved — remote1 is reconnecting, not genuinely gone.
    expect(result.assignments["1"]).toBe("s-remote");
  });

  it("clears terminal assignments when their connection is ready and session is dead", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    // Simulate: remote1 is ready and the session is confirmed dead.
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s-local", "1": "s-remote" } },
      liveSessionIds: ["s-local"],
      knownSessionIds: ["s-local", "s-remote"],
      // remote1 IS ready — the terminal is genuinely gone.
      readyConnectionIds: new Set(["local", "remote1"]),
      sessionConnectionIds: new Map([
        ["s-local", "local"],
        ["s-remote", "remote1"],
      ]),
    });
    expect(result.assignments["0"]).toBe("s-local");
    expect(result.assignments["1"]).toBeNull();
  });

  it("prefers session replacement over connection-not-ready preservation", () => {
    const root: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf" }, weight: 1 },
        { node: { type: "leaf" }, weight: 1 },
      ],
    };
    const panes = enumeratePanes(root);
    // If a replacement is available (same PTY, new session ID), use it
    // even if the connection isn't ready.
    const result = reconcileAssignments({
      panes,
      previous: { assignments: { "0": "s-local", "1": "s-old" } },
      liveSessionIds: ["s-local", "s-new"],
      knownSessionIds: ["s-local", "s-old", "s-new"],
      readyConnectionIds: new Set(["local"]),
      sessionReplacements: new Map([["s-old", "s-new"]]),
      sessionConnectionIds: new Map([
        ["s-local", "local"],
        ["s-old", "remote1"],
        ["s-new", "remote1"],
      ]),
    });
    expect(result.assignments["0"]).toBe("s-local");
    // Replacement takes priority.
    expect(result.assignments["1"]).toBe("s-new");
  });
});

describe("adjustWeights", () => {
  function makeSplit(): LayoutSplit {
    return {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf", tag: "a" }, weight: 1 },
        { node: { type: "leaf", tag: "b" }, weight: 1 },
      ],
    };
  }

  it("adjusts weights by fraction", () => {
    const split = makeSplit();
    const result = adjustWeights(split, 0, 1, 0.25);
    expect(result.children[0].weight).toBe(1.5);
    expect(result.children[1].weight).toBe(0.5);
  });

  it("does not mutate the original", () => {
    const split = makeSplit();
    adjustWeights(split, 0, 1, 0.25);
    expect(split.children[0].weight).toBe(1);
    expect(split.children[1].weight).toBe(1);
  });

  it.each([0.99, -0.99])(
    "stops at the minimum without resizing unrelated siblings (%s)",
    (fraction) => {
      const split = makeSplit();
      split.children.push({ node: { type: "leaf" }, weight: 1 });
      const result = adjustWeights(split, 0, 1, fraction);
      expect(result.children.map((c) => c.weight)).toEqual(
        fraction > 0 ? [1.9, 0.1, 1] : [0.1, 1.9, 1],
      );
      expect(adjustWeights(result, 0, 1, fraction)).toEqual(result);
    },
  );

  it("zero fraction produces no change", () => {
    const split = makeSplit();
    const result = adjustWeights(split, 0, 1, 0);
    expect(result.children[0].weight).toBe(1);
    expect(result.children[1].weight).toBe(1);
  });

  it("negative fraction grows B and shrinks A", () => {
    const split = makeSplit();
    const result = adjustWeights(split, 0, 1, -0.25);
    expect(result.children[0].weight).toBe(0.5);
    expect(result.children[1].weight).toBe(1.5);
  });

  it("preserves other children unchanged", () => {
    const split: LayoutSplit = {
      type: "split",
      direction: "horizontal",
      children: [
        { node: { type: "leaf", tag: "a" }, weight: 1 },
        { node: { type: "leaf", tag: "b" }, weight: 1 },
        { node: { type: "leaf", tag: "c" }, weight: 2 },
      ],
    };
    const result = adjustWeights(split, 0, 1, 0.1);
    expect(result.children[2].weight).toBe(2);
  });
});
