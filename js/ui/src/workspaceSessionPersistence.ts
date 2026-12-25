import {
  rebaseWorkspacePatch,
  type WorkspaceSessionPatch,
  type WorkspaceSessionPatchBase,
  type WorkspaceSessionWorkspace,
} from "@yas-run/core";
import {
  type LayoutNode,
  sameLayoutTree,
  samePanePaths,
} from "@yas-run/core/layout";
import { sameAssignments } from "./layout/assignmentOwnership";
import { pruneUnassignedPanes } from "./layout/paneRemoval";

function json(value: unknown): string {
  return JSON.stringify(value);
}

function recordJson(value: Readonly<Record<string, unknown>>): string {
  return json(
    Object.fromEntries(
      Object.entries(value).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    ),
  );
}

function stringSetJson(value: readonly string[]): string {
  return json([...new Set(value)].sort());
}

type LayoutState = Pick<
  WorkspaceSessionWorkspace,
  "layout" | "assignments" | "parkedPlacements" | "soloedPaneId"
>;
type LayoutPatch = Partial<LayoutState>;

export function layoutPatch(
  stored: LayoutState,
  current: LayoutState,
): LayoutPatch {
  const workspace: LayoutPatch = {};
  if (stored === current) return workspace;
  if (
    stored.layout !== current.layout &&
    (!stored.layout ||
      !current.layout ||
      stored.layout.name !== current.layout.name ||
      !sameLayoutTree(stored.layout.root, current.layout.root))
  ) {
    workspace.layout = current.layout;
  }
  if (!sameAssignments(stored.assignments, current.assignments)) {
    workspace.assignments = current.assignments;
  }
  if (
    stored.parkedPlacements !== current.parkedPlacements &&
    recordJson(stored.parkedPlacements ?? {}) !==
      recordJson(current.parkedPlacements ?? {})
  ) {
    workspace.parkedPlacements = current.parkedPlacements ?? {};
  }
  if ((stored.soloedPaneId ?? null) !== (current.soloedPaneId ?? null)) {
    workspace.soloedPaneId = current.soloedPaneId ?? null;
  }
  return workspace;
}

/** Leave out panes that only this client has reserved for a terminal CREATE.
 * Unresolved panes and commands keep their places. */
export function withoutReservedPanes(
  current: WorkspaceSessionWorkspace,
): WorkspaceSessionWorkspace {
  return projectReservedPanes(current)?.shared ?? current;
}

/** Rebase a watch on the visible resources, excluding empty terminal slots.
 * If those paths survive, the launch keeps its measured destination. */
export function projectReservedPanes(current: WorkspaceSessionWorkspace) {
  const { layout, assignments, soloedPaneId } = current;
  if (!layout) return;
  const pruned = pruneUnassignedPanes(layout.root, assignments);
  if (!pruned) return;
  const { paneIdMap, restoreSlots } = pruned;
  const remaining: Record<string, string> = {};
  for (const [from, to] of paneIdMap) {
    if (assignments[from]) remaining[to] = assignments[from];
  }
  const shared = {
    ...current,
    layout: { ...layout, root: pruned.root },
    assignments: remaining,
    soloedPaneId: soloedPaneId ? (paneIdMap.get(soloedPaneId) ?? null) : null,
  };
  function restore(next: WorkspaceSessionWorkspace): WorkspaceSessionWorkspace {
    if (
      !next.layout ||
      !samePanePaths(shared.layout, next.layout) ||
      shared.layout.root.type !== next.layout.root.type ||
      frameLayer(shared.layout)?.tiled !== frameLayer(next.layout)?.tiled
    )
      return next;
    const assignments: Record<string, string> = {};
    let soloedPaneId: string | null = null;
    for (const [from, to] of paneIdMap) {
      if (next.assignments[to]) assignments[from] = next.assignments[to];
      if (next.soloedPaneId === to) soloedPaneId = from;
    }
    return {
      ...next,
      layout: { ...next.layout, root: restoreSlots(next.layout.root) },
      assignments,
      soloedPaneId,
    };
  }
  return { shared, restore };
}

function frameLayer(layout: LayoutPatch["layout"]) {
  const root = layout?.root;
  if (root?.type === "split" && root.direction === "workspace")
    return { root, tiled: root.children.findIndex((child) => !child.rect) };
}

// Divider drags don't need the occupants. Font and command changes do,
// since a peer can move the edited terminal without changing pane paths.
function paneSettingsChanged(before: LayoutNode, after: LayoutNode): boolean {
  if (before === after) return false;
  if (before.type === "leaf" || after.type === "leaf")
    return !sameLayoutTree(before, after);
  return (
    before.children.length !== after.children.length ||
    before.children.some((child, i) =>
      paneSettingsChanged(child.node, after.children[i].node),
    )
  );
}

/** A structural edit replaces all paths together. Other edits carry just
 * the starting values needed to reapply them to the latest workspace. */
function prepareLayoutPatch(
  committed: LayoutState,
  desired: LayoutState,
  edit: LayoutPatch,
  {
    layout: resizeBase,
    assignments: assignmentBase,
    autoFill,
  }: WorkspaceSessionPatchBase = {},
): WorkspaceSessionPatchBase {
  const base: WorkspaceSessionPatchBase = {};
  if ("layout" in edit && !samePanePaths(committed.layout, desired.layout)) {
    edit.assignments = desired.assignments;
    edit.soloedPaneId = desired.soloedPaneId ?? null;
  } else if (
    "layout" in edit ||
    "assignments" in edit ||
    "soloedPaneId" in edit
  ) {
    // A competing switch to tiling can match every rectangle before the
    // occupants match. Keep the pending mode change with its assignments.
    if (
      edit.assignments &&
      assignmentBase &&
      resizeBase &&
      frameLayer(resizeBase)?.tiled !== frameLayer(desired.layout)?.tiled
    )
      edit.layout = desired.layout;
    base.layout =
      resizeBase &&
      edit.layout &&
      !sameLayoutTree(resizeBase.root, edit.layout.root)
        ? resizeBase
        : committed.layout;
    if (edit.assignments) {
      if (autoFill && edit.assignments["0"] === autoFill && !("layout" in edit))
        base.autoFill = autoFill;
      base.assignments =
        assignmentBase && !sameAssignments(assignmentBase, edit.assignments)
          ? assignmentBase
          : committed.assignments;
    } else if (
      edit.layout &&
      (frameLayer(edit.layout) ||
        frameLayer(committed.layout) ||
        (committed.layout &&
          paneSettingsChanged(committed.layout.root, edit.layout.root)))
    ) {
      // When entering or leaving floating mode a peer can also swap panes.
      base.assignments = committed.assignments;
    }
  }
  if (edit.parkedPlacements)
    base.parkedPlacements = committed.parkedPlacements ?? {};
  return base;
}

function rebaseLayout(
  base: WorkspaceSessionWorkspace,
  local: WorkspaceSessionWorkspace,
  remote: WorkspaceSessionWorkspace,
  displaced?: WorkspaceSessionPatchBase,
): {
  workspace: WorkspaceSessionWorkspace;
  displaced?: WorkspaceSessionPatchBase;
} {
  const edits = layoutPatch(base, local);
  const original = prepareLayoutPatch(base, local, edits, displaced);
  const next = rebaseLayoutEdit(original, edits, remote);
  // Only install changed layout fields. Keep local focus, panels and the
  // identities of mounted leaves when a watch merely echoes our own write.
  const incoming = layoutPatch(local, { ...remote, ...next.rebased });
  return {
    workspace: Object.keys(incoming).length ? { ...local, ...incoming } : local,
    displaced: next.displaced,
  };
}

// Keep matched directions and pane owners in the baseline. A pending
// resize needs the right axis, and a font edit needs the settings of
// the terminal that now owns the pane.
function withMatchedLayout(
  before: LayoutNode,
  local: LayoutNode,
  peer: LayoutNode,
  changedOwner?: (id: string) => boolean,
  path = "",
): LayoutNode {
  if (before.type === "leaf")
    return peer.type === "leaf" && changedOwner?.(path || "0") ? peer : before;
  if (
    (before === local && !changedOwner) ||
    before === peer ||
    local.type === "leaf" ||
    peer.type === "leaf" ||
    before.children.length !== local.children.length ||
    before.children.length !== peer.children.length
  )
    return before;
  const direction =
    before.direction !== "workspace" &&
    local.direction !== "workspace" &&
    local.direction === peer.direction
      ? local.direction
      : before.direction;
  let children = before.children;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    const node = withMatchedLayout(
      child.node,
      local.children[i].node,
      peer.children[i].node,
      changedOwner,
      path ? `${path}.${i}` : String(i),
    );
    if (node === child.node) continue;
    if (children === before.children) children = [...children];
    children[i] = { ...child, node };
  }
  return direction === before.direction && children === before.children
    ? before
    : { ...before, direction, children };
}

function rebaseLayoutEdit(
  original: WorkspaceSessionPatchBase,
  edits: LayoutPatch,
  remote: WorkspaceSessionWorkspace,
) {
  const rebased = rebaseWorkspacePatch(original, edits, remote);
  const nextBase: WorkspaceSessionPatchBase = {};
  // A peer can publish the launcher before choosing its occupant. Keep
  // the original empty-workspace guard for this auto-fill only, through
  // further watch updates and a possible CAS retry.
  if (
    (original.autoFill ||
      (original.layout === null && edits.layout && !rebased.layout)) &&
    remote.layout &&
    !remote.assignments["0"]
  )
    nextBase.autoFill = rebased.assignments?.["0"];
  // Replay unmatched edits on the original panes, then undo them in the
  // merged workspace to recover the base for the next write. Do this
  // separately for geometry and assignments. A peer can match a restored
  // window's occupant without matching its position, or vice versa.
  function recoverBase(before: LayoutPatch, merged: LayoutPatch) {
    const outstanding = rebaseWorkspacePatch(remote, merged, {
      ...remote,
      ...before,
    });
    return rebaseWorkspacePatch(outstanding, before, {
      ...remote,
      ...merged,
    });
  }
  if (
    original.assignments &&
    edits.assignments &&
    rebased.assignments &&
    // Keep the original owner even for a single conflicting replacement.
    // Using the peer's temporary occupant as the base would also undo a
    // later move of that occupant into an unrelated pane.
    !sameAssignments(rebased.assignments, remote.assignments)
  ) {
    nextBase.assignments =
      original.assignments === remote.assignments
        ? original.assignments
        : recoverBase(
            { assignments: original.assignments },
            { assignments: rebased.assignments },
          ).assignments;
  }
  const initial = frameLayer(original.layout);
  const local = frameLayer(edits.layout);
  const peer = frameLayer(remote.layout);
  if (
    initial &&
    local &&
    peer &&
    rebased.layout &&
    initial.tiled !== local.tiled &&
    local.tiled === peer.tiled
  ) {
    // Both clients tiled a window. A matched move may have changed the
    // assignment order while another edit is pending. Use that recovered
    // order so later drags compare against the same window's position.
    if (rebased.assignments && nextBase.assignments) {
      const shared = new Map<string, number>();
      for (const [pane, ref] of Object.entries(remote.assignments)) {
        if (rebased.assignments[pane] === ref)
          shared.set(ref, Number.parseInt(pane, 10));
      }
      const children = [...initial.root.children];
      for (const [pane, ref] of Object.entries(nextBase.assignments)) {
        const at = shared.get(ref);
        if (at == null) continue;
        const i = Number.parseInt(pane, 10);
        const frame = peer.root.children[at];
        const before = initial.root.children[i];
        if (frame && before)
          children[i] =
            !!frame.rect === !!before.rect
              ? frame
              : { ...frame, rect: before.rect };
      }
      nextBase.layout = {
        ...rebased.layout,
        root: { ...initial.root, children },
      };
    }
  } else if (
    original.layout &&
    edits.layout &&
    remote.layout &&
    rebased.layout &&
    original.layout.name === edits.layout.name &&
    original.layout !== remote.layout &&
    !sameLayoutTree(rebased.layout.root, remote.layout.root)
  ) {
    const owners = nextBase.assignments;
    const root = withMatchedLayout(
      original.layout.root,
      edits.layout.root,
      remote.layout.root,
      owners &&
        ((id) =>
          owners[id] !== original.assignments?.[id] &&
          owners[id] === remote.assignments[id]),
    );
    const before: LayoutPatch = { layout: { ...original.layout, root } };
    const merged: LayoutPatch = { layout: rebased.layout };
    if (original.assignments) {
      before.assignments = owners ?? original.assignments;
      merged.assignments = rebased.assignments ?? remote.assignments;
    }
    nextBase.layout = recoverBase(before, merged).layout;
  }
  return {
    rebased,
    displaced:
      nextBase.layout || nextBase.assignments || nextBase.autoFill
        ? nextBase
        : undefined,
  };
}

/**
 * Field-semantic patch from a stored snapshot to the current UI. Unchanged
 * workspace fields are absent, allowing the store's CAS retry to merge a
 * concurrent layout edit with a panel edit instead of replacing either one.
 */
export function workspaceSessionPatch(
  stored: WorkspaceSessionWorkspace,
  current: WorkspaceSessionWorkspace,
): WorkspaceSessionPatch | null {
  const workspace: NonNullable<WorkspaceSessionPatch["workspace"]> =
    layoutPatch(stored, current);
  // Focus and the active view tab are client-local. Keep accepting the legacy
  // field in records, but never publish this client's navigation into the
  // shared workspace document.
  if (stored.main !== current.main) workspace.main = current.main;

  const panels: NonNullable<
    NonNullable<WorkspaceSessionPatch["workspace"]>["panels"]
  > = {};
  if (stored.panels.leftOpen !== current.panels.leftOpen) {
    panels.leftOpen = current.panels.leftOpen;
  }
  if (stored.panels.previewOpen !== current.panels.previewOpen) {
    panels.previewOpen = current.panels.previewOpen;
  }
  if (
    stringSetJson(stored.panels.expandedSections) !==
    stringSetJson(current.panels.expandedSections)
  ) {
    panels.expandedSections = current.panels.expandedSections;
  }
  if (json(stored.panels.project) !== json(current.panels.project)) {
    panels.project = current.panels.project;
  }
  if (stored.panels.musterExpanded !== current.panels.musterExpanded) {
    panels.musterExpanded = current.panels.musterExpanded;
  }
  if (stored.panels.debugOpen !== current.panels.debugOpen) {
    panels.debugOpen = current.panels.debugOpen;
  }
  if (Object.keys(panels).length > 0) workspace.panels = panels;
  return Object.keys(workspace).length > 0 ? { workspace } : null;
}

export interface WorkspaceSessionPatchTarget {
  /** A watch can advance the attachment while a save reply is in transit. */
  current?(): WorkspaceSessionWorkspace;
  patch(
    patch: WorkspaceSessionPatch,
    base?: WorkspaceSessionPatchBase,
    // Resolves with the latest stored workspace while still attached.
  ): Promise<WorkspaceSessionWorkspace | void>;
}

/** Separate automatic insertions from a resize still waiting on its timer.
 * A deliberate change of panes or occupants retains the normal merge rules. */
export function automaticPlacementBase(
  committed: LayoutState,
  before: LayoutState,
): WorkspaceSessionPatchBase["autoPlace"] {
  const edits = layoutPatch(committed, before);
  if (edits.assignments || edits.parkedPlacements || "soloedPaneId" in edits)
    return;
  if (!("layout" in edits)) return {};
  if (
    committed.layout &&
    edits.layout &&
    samePanePaths(committed.layout, edits.layout)
  )
    return { priorLayout: edits.layout };
}

// Settle automatic placements before a subsequent write can drain.
// A watch matching the sent layout also acknowledges it.
type SettleLayoutWrite = (failure?: {
  before: WorkspaceSessionWorkspace;
  latest: WorkspaceSessionWorkspace;
}) => void;

/**
 * Serialize persistence for one attached workspace.
 *
 * A semantic CAS retry inside the backend cannot establish ordering between
 * two independent client calls. Keeping one call in flight prevents an older
 * layout/panel write from landing after a newer one. Changes observed during
 * the request are coalesced and diffed from the last successful UI baseline.
 */
export class WorkspaceSessionPatchSequencer {
  private target: WorkspaceSessionPatchTarget | null = null;
  private committed: WorkspaceSessionWorkspace | null = null;
  private desired: WorkspaceSessionWorkspace | null = null;
  private staged = false;
  // The live UI can be one timer ahead of the snapshot queued for writing.
  private queuedBase?: WorkspaceSessionPatchBase;
  private unsentBase?: WorkspaceSessionPatchBase;
  private inFlight: {
    expected: WorkspaceSessionWorkspace;
    intent: { base: WorkspaceSessionPatchBase; edit: LayoutPatch } | null;
  } | null = null;
  private generation = 0;
  private disposed = false;
  private finishing = false;

  constructor(
    private readonly onWrite?: (
      sent: WorkspaceSessionWorkspace,
      committed: WorkspaceSessionWorkspace,
    ) =>
      | {
          autoPlace?: WorkspaceSessionPatchBase["autoPlace"];
          settle: SettleLayoutWrite;
        }
      | undefined,
    /** Install a stored layout that differs from the result we predicted. */
    private readonly onStored?: (
      stored: WorkspaceSessionWorkspace,
      before: WorkspaceSessionWorkspace,
    ) => void,
  ) {}

  reset(
    target: WorkspaceSessionPatchTarget | null,
    baseline: WorkspaceSessionWorkspace,
  ): void {
    if (this.disposed) return;
    this.generation++;
    this.finishing = false;
    this.target = target;
    this.committed = baseline;
    this.desired = baseline;
    this.staged = false;
    this.queuedBase = this.unsentBase = undefined;
    this.inFlight = null;
  }

  /** Apply watched layout fields without echoing them through the write queue.
   * A write can include a concurrent peer edit from its CAS retry. Advance
   * even the in-flight baseline for those fields, keeping newer UI edits. */
  receiveLayout(
    stored: WorkspaceSessionWorkspace,
    current: WorkspaceSessionWorkspace,
    prepareQueued?: (
      queued: WorkspaceSessionWorkspace,
    ) => WorkspaceSessionWorkspace,
    // Failed automatic placements may have masked a watch update. Replay
    // it from the pre-write baseline before draining any newer changes.
    retryBase?: WorkspaceSessionWorkspace,
  ): WorkspaceSessionWorkspace | null {
    if (!this.committed || !this.desired) return null;
    const incoming = layoutPatch(retryBase ?? this.committed, stored);
    if (Object.keys(incoming).length === 0) return null;

    const pending = this.inFlight;
    const base = pending?.expected ?? retryBase ?? this.committed;
    this.committed = { ...this.committed, ...incoming };
    if (pending) {
      // Reapply exactly what the store sent. Diffing against an intermediate
      // peer swap would turn displaced panes into additional local edits.
      let layout: LayoutState = this.committed;
      if (pending.intent) {
        const { base, edit } = pending.intent;
        layout = {
          ...layout,
          ...rebaseWorkspacePatch(base, edit, this.committed),
        };
        // The store publishes before its promise resolves. Once the watch
        // reflects this edit, subsequent changes belong to the peer.
        if (!Object.keys(layoutPatch(this.committed, layout)).length)
          pending.intent = null;
      }
      pending.expected = {
        ...pending.expected,
        ...layoutPatch(pending.expected, layout),
      };
    }
    const next = pending?.expected ?? this.committed;
    const merged = rebaseLayout(base, current, next, this.unsentBase);
    this.unsentBase = merged.displaced;
    // Automatic placements are reapplied by the UI only when it installs
    // a new layout. An echo of an earlier save must leave them queued.
    const desired =
      merged.workspace === current
        ? this.desired
        : (prepareQueued?.(this.desired) ?? this.desired);
    const queued = rebaseLayout(base, desired, next, this.queuedBase);
    this.desired = queued.workspace;
    this.queuedBase = queued.displaced;
    return merged.workspace === current ? null : merged.workspace;
  }

  /** Rebase this snapshot on watches, but wait for hydration or the UI timer
   * before sending it, even if a previous write finishes in the meantime. */
  stage(
    target: WorkspaceSessionPatchTarget,
    stored: WorkspaceSessionWorkspace,
    workspace: WorkspaceSessionWorkspace | null,
  ): void {
    if (this.disposed) return;
    if (this.target !== target) this.reset(target, stored);
    // receiveLayout advances the shared fields. Panels still reflect the
    // original attachment, so diffing them against a newer watch snapshot
    // would overwrite a peer toggle when hydration finishes.
    this.setDesired(workspace ?? this.committed ?? stored);
    this.staged = true;
  }

  submit(
    target: WorkspaceSessionPatchTarget,
    workspace: WorkspaceSessionWorkspace,
  ): Promise<unknown> | undefined {
    if (this.disposed) return;
    if (this.target !== target || !this.committed) {
      // A newly attached workspace starts from its restored UI. Never compare
      // it with the previous workspace's baseline.
      this.reset(target, workspace);
      return;
    }
    this.setDesired(workspace);
    return this.flush();
  }

  /** Flush staged edits without sampling a partially resolved layout. */
  flush(): Promise<unknown> | undefined {
    this.staged = false;
    return this.drain();
  }

  /** While attaching, a divider edit is safe only on the stored panes.
   * Never send temporary assignments or panel defaults from this render. */
  flushInitialResize(current: WorkspaceSessionWorkspace) {
    const stored = this.committed;
    if (!stored?.layout) return;
    const { layout, assignments } = withoutReservedPanes(current);
    if (
      !layout ||
      !samePanePaths(stored.layout, layout) ||
      !sameAssignments(stored.assignments, assignments)
    )
      return;
    this.setDesired({ ...stored, layout });
    return this.flush();
  }

  private setDesired(workspace: WorkspaceSessionWorkspace): void {
    const base = this.inFlight?.expected ?? this.committed;
    if (this.unsentBase && base) {
      // Forget local changes undone before submission.
      const edit = layoutPatch(base, workspace);
      if (this.unsentBase.autoFill !== edit.assignments?.["0"])
        delete this.unsentBase.autoFill;
      if (!edit.assignments) delete this.unsentBase.assignments;
      if (
        !edit.layout &&
        (!this.unsentBase.assignments ||
          frameLayer(this.unsentBase.layout)?.tiled ===
            frameLayer(workspace.layout)?.tiled)
      )
        delete this.unsentBase.layout;
    }
    this.desired = workspace;
    this.queuedBase = this.unsentBase;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.target = null;
    this.committed = null;
    this.desired = null;
    this.queuedBase = this.unsentBase = undefined;
    this.inFlight = null;
  }

  /** Flush the latest desired state, then release this queue after it drains. */
  finishAfterDrain(): void {
    if (this.disposed) return;
    this.finishing = true;
    this.flush();
    if (!this.inFlight && !this.pendingPatch()) this.dispose();
  }

  private pendingPatch(): WorkspaceSessionPatch | null {
    return this.committed && this.desired
      ? workspaceSessionPatch(this.committed, this.desired)
      : null;
  }

  private drain(): Promise<unknown> | undefined {
    if (this.staged) return;
    const target = this.target;
    const committed = this.committed;
    const desired = this.desired;
    if (this.disposed || this.inFlight || !target || !committed || !desired) {
      return;
    }
    const patch = workspaceSessionPatch(committed, desired);
    if (!patch) {
      if (this.finishing) this.dispose();
      return;
    }

    const generation = this.generation;
    const edit = patch.workspace!;
    const base = prepareLayoutPatch(committed, desired, edit, this.queuedBase);
    if (this.unsentBase === this.queuedBase) {
      this.unsentBase = undefined;
    } else if (this.unsentBase) {
      // A watch may have rebased a newer edit still waiting for its UI
      // timer. Advance its baseline by just the queued change. Taking the
      // entire sent snapshot would include unrelated peer conflicts.
      const sent = rebaseWorkspacePatch(base, edit, {
        ...committed,
        ...this.unsentBase,
      });
      if (sent.assignments) {
        this.unsentBase.assignments = sent.assignments;
        delete this.unsentBase.autoFill;
      }
      if ("layout" in sent) this.unsentBase.layout = sent.layout;
    }
    this.queuedBase = undefined;
    const placements = this.onWrite?.(desired, committed);
    // Unlike a deliberate structural edit, automatic insertions can be
    // replayed by the UI if the store sees a newer layout before the watch.
    if (placements?.autoPlace) {
      base.autoPlace = placements.autoPlace;
      base.layout = committed.layout;
      base.assignments = committed.assignments;
    }
    const pending = { expected: desired, intent: { base, edit } };
    this.inFlight = pending;
    const write = Object.keys(base).length
      ? target.patch(patch, base)
      : target.patch(patch);
    void write.then(
      (stored) => {
        if (this.disposed || generation !== this.generation) return;
        this.committed = pending.expected;
        this.inFlight = null;
        // After the watch acknowledges the edit, later watch changes win.
        // Otherwise reconcile our prediction with the latest attachment.
        // Another update may already have overtaken the reply.
        if (stored && pending.intent && !this.finishing) {
          const latest = target.current?.() ?? stored;
          if (Object.keys(layoutPatch(pending.expected, latest)).length)
            this.onStored?.(latest, committed);
        }
        placements?.settle();
        this.drain();
      },
      () => {
        if (this.disposed || generation !== this.generation) return;
        this.inFlight = null;
        if (pending.intent && this.committed) {
          // The failed edit is pending again. Recover the panes and dividers
          // it displaced, including conflicts that arrived during the write.
          const { displaced } = rebaseLayoutEdit(base, edit, this.committed);
          const before = { ...this.committed, ...displaced };
          // Later edits used the expected success as their starting point.
          // Carry their own displacements back across the failed edit too.
          const recover = (later?: WorkspaceSessionPatchBase) =>
            later
              ? {
                  ...displaced,
                  ...rebaseWorkspacePatch(pending.expected, later, before),
                }
              : displaced;
          this.queuedBase = recover(this.queuedBase);
          this.unsentBase = recover(this.unsentBase);
        }
        if (!this.finishing && this.committed)
          placements?.settle(
            pending.intent
              ? { before: committed, latest: this.committed }
              : undefined,
          );
        // Avoid an unbounded retry loop for one failed snapshot. If the UI
        // changed while it was pending, however, send one coalesced latest
        // patch from the still-authoritative successful baseline.
        if (
          this.desired &&
          workspaceSessionPatch(pending.expected, this.desired) !== null
        ) {
          this.drain();
        } else if (this.finishing) {
          this.dispose();
        }
      },
    );
    return write;
  }
}
