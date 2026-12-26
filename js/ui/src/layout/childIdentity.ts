import {
  enumeratePanes,
  sameLayoutRect,
  sameLayoutTree,
} from "@yas-run/core/layout";
import type {
  LayoutChild,
  LayoutLeaf,
  LayoutNode,
  LayoutSplit,
} from "@yas-run/core/layout";

/** Match mounted content by stable resource reference for watched trees. */
export function retainAssignedLeaves(
  previous: LayoutNode,
  previousRefs: Readonly<Record<string, string | null>>,
  next: LayoutNode,
  nextRefs: Readonly<Record<string, string | null>>,
  pendingTerminals?: {
    has(leaf: LayoutLeaf): boolean;
    reconfigure(from: LayoutLeaf, to: LayoutLeaf): void;
  },
): LayoutNode {
  const available = new Map<string, LayoutLeaf>();
  const unassignedLaunches = new Map<string, LayoutLeaf>();
  const oldLeaves = new Map<LayoutLeaf, string | undefined>();
  for (const { id, leaf } of enumeratePanes(previous)) {
    if (oldLeaves.has(leaf)) continue;
    const ref = previousRefs[id] ?? undefined;
    if (ref && !available.has(ref)) available.set(ref, leaf);
    if (!ref && (leaf.command || pendingTerminals?.has(leaf)))
      unassignedLaunches.set(id, leaf);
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
  // A terminal launch has no stable ref until CREATE returns. Match
  // surviving leaf objects first, then unchanged paths, then moves.
  const retainedLaunches = new Map<string, LayoutLeaf>();
  if (unassignedLaunches.size) {
    // An assignment-only swap reuses both leaf objects. Only an object
    // that stays unassigned can keep a pending launch by identity.
    const incoming = panes.filter(({ id }) => !nextRefs[id]);
    const incomingLeaves = new Set(incoming.map(({ leaf }) => leaf));
    for (const [id, leaf] of unassignedLaunches)
      if (incomingLeaves.has(leaf)) unassignedLaunches.delete(id);
    const destinations = incoming.filter(
      ({ leaf }) => !oldLeaves.has(leaf) || oldLeaves.get(leaf) != null,
    );
    const matchLaunches = (
      matches: (old: LayoutLeaf, leaf: LayoutLeaf) => boolean,
    ) => {
      for (const { id, leaf } of destinations) {
        if (retainedLaunches.has(id)) continue;
        const old = unassignedLaunches.get(id);
        if (!old || !matches(old, leaf)) continue;
        retainedLaunches.set(id, old);
        unassignedLaunches.delete(id);
      }
      for (const { id, leaf } of destinations) {
        if (retainedLaunches.has(id)) continue;
        for (const [oldId, old] of unassignedLaunches) {
          // Only move a plain measured slot across paths when we can follow
          // the other side of a swap. An unrelated launcher must stay free.
          if (
            !old.command &&
            (!nextRefs[oldId] || nextRefs[oldId] !== previousRefs[id])
          )
            continue;
          if (!matches(old, leaf)) continue;
          retainedLaunches.set(id, old);
          unassignedLaunches.delete(oldId);
          break;
        }
      }
    };
    // Match exact moves before considering a font edit. A peer can also
    // collapse a split in the same update, changing the command's path.
    matchLaunches(sameLayoutTree);
    if (pendingTerminals && unassignedLaunches.size)
      matchLaunches(
        (old, leaf) =>
          old.command === leaf.command && pendingTerminals.has(old),
      );
  }
  let index = 0;
  function visit(node: LayoutNode): LayoutNode {
    if (node.type === "leaf") {
      const id = panes[index++].id;
      const ref = nextRefs[id];
      const retained = ref ? available.get(ref) : retainedLaunches.get(id);
      if (retained && sameLayoutTree(retained, node)) {
        if (ref) available.delete(ref);
        return retained;
      }
      // An assignment-only edit can move this same leaf to another path.
      const replacement =
        oldLeaves.has(node) && (ref || oldLeaves.get(node))
          ? { ...node }
          : node;
      if (!ref && retained)
        pendingTerminals?.reconfigure(retained, replacement);
      return replacement;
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
  leafKey: (leaf: LayoutLeaf) => LayoutLeaf = (leaf) => leaf,
): IdentifiedLayoutChild[] {
  const byNode = new Map(previous.map((entry) => [entry.child.node, entry]));
  const available = new Set(previous);
  const matches = children.map((child) => {
    const match = byNode.get(child.node);
    if (match) available.delete(match);
    return match;
  });
  const leaves = children.map(
    (child, index) =>
      matches[index]?.leaves ??
      new Set(enumeratePanes(child.node).map((pane) => leafKey(pane.leaf))),
  );

  // Match the strongest overlaps first. A pane extracted before its old
  // group must not take the group's pointer capture with it.
  if (available.size) {
    const destinations = new Map<LayoutLeaf, number>();
    leaves.forEach((group, index) => {
      if (!matches[index])
        for (const leaf of group) destinations.set(leaf, index);
    });
    const candidates = [...available].flatMap((owner) => {
      const counts = new Map<number, number>();
      for (const leaf of owner.leaves) {
        const index = destinations.get(leaf);
        if (index != null) counts.set(index, (counts.get(index) ?? 0) + 1);
      }
      return Array.from(counts, ([index, count]) => {
        // With equal overlap, a tab that joined or left a floating group
        // should not steal the remaining frame's drag. Its bounds, then its
        // floating or tiled placement, distinguish it from the moved tab.
        const from = owner.child.rect;
        const to = children[index].rect;
        const placement = sameLayoutRect(from, to)
          ? 2
          : Number(!!from === !!to);
        return { owner, count, index, placement, choices: counts.size };
      });
    });
    // If both frames moved, match a sole destination before giving it
    // to a frame whose tabs have split across multiple destinations.
    candidates.sort(
      (a, b) =>
        b.count - a.count ||
        b.placement - a.placement ||
        a.choices - b.choices ||
        a.index - b.index,
    );
    for (const { owner, index } of candidates) {
      if (!matches[index] && available.delete(owner)) matches[index] = owner;
    }
  }
  return children.map((child, index) => ({
    key: matches[index]?.key ?? {},
    child,
    leaves: leaves[index],
  }));
}
