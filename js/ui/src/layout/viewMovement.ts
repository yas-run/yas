import type { LayoutNode } from "@yas-run/core/layout";
import { enumeratePanes } from "@yas-run/core/layout";
import { removePaneFromLayout } from "./paneRemoval";
import { finishMutation, type LayoutMutation } from "./swayLayout";
import { insertTabAtPane } from "./tabGrouping";

/** Move one active view into another stack as its active tab. */
export function moveViewIntoStack(
  root: LayoutNode,
  assignments: Readonly<Record<string, string | null>>,
  sourcePaneId: string,
  targetPaneId: string,
): LayoutMutation | null {
  if (sourcePaneId === targetPaneId) return null;
  const sourceLeaf = enumeratePanes(root).find(
    ({ id }) => id === sourcePaneId,
  )?.leaf;
  // A reserved target has a leaf but no live assignment yet.
  if (!sourceLeaf || !assignments[sourcePaneId]) return null;
  // Insertion wraps only the target or appends to its group, so the
  // original source path remains valid. Reuse its leaf, including its
  // settings and mounted content, before collapsing the original branch.
  const inserted = insertTabAtPane(root, targetPaneId, sourceLeaf);
  if (!inserted) return null;
  const nextRoot = removePaneFromLayout(inserted.root, sourcePaneId);
  return nextRoot
    ? finishMutation(root, nextRoot, assignments, sourceLeaf)
    : null;
}
