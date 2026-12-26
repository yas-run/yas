import type { WebPaneHostRegistrar } from "../WebPaneHost";
import type { SurfaceTouchMode, SurfaceZoomMode } from "../storage";
import type { SpatialDirection } from "./spatialNavigation";
/** Shared context for the layout tree's provider and consumers. */

import { createContext, useContext } from "solid-js";
import type { YasTerminalSurface, TerminalPalette } from "@yas-run/core";
import type { LayoutLeaf, LayoutRect, LayoutSplit } from "@yas-run/core/layout";

/** Props that stay constant through the LayoutPane recursion tree.  Hoisted
 *  into context so each level only passes the values that actually change. */
export interface LayoutTreeCtx {
  connectionId: string;
  connectionLabels?: Map<string, string>;
  multiPane: boolean;
  /** At least one pane currently contains a terminal, surface, or tile. */
  hasAssignedPane: boolean;
  /** Coarse pointer: the pane's ✕ has no hover to reveal it, so it stays up. */
  isMobileTouch?: boolean;
  /** Did this pane's occupant ask to come forward (xdg_activation_v1)?  It is
   *  answered with a ring around the pane, never by taking focus. */
  hasAttention?: (assignment: string) => boolean;
  onFocusPane: (paneId: string) => void;
  /** Close whatever the pane holds and remove the pane itself. */
  onClosePane: (paneId: string) => void;
  /** Remove a pane while leaving its occupant alive off-screen. */
  onBackgroundPane: (paneId: string) => void;
  onCreateInPane?: (
    paneId: string,
    command?: string,
    connectionId?: string,
  ) => void;
  onSwitcher?: () => void;
  onHelp?: () => void;
  leafKey: (leaf: LayoutLeaf) => LayoutLeaf;
  onResize: (
    split: LayoutSplit,
    indexA: number,
    indexB: number,
    fraction: number,
  ) => void;
  /** Move or resize one floating window, in percent of the viewport. */
  onRectChange: (split: LayoutSplit, index: number, rect: LayoutRect) => void;
  /** Rebase every floating window atomically after its viewport changes. */
  onRectsChange: (
    split: LayoutSplit,
    rects: readonly (LayoutRect | null)[],
  ) => void;
  /**
   * Stacking order for floating windows: higher is nearer the viewer.
   *
   * Recency, not tree order — raising by reordering children would renumber
   * every pane below the moved one, and a pane id is what an assignment is
   * keyed by. So the tree stays put and only the paint order moves, which is
   * also why it is not persisted: a reload starts the stack from the layout's
   * own order, which is the only order the saved tree records.
   */
  floatingDepth: (paneId: string) => number;
  /** Bring a floating window forward. */
  onRaisePane: (paneId: string) => void;
  /** Whether this pane is inside a Sway-style floating frame. */
  isFloatingPane: (paneId: string) => boolean;
  /** Includes commands and panes reserved while their resources arrive. */
  isPaneOccupied: (paneId: string) => boolean;
  paneOwner: (assignment: string) => string | undefined;
  canCreateTerminal: (paneId: string) => boolean;
  /** Add a parked assignment as an independent floating window. */
  onAddFloatingWindow: (assignment: string) => void;
  palette: TerminalPalette;
  fontFamily: string;
  fontSize: number;
  /** Surface zoom value and whether it is relative to DPI or absolute. */
  surfaceZoom: number;
  surfaceZoomMode: SurfaceZoomMode;
  surfaceTouchMode: SurfaceTouchMode;
  tabMemory: Record<string, number>;
  /** Focus and title follow the active view of a nested group. */
  preferredPane: (ids: readonly string[]) => string;
  onRender?: (renderMs?: number) => void;
  /** Called with each terminal pane's surface as it mounts (and null as it
   *  unmounts), so the workspace can attach hyperlink hover and activation to
   *  every split rather than only the focused one — hovering follows the
   *  pointer, not focus. */
  onTerminalSurface?: (surface: YasTerminalSurface | null) => void;
  /** Whether a session's connection is read-only (an `.ro` share): its
   *  terminals render without input affordances instead of silently
   *  swallowing keystrokes the server will refuse. */
  isSessionReadOnly?: (sessionId: string) => boolean;
  /** The same question about a whole connection, which is what a manage tile
   *  asks: its clients panel talks a family a read-only share drops. */
  isConnectionReadOnly?: (connectionId: string) => boolean;
  /** Open an IDE tile from within a tile (commit view → editor). */
  onOpenTile?: (assignment: string) => void;
  /** Drop a dragged IDE tile assignment into a specific pane. */
  onDropTile?: (
    assignment: string,
    paneId: string,
    sourcePaneId?: string,
  ) => void;
  /** Drop on a pane edge: structurally place the assignment beside it. */
  onDropAssignmentBeside: (
    assignment: string,
    paneId: string,
    sourcePaneId: string | undefined,
    direction: SpatialDirection,
  ) => void;
  /** Register the visual host for a Workspace-owned persistent web pane. */
  registerWebPaneHost?: WebPaneHostRegistrar;
  /** The pane currently soloed to fill the workspace, if any. Its siblings
   *  are hidden rather than unmounted, so nothing is torn down and unsolo is
   *  free (see `LayoutContainer`'s `soloedPaneId`). */
  soloedPaneId: string | null;
  /** Remeasure surface panes after tree geometry, solo, or chrome sizing changes. */
  surfaceResizeRevision: number;
  /** Solo `paneId`, or unsolo if it already is. */
  onToggleSolo: (paneId: string) => void;
  /** Live title for a terminal, surface, editor, or web assignment. */
  assignmentTitle: (assignment: string) => string;
}

export const LayoutTreeContext = createContext<LayoutTreeCtx>();

/** Read the tree context. Callers are always rendered under the Provider in
 *  `LayoutContainer`; an undefined here means that invariant broke, and failing
 *  loudly beats every consumer throwing on its first field access. */
export function useLayoutTree(): LayoutTreeCtx {
  const ctx = useContext(LayoutTreeContext);
  if (!ctx) throw new Error("layout tree context used outside its Provider");
  return ctx;
}
