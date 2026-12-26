import { enumeratePanes, type LayoutNode } from "@yas-run/core/layout";
import { describe, expect, it } from "vitest";
import {
  identifyLayoutChildren,
  retainAssignedLeaves,
} from "../layout/childIdentity";

function split(...nodes: LayoutNode[]): LayoutNode {
  return {
    type: "split",
    direction: "horizontal",
    children: nodes.map((node, i) => ({ node, weight: i + 1 })),
  };
}

describe("retainAssignedLeaves", () => {
  it("keeps a frozen leaf through a remote split, move and collapse", () => {
    const leaf = Object.freeze({ type: "leaf" as const, fontSize: 14 });
    const single = { "0": "terminal:local:7" };
    const nested = { "1.0": single["0"] };
    const incoming = { ...leaf };
    const tree = split({ type: "leaf" }, split(incoming, { type: "leaf" }));
    const updated = retainAssignedLeaves(leaf, single, tree, nested);
    expect(updated).toEqual(tree);
    expect(enumeratePanes(updated)[1].leaf).toBe(leaf);
    expect(enumeratePanes(tree)[1].leaf).toBe(incoming);
    expect(retainAssignedLeaves(updated, nested, { ...leaf }, single)).toBe(
      leaf,
    );
  });

  it("requires the same assignment and leaf settings", () => {
    const leaf = { type: "leaf" as const };
    const refs = { "0": "terminal:local:1" };
    for (const next of [
      { ...leaf, command: "top" },
      { ...leaf, fontSize: 12 },
    ])
      expect(retainAssignedLeaves(leaf, refs, next, refs)).toBe(next);
    const next = { ...leaf };
    expect(retainAssignedLeaves(leaf, refs, next, { "0": "other" })).toBe(next);
    expect(retainAssignedLeaves(leaf, {}, next, {})).toBe(next);
  });

  it("keeps a moved command leaf distinct from a new copy at its old path", () => {
    const command = { type: "leaf" as const, command: "top" };
    const copy = { ...command };
    const next = split(copy, command);
    const panes = enumeratePanes(retainAssignedLeaves(command, {}, next, {}));
    expect(panes[0].leaf).toBe(copy);
    expect(panes[1].leaf).toBe(command);
  });

  it("reserves same-path commands before matching identical moved commands", () => {
    const first = { type: "leaf" as const, command: "top" };
    const second = { ...first };
    const previous = split({ type: "leaf" }, first, second);
    const next = split({ ...first }, { ...first });
    const panes = enumeratePanes(retainAssignedLeaves(previous, {}, next, {}));
    expect(panes[0].leaf).toBe(second);
    expect(panes[1].leaf).toBe(first);
  });

  it("never gives two panes the same mounted leaf", () => {
    const tree = split({ type: "leaf" }, { type: "leaf" });
    const original = enumeratePanes(tree)[1].leaf;
    for (const second of ["other", "same"]) {
      const updated = retainAssignedLeaves(tree, { "1": "same" }, tree, {
        "0": "same",
        "1": second,
      });
      const panes = enumeratePanes(updated);
      expect(panes[0].leaf).toBe(original);
      expect(panes[1].leaf).not.toBe(original);
    }
  });
});

const frame = (node: LayoutNode, x: number) => ({
  node,
  weight: 1,
  rect: { x, y: 10, width: 40, height: 50 },
});

it("keeps a floating group's drag on its remaining panes when a peer extracts a sibling", () => {
  const a = { type: "leaf" as const };
  const b = { ...a };
  const c = { ...a };
  const before = identifyLayoutChildren([], [frame(split(a, b, c), 50)]);
  const after = identifyLayoutChildren(before, [
    frame(c, 5),
    frame(split(a, b), 50),
  ]);

  expect(after[0].key).not.toBe(before[0].key);
  expect(after[1].key).toBe(before[0].key);
});

it("keeps a drag on the surviving frame when a tab joins a reordered frame", () => {
  const a = { type: "leaf" as const };
  const b = { ...a };
  const c = { ...a };
  const before = identifyLayoutChildren(
    [],
    [frame(split(a, b), 50), frame(c, 5)],
  );
  // The watch also moved both frames. Only C has a single destination.
  const after = identifyLayoutChildren(before, [
    frame(split(c, a), 10),
    frame(b, 55),
  ]);

  expect(after[0].key).toBe(before[1].key);
  expect(after[1].key).toBe(before[0].key);
});

it("keeps pointer capture on the surviving frame when a peer groups or extracts a view", () => {
  const a = { type: "leaf" as const };
  const b = { ...a };
  const separate = identifyLayoutChildren([], [frame(a, 5), frame(b, 50)]);
  const grouped = identifyLayoutChildren(separate, [frame(split(b, a), 50)]);
  expect(grouped[0].key).toBe(separate[1].key);

  const extracted = identifyLayoutChildren(grouped, [
    frame(a, 5),
    frame(b, 50),
  ]);
  expect(extracted[1].key).toBe(grouped[0].key);

  const tiled = identifyLayoutChildren(grouped, [
    { node: a, weight: 1 },
    frame(b, 45),
  ]);
  expect(tiled[1].key).toBe(grouped[0].key);
});
