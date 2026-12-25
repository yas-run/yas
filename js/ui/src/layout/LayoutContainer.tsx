import { TerminalProgress } from "../TerminalIndicators";
/**
 * A sway-like container workspace. Horizontal, vertical, tabbed, and stacking
 * containers compose freely; floating windows share that workspace through a
 * Sway-style scene, and the right-hand shelf remains outside this tree.
 */
import { TapButton } from "../TapButton";
import { createPointerDrag } from "../pointerDrag";
import {
  createSignal,
  createEffect,
  createMemo,
  flush,
  onSettled,
  onCleanup,
  untrack,
  Show,
  For,
  createTrackedEffect,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  YasTerminal,
  YasSurfaceView,
  createYasWorkspace,
  createYasSessions,
  createYasWorkspaceState,
} from "@yas-run/solid";
import type {
  YasTerminalSurface,
  SessionId,
  SurfaceId,
  TerminalPalette,
  WorkspaceSessionKvEntry,
  YasSurface,
} from "@yas-run/core";
import { measureCell } from "@yas-run/core";
import type {
  LayoutNode,
  LayoutChild,
  LayoutSplit,
  LayoutLeaf,
  LayoutRect,
} from "@yas-run/core/layout";
import {
  cascadeRect,
  clampRect,
  LAYOUT_MAX_PANES,
  leafCount,
  rebaseLayoutRect,
  sameLayoutTree,
  withChild,
} from "@yas-run/core/layout";
import type { LayoutAssignments, WorkspaceLayout } from "./store";
import type { WorkspacePanePlacements } from "@yas-run/core";
import {
  adjustWeights,
  assignSessionsToPanes,
  assignmentsAfterDrop,
  buildCandidateOrder,
  carryAssignmentsToPanes,
  connectionAwaitingWorkspaceRestore,
  enumeratePanes,
  parseWorkspaceRef,
  ptyIdForWorkspaceRef,
  reconcileAssignments,
  saveActiveLayout,
  surfaceIdForWorkspaceRef,
  surfaceAssignment,
  surfaceWorkspaceRefForId,
  terminalWorkspaceRefForPtyId,
  tabWorkspaceRef,
  isContentAssignment,
  isSurfaceAssignment,
  isWebAssignment,
  parseSurfaceAssignment,
  parseWebAssignment,
  isTileAssignment,
  parseTileAssignment,
} from "./store";
import { YasTile } from "../ide/YasTile";
import type { PaneToolActions } from "../PaneTools";
import { focusedPaneAction } from "./focusedPaneAction";
import { TerminalDropTarget } from "../terminalDrop";
import { WebPaneHost, type WebPaneHostRegistrar } from "../WebPaneHost";
import {
  isTileDrag,
  paneDragSource,
  startPaneTileDrag,
  startPanePointerDrag,
  tileDragAssignment,
} from "../ide/tileDrag";
import type { OpenTab } from "../ide/openTabs";
import {
  resolveTab,
  stripConn,
  tabId,
  unregisterTabId,
} from "../ide/tabRegistry";
import { ResizeHandle } from "./ResizeHandle";
import {
  PaneSlot,
  PersistentPanes,
  type PaneContentProps,
} from "./PersistentPanes";
import {
  identifyLayoutChildren,
  retainAssignedLeaves,
  type IdentifiedLayoutChild,
} from "./childIdentity";
import {
  LayoutTreeContext,
  useLayoutTree,
  type LayoutTreeCtx,
} from "./treeContext";
import type { Theme } from "../theme";
import { autoFocusPaneTarget, paneKeyboardTarget } from "./paneFocus";
import { mergeStyle, themeFor, ui, uiScale, z } from "../theme";
import { t, tp } from "../i18n";
import { armPrefix, prefixChordLabel } from "../keyPrefix";
import { registerPrefixAction } from "../keyPrefix";
import type { SurfaceTouchMode, SurfaceZoomMode } from "../storage";
import {
  floatingLayerStackingStyle,
  floatingDropAppendsWindow,
  floatingPaneIds,
  floatingWindowTitle,
  addFloatingWindowToWorkspace,
  addTiledWindowToWorkspace,
  floatingFrameIndex,
  isFloatingPane as paneIsFloating,
  panePlacement,
  panesByFloatingMode,
  reusableFloatingPaneId,
  resizeFloatingRect,
  rebaseFloatingRect,
  snapFloatingRect,
  togglePaneFloating,
  type FloatingDragMode,
  type FloatingResizeEdge,
  type FloatingViewport,
  type PanePlacement,
} from "./floatingWindow";
import {
  pruneUnassignedPanes,
  removePaneFromLayout,
  showEmptyPaneHint,
} from "./paneRemoval";
import { SurfaceIcon } from "../SurfaceIcon";
import { insertTabAtPane } from "./tabGrouping";
import {
  spatialNeighbor,
  type SpatialDirection,
  type SpatialPaneRect,
} from "./spatialNavigation";
import { balanceLayout, resizePaneInDirection } from "./directionalResize";
import { moveViewIntoStack } from "./viewMovement";
import {
  movePaneBeside,
  movePaneInDirection,
  nextTiledLayout,
  paneParentLayout,
  setPaneLayout,
  splitPaneWithAssignment,
  swapPaneLeaves,
  togglePaneSplit,
  type LayoutMutation,
  type TiledLayout,
} from "./swayLayout";
import {
  createFrameProjection,
  sameViewport,
  type FloatingScene,
} from "./floatingProjection";
import { terminalFocusRequest } from "./terminalFocus";
import {
  mergeUniquePaneAssignments,
  sameAssignments,
  uniquePaneValues,
} from "./assignmentOwnership";

// The tree context lives in ./treeContext so its identity survives hot
// reloads of this module (see that file).

function resolveLeafFontSize(leaf: LayoutLeaf, baseFontSize: number): number {
  const raw = leaf.fontSize;
  if (raw == null) return baseFontSize;
  let resolved: number;
  if (typeof raw === "number") {
    resolved = raw;
  } else if (raw.endsWith("%")) {
    resolved = Math.round((baseFontSize * parseFloat(raw)) / 100);
  } else if (raw.endsWith("pt")) {
    resolved = Math.round((parseFloat(raw) * 4) / 3);
  } else if (raw.endsWith("px")) {
    resolved = parseFloat(raw);
  } else {
    resolved = baseFontSize;
  }
  return Math.max(6, Math.min(72, Math.round(resolved)));
}

/** Whether the server may have taken its catalogue snapshot already. Only
 * then can the snapshot be older than a layout that arrives now. */
function catalogueStarted(
  connection: { ready: boolean; status: string } | undefined,
): boolean {
  return (
    connection != null &&
    (connection.ready ||
      connection.status === "connected" ||
      connection.status === "authenticating")
  );
}

export interface TerminalPaneReservation {
  /** A hidden pane still owns its launch while the caller uses fallback dimensions. */
  size: { rows: number; cols: number } | null;
  /** Fill the reserved pane or focus an existing placement. Return false
   * when the destination is no longer available and the caller must retry.
   * A removed pane or disposed layout must not reopen or take focus. */
  commit: (assignment: string) => boolean | "removed";
  /** Remove a failed command or inserted pane, or release an empty launcher. */
  cancel: () => void;
}

/** Park a displayed pane or close an unresolved tab reservation. */
export type ClearPaneAssignment = (
  target: string | { reservedTab: string },
) => void;

export type ReserveTerminalPane = (
  paneId: string,
  placement?: "container" | "split",
) => Promise<TerminalPaneReservation | null>;

export function LayoutContainer(props: {
  layout: WorkspaceLayout;
  onLayoutChange: (
    layout: WorkspaceLayout | null,
    options?: { debounceHistory?: boolean },
  ) => void;
  connectionId: string;
  connectionLabels?: Map<string, string>;
  palette: TerminalPalette;
  fontFamily: string;
  fontSize: number;
  /** Font-table cell advance, when the loaded terminal font provides one. */
  advanceRatio?: number;
  /** Surface zoom factor. Defaults to 1. */
  surfaceZoom?: number;
  /** Whether surface zoom is relative to display DPI or an exact scale. */
  surfaceZoomMode?: SurfaceZoomMode;
  /** Native Wayland multitouch contacts or pointer-gesture compatibility. */
  surfaceTouchMode?: SurfaceTouchMode;

  focusedSessionId: SessionId | null;
  lruSessionIds: readonly SessionId[];
  /** Live surface keys ("connectionId:surfaceId") for cleanup of dead surface assignments. */
  liveSurfaceKeys?: readonly string[];
  /** Tab records mirrored independently of the workspace layout watch. */
  openTabs?: readonly OpenTab[];
  /** Locally closed tabs awaiting confirmation from the registry watch. */
  closingTabRefs?: ReadonlySet<string>;
  /** A newer registry snapshot can invalidate a point read during restore. */
  acceptTabRead?: (assignment: string, revision: bigint) => boolean;
  tabMetadata?: (
    connectionId: string,
    id: string,
  ) => WorkspaceSessionKvEntry | undefined;
  /** Additional session IDs to keep visible (e.g. side panel thumbnails). */
  extraVisibleSessions?: readonly SessionId[];
  manageVisibility?: boolean;
  onAssignmentsChange?: (assignments: LayoutAssignments) => void;
  /** Stable refs for hydration; an empty record keeps all windows parked. */
  storedAssignments?: Readonly<Record<string, string>>;
  storedParkedPlacements?: WorkspacePanePlacements;
  onParkedPlacementsChange?: (placements: WorkspacePanePlacements) => void;
  storedFocusedPaneId?: string | null;
  storedSoloedPaneId?: string | null;
  onSoloedPaneChange?: (paneId: string | null) => void;
  /** Changes when a new backend layout snapshot should replace local state. */
  restoreKey?: string;
  /** Authoritative stable refs are reported intact, including after resolve. */
  onUnresolvedAssignmentsChange?: (
    assignments: Readonly<Record<string, string>>,
  ) => void;
  /** Called when the current restore pass settles (or immediately when empty). */
  onAssignmentsResolved?: (resolved: boolean, creating: boolean) => void;
  onFocusSession: (id: SessionId | null) => void;
  onCreateInPane?: (
    paneId: string,
    command?: string,
    connectionId?: string,
  ) => void;
  onSwitcher?: () => void;
  onHelp?: () => void;
  /** Called with control functions so the parent can direct pane focus/assignments. */
  onFocusBySession?: (fn: (sessionId: SessionId) => void) => void;
  onFocusPane?: (fn: (paneId: string) => void) => void;
  onRestoreParkedWindow?: (
    fn: (assignment: string) => boolean,
  ) => void | (() => void);
  onAddFloatingWindow?: (
    fn: (assignment: string) => boolean,
  ) => void | (() => void);
  /** Add a compositor toplevel without replacing any managed occupant. */
  onAddManagedWindow?: (
    fn: (assignment: string) => boolean,
  ) => void | (() => void);
  onMoveSessionToPane?: (
    fn: (sessionId: SessionId, targetPaneId: string) => void,
  ) => void;
  onMoveToPane?: (
    fn: (value: string, targetPaneId: string, fromPaneId?: string) => void,
  ) => void | (() => void);
  /** Add a parked assignment as a tab in the window containing `sourcePaneId`. */
  onTabIntoPane?: (
    fn: (value: string, sourcePaneId: string) => boolean,
  ) => void | (() => void);
  /** Open an assignment as the active view tab in a stack. */
  onOpenTabInPane?: (
    fn: (value: string, sourcePaneId: string) => boolean,
  ) => void | (() => void);
  /** Open as a sibling in the target's current container layout. */
  onOpenInContainer?: (
    fn: (value: string, targetPaneId: string) => boolean,
  ) => void | (() => void);
  /** Called with a function that splits a pane, placing `value` in a new
   *  pane beside the target's current occupant (which is preserved). */
  onSplitPane?: (
    fn: (
      value: string,
      targetPaneId: string,
      direction?: "horizontal" | "vertical",
    ) => void,
  ) => void | (() => void);
  /** Reserve and measure a terminal's final pane before its server CREATE. */
  onReserveTerminalPane?: (fn: ReserveTerminalPane) => void | (() => void);
  onClearPaneAssignment?: (fn: ClearPaneAssignment) => void;
  /** Reset a manager with no remaining windows to one empty tiling pane. */
  onCollapseToSingle?: (assignment: string | null) => void;
  onFocusedPaneChange?: (paneId: string | null) => void;
  /** Publish toolbar actions for the focused occupied pane. */
  onFocusedPaneActionsChange?: (actions: PaneToolActions | null) => void;
  onRender?: (renderMs?: number) => void;
  /** Receives each terminal pane's surface as it mounts, so hyperlink hover
   *  and activation work in every split. */
  onTerminalSurface?: (surface: YasTerminalSurface | null) => void;
  /** Open an IDE tile from within a tile (commit view → editor). */
  onOpenTile?: (assignment: string) => void;
  /** Register visual hosts for Workspace-owned persistent web panes. */
  registerWebPaneHost?: WebPaneHostRegistrar;
  /** Drop a dragged IDE tile assignment into a specific pane. */
  onDropTile?: (
    assignment: string,
    paneId: string,
    sourcePaneId?: string,
  ) => void;
  /** Coarse pointer — keeps each pane's ✕ visible without a hover. */
  isMobileTouch?: boolean;
  /** Is this pane assignment lit by an activation (see LayoutTreeCtx)? */
  hasAttention?: (assignment: string) => boolean;
  /** Whether a session's connection is read-only (see LayoutTreeCtx). */
  isSessionReadOnly?: (sessionId: string) => boolean;
  /** Whether a whole connection is read-only (see LayoutTreeCtx). */
  isConnectionReadOnly?: (connectionId: string) => boolean;
  /** Close an IDE/web tab host-wide (Workspace owns the tab registry). */
  onCloseTab?: (assignment: string) => void;
  /** Request a native surface close; its catalogue determines removal. */
  onCloseSurface?: (connectionId: string, surfaceId: SurfaceId) => void;
}) {
  let layoutAlive = true;
  onCleanup(() => {
    layoutAlive = false;
  });
  const workspace = createYasWorkspace();
  const workspaceState = createYasWorkspaceState(workspace);
  const sessions = createYasSessions(workspace);

  const connection = createMemo(() => {
    const snap = workspaceState();
    return snap.connections.find((c) => c.id === props.connectionId) ?? null;
  });
  // Include "authenticating" so reconciliation can run while the native HELLO
  // catalogue is settling. The per-connection `readyConnectionIds`
  // filter inside reconcileAssignments preserves assignments for connections
  // that haven't completed the handshake, so this is safe and lets surfaces
  // propagate to the UI (e.g. PreviewPanel) before the snapshot is ready.
  const connected = () => {
    const status = connection()?.status;
    return status === "connected" || status === "authenticating";
  };

  const liveSessions = createMemo(() =>
    sessions().filter((session) => session.state !== "closed"),
  );
  const liveSessionIds = createMemo(() =>
    liveSessions().map((session) => session.id),
  );
  const [surfaceCatalogueRevision, setSurfaceCatalogueRevision] =
    createSignal(0);
  createEffect(
    () => workspaceState().connections,
    (connections) => {
      const releases: (() => void)[] = [];
      for (const snapshot of connections) {
        const connection = workspace.getConnection(snapshot.id);
        if (connection) {
          releases.push(
            connection.surfaceStore.onChange(() =>
              setSurfaceCatalogueRevision((revision) => revision + 1),
            ),
          );
        }
      }
      return () => releases.forEach((release) => release());
    },
  );

  function assignmentTitle(assignment: string): string {
    if (isTileAssignment(assignment) || isWebAssignment(assignment)) {
      return floatingWindowTitle(assignment, liveSessions(), null);
    }
    const parsed = parseSurfaceAssignment(assignment);
    if (parsed) {
      surfaceCatalogueRevision();
      const surface = workspace
        .getConnection(parsed.connectionId)
        ?.surfaceStore.getSurfaces()
        .get(parsed.surfaceId);
      return surface
        ? floatingWindowTitle(assignment, liveSessions(), surface)
        : "";
    }
    const session = liveSessions().find(
      (candidate) => candidate.id === assignment,
    );
    return session ? floatingWindowTitle(assignment, [session], null) : "";
  }

  const [root, setRoot] = createSignal(untrack(() => props.layout.root));
  const panes = createMemo(() => enumeratePanes(root()));
  const paneIds = createMemo(() => panes().map((pane) => pane.id));
  // A terminal is created only after its destination has real browser
  // geometry. Keep those deliberately empty leaves out of the ordinary empty
  // pane compactor until CREATE either commits the session or fails.
  interface PendingTerminal {
    leaf: LayoutLeaf;
    removed?: PanePlacement | "closed";
  }
  const pendingTerminalLeaves = new Map<LayoutLeaf, PendingTerminal>();
  const [pendingTerminalRevision, setPendingTerminalRevision] = createSignal(0);
  const touchPendingTerminals = () =>
    setPendingTerminalRevision((revision) => revision + 1);

  // The backend store carries stable PTY/surface/tab refs. Resolve them to
  // ephemeral live assignments as their remotes arrive, while retaining every
  // unresolved ref separately so a detached remote cannot erase session state.
  let pendingRefs: Record<string, string> = uniquePaneValues(
    untrack(() => props.storedAssignments) ?? {},
    untrack(paneIds),
  );
  const [pendingRefsRevision, setPendingRefsRevision] = createSignal(0);
  // The workspace watch can name a new window before this client sees
  // its terminal, surface or tab registry entry.
  const awaitingCatalogue = new Set<string>();
  // Closing a reserved pane cannot reach its terminal or window until this
  // client lists it. Handles are unique only within one server boot.
  const pendingCloses = new Map<string, bigint>();
  const [pendingClosesRevision, setPendingClosesRevision] = createSignal(0);
  // A command reserves its pane only until its first placement.
  const retiredCommands = new WeakSet<LayoutLeaf>();
  const [resolvingRefs, setResolvingRefs] = createSignal(
    Object.keys(pendingRefs).length > 0,
  );
  const [initialPlacementPassComplete, setInitialPlacementPassComplete] =
    createSignal(false);

  // Old device-local layout records contain a tree but no assignments. Keep
  // that tree intact through the first complete multi-connection catalogue
  // turn so Workspace can place every already-live surface before empty-pane
  // compaction runs. A microtask is intentional: connection snapshots,
  // surface placement, and this component's assignment callbacks all settle
  // synchronously from the same catalogue publication.
  createTrackedEffect(() => {
    if (initialPlacementPassComplete()) return;
    const connections = workspaceState().connections;
    if (connections.length === 0 || connections.some((conn) => !conn.ready))
      return;
    queueMicrotask(() => setInitialPlacementPassComplete(true));
  });

  function touchPendingRefs(): void {
    setPendingRefsRevision((revision) => revision + 1);
  }

  // Ordinary opens must preserve both watched references and pending
  // terminal creates. Command leaves also need to mount and keep their slot
  // before CREATE starts, but must be free to launch their own terminal.
  const reservations = createMemo(() => {
    pendingRefsRevision();
    pendingTerminalRevision();
    const pending = new Set(Object.keys(pendingRefs));
    const commands: string[] = [];
    let creating = false;
    for (const { id, leaf } of panes()) {
      if (pendingTerminalLeaves.has(leaf)) {
        pending.add(id);
        creating = true;
      } else if (leaf.command && !pending.has(id)) commands.push(id);
    }
    const occupied = commands.length
      ? new Set([...pending, ...commands])
      : pending;
    return { pending, occupied, creating };
  });

  function canCreateTerminal(paneId: string): boolean {
    return (
      layoutState().assignments[paneId] == null &&
      !reservations().pending.has(paneId)
    );
  }

  function paneOccupied(paneId: string): boolean {
    return (
      layoutState().assignments[paneId] != null ||
      reservations().occupied.has(paneId)
    );
  }

  function forgetPendingRef(paneId: string): void {
    if (!(paneId in pendingRefs)) return;
    delete pendingRefs[paneId];
    touchPendingRefs();
  }

  const [layoutState, setLayoutState] = createSignal<LayoutAssignments>(
    untrack(() => {
      // The effect below resolves saved stable refs as sessions arrive. An
      // empty record means every window is parked; only a fresh layout without
      // a saved assignment record may auto-fill.
      if (props.storedAssignments != null) {
        const assignments: Record<string, SessionId | null> = {};
        for (const paneId of paneIds()) {
          assignments[paneId] = null;
        }
        return { assignments };
      }
      const orderedSessionIds = buildCandidateOrder({
        liveSessionIds: liveSessionIds(),
        focusedSessionId: props.focusedSessionId,
        lruSessionIds: props.lruSessionIds,
      });
      return assignSessionsToPanes(panes(), orderedSessionIds);
    }),
  );

  let lastLayout = untrack(() => props.layout);
  let lastRestoreKey = untrack(() => props.restoreKey);

  // A watched snapshot brings its own assignments. Only a locally selected
  // layout should carry the old occupants over in pane order.
  createTrackedEffect(() => {
    const layout = props.layout;
    const restoreKey = props.restoreKey;
    if (restoreKey !== lastRestoreKey) {
      lastRestoreKey = restoreKey;
      lastLayout = layout;
      untrack(() => restoreLayout(layout));
      return;
    }
    if (layout === lastLayout) return;

    const next = carryAssignmentsToPanes({
      currentPanes: panes(),
      nextPanes: enumeratePanes(layout.root),
      previous: layoutState(),
      liveSessionIds: liveSessionIds(),
      stableRefs: pendingRefs,
    });
    pendingRefs = next.stableRefs ?? {};
    touchPendingRefs();
    lastLayout = layout;
    setRoot(layout.root);
    setLayoutState({ assignments: next.assignments });
  });

  const knownSessionIds = createMemo(() => sessions().map((s) => s.id));

  // Resolve stable backend-session refs progressively. The stable ref remains
  // beside its ephemeral live assignment even after success, so a transport
  // generation can remap native handles to new browser-local aliases. Only an
  // explicit pane edit removes or moves it.
  const tabsByRef = createMemo(
    () =>
      new Map(
        props.openTabs?.map(({ assignment }) => [
          placementRef(assignment),
          assignment,
        ]),
      ),
  );
  // A pane move keeps the read, while a watch hit or a close retires it.
  // If a remote PUT trailed a missed read and exceeded the inline limit,
  // its metadata tells us to retry once for that registration.
  interface TabLookup {
    connection: ReturnType<typeof workspace.getConnection>;
    generation: number;
    metadata?: WorkspaceSessionKvEntry;
    result?: Awaited<ReturnType<typeof resolveTab>>;
  }
  let tabLookups = new Map<string, TabLookup>();

  createTrackedEffect(() => {
    pendingRefsRevision();
    const entries = Object.entries(pendingRefs);
    const previousLookups = tabLookups;
    tabLookups = new Map();
    if (entries.length === 0) {
      setResolvingRefs(false);
      return;
    }
    const live = liveSessions();
    const snap = workspaceState();
    const liveSurfaceKeys = new Set(props.liveSurfaceKeys ?? []);
    const resolved: Record<string, string> = {};
    let waitingForInitialRemoteState = false;
    for (const [paneId, ref] of entries) {
      const parsed = parseWorkspaceRef(ref);
      if (!parsed) continue; // Preserve refs introduced by a newer UI.
      const conn = snap.connections.find(
        (candidate) => candidate.id === parsed.connectionId,
      );
      if (connectionAwaitingWorkspaceRestore(conn)) {
        waitingForInitialRemoteState = true;
      }
      if (parsed.kind === "surface") {
        const surfaceId = surfaceIdForWorkspaceRef(parsed);
        const key = `${parsed.connectionId}:${surfaceId}`;
        // A stable ref names identity, not liveness. Restoring it while the
        // connection is ready but its catalogue does not contain the surface
        // resurrects a destroyed window as a permanent black pane. Keep the
        // ref for a future reconnect, but only materialize a live assignment.
        if (liveSurfaceKeys.has(key)) {
          resolved[paneId] = surfaceAssignment(parsed.connectionId, surfaceId);
        }
        continue;
      }
      if (parsed.kind === "terminal") {
        const ptyId = ptyIdForWorkspaceRef(parsed);
        const session = live.find(
          (candidate) =>
            candidate.connectionId === parsed.connectionId &&
            candidate.ptyId === ptyId,
        );
        if (session) {
          resolved[paneId] = session.id;
        }
        continue;
      }
      // A late workspace update can reserve a tab we just closed. Neither
      // the old registry snapshot nor a point read should reopen it.
      if (props.closingTabRefs?.has(ref)) continue;
      // Registration on a remote can trail the layout write on home. A
      // missed point read must not suppress a later tabs/ watch update.
      const tab = tabsByRef().get(ref);
      if (tab) {
        resolved[paneId] = tab;
        continue;
      }
      if (
        untrack(layoutState).assignments[paneId] ||
        !conn?.supportsKv ||
        (conn.status !== "connected" && conn.status !== "authenticating")
      )
        continue;

      let lookup = previousLookups.get(ref);
      // A replacement connection can start at the same generation as its
      // predecessor. Never reuse that host's pending read or cached miss.
      const connection = workspace.getConnection(parsed.connectionId);
      const metadata = props.tabMetadata?.(parsed.connectionId, parsed.tabId);
      if (
        !lookup ||
        lookup.connection !== connection ||
        lookup.generation !== conn.generation ||
        (lookup.result === null && metadata && metadata !== lookup.metadata)
      ) {
        const request: TabLookup = {
          connection,
          generation: conn.generation,
          metadata,
        };
        lookup = request;
        const settle = (result: TabLookup["result"]) => {
          if (tabLookups.get(ref) !== request) return;
          request.result = result;
          touchPendingRefs();
        };
        resolveTab(workspace, parsed.connectionId, parsed.tabId).then(
          settle,
          () => settle(null),
        );
      }
      tabLookups.set(ref, lookup);
      if (lookup.result === undefined) waitingForInitialRemoteState = true;
      else if (lookup.result) {
        const { assignment, revision } = lookup.result;
        if (
          revision != null &&
          props.acceptTabRead?.(assignment, revision) === false
        ) {
          lookup.result = null;
          continue;
        }
        resolved[paneId] = assignment;
      }
    }

    if (Object.keys(resolved).length > 0) {
      setLayoutState((prev) => ({
        assignments: mergeUniquePaneAssignments(
          prev.assignments,
          resolved,
          paneIds(),
        ),
      }));
    }
    setResolvingRefs(waitingForInitialRemoteState);
  });

  // Capture identities for assignments created after hydration as soon as
  // their native mapping is available. This closes the reconnect window
  // between a user's pane edit and the next backend patch.
  createTrackedEffect(() => {
    pendingRefsRevision();
    const liveById = new Map(
      liveSessions().map((session) => [session.id, session]),
    );
    let changed = false;
    for (const [paneId, assignment] of Object.entries(
      layoutState().assignments,
    )) {
      if (!assignment || paneId in pendingRefs) continue;
      const surface = parseSurfaceAssignment(assignment);
      if (surface) {
        pendingRefs[paneId] = surfaceWorkspaceRefForId(
          surface.connectionId,
          surface.surfaceId,
        );
        changed = true;
        continue;
      }
      const session = liveById.get(assignment);
      if (!session || session.ptyId == null) continue;
      pendingRefs[paneId] = terminalWorkspaceRefForPtyId(
        session.connectionId,
        session.ptyId,
      );
      changed = true;
    }
    if (changed) touchPendingRefs();
  });

  // Durable mapping from session ID → native terminal identity. Survives
  // connection removal so that when a remote is re-added we can remap stale
  // pane assignments to newly created browser aliases for the same terminal.
  const durableSessionKeys = new Map<
    string,
    { connectionId: string; ref: string; boot?: bigint | null }
  >();

  // Single memo that builds both the session-replacement map (closed →
  // live session ID for the same PTY) and the session→connectionId map
  // (including entries for removed connections).  Both share the same
  // durableSessionKeys bookkeeping, so computing them together avoids
  // iterating sessions() twice.
  const sessionMaps = createMemo(() => {
    const allSessions = sessions();
    const boots = new Map(
      workspaceState()
        .connections.filter((connection) => connection.ready)
        .map((connection) => [connection.id, connection.bootGeneration]),
    );
    // Record every session we've ever seen so we can remap after a
    // remove-then-readd of a connection.
    for (const s of allSessions) {
      if (s.ptyId != null) {
        // Closed aliases can outlive a reboot and a reused handle. Keep
        // the boot on which this terminal was last known to be live.
        const boot =
          s.state !== "closed" ? boots.get(s.connectionId) : undefined;
        if (boot == null && durableSessionKeys.has(s.id)) continue;
        durableSessionKeys.set(s.id, {
          connectionId: s.connectionId,
          boot,
          ref: terminalWorkspaceRefForPtyId(s.connectionId, s.ptyId),
        });
      }
    }
    const liveByRef = new Map<string, string>();
    const connectionIds = new Map<string, string>();
    for (const s of allSessions) {
      connectionIds.set(s.id, s.connectionId);
      if (s.state !== "closed") {
        const key = durableSessionKeys.get(s.id)?.ref;
        if (key) liveByRef.set(key, s.id);
      }
    }
    const replacements = new Map<string, string>();
    const closedRefs = new Set<string>();
    for (const s of allSessions) {
      if (s.state === "closed") {
        const key = durableSessionKeys.get(s.id);
        if (!key) continue;
        const replacement = liveByRef.get(key.ref);
        // A terminal can appear and close between renders. Its native
        // snapshot still knows the last boot where it was live.
        const boot = s.bootGeneration ?? key.boot;
        if (replacement && replacement !== s.id) {
          replacements.set(s.id, replacement);
        } else if (boot != null && boot === boots.get(s.connectionId)) {
          closedRefs.add(key.ref);
        }
      }
    }
    // Remap sessions that were completely removed (connection destroyed)
    // but whose underlying PTY now has a live session again.  Also fill
    // in connectionIds for removed sessions.
    const currentIds = new Set(allSessions.map((s) => s.id));
    for (const [oldId, key] of durableSessionKeys) {
      if (!currentIds.has(oldId)) {
        if (!replacements.has(oldId)) {
          const replacement = liveByRef.get(key.ref);
          if (replacement) replacements.set(oldId, replacement);
        }
        connectionIds.set(oldId, key.connectionId);
      }
    }
    return { replacements, connectionIds, closedRefs, liveByRef };
  });

  createTrackedEffect(() => {
    if (!connected()) return;
    // Once mounted, the per-connection readiness check protects pending
    // panes. A slow remote must not hide a close on another connection.
    if (resolvingRefs() && !initialPlacementPassComplete()) return;
    const p = panes();
    const live = liveSessionIds();
    const known = knownSessionIds();
    const surfaceKeys = props.liveSurfaceKeys;
    const { replacements, connectionIds: sessionConns } = sessionMaps();
    // Only include connections that are both present AND ready.  A
    // connection that is present but not ready (reconnecting) has its
    // surface list momentarily empty — treating it as "ready" would
    // cause reconciliation to nuke surface assignments that will
    // reappear once the handshake finishes.
    const readyConns = new Set(
      workspaceState()
        .connections.filter((c) => c.ready)
        .map((c) => c.id),
    );
    // The catalogue can insert a sibling during this same reactive turn.
    // The setter already sees the new assignments while panes() still has
    // the old paths. Reconcile on the next run with a matching snapshot.
    const state = layoutState();
    setLayoutState((previous) => {
      if (previous !== state) return previous;
      const next = reconcileAssignments({
        panes: p,
        previous,
        liveSessionIds: live,
        knownSessionIds: known,
        liveSurfaceKeys: surfaceKeys,
        readyConnectionIds: readyConns,
        sessionReplacements: replacements,
        sessionConnectionIds: sessionConns,
      });
      if (sameAssignments(previous.assignments, next.assignments))
        return previous;
      // A peer's terminal close can arrive before its layout update. Remove
      // that command with its occupant instead of starting it again.
      for (const { id, leaf } of p) {
        if (leaf.command && previous.assignments[id] && !next.assignments[id])
          retiredCommands.add(leaf);
      }
      return next;
    });
  });

  // LayoutContainer does not discover surfaces on its own; callers assign them
  // explicitly via moveToPane.

  const assignedInPaneOrder = createMemo(() =>
    paneIds()
      .map((paneId) => layoutState().assignments[paneId])
      .filter((v): v is SessionId => v != null && !isContentAssignment(v)),
  );

  // focusedPaneId is the single source of truth for which pane is active.
  function restoredSoloedPaneId(ids = paneIds()): string | null {
    const stored = props.storedSoloedPaneId;
    return stored && ids.length > 1 && ids.includes(stored) ? stored : null;
  }
  const [focusedPaneId, setFocus] = createSignal<string | null>(
    untrack(() => {
      const solo = restoredSoloedPaneId();
      if (solo) return solo;
      const stored = props.storedFocusedPaneId;
      if (stored && paneIds().includes(stored)) return stored;
      if (!props.focusedSessionId) return paneIds()[0] ?? null;
      return (
        paneIds().find(
          (id) => layoutState().assignments[id] === props.focusedSessionId,
        ) ??
        paneIds()[0] ??
        null
      );
    }),
  );
  let layoutElement!: HTMLDivElement;
  let floatingScene: FloatingScene | null = null;
  const initialFocus = untrack(focusedPaneId);
  const [recentPaneIds, setRecentPaneIds] = createSignal<string[]>(
    initialFocus ? [initialFocus] : [],
  );
  // A peer can replace the selected tab without changing its path. Refresh
  // its position in the remapped history even if the focus signal is equal.
  function setFocusedPaneId(paneId: string | null) {
    setFocus(paneId);
    if (!paneId) return;
    setRecentPaneIds((ids) =>
      ids[0] === paneId
        ? ids
        : [paneId, ...ids.filter((candidate) => candidate !== paneId)],
    );
  }

  /** Sway-style layout intent, consumed by the next populated open. */
  const [nextSplitDirection, setNextSplitDirection] =
    createSignal<TiledLayout | null>(null);
  const [parkedPlacements, setParkedPlacements] =
    createSignal<WorkspacePanePlacements>(
      untrack(() => props.storedParkedPlacements) ?? {},
    );

  function placementRef(assignment: string): string | null {
    const surface = parseSurfaceAssignment(assignment);
    if (surface)
      return surfaceWorkspaceRefForId(surface.connectionId, surface.surfaceId);
    if (isTileAssignment(assignment) || isWebAssignment(assignment)) {
      const tab = stripConn(assignment);
      return tab ? tabWorkspaceRef(tab.connectionId, tabId(tab.bare)) : null;
    }
    const session = liveSessions().find((session) => session.id === assignment);
    return session?.ptyId != null
      ? terminalWorkspaceRefForPtyId(session.connectionId, session.ptyId)
      : (durableSessionKeys.get(assignment)?.ref ?? null);
  }

  function parkedPlacement(assignment: string) {
    const ref = placementRef(assignment);
    const placement = ref ? untrack(parkedPlacements)[ref] : undefined;
    const viewport = layoutElement?.getBoundingClientRect();
    return placement?.mode === "floating" && placement.viewport && viewport
      ? {
          ...placement,
          rect: rebaseFloatingRect(
            placement.rect,
            placement.viewport,
            viewport,
          ),
        }
      : placement;
  }

  createEffect(parkedPlacements, (value) => {
    props.onParkedPlacementsChange?.(value);
  });

  // Any explicit placement consumes the remembered slot, including a drag
  // into a different container. Parking publishes both changes in one batch.
  createTrackedEffect(() => {
    const shown = new Set(
      Object.values(layoutState().assignments)
        .filter((value): value is string => value != null)
        .map(placementRef),
    );
    setParkedPlacements((previous) => {
      const entries = Object.entries(previous);
      const retained = entries.filter(([ref]) => !shown.has(ref));
      return retained.length === entries.length
        ? previous
        : Object.fromEntries(retained);
    });
  });

  // Both keyboard navigation and floating stacking order are local. When
  // pane paths change, keep their history attached to the surviving views.
  function remapPaneHistory(
    paths: ReadonlyMap<string, string>,
    nextRoot: LayoutNode,
  ) {
    const history = [...untrack(recentPaneIds)];
    const selected = untrack(tabMemory);
    // Keep a surviving pane from each visible tab. The tab can itself
    // be a split whose last focused pane was closed by a peer.
    function rememberVisible(
      node: LayoutNode,
      path: string,
    ): string | undefined {
      if (node.type === "leaf") return paths.has(path) ? path : undefined;
      const grouped =
        node.direction === "tabs" || node.direction === "stacking";
      let visible: string | undefined;
      node.children.forEach(({ node }, i) => {
        const child = path ? `${path}.${i}` : String(i);
        const survivor = rememberVisible(node, child);
        if (!grouped) visible ??= survivor;
        else if (i === (selected[path] ?? 0) && survivor) {
          visible = survivor;
          // An unvisited group starts with its first child. A visited
          // group keeps its place ahead of previously selected tabs.
          const index = history.findIndex(
            (id) => id === child || id.startsWith(child + "."),
          );
          if (index < 0) history.push(survivor);
          else if (!paths.has(history[index])) history[index] = survivor;
        }
      });
      return visible;
    }
    const previousRoot = untrack(root);
    rememberVisible(previousRoot, "");
    setRecentPaneIds(
      [...new Set(history)].flatMap((id) => paths.get(id) ?? []),
    );
    setRaiseOrder((order) => {
      if (!order.length) return order;
      // A peer can move a tab between two surviving frames. Keep stacking
      // order on the same frame owners as pointer capture.
      if (
        previousRoot.type !== "split" ||
        previousRoot.direction !== "workspace" ||
        nextRoot.type !== "split" ||
        nextRoot.direction !== "workspace"
      )
        return [];
      const before = identifyLayoutChildren([], previousRoot.children);
      const after = identifyLayoutChildren(before, nextRoot.children);
      const positions = new Map<object, string>();
      after.forEach(({ key, child }, index) => {
        if (child.rect) positions.set(key, String(index));
      });
      return order.flatMap(
        (id) => positions.get(before[Number(id)]?.key) ?? [],
      );
    });
  }

  function restoreLayout(layout: WorkspaceLayout) {
    // Keep each surviving view mounted, even if a split changed its path.
    // Locally opened editor/web tabs may not have a pending ref yet.
    const previousRefs = { ...pendingRefs };
    const previous = layoutState().assignments;
    for (const [id, value] of Object.entries(previous)) {
      if (!value || previousRefs[id]) continue;
      const ref = placementRef(value);
      if (ref) previousRefs[id] = ref;
    }
    const ids = enumeratePanes(layout.root).map(({ id }) => id);
    const nextRefs = uniquePaneValues(props.storedAssignments ?? {}, ids);
    // Until CREATE returns, a command has no ref. Its retained leaf still
    // identifies the pane that owns local focus and tab selection.
    const oldIds = new Map<string | LayoutLeaf, string>(
      panes().map(({ id, leaf }) => [previousRefs[id] ?? leaf, id]),
    );
    const nextRoot = retainAssignedLeaves(
      root(),
      previousRefs,
      layout.root,
      nextRefs,
      {
        has: (leaf) => pendingTerminalLeaves.has(leaf),
        reconfigure(from, to) {
          const launch = pendingTerminalLeaves.get(from)!;
          pendingTerminalLeaves.delete(from);
          launch.leaf = to;
          pendingTerminalLeaves.set(to, launch);
          oldIds.set(to, oldIds.get(from)!);
        },
      },
    );
    const assignments: Record<string, string | null> = {};
    const paths = new Map<string, string>();
    let moved = false;
    awaitingCatalogue.clear();
    for (const { id, leaf } of enumeratePanes(nextRoot)) {
      const ref = nextRefs[id];
      const oldId = oldIds.get(ref ?? leaf);
      if (oldId) {
        paths.set(oldId, id);
        if (oldId !== id) moved = true;
      }
      assignments[id] = ref && oldId ? (previous[oldId] ?? null) : null;
      // The first catalogue of a new connection already covers this layout.
      const connectionId = ref && parseWorkspaceRef(ref)?.connectionId;
      if (
        !assignments[id] &&
        connectionId &&
        catalogueStarted(
          workspaceState().connections.find((c) => c.id === connectionId),
        )
      )
        awaitingCatalogue.add(ref);
    }
    // A structural change can detach the old slot before PersistentPanes
    // reattaches its contents. Remember the exact control (e.g. editor search)
    // while it still owns focus, ahead of the slot's default focus fallback.
    const active = document.activeElement;
    if (active instanceof HTMLElement && layoutElement.contains(active)) {
      queueMicrotask(() => {
        if (
          layoutAlive &&
          props.manageVisibility !== false &&
          document.activeElement === document.body &&
          active.isConnected &&
          active.closest("[data-yas-pane-focused]")
        ) {
          active.focus({ preventScroll: true });
        }
      });
    }
    // Resizing and soloing leave the reference map intact. Avoid restarting
    // tab fetches or waiting for catalogue resolution on every mouse move.
    const refsChanged = !sameAssignments(pendingRefs, nextRefs);
    if (refsChanged || moved) remapPaneHistory(paths, nextRoot);
    if (refsChanged) {
      pendingRefs = nextRefs;
      touchPendingRefs();
      setResolvingRefs(Object.keys(pendingRefs).length > 0);
    }
    setRoot(nextRoot);
    setLayoutState({ assignments });
    setParkedPlacements(props.storedParkedPlacements ?? {});
    // The solo path belongs to the incoming tree. Install them together so
    // the local tree-change effect cannot clear a freshly received solo.
    const solo = restoredSoloedPaneId(ids);
    soloRoot = nextRoot;
    setSoloedPaneId(solo);
    const focused = focusedPaneId();
    const storedFocus =
      solo ??
      (focused && paths.get(focused)) ??
      focused ??
      props.storedFocusedPaneId;
    setFocusedPaneId(
      storedFocus && ids.includes(storedFocus) ? storedFocus : (ids[0] ?? null),
    );
  }

  /**
   * The soloed pane: rendered filling the workspace, siblings hidden.
   *
   * Hidden, not unmounted, and the tree is never rewritten. Both matter.
   * Replacing `root()` with the soloed subtree would renumber every pane id
   * (they are positional paths — see `enumeratePanes`) and unmount the
   * siblings, disposing terminal surfaces and resetting editors; a one-child
   * tiled split would be redundant. Hiding costs nothing to undo.
   *
   * Stored alongside the tree in the backend workspace's KV record.
   */
  const [soloedPaneId, setSoloedPaneId] = createSignal<string | null>(
    untrack(restoredSoloedPaneId),
  );
  // Surface components survive weight/rect changes. Remeasure their final
  // boxes after every layout update, including updates that leave visibility
  // unchanged and therefore do not rerun the binding's visibility effect.
  const surfaceResizeRevision = createMemo<number>((revision = 0) => {
    root();
    soloedPaneId();
    props.fontSize;
    return revision + 1;
  });
  function toggleSolo(paneId: string) {
    // Nothing to solo against in a single-pane layout.
    if (paneIds().length < 2) return;
    setSoloedPaneId((cur) => (cur === paneId ? null : paneId));
    focusPane(paneId);
  }
  // A pane id only means something against the tree that minted it, so any
  // change of shape drops the solo rather than soloing whatever now sits at
  // that path.
  let soloRoot = untrack(root);
  createEffect(
    () => [root(), paneIds()] as const,
    ([currentRoot, ids]) => {
      const solo = untrack(soloedPaneId);
      const treeChanged = currentRoot !== soloRoot;
      soloRoot = currentRoot;
      if (solo && (treeChanged || !ids.includes(solo) || ids.length < 2)) {
        setSoloedPaneId(null);
      }
    },
  );
  createEffect(soloedPaneId, (value) => {
    props.onSoloedPaneChange?.(value);
  });

  // An empty leaf is not a reusable slot. Once restore has had a chance to
  // resolve stable identities, remove every unoccupied branch before any new
  // surface placement is released by onAssignmentsResolved. The sole exception
  // is one plain leaf when the workspace has no content at all: that is the
  // empty-workspace launcher, never a gap beside a real window.
  createTrackedEffect(() => {
    pendingTerminalRevision();
    pendingRefsRevision();
    if (!initialPlacementPassComplete()) return;
    const previous = layoutState();
    const snapshots = workspaceState().connections;
    // Reserve only the affected leaves. One late catalogue must not leave
    // holes elsewhere when another terminal or surface closes.
    const retained = new Set(pendingTerminalLeaves.keys());
    for (const { id, leaf } of panes()) {
      const ref = pendingRefs[id];
      if (!ref) continue;
      // The resolver can have queued the live assignment in this turn.
      // Keep the reservation until it is visible in the same snapshot.
      if (previous.assignments[id] != null) {
        awaitingCatalogue.delete(ref);
        continue;
      }
      const parsed = parseWorkspaceRef(ref);
      const connection = snapshots.find((c) => c.id === parsed?.connectionId);
      // Whatever this connection still lacks after it starts over is gone.
      if (!catalogueStarted(connection)) awaitingCatalogue.delete(ref);
      // The layout can trail both creation and close. A surface can even
      // come and go between renders without ever getting a live alias.
      let closed = false;
      if (parsed?.kind === "terminal") {
        const { closedRefs, liveByRef } = sessionMaps();
        const alias = liveByRef.get(ref);
        // A remote can become ready in the same turn as its terminals.
        // The resolver assigns this one next, unless it has another pane.
        if (alias && !Object.values(previous.assignments).includes(alias)) {
          retained.add(leaf);
          continue;
        }
        closed = closedRefs.has(ref);
      }
      if (parsed?.kind === "surface") {
        surfaceCatalogueRevision();
        const store = workspace.getConnection(
          parsed.connectionId,
        )?.surfaceStore;
        const surfaceId = surfaceIdForWorkspaceRef(parsed);
        // Hiding app windows empties this client's display list while the
        // server still reports the surface. Keep its shared assignment.
        if (store?.getSurfaces().has(surfaceId)) {
          retained.add(leaf);
          continue;
        }
        closed = store?.wasSurfaceDestroyed(surfaceId) ?? false;
      }
      if (
        (awaitingCatalogue.has(ref) && !closed) ||
        !parsed ||
        // Tab registration can follow even the initial workspace snapshot
        // and a completed point lookup on a ready connection.
        parsed.kind === "tab" ||
        !connection?.ready
      ) {
        retained.add(leaf);
      } else {
        if (closed && leaf.command) retiredCommands.add(leaf);
        // Pruning keeps launchers and command leaves. A dead native ref
        // would reserve either one indefinitely and suppress its command.
        forgetPendingRef(id);
      }
    }
    const compacted = pruneUnassignedPanes(
      root(),
      previous.assignments,
      retained,
      retiredCommands,
    );
    if (!compacted) return;

    const nextPending: Record<string, string> = {};
    for (const { id, leaf } of panes()) {
      const ref = pendingRefs[id];
      const nextPaneId = compacted.paneIdMap.get(id);
      if (
        ref &&
        nextPaneId &&
        (previous.assignments[id] != null || retained.has(leaf))
      ) {
        nextPending[nextPaneId] = ref;
      }
    }
    const previousFocus = untrack(focusedPaneId);
    const nextPanes = enumeratePanes(compacted.root);
    const nextFocus =
      (previousFocus ? compacted.paneIdMap.get(previousFocus) : null) ??
      nextPanes.find(({ id }) => compacted.assignments[id] != null)?.id ??
      nextPanes[0]?.id ??
      null;
    pendingRefs = nextPending;
    touchPendingRefs();
    remapPaneHistory(compacted.paneIdMap, compacted.root);
    setSoloedPaneId(null);
    setLayoutState({ assignments: compacted.assignments });
    updateRoot(compacted.root);
    setFocusedPaneId(nextFocus);
  });

  // Derive the focused session from the focused pane.
  // Returns null if the pane holds a surface rather than a session.
  const focusedPaneSessionId = createMemo(() => {
    const fpId = focusedPaneId();
    if (!fpId) return null;
    const value = layoutState().assignments[fpId] ?? null;
    return value && !isContentAssignment(value) ? value : null;
  });

  // Keep focusedPaneId valid when panes change.
  createEffect(
    () => [focusedPaneId(), paneIds()] as const,
    ([focused, ids]) => {
      if (focused != null && !ids.includes(focused))
        setFocusedPaneId(ids[0] ?? null);
    },
  );

  // Push our derived session up to Workspace.
  createEffect(
    () =>
      resolvingRefs()
        ? null
        : terminalFocusRequest(focusedPaneSessionId(), props.focusedSessionId),
    (request) => {
      if (request) props.onFocusSession(request);
    },
  );

  function paneOwner(value: string): string | undefined {
    const ids = paneIds();
    const previous = layoutState().assignments;
    const shown = ids.find((id) => previous[id] === value);
    if (shown) return shown;
    const ref = placementRef(value);
    if (!ref) return;
    return ids.find((id) => previous[id] == null && pendingRefs[id] === ref);
  }

  // A local open or drop may supply the assignment before the catalogue
  // watch does. Return the updated map too, since a move in this same turn
  // would otherwise read an empty source until Solid flushes the write.
  function resolvePaneOwner(value: string) {
    const pane = paneOwner(value);
    if (!pane) return;
    const previous = layoutState().assignments;
    if (previous[pane] === value) return { pane, assignments: previous };
    awaitingCatalogue.delete(pendingRefs[pane]);
    // Let Workspace register an explicitly opened tab even if its registry
    // entry was missing. Native assignments keep their stable identities.
    if (isTileAssignment(value) || isWebAssignment(value))
      forgetPendingRef(pane);
    const next = setLayoutState((prev) => ({
      assignments: { ...prev.assignments, [pane]: value },
    }));
    return { pane, assignments: next.assignments };
  }

  function focusExistingPane(value: string): boolean {
    const owner = resolvePaneOwner(value);
    if (!owner) return false;
    focusPane(owner.pane);
    return true;
  }

  // Allow Workspace to focus a specific session's pane (e.g. from menu).
  // If the session is already visible in a pane, focus that pane.
  // Otherwise swap it into the currently focused pane so sidebar clicks work.
  function focusBySession(sessionId: SessionId) {
    if (focusExistingPane(sessionId) || restoreParkedWindow(sessionId)) return;
    const fpId = focusedPaneId();
    if (fpId && paneOccupied(fpId)) {
      openInContainer(sessionId, fpId);
    } else if (fpId) {
      moveToPane(sessionId, fpId);
    }
  }

  createEffect(
    () => props.onFocusBySession,
    (register) => {
      register?.(focusBySession);
    },
  );

  // A peer can remove a target during a drag or terminal CREATE. Resolve
  // its replacement before splitting so a stale path cannot turn a split
  // into an assignment that evicts the remaining occupant.
  function currentPaneId(requested: string): string {
    const ids = paneIds();
    if (ids.includes(requested)) return requested;
    const focused = focusedPaneId();
    return focused && ids.includes(focused) ? focused : (ids[0] ?? requested);
  }

  function moveToPane(
    value: string,
    targetPaneId: string,
    fromPaneId?: string,
  ) {
    const valid = paneIds();
    const pane = currentPaneId(targetPaneId);
    // A peer may have moved or parked the dragged view. Both kinds of
    // center drop use its current owner, irrespective of the source path.
    if (fromPaneId && openTabInPane(value, pane)) return;
    const owner = resolvePaneOwner(value);
    const previous = owner?.assignments ?? layoutState().assignments;
    const source = owner?.pane === pane ? undefined : owner?.pane;
    // A locally opened tab may not yet have a stable ref. Move the
    // displaced pane's ref independently so both owners stay in sync.
    const sourceRef = source && pendingRefs[source];
    const targetRef = pendingRefs[pane];
    if (sourceRef || (targetRef && previous[pane] !== value)) {
      if (sourceRef) pendingRefs[pane] = sourceRef;
      else delete pendingRefs[pane];
      if (source) {
        if (targetRef) pendingRefs[source] = targetRef;
        else delete pendingRefs[source];
      }
      touchPendingRefs();
    }
    setLayoutState((prev) => {
      const assignments = assignmentsAfterDrop(
        prev.assignments,
        value,
        pane,
        source,
        valid,
      );
      return assignments ? { ...prev, assignments } : prev;
    });
    if (source) {
      // Move pending launches and command settings with their owners.
      // Leaving a command in the newly empty slot would start it again.
      const current = root();
      soloRoot = swapPaneLeaves(current, source, pane);
      if (sameLayoutTree(current, soloRoot)) setRoot(soloRoot);
      else updateRoot(soloRoot);
    }
    focusPane(pane);
  }

  function moveSessionToPane(sessionId: SessionId, targetPaneId: string) {
    moveToPane(sessionId, targetPaneId);
  }

  createEffect(
    () => props.onMoveSessionToPane,
    (register) => {
      register?.(moveSessionToPane);
    },
  );
  createEffect(
    () => props.onMoveToPane,
    (register) => register?.(moveToPane),
  );

  /** Add one view tab. Root + assignment rekeying is one batch so no
   * intermediate frame can duplicate or lose either surface. */
  function addTabToPane(
    value: string,
    sourcePaneId: string,
    activate: boolean,
  ): boolean {
    // Commands, measured terminals and watched resources own their slots
    // before the live assignment arrives. Center drops must group with them.
    if (!paneOccupied(sourcePaneId)) return false;
    const sourceValue = layoutState().assignments[sourcePaneId] ?? null;
    // A URL command opens through the same path as a dock drop. Let it
    // fill its own reservation instead of grouping with its empty launcher.
    const web = parseWebAssignment(value);
    if (
      web?.connectionId === props.connectionId &&
      canCreateTerminal(sourcePaneId)
    ) {
      const leaf = panes().find(({ id }) => id === sourcePaneId)?.leaf;
      if (leaf?.command === web.url) {
        if (!focusExistingPane(value)) return false;
        // A peer already placed this URL. A swap would leave the
        // command in the old pane, reserving an empty view indefinitely.
        retiredCommands.add(leaf);
        touchPendingTerminals();
        return true;
      }
    }
    // A dock drag carries no source path. If a peer has since restored
    // that view, group the existing leaf instead of swapping the panes.
    if (activate) {
      const owner = resolvePaneOwner(value);
      if (owner) {
        if (owner.pane === sourcePaneId) {
          focusPane(sourcePaneId);
          return true;
        }
        const movement = moveViewIntoStack(
          root(),
          owner.assignments,
          owner.pane,
          sourcePaneId,
        );
        if (!movement) return false;
        applyLayoutMutation(movement);
        return true;
      }
    } else if (paneOwner(value)) return false;
    const inserted = insertTabAtPane(root(), sourcePaneId);
    if (!inserted) return false;

    const sourcePending = pendingRefs[sourcePaneId];
    forgetPendingRef(inserted.newPaneId);
    if (sourcePending && inserted.sourcePaneId !== sourcePaneId) {
      delete pendingRefs[sourcePaneId];
      pendingRefs[inserted.sourcePaneId] = sourcePending;
      touchPendingRefs();
    }
    setLayoutState((state) => {
      const assignments = { ...state.assignments };
      if (inserted.sourcePaneId !== sourcePaneId) {
        delete assignments[sourcePaneId];
        assignments[inserted.sourcePaneId] = sourceValue;
      }
      assignments[inserted.newPaneId] = value;
      return { ...state, assignments };
    });
    updateRoot(inserted.root);
    setFocusedPaneId(activate ? inserted.newPaneId : inserted.sourcePaneId);
    return true;
  }

  /** A parked-card drop keeps the dragged source active. */
  function tabIntoPane(value: string, sourcePaneId: string): boolean {
    return addTabToPane(value, sourcePaneId, false);
  }

  /** Explicit center grouping makes the new view the active tab. */
  function openTabInPane(value: string, sourcePaneId: string): boolean {
    return addTabToPane(value, sourcePaneId, true);
  }

  createEffect(
    () => props.onTabIntoPane,
    (register) => register?.(tabIntoPane),
  );

  /** Ordinary opens add a child using the container layout the user selected.
   * A lone root defaults to a geometric split. Tabs are therefore only made by
   * an explicit tabbed container or an explicit center-drop grouping action. */
  function openInContainer(value: string, targetPaneId: string): boolean {
    const ids = paneIds();
    targetPaneId = currentPaneId(targetPaneId);
    if (focusExistingPane(value)) return true;
    if (!paneOccupied(targetPaneId)) {
      const occupied = ids.find(paneOccupied);
      if (!occupied) {
        moveToPane(value, targetPaneId);
        return true;
      }
      targetPaneId = occupied;
    }
    if (paneIsFloating(root(), targetPaneId)) {
      return addFloatingWindow(value);
    }
    const targetElement = layoutElement?.querySelector<HTMLElement>(
      `[data-yas-pane-id="${targetPaneId}"]`,
    );
    const targetRect = targetElement?.getBoundingClientRect();
    const inherited = paneParentLayout(root(), targetPaneId);
    const inheritedTiled: TiledLayout | null =
      inherited === "horizontal" ||
      inherited === "vertical" ||
      inherited === "tabs" ||
      inherited === "stacking"
        ? inherited
        : null;
    const direction: TiledLayout =
      nextSplitDirection() ??
      inheritedTiled ??
      (targetRect && targetRect.height > targetRect.width
        ? "vertical"
        : "horizontal");
    const mutation = splitPaneWithAssignment(
      root(),
      layoutState().assignments,
      targetPaneId,
      value,
      direction,
    );
    if (!mutation) return false;
    setNextSplitDirection(null);
    applyLayoutMutation(mutation);
    return true;
  }

  createEffect(
    () => props.onOpenInContainer,
    (register) => register?.(openInContainer),
  );
  createEffect(
    () => props.onOpenTabInPane,
    (register) => register?.(openTabInPane),
  );

  // Open a populated container beside the target. The pure engine extends a
  // matching parent (sway's flat split containers) and nests only when the
  // requested axis differs.
  function splitPane(
    value: string,
    targetPaneId: string,
    requestedDirection?: "horizontal" | "vertical",
  ) {
    // A peer may have placed the terminal before CREATE returned.
    if (focusExistingPane(value)) return;
    targetPaneId = currentPaneId(targetPaneId);
    const targetElement = layoutElement?.querySelector<HTMLElement>(
      `[data-yas-pane-id="${targetPaneId}"]`,
    );
    const targetRect = targetElement?.getBoundingClientRect();
    const direction =
      requestedDirection ??
      nextSplitDirection() ??
      (targetRect && targetRect.height > targetRect.width
        ? "vertical"
        : "horizontal");
    const cur = root();
    if (
      cur.type === "split" &&
      cur.direction === "workspace" &&
      paneIsFloating(cur, targetPaneId)
    ) {
      const mutation = addTiledWindowToWorkspace(
        cur,
        layoutState().assignments,
        value,
      );
      if (mutation) applyLayoutMutation(mutation);
      return;
    }
    const mutation = splitPaneWithAssignment(
      cur,
      layoutState().assignments,
      targetPaneId,
      value,
      direction,
    );
    if (!mutation) {
      moveToPane(value, targetPaneId);
      return;
    }
    setNextSplitDirection(null);
    applyLayoutMutation(mutation);
  }

  createEffect(
    () => props.onSplitPane,
    (register) => {
      register?.(splitPane);
    },
  );

  let terminalReservationSequence = 0;
  let insertingTerminalPane = false;

  function terminalPaneSize(leaf: LayoutLeaf): {
    rows: number;
    cols: number;
  } | null {
    const pane = enumeratePanes(root()).find(
      (candidate) => candidate.leaf === leaf,
    );
    if (!pane || !layoutElement) return null;
    const element = layoutElement.querySelector<HTMLElement>(
      `[data-yas-pane-id="${pane.id}"]`,
    );
    if (!element || element.clientWidth <= 0 || element.clientHeight <= 0)
      return null;
    const cell = measureCell(
      props.fontFamily,
      resolveLeafFontSize(leaf, props.fontSize),
      undefined,
      props.advanceRatio,
    );
    return {
      rows: Math.min(
        0xffff,
        Math.max(1, Math.floor(element.clientHeight / cell.h)),
      ),
      cols: Math.min(
        0xffff,
        Math.max(1, Math.floor(element.clientWidth / cell.w)),
      ),
    };
  }

  /**
   * Materialize the pane a terminal will occupy before sending CREATE. This
   * makes the process's first TIOCGWINSZ agree with the browser instead of
   * starting every application at 80x24 and correcting it one frame later.
   */
  async function reserveTerminalPane(
    requestedPaneId: string,
    placement: "container" | "split" = "container",
  ): Promise<TerminalPaneReservation | null> {
    const target = panes().find(({ id }) => id === requestedPaneId);
    if (!target) return null;
    // A preceding split in this turn can change the target's path. Wait
    // just for Solid to mount the new tree, never for a CREATE reply.
    while (insertingTerminalPane) {
      await Promise.resolve();
      if (!layoutAlive) return null;
      const moved = panes().find(({ leaf }) => leaf === target.leaf);
      if (!moved) return null;
      requestedPaneId = moved.id;
    }

    const launch: PendingTerminal = { leaf: target.leaf };
    let inserted = false;
    if (
      pendingTerminalLeaves.has(launch.leaf) ||
      !canCreateTerminal(requestedPaneId)
    ) {
      const marker = `yas-terminal-reservation:${++terminalReservationSequence}`;
      const targetElement = layoutElement?.querySelector<HTMLElement>(
        `[data-yas-pane-id="${requestedPaneId}"]`,
      );
      const targetRect = targetElement?.getBoundingClientRect();
      const currentRoot = root();
      let mutation: LayoutMutation | null;

      if (
        placement === "container" &&
        currentRoot.type === "split" &&
        currentRoot.direction === "workspace" &&
        paneIsFloating(currentRoot, requestedPaneId)
      ) {
        mutation = addFloatingWindowToWorkspace(
          currentRoot,
          layoutState().assignments,
          marker,
          cascadeRect(panesByFloatingMode(currentRoot).floating.length),
        );
      } else {
        const inherited =
          placement === "container"
            ? paneParentLayout(currentRoot, requestedPaneId)
            : null;
        const inheritedTiled: TiledLayout | null =
          inherited === "horizontal" ||
          inherited === "vertical" ||
          inherited === "tabs" ||
          inherited === "stacking"
            ? inherited
            : null;
        const direction: TiledLayout =
          nextSplitDirection() ??
          inheritedTiled ??
          (targetRect && targetRect.height > targetRect.width
            ? "vertical"
            : "horizontal");
        mutation = splitPaneWithAssignment(
          currentRoot,
          layoutState().assignments,
          requestedPaneId,
          marker,
          direction,
        );
      }
      if (!mutation) return null;
      const reserved = enumeratePanes(mutation.root).find(
        (pane) => mutation.assignments[pane.id] === marker,
      );
      if (!reserved) return null;
      launch.leaf = reserved.leaf;
      mutation.assignments[reserved.id] = null;
      pendingTerminalLeaves.set(launch.leaf, launch);
      touchPendingTerminals();
      setNextSplitDirection(null);
      applyLayoutMutation(mutation);
      inserted = true;
    } else {
      pendingTerminalLeaves.set(launch.leaf, launch);
      touchPendingTerminals();
    }

    // Let Solid flush the new leaf before forcing browser layout through the
    // clientWidth/clientHeight reads above.
    if (inserted) insertingTerminalPane = true;
    await Promise.resolve();
    if (inserted) insertingTerminalPane = false;

    let settled = false;
    const release = () => {
      if (settled) return null;
      settled = true;
      if (!layoutAlive) return null;
      // A sibling CREATE can commit or roll back in this same turn. Read
      // its assignments and the resulting paths together before using ours.
      flush();
      if (!layoutAlive) return null;
      if (pendingTerminalLeaves.get(launch.leaf) !== launch) return null;
      pendingTerminalLeaves.delete(launch.leaf);
      touchPendingTerminals();
      return (
        panes().find((candidate) => candidate.leaf === launch.leaf)?.id ?? null
      );
    };
    const cancel = () => {
      const currentPaneId = release();
      // A command is already in the watched tree before CREATE. Leaving
      // it empty would keep its reservation and launch it again on reload.
      if (
        (inserted || launch.leaf.command) &&
        currentPaneId &&
        !pendingRefs[currentPaneId] &&
        layoutState().assignments[currentPaneId] == null
      )
        removePaneWithPlacement(currentPaneId, false);
    };
    return {
      size: terminalPaneSize(launch.leaf),
      commit(assignment: string) {
        if (settled) return false;
        const currentPaneId = release();
        // Switching workspaces disposes this layout while CREATE can still
        // finish. Honor an explicit close via the shared protocol workspace.
        if (launch.removed === "closed") {
          const session = workspace.getSession(assignment);
          if (session && session.state !== "closed")
            void workspace.closeSession(assignment);
          return "removed";
        }
        if (!layoutAlive) return "removed";
        if (launch.removed) {
          const ref = placementRef(assignment);
          if (ref && !paneOwner(assignment))
            rememberParkedPlacement(ref, launch.removed);
          return "removed";
        }
        if (
          currentPaneId == null ||
          layoutState().assignments[currentPaneId] != null ||
          pendingRefs[currentPaneId]
        )
          return false;
        // A peer may have placed the terminal elsewhere while this slot
        // survived. Let compaction remove the reservation once focus has
        // moved, so it follows the actual terminal through the collapse.
        if (focusExistingPane(assignment)) {
          if (launch.leaf.command) retiredCommands.add(launch.leaf);
        } else moveToPane(assignment, currentPaneId);
        return true;
      },
      cancel,
    };
  }

  createEffect(
    () => props.onReserveTerminalPane,
    (register) => register?.(reserveTerminalPane),
  );

  /** Restoring a parked item as floating adds an independent window. */
  function addFloatingWindow(
    value: string,
    requestedRect?: LayoutRect,
  ): boolean {
    const placement = parkedPlacement(value);
    requestedRect ??=
      placement?.mode === "floating" ? placement.rect : undefined;
    if (focusExistingPane(value)) return true;
    const current = root();
    // Closing a floating frame deliberately leaves its top-level leaf in the
    // live tree. Reuse that stable slot before appending: the pane ids and DOM
    // owners of every other window then remain untouched for their lifetime.
    if (current.type === "split" && current.direction === "workspace") {
      const paneId = reusableFloatingPaneId(
        current,
        layoutState().assignments,
        reservations().occupied,
      );
      if (paneId) {
        const index = Number(paneId);
        setLayoutState((previous) => ({
          ...previous,
          assignments: {
            ...previous.assignments,
            [paneId]: value,
          },
        }));
        if (requestedRect && Number.isInteger(index)) {
          const rect = clampRect(requestedRect);
          updateRoot({
            ...current,
            children: current.children.map((child, childIndex) =>
              childIndex === index
                ? { ...child, rect: floatingScene?.stored(index, rect) ?? rect }
                : child,
            ),
          });
        }
        setFocusedPaneId(paneId);
        raisePane(paneId);
        return true;
      }
    }
    const mutation = addFloatingWindowToWorkspace(
      current,
      layoutState().assignments,
      value,
      requestedRect ??
        cascadeRect(panesByFloatingMode(current).floating.length),
      reservations().occupied,
    );
    if (!mutation) return false;
    applyLayoutMutation(mutation);
    raisePane(mutation.focusedPaneId);
    return true;
  }

  /** Add one compositor toplevel beside the focused view, inheriting its
   * explicitly selected container layout. */
  function addManagedWindow(value: string): boolean {
    if (focusExistingPane(value)) return true;
    if (restoreParkedWindow(value)) return true;
    const ids = paneIds();
    const focused = focusedPaneId();
    const currentRoot = root();
    const occupied = ids.filter(
      (paneId) => paneOccupied(paneId) && !paneIsFloating(currentRoot, paneId),
    );
    if (
      occupied.length === 0 &&
      currentRoot.type === "split" &&
      currentRoot.direction === "workspace"
    ) {
      const mutation = addTiledWindowToWorkspace(
        currentRoot,
        layoutState().assignments,
        value,
      );
      if (!mutation) return false;
      applyLayoutMutation(mutation);
      return true;
    }
    const targetPaneId =
      (focused && occupied.includes(focused) ? focused : null) ??
      occupied[0] ??
      ids[0];
    return !!targetPaneId && openInContainer(value, targetPaneId);
  }

  const clearPaneAssignment: ClearPaneAssignment = (target) => {
    if (typeof target === "string") return removePane(target, false);
    const pane = paneOwner(target.reservedTab);
    if (pane && layoutState().assignments[pane] == null) removePane(pane, true);
  };

  createEffect(
    () => props.onClearPaneAssignment,
    (register) => {
      register?.(clearPaneAssignment);
    },
  );

  /** Close one assignment using the same resource-specific dispatch as the
   * global close action. Surface removal waits for the catalogue. */
  function closeAssignment(assign: string | null) {
    if (assign == null) return;
    if (isTileAssignment(assign) || isWebAssignment(assign)) {
      props.onCloseTab?.(assign);
      return;
    }
    if (isSurfaceAssignment(assign)) {
      const parsed = parseSurfaceAssignment(assign);
      if (parsed) {
        if (props.onCloseSurface) {
          props.onCloseSurface(parsed.connectionId, parsed.surfaceId);
        } else {
          workspace.closeSurface(parsed.connectionId, parsed.surfaceId);
        }
      }
      return;
    }
    const session = liveSessions().find((item) => item.id === assign);
    if (session) void workspace.closeSession(session.id);
  }

  /**
   * Remove a displayed pane. `closeContent=false` parks its occupant; true
   * requests a close. Surfaces retain their pane until the catalogue removes
   * them. Other tiled panes shrink immediately; floating children are cleared
   * before dispatch and removed by the common compaction effect.
   */
  function removePane(paneId: string, closeContent: boolean) {
    removePaneWithPlacement(paneId, closeContent);
  }

  function rememberParkedPlacement(ref: string, placement: PanePlacement) {
    setParkedPlacements((previous) =>
      Object.fromEntries(
        [
          ...Object.entries(previous).filter(([key]) => key !== ref),
          [ref, placement],
        ].slice(-LAYOUT_MAX_PANES),
      ),
    );
  }

  function removePaneWithPlacement(paneId: string, closeContent: boolean) {
    const currentRoot = root();
    const currentPanes = enumeratePanes(currentRoot);
    const previous = layoutState();
    const removed = previous.assignments[paneId] ?? null;

    if (closeContent && removed && isSurfaceAssignment(removed)) {
      closeAssignment(removed);
      return;
    }

    // A watcher can reserve a pane before the live alias is available.
    // Parking it must preserve the frame and prevent automatic placement.
    const ref = pendingRefs[paneId] ?? (removed && placementRef(removed));
    const leaf = currentPanes.find(({ id }) => id === paneId)?.leaf;
    const launch = leaf && pendingTerminalLeaves.get(leaf);
    if (!closeContent && (ref || launch)) {
      const placement = panePlacement(currentRoot, paneId);
      const viewport = layoutElement?.getBoundingClientRect();
      if (
        placement.mode === "floating" &&
        viewport?.width > 0 &&
        viewport.height > 0
      ) {
        // The saved frame can refer to a larger viewport than this one.
        const index = floatingFrameIndex(currentRoot, paneId);
        if (index != null && floatingScene)
          placement.rect = floatingScene.shown(index);
        const { left, top, width, height } = viewport;
        placement.viewport = { left, top, width, height };
      }
      if (ref) rememberParkedPlacement(ref, placement);
      else if (launch) launch.removed = placement;
    }
    if (launch && !ref) {
      // Release the pane now. Only CREATE can supply the session to park
      // or close, and a different launch may reuse the same empty leaf.
      if (closeContent) launch.removed = "closed";
      pendingTerminalLeaves.delete(launch.leaf);
      touchPendingTerminals();
    }

    // Clear a floating frame before closing its resource. The compactor removes
    // the empty leaf while preserving the surviving child objects, avoiding a
    // transient reassignment during synchronous catalogue/focus updates.
    // Command leaves are deliberately retained by the compactor. Remove
    // them explicitly so a parked command cannot launch again on a peer.
    const command = leaf?.command;
    if (paneIsFloating(currentRoot, paneId) && !command) {
      const retained = currentPanes.filter(
        ({ id }) => id !== paneId && paneOccupied(id),
      );
      if (retained.length === 0) {
        forgetPendingRef(paneId);
        setLayoutState((state) => ({
          ...state,
          assignments: { ...state.assignments, [paneId]: null },
        }));
        props.onCollapseToSingle?.(null);
        if (closeContent) closeAssignment(removed);
        return;
      }

      const focusedBefore = untrack(focusedPaneId);
      const nextFocus =
        retained.find(({ id }) => id === focusedBefore)?.id ??
        retained.find(({ id }) => previous.assignments[id] != null)?.id ??
        retained[0].id;
      forgetPendingRef(paneId);
      if (untrack(soloedPaneId) === paneId) setSoloedPaneId(null);
      setRaiseOrder((order) => order.filter((id) => id !== paneId));
      setLayoutState((state) => ({
        ...state,
        assignments: { ...state.assignments, [paneId]: null },
      }));
      setFocusedPaneId(nextFocus);
      // Publish the stable visual state before a synchronous catalogue/focus
      // update from the close can arrive.
      if (closeContent) closeAssignment(removed);
      return;
    }

    if (closeContent) closeAssignment(removed);

    // With no other content, retain one launcher leaf. It is the empty
    // workspace itself, not a structural gap next to another pane.
    if (currentPanes.length <= 1) {
      forgetPendingRef(paneId);
      setLayoutState((state) => ({
        ...state,
        assignments: { ...state.assignments, [paneId]: null },
      }));
      if (command) updateRoot({ type: "leaf" });
      setFocusedPaneId(paneId);
      return;
    }

    const nextRoot = removePaneFromLayout(currentRoot, paneId);
    if (!nextRoot || nextRoot === currentRoot) return;
    const survivingPanes = currentPanes.filter((pane) => pane.id !== paneId);
    const nextPanes = enumeratePanes(nextRoot);
    // Keep live assignments and stable references on the same surviving
    // leaves. Packing only live items would overwrite an unresolved pane.
    const nextAssignments: LayoutAssignments = { assignments: {} };
    const nextPending: Record<string, string> = {};
    const paneIdMap = new Map<string, string>();
    for (let index = 0; index < survivingPanes.length; index++) {
      const oldId = survivingPanes[index].id;
      const target = nextPanes[index];
      if (!target) continue;
      paneIdMap.set(oldId, target.id);
      nextAssignments.assignments[target.id] =
        previous.assignments[oldId] ?? null;
      if (pendingRefs[oldId]) nextPending[target.id] = pendingRefs[oldId];
    }

    const removedIndex = Math.max(
      0,
      currentPanes.findIndex((pane) => pane.id === paneId),
    );
    const focusedBefore = untrack(focusedPaneId);
    const retainedFocus = focusedBefore
      ? paneIdMap.get(focusedBefore)
      : undefined;
    const nextFocus =
      retainedFocus ??
      nextPanes[Math.min(removedIndex, nextPanes.length - 1)]?.id ??
      nextPanes[0]?.id ??
      null;
    pendingRefs = nextPending;
    touchPendingRefs();
    setSoloedPaneId(null);
    remapPaneHistory(paneIdMap, nextRoot);
    setLayoutState(nextAssignments);
    updateRoot(nextRoot);
    setFocusedPaneId(nextFocus);
  }

  /** Remember an explicit close until the catalogue supplies its target. */
  function closeWhenListed(ref: string) {
    const parsed = parseWorkspaceRef(ref);
    if (!parsed) return;
    if (parsed.kind === "tab") {
      if (!props.closingTabRefs?.has(ref))
        unregisterTabId(workspace, parsed.connectionId, parsed.tabId);
      return;
    }
    const boot = workspaceState().connections.find(
      (connection) => connection.id === parsed.connectionId,
    )?.bootGeneration;
    if (boot == null) return;
    pendingCloses.set(ref, boot);
    setPendingClosesRevision((revision) => revision + 1);
  }

  createTrackedEffect(() => {
    pendingClosesRevision();
    if (!pendingCloses.size) return;
    const { liveByRef, closedRefs } = sessionMaps();
    surfaceCatalogueRevision();
    for (const [ref, boot] of pendingCloses) {
      const parsed = parseWorkspaceRef(ref);
      const connection = workspaceState().connections.find(
        (candidate) => candidate.id === parsed?.connectionId,
      );
      if (!parsed || !connection || !connection.ready) continue;
      if (connection.bootGeneration !== boot || closedRefs.has(ref)) {
        pendingCloses.delete(ref);
        continue;
      }
      let assignment: string | undefined;
      if (parsed.kind === "terminal") assignment = liveByRef.get(ref);
      else if (parsed.kind === "surface") {
        const surfaceId = surfaceIdForWorkspaceRef(parsed);
        if (
          workspace
            .getConnection(parsed.connectionId)
            ?.surfaceStore.getSurfaces()
            .has(surfaceId)
        )
          assignment = surfaceAssignment(parsed.connectionId, surfaceId);
      }
      if (!assignment) continue;
      pendingCloses.delete(ref);
      closeAssignment(assignment);
    }
  });

  function closePane(paneId: string) {
    const ref = pendingRefs[paneId];
    if (ref && layoutState().assignments[paneId] == null) closeWhenListed(ref);
    removePane(paneId, true);
  }

  function backgroundPane(paneId: string) {
    removePane(paneId, false);
  }

  function focusPane(paneId: string) {
    // Selecting an existing pane leaves the tree intact, so the tree-change
    // effect cannot reveal a sibling hidden behind a soloed pane.
    setSoloedPaneId((solo) => (solo === paneId ? solo : null));
    setFocusedPaneId(paneId);
  }

  function visiblePaneRects(origin: string): SpatialPaneRect[] {
    if (!layoutElement) return [];
    const assignments = layoutState().assignments;
    return Array.from(
      layoutElement.querySelectorAll<HTMLElement>("[data-yas-pane-id]"),
    ).flatMap((element) => {
      const paneId = element.dataset.yasPaneId;
      // A peer may replace the focused view before its surface arrives.
      // Keep that pane as the origin but skip unresolved destinations.
      if (!paneId || (paneId !== origin && assignments[paneId] == null))
        return [];
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return [];
      return [
        {
          paneId,
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
        },
      ];
    });
  }

  function directionalNeighbor(direction: SpatialDirection): string | null {
    const paneId = focusedPaneId();
    if (!paneId) return null;
    return spatialNeighbor(
      visiblePaneRects(paneId),
      paneId,
      direction,
      recentPaneIds(),
    );
  }

  function focusInDirection(direction: SpatialDirection) {
    const target = directionalNeighbor(direction);
    if (target) focusPane(target);
  }

  function applyLayoutMutation(movement: LayoutMutation) {
    const nextPending: Record<string, string> = {};
    for (const [oldPaneId, ref] of Object.entries(pendingRefs)) {
      const newPaneId = movement.paneIdMap.get(oldPaneId);
      if (newPaneId) nextPending[newPaneId] = ref;
    }
    pendingRefs = nextPending;
    touchPendingRefs();
    remapPaneHistory(movement.paneIdMap, movement.root);
    setLayoutState((previous) => ({
      ...previous,
      assignments: movement.assignments,
    }));
    updateRoot(movement.root);
    setFocusedPaneId(movement.focusedPaneId);
  }

  function suggestedFloatingRect(paneId: string): LayoutRect {
    const workspaceRect = layoutElement?.getBoundingClientRect();
    const paneRect = layoutElement
      ?.querySelector<HTMLElement>(`[data-yas-pane-id="${paneId}"]`)
      ?.getBoundingClientRect();
    if (
      !workspaceRect ||
      !paneRect ||
      workspaceRect.width <= 0 ||
      workspaceRect.height <= 0
    ) {
      return cascadeRect(panesByFloatingMode(root()).floating.length);
    }
    const minWidth = percentOf(75, workspaceRect.width);
    const minHeight = percentOf(50, workspaceRect.height);
    const width = Math.max(
      minWidth,
      Math.min(72, percentOf(paneRect.width, workspaceRect.width)),
    );
    const height = Math.max(
      minHeight,
      Math.min(72, percentOf(paneRect.height, workspaceRect.height)),
    );
    const centerX = percentOf(
      paneRect.left + paneRect.width / 2 - workspaceRect.left,
      workspaceRect.width,
    );
    const centerY = percentOf(
      paneRect.top + paneRect.height / 2 - workspaceRect.top,
      workspaceRect.height,
    );
    return clampRect({
      x: centerX - width / 2,
      y: centerY - height / 2,
      width,
      height,
    });
  }

  function toggleFloating(paneId = focusedPaneId()) {
    if (!paneId) return;
    const wasFloating = paneIsFloating(root(), paneId);
    const mutation = togglePaneFloating(
      root(),
      layoutState().assignments,
      paneId,
      suggestedFloatingRect(paneId),
    );
    if (!mutation) return;
    applyLayoutMutation(mutation);
    if (!wasFloating) raisePane(mutation.focusedPaneId);
  }

  function changeFloatingRect(
    paneId: string,
    update: (rect: LayoutRect, box: DOMRect) => LayoutRect,
  ): boolean {
    const currentRoot = root();
    const index = floatingFrameIndex(currentRoot, paneId);
    if (index == null || currentRoot.type !== "split" || !layoutElement)
      return false;
    const child = currentRoot.children[index];
    const box = layoutElement.getBoundingClientRect();
    if (!child || box.width <= 0 || box.height <= 0) return false;
    const next = clampRect(
      update(
        floatingScene?.shown(index) ?? child.rect ?? cascadeRect(index),
        box,
      ),
    );
    handleRectChange(
      currentRoot,
      index,
      floatingScene?.stored(index, next) ?? next,
    );
    raisePane(paneId.split(".")[0]);
    return true;
  }

  function moveFloatingInDirection(
    paneId: string,
    direction: SpatialDirection,
  ): boolean {
    return changeFloatingRect(paneId, (rect, box) => ({
      ...rect,
      x:
        rect.x +
        (direction === "left"
          ? -percentOf(10, box.width)
          : direction === "right"
            ? percentOf(10, box.width)
            : 0),
      y:
        rect.y +
        (direction === "up"
          ? -percentOf(10, box.height)
          : direction === "down"
            ? percentOf(10, box.height)
            : 0),
    }));
  }

  function resizeFloatingInDirection(
    paneId: string,
    direction: SpatialDirection,
  ): boolean {
    return changeFloatingRect(paneId, (rect, box) =>
      resizeFloatingRect(
        rect,
        direction === "left"
          ? -percentOf(10, box.width)
          : direction === "right"
            ? percentOf(10, box.width)
            : 0,
        direction === "up"
          ? -percentOf(10, box.height)
          : direction === "down"
            ? percentOf(10, box.height)
            : 0,
        direction === "left" || direction === "right" ? "e" : "s",
      ),
    );
  }

  function focusModeToggle() {
    const current = focusedPaneId();
    if (!current) return;
    const modes = panesByFloatingMode(root());
    const targets = paneIsFloating(root(), current)
      ? modes.tiled
      : modes.floating;
    if (targets.length === 0) return;
    const target =
      recentPaneIds().find((paneId) => targets.includes(paneId)) ??
      targets[targets.length - 1];
    focusPane(target);
    if (paneIsFloating(root(), target)) raisePane(target.split(".")[0]);
  }

  function moveViewInDirection(direction: SpatialDirection) {
    const sourcePaneId = focusedPaneId();
    if (!sourcePaneId) return;
    if (paneIsFloating(root(), sourcePaneId)) {
      moveFloatingInDirection(sourcePaneId, direction);
      return;
    }
    const movement = movePaneInDirection(
      root(),
      layoutState().assignments,
      sourcePaneId,
      direction,
    );
    if (movement) applyLayoutMutation(movement);
  }

  function dropAssignmentBeside(
    assignment: string,
    targetPaneId: string,
    sourcePaneId: string | undefined,
    direction: SpatialDirection,
  ) {
    const previous = layoutState().assignments;
    const source =
      sourcePaneId && previous[sourcePaneId] === assignment
        ? { pane: sourcePaneId, assignments: previous }
        : resolvePaneOwner(assignment);
    const mutation = source
      ? movePaneBeside(
          root(),
          source.assignments,
          source.pane,
          targetPaneId,
          direction,
        )
      : splitPaneWithAssignment(
          root(),
          previous,
          targetPaneId,
          assignment,
          direction === "left" || direction === "right"
            ? "horizontal"
            : "vertical",
          direction === "right" || direction === "down",
        );
    if (mutation) applyLayoutMutation(mutation);
  }

  function changeContainerLayout(direction: TiledLayout) {
    const paneId = focusedPaneId();
    if (!paneId) return;
    const mutation = setPaneLayout(
      root(),
      layoutState().assignments,
      paneId,
      direction,
    );
    if (mutation) {
      applyLayoutMutation(mutation);
    } else if (paneParentLayout(root(), paneId) == null) {
      // A one-leaf tree has no parent whose layout can change. Remember the
      // explicit choice so the next open creates that container.
      setNextSplitDirection(direction);
    }
  }

  function toggleContainerSplit() {
    const paneId = focusedPaneId();
    if (!paneId) return;
    const mutation = togglePaneSplit(root(), layoutState().assignments, paneId);
    if (mutation) applyLayoutMutation(mutation);
  }

  function cycleContainerLayout() {
    const paneId = focusedPaneId();
    if (!paneId) return;
    const direction = paneParentLayout(root(), paneId);
    changeContainerLayout(nextTiledLayout(direction ?? "horizontal"));
  }

  function resizeInDirection(direction: SpatialDirection) {
    const paneId = focusedPaneId();
    if (!paneId) return;
    if (resizeFloatingInDirection(paneId, direction)) return;
    const resized = resizePaneInDirection(root(), paneId, direction);
    if (resized) updateRoot(resized, true);
  }

  // Report focused pane changes.
  createEffect(focusedPaneId, (value) => {
    props.onFocusedPaneChange?.(value);
  });

  createTrackedEffect(() => {
    const paneId = focusedPaneId();
    const assignment = paneId
      ? (layoutState().assignments[paneId] ?? null)
      : null;
    if (!paneId || !assignment) {
      props.onFocusedPaneActionsChange?.(null);
      return;
    }
    const multiPane = paneIds().length > 1;
    props.onFocusedPaneActionsChange?.({
      drag: { assignment, paneId },
      floating: {
        active: paneIsFloating(root(), paneId),
        onToggle: focusedPaneAction(focusedPaneId, toggleFloating),
      },
      solo: multiPane
        ? {
            active: soloedPaneId() === paneId,
            onToggle: focusedPaneAction(focusedPaneId, toggleSolo),
          }
        : undefined,
      onPark: focusedPaneAction(focusedPaneId, backgroundPane),
      onClose: focusedPaneAction(focusedPaneId, closePane),
    });
  });

  onCleanup(() => props.onFocusedPaneActionsChange?.(null));

  createEffect(
    () => props.onFocusPane,
    (register) => {
      register?.(focusPane);
    },
  );

  createEffect(
    () => [props.onAddFloatingWindow, props.layout] as const,
    ([register]) => register?.(addFloatingWindow),
  );

  createEffect(
    () => props.onAddManagedWindow,
    (register) => register?.(addManagedWindow),
  );

  function restoreParkedWindow(value: string): boolean {
    const placement = parkedPlacement(value);
    if (!placement) return false;
    if (placement.mode === "floating")
      return addFloatingWindow(value, placement.rect);
    const mutation = addTiledWindowToWorkspace(
      root(),
      layoutState().assignments,
      value,
    );
    if (!mutation) return false;
    applyLayoutMutation(mutation);
    return true;
  }

  createEffect(
    () => props.onRestoreParkedWindow,
    (register) => register?.(restoreParkedWindow),
  );

  // Each tab group shows its most recently focused child, even when a
  // peer reorders an unfocused group. Use current paths from local history.
  const tabMemory = createMemo(() => {
    const active: Record<string, number> = {};
    for (const id of [focusedPaneId(), ...recentPaneIds()]) {
      if (!id) continue;
      let parent = "";
      for (const index of id.split(".")) {
        active[parent] ??= Number(index);
        parent = parent ? `${parent}.${index}` : index;
      }
    }
    return active;
  });

  // Stack keys are registered only while a layout is mounted. This keeps the
  // action map honest: spatial commands do not appear without a tree to walk.
  createTrackedEffect(() => {
    const order = paneIds();
    const assignments = layoutState().assignments;
    const ids = order.filter((id) => assignments[id] != null);
    const fpId = focusedPaneId();
    const cyclePane = (delta: 1 | -1) => {
      // The focused pane can be waiting on its catalogue. Count from
      // its actual position, even though it has no number shortcut yet.
      let index = fpId ? order.indexOf(fpId) : -1;
      if (index < 0 && delta === -1) index = 0;
      for (let i = 0; i < order.length; i++) {
        index = (index + delta + order.length) % order.length;
        if (assignments[order[index]] != null) return focusPane(order[index]);
      }
    };
    const directionMenu = {
      token: "← ↑ ↓ →",
      group: "focus-direction",
    };
    const moveMenu = {
      token: "Shift+← ↑ ↓ →",
      group: "move-direction",
    };
    const resizeMenu = {
      token: "Alt+← ↑ ↓ →",
      group: "resize-direction",
    };
    const numberMenu = {
      token: ids.length === 1 ? "1" : `1–${Math.min(9, ids.length)}`,
      group: "focus-number",
    };
    const bindings: Parameters<typeof registerPrefixAction>[] = [
      ["Tab", () => cyclePane(1), t("help.nextPane")],
      ["Shift+Tab", () => cyclePane(-1), t("help.previousPane")],
      ["z", () => fpId && toggleSolo(fpId), t("help.soloPaneShort")],
      [
        "h",
        () => setNextSplitDirection("horizontal"),
        t("help.splitHorizontal"),
      ],
      ["v", () => setNextSplitDirection("vertical"), t("help.splitVertical")],
      ["b", toggleContainerSplit, t("help.toggleSplit")],
      ["t", () => changeContainerLayout("tabs"), t("help.layoutTabbed")],
      ["s", () => changeContainerLayout("stacking"), t("help.layoutStacking")],
      ["l", cycleContainerLayout, t("help.cycleContainerLayout")],
      ["Space", focusModeToggle, t("help.focusModeToggle")],
      [
        "Shift+Space",
        () => fpId && toggleFloating(fpId),
        t("help.toggleFloating"),
      ],
      [
        "ArrowLeft",
        () => focusInDirection("left"),
        t("help.focusStack"),
        directionMenu,
      ],
      [
        "ArrowRight",
        () => focusInDirection("right"),
        t("help.focusStack"),
        directionMenu,
      ],
      [
        "ArrowUp",
        () => focusInDirection("up"),
        t("help.focusStack"),
        directionMenu,
      ],
      [
        "ArrowDown",
        () => focusInDirection("down"),
        t("help.focusStack"),
        directionMenu,
      ],
      [
        "Shift+ArrowLeft",
        () => moveViewInDirection("left"),
        t("help.moveView"),
        moveMenu,
      ],
      [
        "Shift+ArrowRight",
        () => moveViewInDirection("right"),
        t("help.moveView"),
        moveMenu,
      ],
      [
        "Shift+ArrowUp",
        () => moveViewInDirection("up"),
        t("help.moveView"),
        moveMenu,
      ],
      [
        "Shift+ArrowDown",
        () => moveViewInDirection("down"),
        t("help.moveView"),
        moveMenu,
      ],
      [
        "Alt+ArrowLeft",
        () => resizeInDirection("left"),
        t("help.resizeStack"),
        resizeMenu,
      ],
      [
        "Alt+ArrowRight",
        () => resizeInDirection("right"),
        t("help.resizeStack"),
        resizeMenu,
      ],
      [
        "Alt+ArrowUp",
        () => resizeInDirection("up"),
        t("help.resizeStack"),
        resizeMenu,
      ],
      [
        "Alt+ArrowDown",
        () => resizeInDirection("down"),
        t("help.resizeStack"),
        resizeMenu,
      ],
      [
        "=",
        () => updateRoot(balanceLayout(root())),
        t("help.balanceWorkspace"),
      ],
      ["q", () => fpId && backgroundPane(fpId), t("pane.parkAction")],
      ["x", () => fpId && closePane(fpId), t("pane.close")],
      ...ids
        .slice(0, 9)
        .map(
          (paneId, index): Parameters<typeof registerPrefixAction> => [
            String(index + 1),
            () => focusPane(paneId),
            t("help.focusContainerNumber"),
            numberMenu,
          ],
        ),
    ];
    const unbind = bindings.map((binding) => registerPrefixAction(...binding));
    return () => {
      for (const drop of unbind) drop();
    };
  });

  createEffect(layoutState, (state) => {
    // Always report assignments so that Workspace can derive the focused
    // surface (for the status bar) and filter offScreenSurfaces even
    // while workspace-session reference resolution is in progress. Workspace
    // guards against persisting unresolved entries via onAssignmentsResolved.
    props.onAssignmentsChange?.(state);
  });

  createEffect(pendingRefsRevision, () => {
    props.onUnresolvedAssignmentsChange?.({ ...pendingRefs });
  });

  createEffect(
    // Hold back empty splits until CREATE supplies their assignment.
    // Once a peer removes the reservation, the surviving tree can be saved.
    () => ({ resolving: resolvingRefs(), creating: reservations().creating }),
    ({ resolving, creating }) => {
      props.onAssignmentsResolved?.(!resolving && !creating, creating);
    },
  );

  createEffect(
    () => {
      if (props.manageVisibility === false) return null;
      const ids = assignedInPaneOrder();
      const extra = props.extraVisibleSessions;
      return extra?.length ? [...ids, ...extra] : ids;
    },
    (ids) => {
      if (ids) workspace.setVisibleSessions(ids);
    },
  );

  // Floating stacking order, most recently raised last. Ephemeral by design
  // (see LayoutTreeCtx.floatingDepth).
  const [raiseOrder, setRaiseOrder] = createSignal<string[]>([]);
  const floatingDepth = (paneId: string) => raiseOrder().indexOf(paneId) + 1;
  const raisePane = (paneId: string) =>
    setRaiseOrder((order) => [...order.filter((id) => id !== paneId), paneId]);

  function replaceSplit(target: LayoutSplit, updated: LayoutSplit): LayoutNode {
    const walk = (node: LayoutNode): LayoutNode => {
      if (node === target) return updated;
      if (node.type === "leaf") return node;
      return {
        ...node,
        children: node.children.map((child) => ({
          ...child,
          node: walk(child.node),
        })),
      };
    };
    return walk(root());
  }

  function handleRectChange(
    split: LayoutSplit,
    index: number,
    rect: LayoutRect,
  ) {
    updateRoot(
      replaceSplit(
        split,
        withChild(split, index, (child) => ({
          ...child,
          rect: clampRect(rect),
        })),
      ),
      true,
    );
  }

  function updateRoot(next: LayoutNode, debounceHistory = false) {
    setRoot(next);
    const updated: WorkspaceLayout = { ...props.layout, root: next };
    lastLayout = updated;
    saveActiveLayout(updated);
    props.onLayoutChange(
      updated,
      debounceHistory ? { debounceHistory: true } : undefined,
    );
  }

  function handleResize(
    split: LayoutSplit,
    indexA: number,
    indexB: number,
    fraction: number,
  ) {
    // The handle reports a fraction of the whole split, while adjustWeights
    // takes a fraction of the adjacent pair. Convert so the divider follows
    // the pointer even when the split has more than two children.
    const totalWeight = split.children.reduce(
      (sum, child) => sum + child.weight,
      0,
    );
    const pairWeight =
      split.children[indexA].weight + split.children[indexB].weight;
    const updated = adjustWeights(
      split,
      indexA,
      indexB,
      (fraction * totalWeight) / pairWeight,
    );
    const replaceNode = (node: LayoutNode): LayoutNode => {
      if (node === split) return updated;
      if (node.type === "leaf") return node;
      return {
        ...node,
        children: node.children.map((child) => ({
          ...child,
          node: replaceNode(child.node),
        })),
      };
    };
    updateRoot(replaceNode(root()), true);
  }

  createTrackedEffect(() => {
    const live = liveSessions();
    const fpId = focusedPaneId();
    const fsId = fpId ? (layoutState().assignments[fpId] ?? null) : null;
    const handler = (event: KeyboardEvent) => {
      if (!fpId || !fsId) return;
      const session = live.find((item) => item.id === fsId);
      if (!session || session.state !== "exited") return;
      // Enter restarts the terminal named by the banner. Escape dismisses what
      // is in front of you; neither action needs the workspace prefix.
      if (
        event.key === "Enter" &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.shiftKey &&
        !(event.target instanceof Element && event.target.closest("button"))
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const supportsRestart = workspaceState().connections.find(
          (connection) => connection.id === session.connectionId,
        )?.supportsRestart;
        if (supportsRestart) workspace.restartSession(fsId);
        else removePane(fpId, true);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        // Remove the leaf before closing the retained backend terminal so the
        // surviving panes reflow immediately instead of waiting for the next
        // catalogue snapshot to clear an empty assignment.
        removePane(fpId, true);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  });

  const multiPane = () => leafCount(root()) > 1;
  const hasAssignedPane = () =>
    Object.values(layoutState().assignments).some((value) => value !== null);

  // Each reactive field is exposed via a getter so consumers reading
  // `ctx.foo` see the current value.  Solid's Provider captures `props.value`
  // once under `untrack`, so a plain-object literal would freeze every field
  // to the mount-time snapshot — breaking e.g. connectionLabels when a new
  // remote is added after LayoutContainer mounts.
  const ctxValue: LayoutTreeCtx = {
    get connectionId() {
      return props.connectionId;
    },
    get connectionLabels() {
      return props.connectionLabels;
    },
    get multiPane() {
      return multiPane();
    },
    get hasAssignedPane() {
      return hasAssignedPane();
    },
    get isMobileTouch() {
      return props.isMobileTouch;
    },
    get hasAttention() {
      return props.hasAttention;
    },
    get isSessionReadOnly() {
      return props.isSessionReadOnly;
    },
    get isConnectionReadOnly() {
      return props.isConnectionReadOnly;
    },
    onFocusPane: focusPane,
    onClosePane: closePane,
    onBackgroundPane: backgroundPane,
    get onCreateInPane() {
      return props.onCreateInPane;
    },
    get onSwitcher() {
      return props.onSwitcher;
    },
    get onHelp() {
      return props.onHelp;
    },
    onResize: handleResize,
    get palette() {
      return props.palette;
    },
    get fontFamily() {
      return props.fontFamily;
    },
    get fontSize() {
      return props.fontSize;
    },
    get surfaceZoom() {
      return props.surfaceZoom ?? 1;
    },
    get surfaceZoomMode() {
      return props.surfaceZoomMode ?? "relative";
    },
    get surfaceTouchMode() {
      return props.surfaceTouchMode ?? "direct";
    },
    get tabMemory() {
      return tabMemory();
    },
    preferredPane(ids) {
      if (ids.length === 1) return ids[0];
      const focused = focusedPaneId();
      if (focused && ids.includes(focused)) return focused;
      return (
        recentPaneIds().find((id) => ids.includes(id)) ??
        ids.find(paneOccupied) ??
        ids[0]
      );
    },
    get onRender() {
      return props.onRender;
    },
    get onTerminalSurface() {
      return props.onTerminalSurface;
    },
    get registerWebPaneHost() {
      return props.registerWebPaneHost;
    },
    get onOpenTile() {
      return props.onOpenTile;
    },
    get onDropTile() {
      return props.onDropTile;
    },
    onDropAssignmentBeside: dropAssignmentBeside,
    get soloedPaneId() {
      return soloedPaneId();
    },
    get surfaceResizeRevision() {
      return surfaceResizeRevision();
    },
    onToggleSolo: toggleSolo,
    assignmentTitle,
    onRectChange: handleRectChange,
    onFloatingScene: (scene) => {
      floatingScene = scene;
    },
    floatingDepth,
    onRaisePane: raisePane,
    isFloatingPane: (paneId) => paneIsFloating(root(), paneId),
    isPaneOccupied: paneOccupied,
    canCreateTerminal,
    onAddFloatingWindow: addFloatingWindow,
  };
  return (
    <LayoutTreeContext value={ctxValue}>
      <div
        ref={layoutElement}
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          position: "relative",
        }}
      >
        <PersistentPanes
          leaves={panes().map((pane) => pane.leaf)}
          render={(current) => <LeafPane {...current} />}
        >
          <PaneNode
            node={root()}
            assignments={layoutState().assignments}
            focusedPaneId={focusedPaneId()}
            visible={props.manageVisibility ?? true}
            // Expose/overlay visibility is not a structural hide. Keep the
            // mounted surface's size claim alive there so choosing its card
            // does not destroy and recreate the encoder.
            surfaceSizingVisible
          />
        </PersistentPanes>
        <Show when={nextSplitDirection()}>
          {(direction) => (
            <div
              role="status"
              style={{
                position: "absolute",
                top: `${uiScale(props.fontSize).gap}px`,
                left: "50%",
                transform: "translateX(-50%)",
                padding: `${uiScale(props.fontSize).controlY}px ${uiScale(props.fontSize).controlX}px`,
                "border-radius": `${uiScale(props.fontSize).tightGap}px`,
                border: `1px solid ${themeFor(props.palette).border}`,
                background: themeFor(props.palette).solidPanelBg,
                color: themeFor(props.palette).fg,
                "font-size": `${uiScale(props.fontSize).sm}px`,
                "z-index": z.exitedBanner,
                "pointer-events": "none",
              }}
            >
              {direction() === "horizontal"
                ? "↔"
                : direction() === "vertical"
                  ? "↕"
                  : direction() === "tabs"
                    ? "▤"
                    : "☰"}{" "}
              {t("layout.nextSplit")}
            </div>
          )}
        </Show>
      </div>
    </LayoutTreeContext>
  );
}

function PaneNode(props: {
  node: LayoutNode;
  assignments: Record<string, SessionId | null>;
  focusedPaneId: string | null;
  visible: boolean;
  surfaceSizingVisible: boolean;
  path?: number[];
}) {
  const ctx = useLayoutTree();
  // All branching uses <Show> so Solid re-evaluates when props.node changes
  // (e.g. on layout switch or resize). Children retain their DOM owners when
  // siblings are inserted or removed, including through immutable resize edits.

  const path = () => props.path ?? [];
  const paneId = () => {
    const p = path();
    return p.length > 0 ? p.join(".") : "0";
  };

  // Descendant focus computations can run while a split is collapsing to a
  // leaf. Retain its last tree until those descendants are disposed; Show's
  // narrowed accessor throws during that turn.
  const retainedSplit = createMemo<LayoutSplit | undefined>((previous) =>
    props.node.type === "split" ? props.node : previous,
  );
  const split = () => retainedSplit()!;
  const identifiedChildren = createMemo<IdentifiedLayoutChild[]>(
    (previous = []) =>
      identifyLayoutChildren(previous, retainedSplit()?.children ?? []),
  );
  const childKeys = createMemo(() =>
    identifiedChildren().map((child) => child.key),
  );

  /**
   * Index of the child containing the soloed pane, or -1 when this split has
   * no say. Matching by path prefix is what lets a solo deep in the tree
   * clear every ancestor's siblings on the way down.
   */
  const soloChild = (children: readonly LayoutChild[]): number => {
    const solo = ctx.soloedPaneId;
    if (!solo) return -1;
    for (let i = 0; i < children.length; i++) {
      const prefix = [...path(), i].join(".");
      if (solo === prefix || solo.startsWith(prefix + ".")) return i;
    }
    return -1;
  };

  return (
    <Show
      when={
        props.node.type === "split" ? (props.node as LayoutSplit) : undefined
      }
      fallback={
        <PaneSlot
          paneId={paneId()}
          leaf={props.node as LayoutLeaf}
          sessionId={props.assignments[paneId()] ?? null}
          isFocused={paneId() === props.focusedPaneId}
          visible={props.visible}
          surfaceSizingVisible={props.surfaceSizingVisible}
        />
      }
    >
      {(_split) => (
        <Show
          when={
            split().direction === "tabs" || split().direction === "stacking"
          }
          fallback={
            <Show
              when={split().direction === "workspace"}
              fallback={
                <div
                  style={{
                    display: "flex",
                    "flex-direction":
                      split().direction === "horizontal" ? "row" : "column",
                    width: "100%",
                    height: "100%",
                  }}
                >
                  <For each={childKeys()}>
                    {(key, index) => {
                      const child = () =>
                        identifiedChildren().find((entry) => entry.key === key)!
                          .child;
                      const solo = () => soloChild(split().children);
                      const hidden = () => solo() >= 0 && index() !== solo();
                      // The right child owns the handle. End pointer capture
                      // if its other neighbor or the resize axis changes.
                      const divider = createMemo(
                        () => ({
                          before: childKeys()[index() - 1],
                          axis: split().direction,
                        }),
                        {
                          equals: (a, b) =>
                            a?.before === b.before && a?.axis === b.axis,
                        },
                      );
                      return (
                        <>
                          <Show
                            keyed
                            when={index() > 0 && solo() < 0 && divider()}
                          >
                            <ResizeHandle
                              direction={
                                split().direction as "horizontal" | "vertical"
                              }
                              onDrag={(fraction) =>
                                ctx.onResize(
                                  split(),
                                  index() - 1,
                                  index(),
                                  fraction,
                                )
                              }
                            />
                          </Show>
                          <div
                            style={{
                              // The soloed branch takes the whole split; its
                              // siblings keep their weights for the moment the
                              // solo is lifted.
                              flex: solo() >= 0 ? 1 : child().weight,
                              display: hidden() ? "none" : undefined,
                              overflow: "hidden",
                              position: "relative",
                              "min-width": 0,
                              "min-height": 0,
                            }}
                          >
                            <PaneNode
                              node={child().node}
                              assignments={props.assignments}
                              focusedPaneId={props.focusedPaneId}
                              // Not merely cosmetic: `visible` gates
                              // `resizable`, and a hidden-but-resizable terminal
                              // measures 0×0. The client sends the *minimum*
                              // across a session's views, so leaving these true
                              // would pin the soloed PTY to 1×1.
                              visible={props.visible && !hidden()}
                              surfaceSizingVisible={
                                props.surfaceSizingVisible && !hidden()
                              }
                              path={[...(props.path ?? []), index()]}
                            />
                          </div>
                        </>
                      );
                    }}
                  </For>
                </div>
              }
            >
              <WorkspaceScene
                split={split()}
                childKeys={childKeys()}
                assignments={props.assignments}
                focusedPaneId={props.focusedPaneId}
                visible={props.visible}
                surfaceSizingVisible={props.surfaceSizingVisible}
                path={path()}
              />
            </Show>
          }
        >
          {(() => {
            const theme = () => themeFor(ctx.palette);
            const scale = () => uiScale(ctx.fontSize);
            let tabContainer!: HTMLDivElement;
            const activeTab = () =>
              Math.min(
                ctx.tabMemory[path().join(".")] ?? 0,
                split().children.length - 1,
              );

            const childPaneIds = (
              child: LayoutChild,
              index: number,
            ): string[] => {
              const prefix = [...path(), index];
              if (child.node.type === "leaf") return [prefix.join(".")];
              return enumeratePanes(child.node).map(({ id }) =>
                [...prefix, ...id.split(".")].join("."),
              );
            };

            const paneForChild = (child: LayoutChild, index: number): string =>
              ctx.preferredPane(childPaneIds(child, index));

            const tabLabel = (child: LayoutChild, index: number): string => {
              if (child.label) return child.label;
              const assignment = props.assignments[paneForChild(child, index)];
              if (assignment) {
                const title = ctx.assignmentTitle(assignment);
                if (title) return title;
              }
              return tp("pane.tab", { index: index + 1 });
            };

            const tabEdge = (event: DragEvent): SpatialDirection | null => {
              const rect = tabContainer.getBoundingClientRect();
              const x = event.clientX - rect.left;
              const y = event.clientY - rect.top;
              const distances = [
                ["left", x],
                ["right", rect.width - x],
                ["up", y],
                ["down", rect.height - y],
              ] as const;
              const [direction, distance] = distances.reduce(
                (best, candidate) =>
                  candidate[1] < best[1] ? candidate : best,
              );
              return distance <= Math.min(rect.width, rect.height) * 0.24
                ? direction
                : null;
            };

            return (
              <div
                ref={tabContainer}
                style={{
                  display: "flex",
                  "flex-direction": "column",
                  width: "100%",
                  height: "100%",
                }}
                onDragOver={(event) => {
                  if (!isTileDrag(event) || !tabEdge(event)) return;
                  event.preventDefault();
                  event.dataTransfer!.dropEffect = "move";
                }}
                onDrop={(event) => {
                  const assignment = tileDragAssignment(event);
                  const direction = tabEdge(event);
                  if (!assignment || !direction) return;
                  const active = activeTab();
                  const target = split().children[active];
                  if (!target) return;
                  event.preventDefault();
                  event.stopPropagation();
                  ctx.onDropAssignmentBeside(
                    assignment,
                    paneForChild(target, active),
                    paneDragSource(event) ?? undefined,
                    direction,
                  );
                }}
              >
                <div
                  style={{
                    display: "flex",
                    "flex-direction":
                      split().direction === "stacking" ? "column" : "row",
                    gap: "1px",
                    "flex-shrink": 0,
                    "background-color": theme().solidPanelBg,
                    "border-bottom": `1px solid ${theme().subtleBorder}`,
                    "font-size": `${scale().sm}px`,
                  }}
                >
                  <For each={childKeys()}>
                    {(_key, index) => {
                      const child = () => split().children[index()];
                      const sourcePaneId = () => paneForChild(child(), index());
                      const assignment = () =>
                        props.assignments[sourcePaneId()] ?? null;
                      const label = () => tabLabel(child(), index());
                      return (
                        <button
                          title={label()}
                          draggable={assignment() != null ? "true" : "false"}
                          onDragStart={(event) => {
                            const value = assignment();
                            if (value)
                              startPaneTileDrag(event, value, sourcePaneId());
                          }}
                          onPointerDown={(event) => {
                            const value = assignment();
                            if (value)
                              startPanePointerDrag(
                                event,
                                value,
                                sourcePaneId(),
                              );
                          }}
                          onClick={() => ctx.onFocusPane(sourcePaneId())}
                          style={{
                            ...ui.btn,
                            flex:
                              split().direction === "stacking" ? "0 0 auto" : 1,
                            "min-width": 0,
                            padding: `${scale().controlY}px ${scale().controlX}px`,
                            "font-size": `${scale().sm}px`,
                            "text-align":
                              split().direction === "stacking"
                                ? "left"
                                : "center",
                            overflow: "hidden",
                            "text-overflow": "ellipsis",
                            "white-space": "nowrap",
                            color:
                              index() === activeTab() ? theme().bg : theme().fg,
                            "background-color":
                              index() === activeTab()
                                ? theme().fg
                                : "transparent",
                            opacity: 1,
                            "border-bottom":
                              index() === activeTab()
                                ? `1px solid ${theme().accent}`
                                : "1px solid transparent",
                          }}
                        >
                          {label()}
                        </button>
                      );
                    }}
                  </For>
                </div>
                <div
                  style={{
                    flex: 1,
                    overflow: "hidden",
                    position: "relative",
                    "min-height": 0,
                  }}
                >
                  {/* Keep every tab body mounted. In particular, a restored web
                      pane must create its iframe and bind to the preview worker
                      without waiting for the user to focus its tab. Persistent
                      bodies also preserve in-frame navigation when switching
                      between tabs; inactive bodies are only hidden. */}
                  <For each={childKeys()}>
                    {(_key, index) => {
                      const active = () => index() === activeTab();
                      return (
                        <div
                          style={{
                            position: "absolute",
                            inset: 0,
                            display: active() ? "block" : "none",
                          }}
                        >
                          <PaneNode
                            node={split().children[index()].node}
                            assignments={props.assignments}
                            focusedPaneId={props.focusedPaneId}
                            visible={props.visible && active()}
                            surfaceSizingVisible={
                              props.surfaceSizingVisible && active()
                            }
                            path={[...path(), index()]}
                          />
                        </div>
                      );
                    }}
                  </For>
                </div>
              </div>
            );
          })()}
        </Show>
      )}
    </Show>
  );
}

function LeafPane(props: PaneContentProps) {
  const ctx = useLayoutTree();
  const theme = () => themeFor(ctx.palette);
  const scale = () => uiScale(ctx.fontSize);
  const workspace = createYasWorkspace();
  const sessions = createYasSessions(workspace);
  const workspaceState = createYasWorkspaceState(workspace);

  const surfaceParsed = () => parseSurfaceAssignment(props.sessionId);
  const isSurface = () => surfaceParsed() != null;
  const tileParsed = () => parseTileAssignment(props.sessionId);
  const webParsed = () => parseWebAssignment(props.sessionId);
  const surfaceId = () => surfaceParsed()?.surfaceId ?? null;
  // Center groups as a tab; edges make an explicit structural split.
  const [tileDropZone, setTileDropZone] = createSignal<
    SpatialDirection | "center" | null
  >(null);
  // The pane's live terminal surface, for the drop target's post-upload paste.
  const [termSurface, setTermSurface] = createSignal<YasTerminalSurface | null>(
    null,
  );
  const terminalReadOnly = () =>
    props.sessionId !== null && !!ctx.isSessionReadOnly?.(props.sessionId);
  const surfaceConnectionId = () =>
    surfaceParsed()?.connectionId ?? ctx.connectionId;

  /** True when the surface's owning connection is present in the workspace.
   *  When the remote is removed the connection disappears — we hide the
   *  surface view (the assignment is still preserved so it can reattach
   *  once the remote is re-added). */
  const surfaceConnPresent = () => {
    const parsed = surfaceParsed();
    if (!parsed) return false;
    const snap = workspaceState();
    return snap.connections.some((c) => c.id === parsed.connectionId);
  };

  const session = () =>
    isSurface()
      ? null
      : (sessions().find((item) => item.id === props.sessionId) ?? null);

  const connection = () => {
    const snap = workspaceState();
    return snap.connections.find((c) => c.id === ctx.connectionId) ?? null;
  };

  let paneContainer!: HTMLDivElement;
  let autoCreated = false;

  function dropZone(event: DragEvent): SpatialDirection | "center" {
    const rect = paneContainer.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const distances = [
      ["left", x],
      ["right", rect.width - x],
      ["up", y],
      ["down", rect.height - y],
    ] as const;
    const [direction, distance] = distances.reduce((best, candidate) =>
      candidate[1] < best[1] ? candidate : best,
    );
    return distance <= Math.min(rect.width, rect.height) * 0.24
      ? direction
      : "center";
  }

  function dropZoneStyle(): JSX.CSSProperties {
    const zone = tileDropZone();
    if (zone === "left") return { inset: "0 66% 0 0" };
    if (zone === "right") return { inset: "0 0 0 66%" };
    if (zone === "up") return { inset: "0 0 66% 0" };
    if (zone === "down") return { inset: "66% 0 0 0" };
    return { inset: "18%" };
  }

  createTrackedEffect(() => {
    // Tabs keep their bodies mounted so web panes can materialize eagerly, but
    // an inactive command leaf should retain the old lazy-start behavior.
    if (!props.visible) return;
    if (props.sessionId || !props.leaf.command || autoCreated) return;
    // The workspace watch can report this command's terminal before the
    // local catalogue does. An assigned pane must not launch it again.
    if (!ctx.canCreateTerminal(props.paneId)) return;
    if (connection()?.status !== "connected") return;
    autoCreated = true;
    ctx.onCreateInPane?.(props.paneId, props.leaf.command);
  });

  const paneAttention = createMemo(() => {
    const assignment = props.sessionId;
    return assignment != null && (ctx.hasAttention?.(assignment) ?? false);
  });
  // PersistentPanes tracks these fields separately. Focus follows ownership,
  // content replacement, and visibility, never incidental reads in handlers.
  createEffect(
    () => [props.isFocused, props.sessionId, props.visible],
    () => {
      if (!paneContainer) return;
      autoFocusPaneTarget(
        () => untrack(() => props.isFocused && props.visible),
        () => paneKeyboardTarget(paneContainer),
      );
    },
  );

  return (
    <div
      ref={paneContainer}
      data-yas-pane-id={props.paneId}
      data-yas-pane-focused={props.isFocused ? "true" : undefined}
      style={{
        width: "100%",
        height: "100%",
        position: "relative",
        "box-sizing": "border-box",
        border:
          ctx.multiPane && !ctx.isFloatingPane(props.paneId)
            ? `1px solid ${
                paneAttention()
                  ? theme().errorText
                  : props.isFocused
                    ? theme().accent
                    : "transparent"
              }`
            : "none",
      }}
      onPointerDown={() => ctx.onFocusPane(props.paneId)}
      onFocusIn={() => ctx.onFocusPane(props.paneId)}
      onDragOver={(e) => {
        if (!ctx.onDropTile || !isTileDrag(e)) return;
        e.preventDefault(); // allow the drop
        e.dataTransfer!.dropEffect = "copy";
        const zone = dropZone(e);
        if (tileDropZone() !== zone) setTileDropZone(zone);
      }}
      onDragLeave={(e) => {
        // Ignore leaves into child elements; only clear when truly leaving.
        if (!e.currentTarget.contains(e.relatedTarget as Node | null))
          setTileDropZone(null);
      }}
      onDrop={(e) => {
        const assignment = tileDragAssignment(e);
        setTileDropZone(null);
        if (assignment && ctx.onDropTile) {
          // A watched split may have resized this pane since the last dragover.
          const zone = dropZone(e);
          e.preventDefault();
          e.stopPropagation();
          const sourcePaneId = paneDragSource(e) ?? undefined;
          // A parked item dropped onto a floating pane becomes an independent
          // window even when the
          // pointer lands over an existing frame; treating that frame as an
          // ordinary pane target replaces its occupant and briefly renders
          // the displaced terminal both there and in the dock.
          if (zone !== "center") {
            ctx.onDropAssignmentBeside(
              assignment,
              props.paneId,
              sourcePaneId,
              zone,
            );
          } else if (
            ctx.isFloatingPane(props.paneId) &&
            floatingDropAppendsWindow(sourcePaneId)
          ) {
            ctx.onAddFloatingWindow(assignment);
          } else {
            ctx.onDropTile(assignment, props.paneId, sourcePaneId);
          }
        }
      }}
    >
      <Show when={tileDropZone()}>
        <div
          style={{
            position: "absolute",
            "z-index": 5,
            "pointer-events": "none",
            background: `color-mix(in srgb, ${theme().accent} 14%, transparent)`,
            border: `2px solid ${theme().accent}`,
            "box-sizing": "border-box",
            ...dropZoneStyle(),
          }}
        />
      </Show>
      {/* IDE tile (editor/diff/commit) overlays the pane; its value is mutually
          exclusive with sessions and surfaces (docs/ide-plan.md PR-6). Rendered
          via the shared YasTile so panes and the single-view focused-tile view
          never drift. */}
      <Show when={tileParsed()}>
        <div
          style={{
            position: "absolute",
            inset: 0,
            overflow: "hidden",
            "background-color": theme().bg,
          }}
        >
          <YasTile
            workspace={workspace}
            assignment={props.sessionId!}
            focused={props.isFocused}
            theme={theme()}
            palette={ctx.palette}
            scale={scale()}
            fontFamily={ctx.fontFamily}
            fontSize={ctx.fontSize}
            onOpenTile={(a) => ctx.onOpenTile?.(a)}
            isConnectionReadOnly={ctx.isConnectionReadOnly}
          />
        </div>
      </Show>
      <Show when={webParsed()}>
        {(_) => (
          <div
            style={{
              position: "absolute",
              inset: 0,
              overflow: "hidden",
              "background-color": theme().bg,
            }}
          >
            <WebPaneHost
              assignment={props.sessionId!}
              hostId={`pane:${props.paneId}`}
              register={ctx.registerWebPaneHost!}
              focused={props.isFocused}
              onFocusRequest={() => ctx.onFocusPane(props.paneId)}
            />
          </div>
        )}
      </Show>
      {/* Terminal / surface / empty layer. Gated on !tileParsed(): a tile is
          mutually exclusive with sessions and surfaces, and because EmptyPane
          is position:relative and follows the tile overlay in the DOM it would
          otherwise paint *over* the tile instead of the editor/diff/commit. */}
      <Show when={!tileParsed() && !webParsed()}>
        <Show
          when={isSurface()}
          fallback={
            <Show
              when={props.sessionId && session()}
              fallback={
                <EmptyPane
                  paneId={props.paneId}
                  isFocused={props.isFocused && props.visible}
                  showHint={showEmptyPaneHint(
                    ctx.multiPane,
                    ctx.hasAssignedPane,
                    props.isFocused,
                  )}
                  theme={theme()}
                  palette={ctx.palette}
                  fontSize={ctx.fontSize}
                  connectionId={ctx.connectionId}
                  connectionLabels={ctx.connectionLabels}
                  onCreateInPane={ctx.onCreateInPane}
                  onSwitcher={ctx.onSwitcher}
                  onHelp={ctx.onHelp}
                />
              }
            >
              <TerminalDropTarget
                workspace={workspace}
                sessionId={props.sessionId!}
                connectionId={session()?.connectionId ?? ctx.connectionId}
                surface={termSurface}
                theme={theme()}
                scale={scale()}
              >
                <YasTerminal
                  sessionId={props.sessionId}
                  readOnly={terminalReadOnly()}
                  resizable={props.visible}
                  fontSize={resolveLeafFontSize(props.leaf, ctx.fontSize)}
                  fontFamily={ctx.fontFamily}
                  palette={ctx.palette}
                  style={{ width: "100%", height: "100%" }}
                  showCursor={props.isFocused}
                  onRender={ctx.onRender}
                  surfaceRef={(s) => {
                    setTermSurface(s);
                    ctx.onTerminalSurface?.(s);
                  }}
                />
                <TerminalProgress
                  progress={session()?.progress}
                  theme={theme()}
                />
              </TerminalDropTarget>
              <Show when={session()?.state === "exited"}>
                <div
                  style={{
                    position: "absolute",
                    bottom: "8px",
                    left: "50%",
                    transform: "translateX(-50%)",
                    background: theme().solidPanelBg,
                    border: `1px solid ${theme().border}`,
                    padding: `${scale().controlY}px ${scale().controlX}px`,
                    "font-size": `${scale().sm}px`,
                    display: "flex",
                    "align-items": "center",
                    gap: `${scale().gap}px`,
                    // Above the terminal's scroll surface (z-index 1), which
                    // otherwise hit-tests over the banner and swallows the
                    // tap — invisible, but the top layer. Same treatment as
                    // the single-view banner in Workspace.
                    "z-index": z.exitedBanner,
                  }}
                >
                  <mark
                    style={{
                      ...ui.badge,
                      "background-color": "rgba(255,100,100,0.3)",
                    }}
                  >
                    {t("pane.exited")}
                  </mark>
                  <Show when={connection()?.supportsRestart}>
                    <TapButton
                      onClick={() => workspace.restartSession(props.sessionId!)}
                      style={{ ...ui.btn, "font-size": `${scale().sm}px` }}
                    >
                      {t("pane.restart")}{" "}
                      <kbd style={ui.kbd}>{t("keyboard.enter")}</kbd>
                    </TapButton>
                  </Show>
                  <TapButton
                    onClick={() => ctx.onClosePane(props.paneId)}
                    style={mergeStyle(ui.btn, {
                      "font-size": `${scale().sm}px`,
                      opacity: 0.5,
                    })}
                  >
                    {t("pane.close")}{" "}
                    <kbd style={ui.kbd}>{t("keyboard.esc")}</kbd>
                  </TapButton>
                </div>
              </Show>
            </Show>
          }
        >
          <Show
            when={surfaceConnPresent()}
            fallback={
              <EmptyPane
                paneId={props.paneId}
                isFocused={props.isFocused}
                showHint={showEmptyPaneHint(
                  ctx.multiPane,
                  ctx.hasAssignedPane,
                  props.isFocused,
                )}
                theme={theme()}
                palette={ctx.palette}
                fontSize={ctx.fontSize}
                connectionId={ctx.connectionId}
                connectionLabels={ctx.connectionLabels}
                onCreateInPane={ctx.onCreateInPane}
                onSwitcher={ctx.onSwitcher}
                onHelp={ctx.onHelp}
              />
            }
          >
            <div style={{ width: "100%", height: "100%" }}>
              <YasSurfaceView
                connectionId={surfaceConnectionId()}
                surfaceId={surfaceId()!}
                focus={props.isFocused}
                // Hidden tab/stack leaves stay mounted for instant return,
                // but must withdraw their stale size/DPI offer while they are
                // not participating in the visible workspace layout.
                resizable={props.surfaceSizingVisible}
                resizeKey={ctx.surfaceResizeRevision}
                zoom={ctx.surfaceZoom}
                zoomMode={ctx.surfaceZoomMode}
                touchMode={ctx.surfaceTouchMode}
                style={{ width: "100%", height: "100%" }}
              />
            </div>
          </Show>
        </Show>
      </Show>
    </div>
  );
}

/** Percent of a box, from a pixel delta. */
function percentOf(pixels: number, total: number): number {
  return total > 0 ? (pixels / total) * 100 : 0;
}

/**
 * Free-positioned windows, last one raised on top. A `workspace` split also
 * renders its one rect-less child as the tiled base beneath those frames.
 *
 * A window is moved by its title strip and resized by its bottom-right
 * corner, both through pointer capture so the drag survives the pointer
 * leaving the window — which it will, because the point of dragging is to put
 * the window where it is not.
 */
function WorkspaceScene(props: {
  split: LayoutSplit;
  childKeys: readonly object[];
  assignments: Record<string, string | null>;
  focusedPaneId: string | null;
  visible: boolean;
  surfaceSizingVisible: boolean;
  path: readonly number[];
}) {
  const paneIdAt = (index: number) => [...props.path, index].join(".");
  const holdsFocus = (index: number) => {
    const prefix = paneIdAt(index);
    const focused = props.focusedPaneId ?? "";
    return focused === prefix || focused.startsWith(prefix + ".");
  };
  const ctx = useLayoutTree();
  const theme = () => themeFor(ctx.palette);
  const scale = () => uiScale(ctx.fontSize);
  const workspace = createYasWorkspace();
  const sessions = createYasSessions(workspace);
  const workspaceState = createYasWorkspaceState(workspace);
  const connectionKey = createMemo(() =>
    workspaceState()
      .connections.map((connection) => connection.id)
      .sort()
      .join("\u0000"),
  );
  const [surfaceRevision, setSurfaceRevision] = createSignal(0);
  createEffect(connectionKey, () => {
    const releases: (() => void)[] = [];
    for (const connection of workspaceState().connections) {
      const live = workspace.getConnection(connection.id);
      if (live) {
        releases.push(
          live.surfaceStore.onChange(() =>
            setSurfaceRevision((revision) => revision + 1),
          ),
        );
      }
    }
    return () => releases.forEach((release) => release());
  });
  const surfaceFor = (assignment: string): YasSurface | null => {
    surfaceRevision();
    const parsed = parseSurfaceAssignment(assignment);
    if (!parsed) return null;
    return (
      workspace
        .getConnection(parsed.connectionId)
        ?.surfaceStore.getSurfaces()
        .get(parsed.surfaceId) ?? null
    );
  };
  const isFrame = (child: LayoutChild) => child.rect != null;
  const frameKeys = () =>
    props.childKeys.filter((_, index) => isFrame(props.split.children[index]));
  const baseNode = () =>
    props.split.direction === "workspace"
      ? props.split.children.find((child) => child.rect == null)?.node
      : undefined;
  const baseIndex = () => {
    const node = baseNode();
    return node
      ? props.split.children.findIndex((child) => child.node === node)
      : -1;
  };
  let layer!: HTMLDivElement;
  // A peer can remove a sibling or resize a nested split during pointer
  // capture. Follow the frame key through both index and node changes.
  const [dragging, setDragging] = createSignal<{
    key: object;
    preview: (current: LayoutRect) => LayoutRect;
  } | null>(null, { ownedWrite: true });
  // Only this client's viewport changes when a keyboard or dock opens.
  // Redraw the windows without publishing new frames to every other client.
  const [viewport, setViewport] = createSignal<FloatingViewport | null>(null, {
    ownedWrite: true,
  });
  const projection = createFrameProjection();
  let layerResizeFrame = 0;
  onSettled(() => {
    setViewport(layer.getBoundingClientRect());
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(layerResizeFrame);
      layerResizeFrame = requestAnimationFrame(() => {
        layerResizeFrame = 0;
        const next = layer.getBoundingClientRect();
        setViewport((previous) =>
          previous && sameViewport(previous, next) ? previous : next,
        );
      });
    });
    observer.observe(layer);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(layerResizeFrame);
    };
  });

  const storedRect = (child: LayoutChild, index: number): LayoutRect =>
    clampRect(child.rect ?? cascadeRect(index));
  const shownRect = (child: LayoutChild, index: number): LayoutRect => {
    const rect = storedRect(child, index);
    const box = viewport();
    return box ? projection.show(props.childKeys[index], rect, box) : rect;
  };
  const sharedRect = (index: number, next: LayoutRect): LayoutRect => {
    const box = viewport();
    return box
      ? projection.store(
          props.childKeys[index],
          storedRect(props.split.children[index], index),
          next,
          box,
        )
      : next;
  };
  onSettled(() => {
    ctx.onFloatingScene({
      shown: (index) =>
        untrack(() => shownRect(props.split.children[index], index)),
      stored: (index, next) => untrack(() => sharedRect(index, next)),
    });
    return () => ctx.onFloatingScene(null);
  });

  const rectOf = (child: LayoutChild, index: number): LayoutRect => {
    const live = dragging();
    const rect = shownRect(child, index);
    return live && live.key === props.childKeys[index]
      ? live.preview(rect)
      : rect;
  };

  const startDrag = createPointerDrag();
  const drag = (
    event: PointerEvent,
    index: number,
    start: LayoutRect,
    mode: FloatingDragMode,
  ) => {
    if (event.button !== 0 && !(event.altKey && event.button === 2)) return;
    const key = props.childKeys[index];
    const startBox = layer.getBoundingClientRect();
    const originX = event.clientX;
    const originY = event.clientY;
    // Pointer deltas are relative to the press. Keep peer edits to the
    // other coordinates even between the last pointermove and pointerup.
    const preview = (current: LayoutRect, moveX: number, moveY: number) => {
      // Pressing a title can dismiss the keyboard and grow the viewport
      // mid-drag. Keep the window under the pointer.
      const box = viewport() ?? startBox;
      const dx = percentOf(moveX, box.width);
      const dy = percentOf(moveY, box.height);
      const origin = sameViewport(startBox, box)
        ? start
        : rebaseFloatingRect(start, startBox, box);
      const local =
        mode === "move"
          ? { ...origin, x: origin.x + dx, y: origin.y + dy }
          : resizeFloatingRect(origin, dx, dy, mode);
      const next = rebaseLayoutRect(origin, local, current);
      // Use a fixed physical capture radius so snapping feels the same on a
      // narrow phone and a desktop viewport. The stored geometry remains in
      // percentages.
      const snapX = percentOf(12, box.width);
      const snapY = percentOf(12, box.height);
      const neighbors = props.split.children.flatMap((child, at) => {
        if (props.childKeys[at] === key || !child.rect) return [];
        const occupied = floatingPaneIds(child.node, [...props.path, at]).some(
          (paneId) => props.assignments[paneId] != null,
        );
        return occupied ? [shownRect(child, at)] : [];
      });
      return snapFloatingRect(next, mode, snapX, snapY, neighbors);
    };
    const move = (moved: PointerEvent) => {
      const dx = moved.clientX - originX;
      const dy = moved.clientY - originY;
      setDragging({ key, preview: (current) => preview(current, dx, dy) });
    };
    const done = (completed: boolean) => {
      const live = dragging();
      setDragging(null);
      if (!completed || !live) return;
      const at = props.childKeys.indexOf(live.key);
      const child = props.split.children[at];
      if (child?.rect)
        ctx.onRectChange(
          props.split,
          at,
          sharedRect(at, live.preview(shownRect(child, at))),
        );
    };
    if (startDrag(event, move, done)) ctx.onRaisePane(paneIdAt(index));
  };

  // Sway's floating_modifier applies over the whole window, not just its
  // decoration. Capture before the surface/terminal sees the press so an
  // Alt-drag moves the frame without also clicking the remote application.
  onSettled(() => {
    const modifierDrag = (event: PointerEvent) => {
      if (
        !event.altKey ||
        (event.button !== 0 && event.button !== 2) ||
        !(event.target instanceof Element)
      )
        return;
      const frame = event.target.closest<HTMLElement>(
        "[data-yas-floating-frame-index]",
      );
      if (!frame || !layer.contains(frame)) return;
      const index = Number(frame.dataset.yasFloatingFrameIndex);
      const child = props.split.children[index];
      if (!Number.isInteger(index) || !child) return;
      const ids = floatingPaneIds(child.node, [...props.path, index]);
      if (ctx.soloedPaneId && ids.includes(ctx.soloedPaneId)) return;
      // This capture handler bypasses LeafPane's ordinary focus request.
      // Use frame history only for drags outside a pane, such as the title.
      const clicked =
        event.target.closest<HTMLElement>("[data-yas-pane-id]")?.dataset
          .yasPaneId;
      const paneId =
        clicked && ids.includes(clicked) ? clicked : ctx.preferredPane(ids);
      if (paneId) ctx.onFocusPane(paneId);
      event.stopPropagation();
      if (event.button === 0) {
        drag(event, index, rectOf(child, index), "move");
        return;
      }
      const box = frame.getBoundingClientRect();
      const horizontal = event.clientX < box.left + box.width / 2 ? "w" : "e";
      const vertical = event.clientY < box.top + box.height / 2 ? "n" : "s";
      drag(
        event,
        index,
        rectOf(child, index),
        `${vertical}${horizontal}` as FloatingResizeEdge,
      );
    };
    layer.addEventListener("pointerdown", modifierDrag, true);
    return () => layer.removeEventListener("pointerdown", modifierDrag, true);
  });

  return (
    <div
      ref={layer}
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        overflow: "hidden",
        ...floatingLayerStackingStyle,
      }}
      onDragOver={(event) => {
        if (!isTileDrag(event)) return;
        event.preventDefault();
        event.dataTransfer!.dropEffect = "copy";
      }}
      onDrop={(event) => {
        // Moving an existing floating pane keeps the ordinary pane-drop
        // semantics. A sidebar card has no pane source and becomes a new
        // top-level window even when it lands in the empty space between two.
        if (paneDragSource(event)) return;
        const value = tileDragAssignment(event);
        if (!value) return;
        event.preventDefault();
        event.stopPropagation();
        ctx.onAddFloatingWindow(value);
      }}
    >
      <Show when={baseNode()}>
        {(node) => {
          const index = () => baseIndex();
          const prefix = () => paneIdAt(index());
          const hidden = () => {
            const solo = ctx.soloedPaneId;
            return (
              !!solo && solo !== prefix() && !solo.startsWith(prefix() + ".")
            );
          };
          return (
            <div
              style={{
                position: "absolute",
                inset: 0,
                display: hidden() ? "none" : "block",
                overflow: "hidden",
                "z-index": 0,
              }}
            >
              <PaneNode
                node={node()}
                assignments={props.assignments}
                focusedPaneId={props.focusedPaneId}
                visible={props.visible && !hidden()}
                surfaceSizingVisible={props.surfaceSizingVisible && !hidden()}
                path={[...props.path, index()]}
              />
            </div>
          );
        }}
      </Show>
      {/* Keep pointer capture inside a frame when a divider drag rewrites
          its split node and when a peer changes another frame. */}
      <For each={frameKeys()}>
        {(key) => {
          const index = () => props.childKeys.indexOf(key);
          const child = () => props.split.children[index()];
          const paneIds = () =>
            floatingPaneIds(child().node, [...props.path, index()]);
          const paneId = () => ctx.preferredPane(paneIds());
          const assignment = () => props.assignments[paneId()] ?? null;
          // A reserved frame needs to mount before CREATE so we can
          // measure the terminal at its final size.
          const occupied = () => paneIds().some(ctx.isPaneOccupied);
          const soloed = () =>
            ctx.soloedPaneId != null && paneIds().includes(ctx.soloedPaneId);
          const hidden = () =>
            ctx.soloedPaneId != null && !paneIds().includes(ctx.soloedPaneId);
          const rect = createMemo(() =>
            soloed()
              ? { x: 0, y: 0, width: 100, height: 100 }
              : rectOf(child(), index()),
          );
          const focused = () => holdsFocus(index());
          const title = () => {
            const value = assignment();
            return value
              ? floatingWindowTitle(value, sessions(), surfaceFor(value))
              : "";
          };
          const surface = () => {
            const value = assignment();
            return value ? surfaceFor(value) : null;
          };
          const resizeHandles: readonly {
            edge: FloatingResizeEdge;
            cursor: string;
            style: JSX.CSSProperties;
          }[] = [
            {
              edge: "n",
              cursor: "ns-resize",
              style: { top: 0, left: "10px", right: "10px", height: "6px" },
            },
            {
              edge: "e",
              cursor: "ew-resize",
              style: { top: "10px", right: 0, bottom: "10px", width: "6px" },
            },
            {
              edge: "s",
              cursor: "ns-resize",
              style: { right: "10px", bottom: 0, left: "10px", height: "6px" },
            },
            {
              edge: "w",
              cursor: "ew-resize",
              style: { top: "10px", bottom: "10px", left: 0, width: "6px" },
            },
            {
              edge: "nw",
              cursor: "nwse-resize",
              style: { top: 0, left: 0, width: "10px", height: "10px" },
            },
            {
              edge: "ne",
              cursor: "nesw-resize",
              style: { top: 0, right: 0, width: "10px", height: "10px" },
            },
            {
              edge: "se",
              cursor: "nwse-resize",
              style: { right: 0, bottom: 0, width: "10px", height: "10px" },
            },
            {
              edge: "sw",
              cursor: "nesw-resize",
              style: { bottom: 0, left: 0, width: "10px", height: "10px" },
            },
          ];
          return (
            <Show when={occupied()}>
              <div
                data-yas-floating-frame-index={index()}
                style={{
                  position: "absolute",
                  left: `${rect().x}%`,
                  top: `${rect().y}%`,
                  width: `${rect().width}%`,
                  height: `${rect().height}%`,
                  display: hidden() ? "none" : "flex",
                  "flex-direction": "column",
                  overflow: "hidden",
                  "border-radius": soloed() ? "0" : `${scale().tightGap}px`,
                  border: `1px solid ${focused() ? theme().accent : theme().border}`,
                  "box-shadow": "none",
                  background: theme().bg,
                  // Focus wins over recency, so the window you are typing in is
                  // never behind the one you last dragged.
                  "z-index":
                    (focused() ? 1_000 : 0) +
                    ctx.floatingDepth(paneIdAt(index())),
                }}
                onContextMenu={(event) => {
                  if (event.altKey) event.preventDefault();
                }}
                onPointerDown={(event) => {
                  ctx.onRaisePane(paneIdAt(index()));
                  // LeafPane already requested focus. The frame still sees
                  // the old selection until the pointer event finishes.
                  if (!event.target.closest("[data-yas-pane-id]"))
                    ctx.onFocusPane(paneId());
                }}
              >
                <div
                  role="presentation"
                  onPointerDown={(event) => {
                    if (!soloed()) drag(event, index(), rect(), "move");
                  }}
                  style={{
                    height: `${scale().md * 2}px`,
                    flex: "0 0 auto",
                    display: "flex",
                    "align-items": "center",
                    cursor: soloed() ? "default" : "move",
                    "background-color": theme().bg,
                    color: theme().fg,
                    "border-bottom": `1px solid ${theme().border}`,
                    "touch-action": "none",
                    "font-size": `${scale().sm}px`,
                  }}
                >
                  <Show when={surface()}>
                    {(value) => (
                      <span
                        style={{
                          display: "flex",
                          "align-items": "center",
                          padding: `0 0 0 ${scale().controlY}px`,
                          "flex-shrink": 0,
                        }}
                      >
                        <SurfaceIcon
                          surface={value()}
                          theme={theme()}
                          scale={scale()}
                          size={Math.round(scale().md * 1.45)}
                        />
                      </span>
                    )}
                  </Show>
                  <div
                    title={title()}
                    style={{
                      flex: 1,
                      "min-width": 0,
                      padding: `0 ${scale().controlX}px`,
                      overflow: "hidden",
                      "text-overflow": "ellipsis",
                      "white-space": "nowrap",
                      "font-weight": focused() ? 600 : 400,
                    }}
                  >
                    {title()}
                  </div>
                </div>
                <div style={{ flex: 1, position: "relative", "min-height": 0 }}>
                  <PaneNode
                    node={child().node}
                    assignments={props.assignments}
                    focusedPaneId={props.focusedPaneId}
                    visible={props.visible && !hidden()}
                    surfaceSizingVisible={
                      props.surfaceSizingVisible && !hidden()
                    }
                    path={[...props.path, index()]}
                  />
                </div>
                <Show when={!soloed()}>
                  <For each={resizeHandles}>
                    {(handle) => (
                      <div
                        role="presentation"
                        aria-label={tp("pane.resizeEdge", {
                          edge: t(`direction.${handle.edge}`),
                        })}
                        onPointerDown={(event) =>
                          drag(event, index(), rect(), handle.edge)
                        }
                        style={{
                          position: "absolute",
                          cursor: handle.cursor,
                          "touch-action": "none",
                          "z-index": 2,
                          ...handle.style,
                        }}
                      />
                    )}
                  </For>
                </Show>
              </div>
            </Show>
          );
        }}
      </For>
    </div>
  );
}

export function EmptyPane(props: {
  paneId: string;
  isFocused: boolean;
  showHint?: boolean;
  theme: Theme;
  palette: TerminalPalette;
  fontSize: number;
  connectionId: string;
  connectionLabels?: Map<string, string>;
  onCreateInPane?: (
    paneId: string,
    command?: string,
    connectionId?: string,
  ) => void;
  onSwitcher?: () => void;
  onHelp?: () => void;
}) {
  let paneRef!: HTMLDivElement;
  const scale = () => uiScale(props.fontSize);

  createEffect(
    () => props.isFocused,
    (focused) => {
      if (!focused) return;
      autoFocusPaneTarget(
        () => untrack(() => props.isFocused),
        () => paneRef ?? null,
      );
    },
  );

  return (
    <div
      ref={paneRef}
      tabindex={0}
      style={{
        width: "100%",
        height: "100%",
        position: "relative",
        "background-color": `rgb(${props.palette.bg[0]},${props.palette.bg[1]},${props.palette.bg[2]})`,
        display: "flex",
        "flex-direction": "column",
        "align-items": "center",
        "justify-content": "center",
        color: props.theme.fg,
        "font-size": `${scale().md}px`,
        outline: "none",
      }}
    >
      <Show when={props.showHint !== false}>
        <TapButton
          type="button"
          onClick={armPrefix}
          style={{
            border: "none",
            padding: 0,
            color: "inherit",
            background: "transparent",
            cursor: "pointer",
            font: "inherit",
          }}
        >
          {tp("pane.startWith", { shortcut: prefixChordLabel() })}
        </TapButton>
      </Show>
    </div>
  );
}
