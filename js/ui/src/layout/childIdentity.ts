import { enumeratePanes, sameLayoutTree } from "@yas-run/core/layout";
import type {
  LayoutChild,
  LayoutLeaf,
  LayoutNode,
  LayoutSplit,
} from "@yas-run/core/layout";

/** Reconnect deserialized leaves to their mounted content by stable resource
 * reference. Pane paths can change as other devices edit the tree. */
export function retainAssignedLeaves(
  previous: LayoutNode,
  previousRefs: Readonly<Record<string, string>>,
  next: LayoutNode,
  nextRefs: Readonly<Record<string, string>>,
): LayoutNode {
  const available = new Map<string, LayoutLeaf>();
  const unassignedCommands = new Map<string, LayoutLeaf>();
  const oldLeaves = new Map<LayoutLeaf, string | undefined>();
  for (const { id, leaf } of enumeratePanes(previous)) {
    if (oldLeaves.has(leaf)) continue;
    const ref = previousRefs[id];
    if (ref && !available.has(ref)) available.set(ref, leaf);
    if (!ref && leaf.command) unassignedCommands.set(id, leaf);
    oldLeaves.set(leaf, ref);
  }

  // A floating frame can itself be a tab group. Match unchanged groups
  // bottom-up so a sibling edit doesn't detach the frame holding the pointer.
  const groups = new Map<LayoutNode, LayoutSplit>();
  function indexGroups(node: LayoutNode) {
    if (node.type !== "split") return;
    groups.set(node.children[0].node, node);
    for (const child of node.children) indexGroups(child.node);
  }
  indexGroups(previous);

  const panes = enumeratePanes(next);
  // A command has no stable ref until CREATE returns. Keep its reservation
  // and launch flag across both resizes and path changes. Match existing
  // leaf objects first, then identical paths, then remaining commands in order.
  const retainedCommands = new Map<string, LayoutLeaf>();
  if (unassignedCommands.size) {
    const incomingLeaves = new Set(panes.map(({ leaf }) => leaf));
    for (const [id, leaf] of unassignedCommands)
      if (incomingLeaves.has(leaf)) unassignedCommands.delete(id);
    const commands = panes.filter(
      ({ id, leaf }) => !nextRefs[id] && leaf.command && !oldLeaves.has(leaf),
    );
    for (const { id, leaf } of commands) {
      const old = unassignedCommands.get(id);
      if (!old || !sameLayoutTree(old, leaf)) continue;
      retainedCommands.set(id, old);
      unassignedCommands.delete(id);
    }
    for (const { id, leaf } of commands) {
      if (retainedCommands.has(id)) continue;
      for (const [oldId, old] of unassignedCommands) {
        if (!sameLayoutTree(old, leaf)) continue;
        retainedCommands.set(id, old);
        unassignedCommands.delete(oldId);
        break;
      }
    }
  }
  let index = 0;
  function visit(node: LayoutNode): LayoutNode {
    if (node.type === "leaf") {
      const id = panes[index++].id;
      const ref = nextRefs[id];
      const retained = ref ? available.get(ref) : retainedCommands.get(id);
      if (retained && sameLayoutTree(retained, node)) {
        if (ref) available.delete(ref);
        return retained;
      }
      // An unchanged empty leaf can be reserved by an in-flight terminal
      // CREATE. Its reservation follows the leaf object, not the pane path.
      if (!ref && !oldLeaves.get(node)) return node;
      // An assignment-only edit can move this same leaf to another path.
      return oldLeaves.has(node) ? { ...node } : node;
    }
    const children = node.children.map((child) => {
      const updated = visit(child.node);
      return updated === child.node ? child : { ...child, node: updated };
    });
    const updated = children.every((child, i) => child === node.children[i])
      ? node
      : { ...node, children };
    const group = groups.get(children[0].node);
    if (
      group &&
      children.every((child, i) => child.node === group.children[i]?.node) &&
      sameLayoutTree(group, updated)
    )
      return group;
    return updated;
  }
  return visit(next);
}

export interface IdentifiedLayoutChild {
  key: object;
  child: LayoutChild;
  leaves: ReadonlySet<LayoutLeaf>;
}

/** Preserve DOM owners across insertion and immutable edits to split branches.
 * Leaf objects survive layout mutations; child wrappers and split objects do
 * not. Match unchanged nodes first, then changed branches by surviving leaves.
 */
export function identifyLayoutChildren(
  previous: readonly IdentifiedLayoutChild[],
  children: readonly LayoutChild[],
): IdentifiedLayoutChild[] {
  const available = new Set(previous);
  const matches = children.map((child) => {
    const match = previous.find((entry) => entry.child.node === child.node);
    if (match) available.delete(match);
    return match;
  });
  return children.map((child, index) => {
    const leaves = new Set(enumeratePanes(child.node).map((pane) => pane.leaf));
    let match = matches[index];
    if (!match) {
      let overlap = 0;
      for (const candidate of available) {
        let shared = 0;
        for (const leaf of leaves) if (candidate.leaves.has(leaf)) shared++;
        if (shared > overlap) {
          match = candidate;
          overlap = shared;
        }
      }
      if (match) available.delete(match);
    }
    return { key: match?.key ?? {}, child, leaves };
  });
}
