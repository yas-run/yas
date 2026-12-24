import { enumeratePanes, type LayoutNode } from "@yas-run/core/layout";
import { describe, expect, it } from "vitest";
import { retainAssignedLeaves } from "../layout/childIdentity";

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
