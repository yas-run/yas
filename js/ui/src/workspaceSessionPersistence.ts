import {
  rebaseWorkspaceAssignments,
  type WorkspaceSessionPatch,
  type WorkspaceSessionWorkspace,
} from "@yas-run/core";
import { sameLayoutTree, samePanePaths } from "@yas-run/core/layout";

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

type LayoutPatch = Partial<
  Pick<
    WorkspaceSessionWorkspace,
    "layout" | "assignments" | "parkedPlacements" | "soloedPaneId"
  >
>;

function layoutPatch(
  stored: WorkspaceSessionWorkspace,
  current: WorkspaceSessionWorkspace,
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
  if (
    stored.assignments !== current.assignments &&
    recordJson(stored.assignments) !== recordJson(current.assignments)
  ) {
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

/** Rebase a local edit onto a watched snapshot. Paths only have meaning in
 * their own tree. A split or collapse takes precedence over a stale resize,
 * assignment or solo change, whichever client made the structural edit. */
function rebaseLayout(
  base: WorkspaceSessionWorkspace,
  local: WorkspaceSessionWorkspace,
  remote: WorkspaceSessionWorkspace,
): WorkspaceSessionWorkspace {
  if (base === remote) return local;
  const incoming = layoutPatch(base, remote);
  if (!Object.keys(incoming).length) return local;
  const edits = layoutPatch(base, local);
  if ("layout" in edits && !samePanePaths(base.layout, local.layout)) {
    delete incoming.layout;
    delete incoming.assignments;
    delete incoming.soloedPaneId;
  } else if (
    "layout" in incoming &&
    !samePanePaths(base.layout, remote.layout)
  ) {
    // Include unchanged fields too. A concurrent local edit may have
    // changed exactly the assignment or solo path the peer left alone.
    return {
      ...local,
      ...incoming,
      layout: remote.layout,
      assignments: remote.assignments,
      soloedPaneId: remote.soloedPaneId,
      // Discard the placement that accompanied an invalidated park.
      ...("assignments" in edits
        ? { parkedPlacements: remote.parkedPlacements }
        : {}),
    };
  } else if (edits.assignments && incoming.assignments) {
    incoming.assignments = rebaseWorkspaceAssignments(
      base.assignments,
      edits.assignments,
      incoming.assignments,
    );
    if (incoming.assignments !== edits.assignments) delete edits.assignments;
  }
  for (const key of Object.keys(edits) as (keyof LayoutPatch)[]) {
    delete incoming[key];
  }
  return Object.keys(incoming).length ? { ...local, ...incoming } : local;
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
  patch(
    patch: WorkspaceSessionPatch,
    baseLayout?: WorkspaceSessionWorkspace["layout"],
    baseAssignments?: WorkspaceSessionWorkspace["assignments"],
  ): Promise<void>;
}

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
  private inFlight: WorkspaceSessionWorkspace | null = null;
  private generation = 0;
  private disposed = false;
  private finishing = false;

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
    this.inFlight = null;
  }

  /** Apply watched layout fields without echoing them through the write queue.
   * A write can include a concurrent peer edit from its CAS retry. Advance
   * even the in-flight baseline for those fields, keeping newer UI edits. */
  receiveLayout(
    stored: WorkspaceSessionWorkspace,
    current: WorkspaceSessionWorkspace,
  ): WorkspaceSessionWorkspace | null {
    if (!this.committed || !this.desired) return null;
    const incoming = layoutPatch(this.committed, stored);
    if (Object.keys(incoming).length === 0) return null;

    const previous = this.committed;
    const base = this.inFlight ?? previous;
    this.committed = { ...previous, ...incoming };
    // The store notifies attachments before a write settles. Rebase that
    // write first so its own echo cannot undo subsequent UI changes.
    if (this.inFlight)
      this.inFlight = rebaseLayout(previous, this.inFlight, this.committed);
    const next = this.inFlight ?? this.committed;
    this.desired = rebaseLayout(base, this.desired, next);
    const merged = rebaseLayout(base, current, next);
    return merged === current ? null : merged;
  }

  /** Hold UI changes behind hydration while retaining the stored baseline. */
  stage(
    target: WorkspaceSessionPatchTarget,
    stored: WorkspaceSessionWorkspace,
    workspace: WorkspaceSessionWorkspace,
  ): void {
    if (this.disposed) return;
    if (this.target !== target) this.reset(target, stored);
    if (!this.inFlight) this.committed = stored;
    this.desired = workspace;
  }

  submit(
    target: WorkspaceSessionPatchTarget,
    workspace: WorkspaceSessionWorkspace,
  ): void {
    if (this.disposed) return;
    if (this.target !== target || !this.committed) {
      // A newly attached workspace starts from its restored UI. Never compare
      // it with the previous workspace's baseline.
      this.reset(target, workspace);
      return;
    }
    this.desired = workspace;
    this.drain();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.target = null;
    this.committed = null;
    this.desired = null;
    this.inFlight = null;
  }

  /** Flush the latest desired state, then release this queue after it drains. */
  finishAfterDrain(): void {
    if (this.disposed) return;
    this.finishing = true;
    this.drain();
    if (!this.inFlight && !this.pendingPatch()) this.dispose();
  }

  private pendingPatch(): WorkspaceSessionPatch | null {
    return this.committed && this.desired
      ? workspaceSessionPatch(this.committed, this.desired)
      : null;
  }

  private drain(): void {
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
    this.inFlight = desired;
    const edit = patch.workspace!;
    const replacesTree =
      "layout" in edit && !samePanePaths(committed.layout, desired.layout);
    if (replacesTree) {
      edit.assignments = desired.assignments;
      edit.soloedPaneId = desired.soloedPaneId ?? null;
    }
    const relative =
      !replacesTree &&
      ("layout" in edit || "assignments" in edit || "soloedPaneId" in edit);
    const write = !relative
      ? target.patch(patch)
      : "assignments" in edit
        ? target.patch(patch, committed.layout, committed.assignments)
        : target.patch(patch, committed.layout);
    void write.then(
      () => {
        if (this.disposed || generation !== this.generation) return;
        this.committed = this.inFlight;
        this.inFlight = null;
        this.drain();
      },
      () => {
        if (this.disposed || generation !== this.generation) return;
        const submitted = this.inFlight;
        this.inFlight = null;
        // Avoid an unbounded retry loop for one failed snapshot. If the UI
        // changed while it was pending, however, send one coalesced latest
        // patch from the still-authoritative successful baseline.
        if (
          submitted &&
          this.desired &&
          workspaceSessionPatch(submitted, this.desired) !== null
        ) {
          this.drain();
        } else if (this.finishing) {
          this.dispose();
        }
      },
    );
  }
}
