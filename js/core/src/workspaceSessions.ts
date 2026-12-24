/** Durable, user-owned workspaces stored in the home server KV. */

import {
  LAYOUT_MAX_PANES,
  rebaseLayoutRect,
  sameLayoutRect,
  sameLayoutTree,
  validateLayoutNode,
  validateWorkspaceLayout,
  type LayoutLeaf,
  type LayoutNode,
  type LayoutRect,
  type LayoutSplit,
  type WorkspaceLayout,
} from "./layout/model.js";
import { enumeratePanes, samePanePaths } from "./layout/tree.js";
import type {
  WorkspaceSessionHash,
  WorkspaceSessionKv,
  WorkspaceSessionKvEntry,
  WorkspaceSessionKvWatch,
  WorkspaceSessionOwnedKv,
} from "./workspaceSessionKv.js";
import {
  WorkspaceSessionKvConflictError,
  copyWorkspaceSessionHash,
  workspaceSessionHashesEqual,
} from "./workspaceSessionKv.js";
import { WorkspaceSessionQueue } from "./workspaceSessionQueue.js";
import { YasNativeWorkspaceKv } from "./yas/nativeWorkspaceKv.js";
import type { YasConnection } from "./yas/session.js";

export type {
  WorkspaceSessionHash,
  WorkspaceSessionKv,
  WorkspaceSessionKvDeleteOptions,
  WorkspaceSessionKvEntry,
  WorkspaceSessionKvMirror,
  WorkspaceSessionKvPutOptions,
  WorkspaceSessionKvWatch,
  WorkspaceSessionKvWatchOptions,
  WorkspaceSessionOwnedKv,
} from "./workspaceSessionKv.js";
export { WorkspaceSessionKvConflictError } from "./workspaceSessionKv.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export const WORKSPACE_SESSION_VERSION = 1 as const;
export const WORKSPACE_SESSION_KEY_PREFIX = "ui/workspace-sessions/v1/";
export const WORKSPACE_SESSION_MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
export const WORKSPACE_SESSION_MAX_CATALOG_ENTRIES = 4_096;
export const WORKSPACE_SESSION_MAX_RETAINED_BYTES = 256 * 1024 * 1024;
export const WORKSPACE_SESSION_MAX_NAME_BYTES = 256;
/** Matches the browser Relay catalogue's admitted route bound. */
export const WORKSPACE_SESSION_MAX_REMOTES = 128;
/** 255 admitted UI characters, including multi-byte Unicode route names. */
export const WORKSPACE_SESSION_MAX_REMOTE_BYTES = 1_024;
export const WORKSPACE_SESSION_MAX_ASSIGNMENTS = LAYOUT_MAX_PANES;
export const WORKSPACE_SESSION_MAX_PANE_ID_BYTES = 256;
export const WORKSPACE_SESSION_MAX_REFERENCE_BYTES = 16 * 1024;
export const WORKSPACE_SESSION_MAX_EXPANDED_SECTIONS = 64;
export const WORKSPACE_SESSION_MAX_PANEL_ID_BYTES = 128;
export const WORKSPACE_SESSION_MAX_PATH_BYTES = 16 * 1024;

const WATCH_INLINE_MAX = 32 * 1024;
const DEFAULT_CAS_RETRIES = 3;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type WorkspaceSessionLayout = WorkspaceLayout;

export type WorkspacePanePlacement =
  | { mode: "tiled" }
  | {
      mode: "floating";
      rect: LayoutRect;
      /** Coordinate space at parking time, used to preserve pixel geometry. */
      viewport?: { left: number; top: number; width: number; height: number };
    };

export type WorkspacePanePlacements = Readonly<
  Record<string, WorkspacePanePlacement>
>;

export type WorkspaceSessionProjectSelection =
  | { kind: "focused" }
  | { kind: "declared"; name: string }
  | {
      kind: "worktree";
      connectionId: string;
      path: string;
      label: string;
    };

export interface WorkspaceSessionPanels {
  leftOpen: boolean;
  previewOpen: boolean;
  expandedSections: string[];
  project: WorkspaceSessionProjectSelection | null;
  musterExpanded: boolean;
  debugOpen: boolean;
}

export interface WorkspaceSessionWorkspace {
  layout: WorkspaceSessionLayout | null;
  /** Pane id to a stable encoded terminal/surface/tile reference. */
  assignments: Record<string, string>;
  /** Stable resource reference to its placement before parking. */
  parkedPlacements?: WorkspacePanePlacements;
  focusedPaneId: string | null;
  /** Pane filling the workspace; absent or null restores all panes. */
  soloedPaneId?: string | null;
  /** Stable encoded main/focus reference; never an ephemeral browser id. */
  main: string | null;
  panels: WorkspaceSessionPanels;
}

export interface StoredWorkspaceSession {
  version: 1;
  id: string;
  name: string;
  createdAtUnixMs: number;
  updatedAtUnixMs: number;
  /** Ordered, unique Relay route names. Home is implicit. */
  activeRemotes: string[];
  workspace: WorkspaceSessionWorkspace;
}

export interface WorkspaceSessionPanelsPatch {
  leftOpen?: boolean;
  previewOpen?: boolean;
  expandedSections?: readonly string[];
  project?: WorkspaceSessionProjectSelection | null;
  musterExpanded?: boolean;
  debugOpen?: boolean;
}

export interface WorkspaceSessionWorkspacePatch {
  layout?: WorkspaceSessionLayout | null;
  assignments?: Readonly<Record<string, string>>;
  parkedPlacements?: WorkspacePanePlacements;
  focusedPaneId?: string | null;
  soloedPaneId?: string | null;
  main?: string | null;
  panels?: WorkspaceSessionPanelsPatch;
}

/** A semantic patch. It is reapplied to the latest record after a CAS race. */
export interface WorkspaceSessionPatch {
  name?: string;
  activeRemotes?: readonly string[];
  workspace?: WorkspaceSessionWorkspacePatch;
}

/** Starting values for a relative edit. A complete replacement omits the
 * layout guard, but can still merge parked windows by stable reference. */
export type WorkspaceSessionPatchBase = Partial<
  Pick<WorkspaceSessionWorkspace, "layout" | "assignments" | "parkedPlacements">
> & {
  /** Initial occupant still pending after the launcher itself was saved. */
  autoFill?: string;
  /** Automatic insertions may follow a local resize in the same save. */
  autoPlace?: { priorLayout?: WorkspaceSessionLayout };
};

export interface CreateStoredWorkspaceSessionOptions {
  id: string;
  name?: string;
  nowUnixMs?: number;
  activeRemotes?: readonly string[];
  workspace?: WorkspaceSessionWorkspace;
}

export interface CreateWorkspaceSessionInput {
  /** Omit to generate a cryptographically random UUID. */
  id?: string;
  name?: string;
  activeRemotes?: readonly string[];
  workspace?: WorkspaceSessionWorkspace;
}

export class WorkspaceSessionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceSessionValidationError";
  }
}

export class WorkspaceSessionNotFoundError extends Error {
  constructor(readonly id: string) {
    super(`Workspace ${id} was not found`);
    this.name = "WorkspaceSessionNotFoundError";
  }
}

export function isWorkspaceSessionId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function workspaceSessionKey(id: string): string {
  assertSessionId(id);
  return `${WORKSPACE_SESSION_KEY_PREFIX}${id}`;
}

function workspaceSessionIdFromKey(key: string): string | null {
  if (!key.startsWith(WORKSPACE_SESSION_KEY_PREFIX)) return null;
  const id = key.slice(WORKSPACE_SESSION_KEY_PREFIX.length);
  return isWorkspaceSessionId(id) && workspaceSessionKey(id) === key
    ? id
    : null;
}

/** First positive numeric workspace name not already present. */
export function nextWorkspaceName(
  workspaces: readonly Pick<StoredWorkspaceSession, "name">[],
): string {
  const used = new Set(
    workspaces.flatMap(({ name }) => (/^[1-9]\d*$/.test(name) ? [name] : [])),
  );
  let candidate = 1;
  while (used.has(String(candidate))) candidate++;
  return String(candidate);
}

/** Conservative defaults for callers creating an empty workspace. */
export function createDefaultStoredWorkspaceSession(
  options: CreateStoredWorkspaceSessionOptions,
): StoredWorkspaceSession {
  const now = options.nowUnixMs ?? Date.now();
  return parseStoredWorkspaceSession({
    version: WORKSPACE_SESSION_VERSION,
    id: options.id,
    name: options.name ?? "1",
    createdAtUnixMs: now,
    updatedAtUnixMs: now,
    activeRemotes: options.activeRemotes ?? [],
    workspace: options.workspace ?? {
      layout: null,
      assignments: {},
      focusedPaneId: null,
      main: null,
      panels: {
        leftOpen: false,
        previewOpen: false,
        expandedSections: [],
        project: null,
        musterExpanded: false,
        debugOpen: false,
      },
    },
  });
}

/** Parse, bound, and copy an untrusted persisted DTO. Unknown fields fail. */
export function parseStoredWorkspaceSession(
  value: unknown,
): StoredWorkspaceSession {
  const record = strictObject(
    value,
    [
      "version",
      "id",
      "name",
      "createdAtUnixMs",
      "updatedAtUnixMs",
      "activeRemotes",
      "workspace",
    ],
    "workspace",
  );
  if (record.version !== WORKSPACE_SESSION_VERSION)
    invalid("workspace version is unsupported");
  const id = boundedString(record.id, 36, "workspace id");
  assertSessionId(id);
  const name = boundedString(
    record.name,
    WORKSPACE_SESSION_MAX_NAME_BYTES,
    "workspace name",
    true,
  );
  if (name !== name.trim()) invalid("workspace name is not trimmed");
  const createdAtUnixMs = timestamp(record.createdAtUnixMs, "createdAtUnixMs");
  const updatedAtUnixMs = timestamp(record.updatedAtUnixMs, "updatedAtUnixMs");
  if (updatedAtUnixMs < createdAtUnixMs)
    invalid("updatedAtUnixMs predates createdAtUnixMs");
  return deepFreeze({
    version: WORKSPACE_SESSION_VERSION,
    id,
    name,
    createdAtUnixMs,
    updatedAtUnixMs,
    activeRemotes: remotes(record.activeRemotes),
    workspace: workspace(record.workspace),
  });
}

export function isStoredWorkspaceSession(
  value: unknown,
): value is StoredWorkspaceSession {
  try {
    parseStoredWorkspaceSession(value);
    return true;
  } catch {
    return false;
  }
}

export function assertStoredWorkspaceSession(
  value: unknown,
): asserts value is StoredWorkspaceSession {
  parseStoredWorkspaceSession(value);
}

/** Validate and defensively copy a semantic patch. */
export function parseWorkspaceSessionPatch(
  value: unknown,
): WorkspaceSessionPatch {
  const patch = strictObject(
    value,
    ["name", "activeRemotes", "workspace"],
    "workspace patch",
    true,
  );
  const out: WorkspaceSessionPatch = {};
  if (has(patch, "name")) {
    const name = boundedString(
      patch.name,
      WORKSPACE_SESSION_MAX_NAME_BYTES,
      "workspace name",
      true,
    );
    if (name !== name.trim()) invalid("workspace name is not trimmed");
    out.name = name;
  }
  if (has(patch, "activeRemotes"))
    out.activeRemotes = remotes(patch.activeRemotes);
  if (has(patch, "workspace")) out.workspace = workspacePatch(patch.workspace);
  return out;
}

function workspace(value: unknown): WorkspaceSessionWorkspace {
  const input = plainObject(value, "workspace state");
  strictKeys(
    input,
    [
      "layout",
      "assignments",
      "focusedPaneId",
      "main",
      "panels",
      ...(has(input, "parkedPlacements") ? ["parkedPlacements"] : []),
      ...(has(input, "soloedPaneId") ? ["soloedPaneId"] : []),
    ],
    "workspace state",
  );
  return {
    layout: layout(input.layout),
    assignments: assignments(input.assignments),
    ...(has(input, "parkedPlacements")
      ? {
          parkedPlacements: parseWorkspacePanePlacements(
            input.parkedPlacements,
          ),
        }
      : {}),
    focusedPaneId: nullableBoundedString(
      input.focusedPaneId,
      WORKSPACE_SESSION_MAX_PANE_ID_BYTES,
      "focused pane id",
    ),
    ...(has(input, "soloedPaneId")
      ? {
          soloedPaneId: nullableBoundedString(
            input.soloedPaneId,
            WORKSPACE_SESSION_MAX_PANE_ID_BYTES,
            "soloed pane id",
          ),
        }
      : {}),
    main: nullableBoundedString(
      input.main,
      WORKSPACE_SESSION_MAX_REFERENCE_BYTES,
      "main reference",
    ),
    panels: panels(input.panels),
  };
}

function workspacePatch(value: unknown): WorkspaceSessionWorkspacePatch {
  const input = strictObject(
    value,
    [
      "layout",
      "assignments",
      "parkedPlacements",
      "focusedPaneId",
      "soloedPaneId",
      "main",
      "panels",
    ],
    "workspace state patch",
    true,
  );
  const out: WorkspaceSessionWorkspacePatch = {};
  if (has(input, "layout")) out.layout = layout(input.layout);
  if (has(input, "assignments"))
    out.assignments = assignments(input.assignments);
  if (has(input, "parkedPlacements"))
    out.parkedPlacements = parseWorkspacePanePlacements(input.parkedPlacements);
  if (has(input, "focusedPaneId"))
    out.focusedPaneId = nullableBoundedString(
      input.focusedPaneId,
      WORKSPACE_SESSION_MAX_PANE_ID_BYTES,
      "focused pane id",
    );
  if (has(input, "soloedPaneId"))
    out.soloedPaneId = nullableBoundedString(
      input.soloedPaneId,
      WORKSPACE_SESSION_MAX_PANE_ID_BYTES,
      "soloed pane id",
    );
  if (has(input, "main"))
    out.main = nullableBoundedString(
      input.main,
      WORKSPACE_SESSION_MAX_REFERENCE_BYTES,
      "main reference",
    );
  if (has(input, "panels")) out.panels = panelsPatch(input.panels);
  return out;
}

function layout(value: unknown): WorkspaceSessionLayout | null {
  if (value === null) return null;
  try {
    return validateWorkspaceLayout(value);
  } catch (error) {
    invalid(`workspace layout is invalid: ${asError(error).message}`);
  }
}

/** Bound and copy placement metadata with the same frame rules as live layouts. */
export function parseWorkspacePanePlacements(
  value: unknown,
): WorkspacePanePlacements {
  const entries = Object.entries(plainObject(value, "parked placements"));
  if (entries.length > WORKSPACE_SESSION_MAX_ASSIGNMENTS)
    invalid("parked placement count exceeds its limit");
  return Object.fromEntries(
    entries.map(([reference, value]) => {
      boundedString(
        reference,
        WORKSPACE_SESSION_MAX_REFERENCE_BYTES,
        "parked reference",
      );
      const placement = strictObject(
        value,
        ["mode", "rect", "viewport"],
        "parked placement",
        true,
      );
      if (
        placement.mode === "tiled" &&
        !has(placement, "rect") &&
        !has(placement, "viewport")
      )
        return [reference, { mode: "tiled" }];
      if (placement.mode !== "floating" || !has(placement, "rect"))
        invalid("invalid parked placement");
      let frame;
      try {
        frame = validateLayoutNode({
          type: "split",
          direction: "workspace",
          children: [
            { node: { type: "leaf" }, weight: 1, rect: placement.rect },
          ],
        });
      } catch (error) {
        invalid(`parked frame is invalid: ${asError(error).message}`);
      }
      if (frame.type !== "split" || !frame.children[0].rect)
        invalid("invalid parked frame");
      const result: WorkspacePanePlacement = {
        mode: "floating",
        rect: frame.children[0].rect,
      };
      if (has(placement, "viewport")) {
        const viewport = strictObject(
          placement.viewport,
          ["left", "top", "width", "height"],
          "parked viewport",
        );
        const { left, top, width, height } = viewport;
        if (
          typeof left !== "number" ||
          !Number.isFinite(left) ||
          typeof top !== "number" ||
          !Number.isFinite(top) ||
          typeof width !== "number" ||
          !Number.isFinite(width) ||
          width <= 0 ||
          typeof height !== "number" ||
          !Number.isFinite(height) ||
          height <= 0
        )
          invalid("invalid parked viewport");
        result.viewport = { left, top, width, height };
      }
      return [reference, result];
    }),
  );
}

function assignments(value: unknown): Record<string, string> {
  const input = plainObject(value, "workspace assignments");
  const entries = Object.entries(input);
  if (entries.length > WORKSPACE_SESSION_MAX_ASSIGNMENTS)
    invalid("workspace assignment count exceeds its limit");
  const out: Record<string, string> = {};
  for (const [paneId, reference] of entries) {
    if (
      paneId === "__proto__" ||
      paneId === "prototype" ||
      paneId === "constructor"
    )
      invalid("assignment pane id is unsafe");
    boundedString(
      paneId,
      WORKSPACE_SESSION_MAX_PANE_ID_BYTES,
      "assignment pane id",
      true,
    );
    out[paneId] = boundedString(
      reference,
      WORKSPACE_SESSION_MAX_REFERENCE_BYTES,
      "assignment reference",
      true,
    );
  }
  return out;
}

/** A divider transfers weight between adjacent children. Equal drags of
 * consecutive dividers leave the middle weights unchanged, so only a return
 * to the original cumulative weight separates independent edits. */
function resizedRanges(
  base: LayoutSplit,
  next: LayoutSplit,
): [number, number][] {
  const total = (split: LayoutSplit) =>
    split.children.reduce((sum, child) => sum + child.weight, 0);
  // Repeated pointer events can accumulate several rounding errors. A
  // tiny residual must not extend a drag into the next pair of panes.
  const equal = (a: number, b: number) =>
    Math.abs(a - b) <= 1e-12 * Math.max(a, b);
  // Balancing a split or clamping in older clients can change the total.
  // An unchanged pane then separates unrelated runs of changed weights.
  const balanced = equal(total(base), total(next));
  const changed = (i: number) =>
    !equal(base.children[i].weight, next.children[i].weight);
  const ranges: [number, number][] = [];
  for (let i = 0; i < next.children.length; ) {
    if (!changed(i)) {
      i++;
      continue;
    }
    const start = i;
    let before = 0;
    let after = 0;
    do {
      before += base.children[i].weight;
      after += next.children[i].weight;
      i++;
    } while (
      i < next.children.length &&
      !equal(before, after) &&
      (balanced || changed(i))
    );
    ranges.push([start, i]);
  }
  return ranges;
}

function rebaseWeights(
  base: LayoutSplit,
  local: LayoutSplit,
  remote: LayoutSplit,
): number[] {
  if (local.direction !== remote.direction) {
    const winner = local.direction === base.direction ? remote : local;
    return winner.children.map((child) => child.weight);
  }
  const weights = local.children.map((child) => child.weight);
  const edited = new Array<boolean>(weights.length).fill(false);
  for (const [start, end] of resizedRanges(base, local))
    edited.fill(true, start, end);
  for (const [start, end] of resizedRanges(base, remote)) {
    if (edited.slice(start, end).some(Boolean)) continue;
    for (let i = start; i < end; i++) weights[i] = remote.children[i].weight;
  }
  return weights;
}

/** A font change must not restore a command removed by a peer. */
function rebaseLeafSettings(
  base: LayoutLeaf,
  preferred: LayoutLeaf,
  other: LayoutLeaf,
): LayoutLeaf {
  if (sameLayoutTree(base, preferred)) return other;
  const command =
    base.command === preferred.command ? other.command : preferred.command;
  const fontSize =
    base.fontSize === preferred.fontSize ? other.fontSize : preferred.fontSize;
  if (command === preferred.command && fontSize === preferred.fontSize)
    return preferred;
  const leaf: LayoutLeaf = { type: "leaf" };
  if (command !== undefined) leaf.command = command;
  if (fontSize !== undefined) leaf.fontSize = fontSize;
  return leaf;
}

interface LayoutOwners {
  base?: Record<string, string>;
  local: Record<string, string>;
  remote: Record<string, string>;
  merged: Record<string, string>;
  parked?: WorkspacePanePlacements;
}

interface FrameEdit {
  source: LayoutSplit | null;
  origin?: number | null;
  node?: LayoutNode;
}

/** Tiling can shift several frames, even when their bounds are identical.
 * Resolve frame ownership separately from the nested splits they contain. */
function indexFrameEdits(
  base: LayoutSplit,
  local: LayoutSplit,
  remote: LayoutSplit,
  owners: LayoutOwners,
  modeChanged: boolean,
) {
  if (
    !modeChanged &&
    !base.children.some(({ node, rect }) => rect || node.type === "split")
  )
    return;
  const windows = (assignments: Record<string, string>) => {
    const byRef = new Map<string, number>();
    for (const [pane, ref] of Object.entries(assignments))
      byRef.set(ref, Number.parseInt(pane, 10));
    return byRef;
  };
  const origins = owners.base && windows(owners.base);
  const localWindows = windows(owners.local);
  const remoteWindows = windows(owners.remote);
  const frames = new Map<number, FrameEdit>();
  for (const [pane, ref] of Object.entries(owners.merged)) {
    const index = Number.parseInt(pane, 10);
    const child = base.children[index];
    if (!child || (!modeChanged && !child.rect && child.node.type !== "split"))
      continue;
    // A replacement has a single source. If both clients still have a
    // tab in the merged group, the frame survives on both sides.
    const source =
      localWindows.get(ref) !== index
        ? remote
        : remoteWindows.get(ref) !== index
          ? local
          : null;
    const frame = frames.get(index) ?? { source };
    if (frame.source !== source) frame.source = null;
    const origin = origins?.get(ref);
    if (origin != null && base.children[origin]) {
      // A group assembled from multiple frames keeps the current slot
      // as its baseline, regardless of tab order.
      frame.origin =
        frame.origin === undefined || frame.origin === origin ? origin : null;
    }
    frames.set(index, frame);
  }

  if (!origins || !owners.base) return frames;
  for (const [index, frame] of frames) {
    if (!frame.source && (frame.origin == null || frame.origin === index))
      continue;
    const group = (frame.source ?? remote).children[index].node;
    if (group.type === "leaf") continue;
    // Only compare dividers when all three trees describe the same
    // group of panes. Reordering tabs within the group is harmless.
    const panes = enumeratePanes(group);
    const refs = panes.map(({ id }) => owners.merged[`${index}.${id}`]);
    const anchor = refs.find(Boolean);
    if (!anchor) continue;
    const match = (
      split: LayoutSplit,
      positions: Map<string, number>,
      assignments: Record<string, string>,
    ) => {
      const at = positions.get(anchor);
      if (at == null) return;
      const node = split.children[at]?.node;
      if (node?.type !== "split") return;
      const other = enumeratePanes(node);
      if (other.length !== panes.length) return;
      for (const [i, { id, leaf }] of other.entries()) {
        if (id !== panes[i].id) return;
        const ref = refs[i];
        if (ref) {
          if (positions.get(ref) !== at) return;
        } else if (
          assignments[`${at}.${id}`] ||
          !leaf.command ||
          leaf.command !== panes[i].leaf.command
        ) {
          // A pending command has no reference yet. Only match the same
          // unassigned command at the same path within the moved group.
          return;
        }
      }
      return node;
    };
    const before = match(base, origins, owners.base);
    const ours = match(local, localWindows, owners.local);
    const theirs = match(remote, remoteWindows, owners.remote);
    if (before && ours && theirs)
      frame.node = rebaseLayoutNode(before, ours, theirs);
  }
  return frames;
}

/** Resize only the original split or frame. A peer can change a container's
 * direction or switch a pane to floating without changing any pane paths. */
function rebaseLayoutNode(
  base: LayoutNode,
  local: LayoutNode,
  remote: LayoutNode,
  owners?: LayoutOwners,
): LayoutNode {
  if (base === local && owners?.local === owners?.base) return remote;
  if (base.type === "leaf" && local.type === "leaf" && remote.type === "leaf")
    return rebaseLeafSettings(base, local, remote);
  // Both clients can restore the same window into an empty slot. Their
  // drags started from its parked bounds, not the vacant frame's bounds.
  function restoredRect(index: number) {
    const ref = owners?.local[index];
    if (!ref || owners?.remote[index] !== ref) return;
    const placement = owners.parked?.[ref];
    if (placement?.mode === "floating") return placement.rect;
  }
  if (base.type === "leaf" || local.type === "leaf" || remote.type === "leaf") {
    // A single pane is "0" both bare and wrapped in a floating frame.
    // Merge its settings separately from adding or removing that frame.
    const pane = (node: LayoutNode) => {
      if (node.type === "leaf") return node;
      if (node.children.length === 1) return node.children[0].node;
    };
    const before = pane(base);
    const ours = pane(local);
    const theirs = pane(remote);
    if (!ours) return local;
    if (!before || !theirs) return remote;
    const node = rebaseLayoutNode(before, ours, theirs);
    const frame = local.type === "split" ? local : remote;
    if (base.type === "split" || frame.type === "leaf") return node;
    const child = { ...frame.children[0], node };
    const rect = restoredRect(0);
    if (
      rect &&
      child.rect &&
      remote.type === "split" &&
      remote.children[0].rect
    )
      child.rect = rebaseLayoutRect(rect, child.rect, remote.children[0].rect);
    return { ...frame, children: [child] };
  }
  if (local.children.length !== base.children.length) return local;
  if (remote.children.length !== base.children.length) return remote;

  // Tiling the last float beside a single pane creates equal shares.
  // If both clients made that split, merge their subsequent divider drags
  // against the new split instead of taking one client's entire placement.
  if (
    base.direction === "workspace" &&
    local.direction === remote.direction &&
    local.direction !== "workspace"
  )
    base = {
      ...base,
      direction: local.direction,
      children: base.children.map(({ node }) => ({ node, weight: 1 })),
    };

  // Floating one side of a split changes its parent into a workspace.
  // The new parent owns the frames and weights, but a nested split can
  // still be resized independently at its original pane paths.
  const changedLayer = (split: LayoutSplit) =>
    (split.direction === "workspace") !== (base.direction === "workspace");
  const layer = changedLayer(local)
    ? local
    : changedLayer(remote)
      ? remote
      : null;

  // Switching a window to tiled mode can move several frames to new
  // indices. Keep that placement together without discarding changes to
  // independent frames. Two competing switches must leave one tiled base.
  const changedMode = (split: LayoutSplit, before = base) =>
    split.children.some(
      (child, i) => !!child.rect !== !!before.children[i].rect,
    );
  const localMode = changedMode(local);
  const remoteMode = changedMode(remote);
  if (!layer && localMode && remoteMode) {
    if (changedMode(local, remote)) return local;
    if (!owners) return remote;
  }
  const placement =
    layer ?? (localMode === remoteMode ? null : localMode ? local : remote);
  const frames =
    owners &&
    indexFrameEdits(base, local, remote, owners, localMode || remoteMode);

  // Changing a tiled container's direction invalidates a resize of that
  // split only. Its children can still have independent edits.
  const changedDirection = local.direction !== base.direction;
  const weights = rebaseWeights(base, local, remote);
  return {
    ...remote,
    direction:
      layer?.direction ??
      (changedDirection ? local.direction : remote.direction),
    children: remote.children.map((child, i) => {
      const frame = frames?.get(i);
      const origin = localMode && remoteMode ? frame?.origin : undefined;
      const before = base.children[origin ?? i];
      const placed = placement?.children[i];
      const movedFrame = frame?.source?.children[i];
      const edited = local.children[i];
      const node =
        frame?.node ??
        movedFrame?.node ??
        rebaseLayoutNode(base.children[i].node, edited.node, child.node);
      // Tiling one window can include a drag of another. Keep the chosen
      // mode, but take a replacement's frame from the client that placed it.
      if (movedFrame && (layer || base.direction === "workspace")) {
        if (placed && !!placed.rect !== !!movedFrame.rect)
          return { ...placed, node };
        // A swap moves the occupant, but the new container owns both
        // weights of its divider, including the side that stayed tiled.
        return layer
          ? { ...movedFrame, node, weight: layer.children[i].weight }
          : { ...movedFrame, node };
      }
      if (placed && (layer || !!before.rect !== !!placed.rect))
        return { ...placed, node };
      const next = { ...child, weight: weights[i], node };
      if (before.label !== edited.label) next.label = edited.label;
      const rect = restoredRect(i) ?? before.rect;
      if (!sameLayoutRect(rect, edited.rect))
        next.rect =
          rect && edited.rect && child.rect
            ? rebaseLayoutRect(rect, edited.rect, child.rect)
            : edited.rect;
      return next;
    }),
  };
}

/** Merge independent edits to the same pane paths. A move can displace an
 * entire chain of occupants, so keep the local result for that whole chain. */
function rebaseWorkspaceAssignments(
  base: Record<string, string>,
  local: Record<string, string>,
  remote: Record<string, string>,
): Record<string, string> {
  const localPanes = new Set(
    [...Object.keys(base), ...Object.keys(local)].filter(
      (id) => base[id] !== local[id],
    ),
  );
  // Legacy records can contain the same ref in multiple panes. Keep all
  // owners in the conflict so two clients removing different duplicates
  // cannot accidentally remove the last copy.
  const owners = new Map<string, string[]>();
  for (const assignments of [base, remote]) {
    for (const [id, ref] of Object.entries(assignments)) {
      const ids = owners.get(ref);
      if (ids) ids.push(id);
      else owners.set(ref, [id]);
    }
  }
  // Set iteration follows a peer swap through every affected pane. Visit
  // each reference only once, even when many panes point at the same view.
  for (const id of localPanes) {
    for (const ref of [local[id], base[id], remote[id]]) {
      const ids = owners.get(ref);
      if (!ids) continue;
      owners.delete(ref);
      for (const other of ids) localPanes.add(other);
    }
  }

  let merged = local;
  for (const id of new Set([...Object.keys(base), ...Object.keys(remote)])) {
    if (localPanes.has(id) || local[id] === remote[id]) continue;
    if (merged === local) merged = { ...local };
    if (remote[id] === undefined) delete merged[id];
    else merged[id] = remote[id];
  }
  return merged;
}

/** Merge pane settings by occupant, independently of splits and frames.
 * Both clients can move the same terminal, even into the same pane. */
function rebasePaneSettings(
  base: WorkspaceSessionPatchBase,
  local: WorkspaceSessionWorkspacePatch,
  remote: WorkspaceSessionWorkspace,
  merged: WorkspaceSessionWorkspacePatch,
): void {
  const localRefs = local.assignments;
  const mergedRefs = merged.assignments ?? remote.assignments;
  if (!localRefs || !local.layout || !remote.layout) return;

  // Traversal order agrees even when one side wraps pane "0" in a frame.
  const ours = enumeratePanes(local.layout.root);
  const theirs = enumeratePanes(remote.layout.root);
  const unchangedOwner = (id: string) =>
    localRefs[id] === remote.assignments[id] &&
    localRefs[id] === base.assignments?.[id];
  if (
    ours.length !== theirs.length ||
    ours.some(({ id }, index) => id !== theirs[index].id) ||
    ours.every(({ id }) => unchangedOwner(id))
  )
    return;

  function byRef(panes: typeof ours, refs: Readonly<Record<string, string>>) {
    const leaves = new Map<string, LayoutLeaf | null>();
    for (const { id, leaf } of panes) {
      const ref = refs[id];
      // Old records may have more than one owner. Avoid transferring
      // settings between ambiguous copies.
      if (ref) leaves.set(ref, leaves.has(ref) ? null : leaf);
    }
    return leaves;
  }
  const original =
    base.layout &&
    base.assignments &&
    byRef(enumeratePanes(base.layout.root), base.assignments);
  const localLeaves = byRef(ours, localRefs);
  const remoteLeaves = byRef(theirs, remote.assignments);
  let index = 0;
  const visit = (node: LayoutNode): LayoutNode => {
    if (node.type === "leaf") {
      const { id, leaf } = ours[index];
      const other = theirs[index++].leaf;
      const ref = mergedRefs[id];
      if (unchangedOwner(id)) return node;
      const oursWon = ref === localRefs[id];
      // Both clients restored the same view to this slot. It has no
      // previous pane, so keep the settings already merged at this path.
      if (
        ref &&
        oursWon &&
        ref === remote.assignments[id] &&
        !original?.has(ref)
      )
        return node;
      const before = original?.get(ref);
      const localLeaf = localLeaves.get(ref);
      const peerLeaf = remoteLeaves.get(ref);
      // The pane's position and its settings are independent. A move by
      // the peer must not give their font or command edits priority too.
      const settings =
        before && localLeaf && peerLeaf
          ? rebaseLeafSettings(before, localLeaf, peerLeaf)
          : oursWon
            ? leaf
            : other;
      return sameLayoutTree(node, settings) ? node : settings;
    }
    const children = node.children.map((child) => {
      const next = visit(child.node);
      return next === child.node ? child : { ...child, node: next };
    });
    return children.every((child, i) => child === node.children[i])
      ? node
      : { ...node, children };
  };
  const layout = merged.layout ?? remote.layout;
  const root = visit(layout.root);
  if (root !== layout.root) merged.layout = { ...layout, root };
}

/** A restore consumes only its own slot. Keep other clients' additions and
 * removals, with the same oldest-first eviction policy as the window manager. */
function rebaseWorkspacePlacements(
  base: WorkspacePanePlacements,
  local: WorkspacePanePlacements,
  remote: WorkspacePanePlacements,
): WorkspacePanePlacements {
  const merged = new Map(Object.entries(remote));
  for (const ref of Object.keys(base)) {
    if (!has(local, ref)) merged.delete(ref);
  }
  for (const [ref, placement] of Object.entries(local)) {
    if (JSON.stringify(base[ref]) === JSON.stringify(placement)) continue;
    merged.delete(ref);
    merged.set(ref, placement);
  }
  return Object.fromEntries(
    [...merged].slice(-WORKSPACE_SESSION_MAX_ASSIGNMENTS),
  );
}

// The CAS read can beat the watch. A peer can swap or resize existing
// panes without changing their paths, or park one of the arriving windows.
function placementChanged(
  base: WorkspaceSessionPatchBase,
  desired: WorkspaceSessionWorkspace["assignments"],
  current: WorkspaceSessionWorkspace,
): boolean {
  const before = base.assignments;
  if (!before) return true;
  if (
    base.layout !== current.layout &&
    (!base.layout ||
      !current.layout ||
      base.layout.name !== current.layout.name ||
      !sameLayoutTree(base.layout.root, current.layout.root))
  )
    return true;
  const panes = Object.keys(before);
  return (
    panes.length !== Object.keys(current.assignments).length ||
    panes.some((id) => before[id] !== current.assignments[id]) ||
    Object.values(desired).some(
      (ref) =>
        current.parkedPlacements?.[ref] &&
        JSON.stringify(current.parkedPlacements[ref]) !==
          JSON.stringify(base.parkedPlacements?.[ref]),
    )
  );
}

/** Use the same conflict rules for a watched layout and each CAS attempt.
 * Changes to pane paths invalidate relative edits, including a park paired
 * with a now-stale assignment. Unrelated panel edits can still commit. */
export function rebaseWorkspacePatch(
  base: WorkspaceSessionPatchBase,
  edit: WorkspaceSessionWorkspacePatch,
  current: WorkspaceSessionWorkspace,
): WorkspaceSessionWorkspacePatch {
  if (
    base.autoPlace &&
    edit.assignments &&
    placementChanged(base, edit.assignments, current)
  ) {
    // Drop just the automatic insertions. Rebase a preceding resize as
    // usual, including its pane-path check, before the UI replays arrivals.
    edit = { ...edit };
    delete edit.layout;
    delete edit.assignments;
    delete edit.soloedPaneId;
    delete edit.parkedPlacements;
    if (base.autoPlace.priorLayout) edit.layout = base.autoPlace.priorLayout;
  }
  const workspace = { ...edit };
  if (
    base.layout !== undefined &&
    !samePanePaths(base.layout, current.layout)
  ) {
    if (workspace.assignments) delete workspace.parkedPlacements;
    delete workspace.layout;
    delete workspace.assignments;
    delete workspace.soloedPaneId;
  }
  // On first attach the UI materializes an unconfigured workspace as one
  // plain leaf. That initialization must not tile a peer's first floating
  // window, which has the very same pane path ("0").
  const initializing =
    base.layout === null &&
    workspace.layout &&
    sameLayoutTree(workspace.layout.root, { type: "leaf" });
  if (initializing && current.layout) delete workspace.layout;
  // The launcher and the first assignment can arrive separately. A peer's
  // command reserves the pane even before its terminal has been created.
  const first = workspace.assignments?.["0"];
  if (
    first &&
    (initializing || base.autoFill === first) &&
    base.assignments &&
    Object.keys(base.assignments).length === 0 &&
    (current.assignments["0"] ||
      current.parkedPlacements?.[first] ||
      (current.layout && enumeratePanes(current.layout.root)[0]?.leaf.command))
  )
    delete workspace.assignments;
  const localAssignments = workspace.assignments ?? base.assignments;
  if (base.assignments && workspace.assignments) {
    workspace.assignments = rebaseWorkspaceAssignments(
      base.assignments,
      workspace.assignments,
      current.assignments,
    );
    // Reusing a frame or moving two identical groups changes only their
    // owners. Still merge geometry so a drag follows the original group.
    if (
      workspace.layout === undefined &&
      base.layout?.root.type === "split" &&
      current.layout?.root.type === "split" &&
      ((base.layout.root.direction === "workspace" &&
        current.layout.root.direction === "workspace") ||
        base.layout.root.children.some(({ node }) => node.type === "split")) &&
      !sameLayoutTree(base.layout.root, current.layout.root)
    )
      workspace.layout = base.layout;
  }
  if (
    base.layout &&
    workspace.layout &&
    base.layout.name === workspace.layout.name
  ) {
    if (current.layout) {
      workspace.layout = {
        ...current.layout,
        root: rebaseLayoutNode(
          base.layout.root,
          workspace.layout.root,
          current.layout.root,
          localAssignments && {
            base: base.assignments,
            local: localAssignments,
            remote: current.assignments,
            merged: workspace.assignments ?? current.assignments,
            parked: base.parkedPlacements,
          },
        ),
      };
    } else if (
      base.layout.root.type === "split" &&
      workspace.layout.root.type === "split"
    ) {
      // A single floating frame and an unconfigured workspace both use "0".
      delete workspace.layout;
    }
  }
  // A mode change can keep every pane path and assignment. Its new frames
  // still contain the old leaves, even if a peer has since swapped panes.
  if (base.assignments && (workspace.assignments || workspace.layout))
    rebasePaneSettings(
      base,
      { layout: base.layout, assignments: base.assignments, ...edit },
      current,
      workspace,
    );
  if (base.parkedPlacements && workspace.parkedPlacements) {
    workspace.parkedPlacements = rebaseWorkspacePlacements(
      base.parkedPlacements,
      workspace.parkedPlacements,
      current.parkedPlacements ?? {},
    );
  }
  // A move can win against a simultaneous park of that same window.
  const parked = workspace.parkedPlacements ?? current.parkedPlacements;
  if (parked && (workspace.assignments || workspace.parkedPlacements)) {
    const visible = new Set(
      Object.values(workspace.assignments ?? current.assignments),
    );
    const entries = Object.entries(parked);
    const remaining = entries.filter(([ref]) => !visible.has(ref));
    if (remaining.length !== entries.length)
      workspace.parkedPlacements = Object.fromEntries(remaining);
  }
  return workspace;
}

function panels(value: unknown): WorkspaceSessionPanels {
  const input = strictObject(
    value,
    [
      "leftOpen",
      "previewOpen",
      "expandedSections",
      "project",
      "musterExpanded",
      "debugOpen",
    ],
    "workspace panels",
  );
  return {
    leftOpen: bool(input.leftOpen, "leftOpen"),
    previewOpen: bool(input.previewOpen, "previewOpen"),
    expandedSections: expandedSections(input.expandedSections),
    project: project(input.project),
    musterExpanded: bool(input.musterExpanded, "musterExpanded"),
    debugOpen: bool(input.debugOpen, "debugOpen"),
  };
}

function panelsPatch(value: unknown): WorkspaceSessionPanelsPatch {
  const input = strictObject(
    value,
    [
      "leftOpen",
      "previewOpen",
      "expandedSections",
      "project",
      "musterExpanded",
      "debugOpen",
    ],
    "workspace panels patch",
    true,
  );
  const out: WorkspaceSessionPanelsPatch = {};
  if (has(input, "leftOpen")) out.leftOpen = bool(input.leftOpen, "leftOpen");
  if (has(input, "previewOpen"))
    out.previewOpen = bool(input.previewOpen, "previewOpen");
  if (has(input, "expandedSections"))
    out.expandedSections = expandedSections(input.expandedSections);
  if (has(input, "project")) out.project = project(input.project);
  if (has(input, "musterExpanded"))
    out.musterExpanded = bool(input.musterExpanded, "musterExpanded");
  if (has(input, "debugOpen"))
    out.debugOpen = bool(input.debugOpen, "debugOpen");
  return out;
}

function project(value: unknown): WorkspaceSessionProjectSelection | null {
  if (value === null) return null;
  const base = plainObject(value, "workspace project selection");
  if (base.kind === "focused") {
    strictKeys(base, ["kind"], "focused project selection");
    return { kind: "focused" };
  }
  if (base.kind === "declared") {
    strictKeys(base, ["kind", "name"], "declared project selection");
    return {
      kind: "declared",
      name: boundedString(
        base.name,
        WORKSPACE_SESSION_MAX_PATH_BYTES,
        "declared project name",
        true,
      ),
    };
  }
  if (base.kind === "worktree") {
    strictKeys(
      base,
      ["kind", "connectionId", "path", "label"],
      "worktree project selection",
    );
    return {
      kind: "worktree",
      connectionId: boundedString(
        base.connectionId,
        WORKSPACE_SESSION_MAX_REMOTE_BYTES,
        "worktree connection id",
        true,
      ),
      path: boundedString(
        base.path,
        WORKSPACE_SESSION_MAX_PATH_BYTES,
        "worktree path",
        true,
      ),
      label: boundedString(
        base.label,
        WORKSPACE_SESSION_MAX_NAME_BYTES,
        "worktree label",
      ),
    };
  }
  invalid("workspace project selection kind is invalid");
}

function remotes(value: unknown): string[] {
  if (!Array.isArray(value)) invalid("activeRemotes is not an array");
  if (value.length > WORKSPACE_SESSION_MAX_REMOTES)
    invalid("active remote count exceeds its limit");
  const out = value.map((remote) =>
    boundedString(
      remote,
      WORKSPACE_SESSION_MAX_REMOTE_BYTES,
      "active remote",
      true,
    ),
  );
  if (out.some((remote) => remote !== remote.trim()))
    invalid("activeRemotes contains an untrimmed route name");
  if (new Set(out).size !== out.length)
    invalid("activeRemotes contains a duplicate");
  if (out.includes("local"))
    invalid('activeRemotes must not contain implicit home route "local"');
  return out;
}

function expandedSections(value: unknown): string[] {
  if (!Array.isArray(value)) invalid("expandedSections is not an array");
  if (value.length > WORKSPACE_SESSION_MAX_EXPANDED_SECTIONS)
    invalid("expanded section count exceeds its limit");
  const out = value.map((section) =>
    boundedString(
      section,
      WORKSPACE_SESSION_MAX_PANEL_ID_BYTES,
      "expanded section",
      true,
    ),
  );
  if (new Set(out).size !== out.length)
    invalid("expandedSections contains a duplicate");
  return out;
}

function timestamp(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    invalid(`${name} is not a non-negative safe integer`);
  return value as number;
}

function bool(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") invalid(`${name} is not a boolean`);
  return value;
}

function nullableBoundedString(
  value: unknown,
  maxBytes: number,
  name: string,
): string | null {
  return value === null ? null : boundedString(value, maxBytes, name, true);
}

function boundedString(
  value: unknown,
  maxBytes: number,
  name: string,
  nonempty = false,
): string {
  if (typeof value !== "string") invalid(`${name} is not a string`);
  if (nonempty && value.length === 0) invalid(`${name} is empty`);
  if (value.includes("\0")) invalid(`${name} contains NUL`);
  if (encoder.encode(value).length > maxBytes)
    invalid(`${name} exceeds its byte limit`);
  return value;
}

function strictObject(
  value: unknown,
  keys: readonly string[],
  name: string,
  partial = false,
): Record<string, unknown> {
  const object = plainObject(value, name);
  strictKeys(object, keys, name, partial);
  return object;
}

function plainObject(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    invalid(`${name} is not an object`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    invalid(`${name} does not have a plain object prototype`);
  return value as Record<string, unknown>;
}

function strictKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  name: string,
  partial = false,
): void {
  const allowed = new Set(keys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) invalid(`${name} has unknown field ${key}`);
  }
  if (!partial) {
    for (const key of keys) {
      if (!has(value, key)) invalid(`${name} is missing field ${key}`);
    }
  }
}

function has(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function assertSessionId(id: string): void {
  if (!isWorkspaceSessionId(id))
    invalid("workspace id is not a canonical lowercase UUID");
}

function invalid(message: string): never {
  throw new WorkspaceSessionValidationError(message);
}

export type WorkspaceSessionStoreStatus =
  | "idle"
  | "loading"
  | "ready"
  | "error"
  | "closed";

export interface WorkspaceSessionInvalidRecord {
  key: string;
  message: string;
}

export interface WorkspaceSessionStoreSnapshot {
  status: WorkspaceSessionStoreStatus;
  sessions: readonly StoredWorkspaceSession[];
  error: Error | null;
  invalidKeys: readonly string[];
  invalidRecords: readonly WorkspaceSessionInvalidRecord[];
  /** Bounded canonical IDs whose exact backend key is quarantined. */
  quarantinedSessionIds: readonly string[];
}

export type WorkspaceSessionPresence = "available" | "quarantined" | "absent";

export interface WorkspaceSessionStoreOptions {
  now?: () => number;
  randomUUID?: () => string;
  /** Number of refetch/reapply attempts after the first CAS attempt. */
  casRetries?: number;
  onInvalidRecord?: (record: WorkspaceSessionInvalidRecord) => void;
  /** @internal Deterministic seam for YAS reconnect tests. */
  yasKvFactory?: (connection: YasConnection) => WorkspaceSessionOwnedKv;
}

interface IndexedSession {
  record: StoredWorkspaceSession;
  hash: WorkspaceSessionHash;
  mtimeNs: bigint;
  byteLength: number;
  retainedBytes: number;
  observed?: { generation: number; revision: bigint };
}

interface PendingSession {
  indexed: IndexedSession;
  previousHash: WorkspaceSessionHash | null;
}

interface SessionReconcileRequest {
  generation: number;
  kv: WorkspaceSessionKv;
  mirror: {
    readonly live: ReadonlyMap<string, WorkspaceSessionKvEntry>;
    snapshotDone: boolean;
  };
}

/**
 * One durable session catalogue over one home-server KV prefix watch.
 * Attachments are local subscriptions: they neither mutate the document nor
 * create server-visible presence. A raw YasConnection source recreates its
 * native KV facade after link loss; a fixed structural KV source must be
 * replaced by its owner if that transport permanently invalidates.
 */
export class WorkspaceSessionStore {
  private kv: WorkspaceSessionKv | null;
  private readonly yasConnection: YasConnection | null;
  private ownedKv: WorkspaceSessionOwnedKv | null = null;
  private readonly yasKvFactory: (
    connection: YasConnection,
  ) => WorkspaceSessionOwnedKv;
  private readonly now: () => number;
  private readonly randomUUID: () => string;
  private readonly casRetries: number;
  private readonly onInvalidRecord?: (
    record: WorkspaceSessionInvalidRecord,
  ) => void;
  private readonly listeners = new Set<() => void>();
  private readonly attachments = new Map<
    string,
    Set<WorkspaceSessionAttachment>
  >();
  private entries = new Map<string, IndexedSession>();
  // A null marker requires verification before accepting another watch
  // value, even if the cached document was evicted to meet catalogue limits.
  private pending = new Map<string, PendingSession | null>();
  private readonly verifyOnReturn = new Map<
    string,
    WorkspaceSessionHash | null
  >();
  private invalidRecords = new Map<string, WorkspaceSessionInvalidRecord>();
  private watch: WorkspaceSessionKvWatch | null = null;
  private started = false;
  private startPromise: Promise<void> | null = null;
  private resolveInitial: (() => void) | null = null;
  private rejectInitial: ((error: Error) => void) | null = null;
  private openGeneration = 0;
  private snapshotGeneration = 0;
  private retryAttempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly queue = new WorkspaceSessionQueue(this, () => this.kv);
  private pendingReconcile: SessionReconcileRequest | null = null;
  private reconcileQueued = false;
  private revisionValue = 0;
  private snapshot: WorkspaceSessionStoreSnapshot = freezeStoreSnapshot({
    status: "idle",
    sessions: [],
    error: null,
    invalidKeys: [],
    invalidRecords: [],
    quarantinedSessionIds: [],
  });

  constructor(
    source: WorkspaceSessionKv | YasConnection,
    options: WorkspaceSessionStoreOptions = {},
  ) {
    if (isWorkspaceSessionKv(source)) {
      this.kv = source;
      this.yasConnection = null;
    } else {
      this.kv = null;
      this.yasConnection = source;
    }
    this.now = options.now ?? Date.now;
    this.randomUUID = options.randomUUID ?? defaultRandomUUID;
    const retries = options.casRetries ?? DEFAULT_CAS_RETRIES;
    if (!Number.isInteger(retries) || retries < 0 || retries > 10)
      invalid("workspace CAS retry count is invalid");
    this.casRetries = retries;
    this.onInvalidRecord = options.onInvalidRecord;
    this.yasKvFactory =
      options.yasKvFactory ??
      ((connection) => new YasNativeWorkspaceKv(connection));
  }

  get revision(): number {
    return this.revisionValue;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): WorkspaceSessionStoreSnapshot => this.snapshot;

  get(id: string): StoredWorkspaceSession | null {
    assertSessionId(id);
    return this.entries.get(id)?.record ?? null;
  }

  /** Exact current presence, including records omitted by bounded quarantine. */
  getPresence(id: string): WorkspaceSessionPresence {
    assertSessionId(id);
    const key = workspaceSessionKey(id);
    if (this.invalidRecords.has(key) || this.pending.get(id) === null)
      return "quarantined";
    const indexed = this.entries.get(id);
    const mirrored = this.watch?.mirror.live.get(key);
    if (indexed) {
      if (
        mirrored &&
        !workspaceSessionHashesEqual(mirrored.hash, indexed.hash)
      ) {
        const pending = this.pending.get(id);
        if (
          !workspaceSessionHashesEqual(pending?.indexed.hash, indexed.hash) ||
          !workspaceSessionHashesEqual(pending?.previousHash, mirrored.hash)
        )
          return "quarantined";
      }
      return "available";
    }
    if (
      mirrored &&
      workspaceSessionHashesEqual(mirrored.hash, this.verifyOnReturn.get(id))
    )
      return "absent";
    return mirrored ? "quarantined" : "absent";
  }

  start(): Promise<void> {
    if (this.snapshot.status === "closed")
      return Promise.reject(new Error("Workspace store is closed"));
    if (this.snapshot.status === "ready") return Promise.resolve();
    if (this.startPromise) return this.startPromise;
    const ready = new Promise<void>((resolve, reject) => {
      this.resolveInitial = resolve;
      this.rejectInitial = reject;
    });
    this.startPromise = ready;
    // Once started, the retry timer owns reconnection. A save that arrives
    // while the new watch is loading its snapshot waits for that watch.
    if (!this.started) {
      this.started = true;
      this.setStatus("loading", null);
      void this.openWatch();
    }
    return ready;
  }

  close(): void {
    if (this.snapshot.status === "closed") return;
    this.started = false;
    this.openGeneration++;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.watch?.close();
    this.watch = null;
    this.ownedKv?.dispose();
    this.ownedKv = null;
    const error = new Error("Workspace store is closed");
    this.rejectInitial?.(error);
    this.resolveInitial = null;
    this.rejectInitial = null;
    this.startPromise = null;
    this.setStatus("closed", null);
    for (const handles of this.attachments.values()) {
      for (const handle of handles) handle.storeClosed();
    }
    this.attachments.clear();
  }

  dispose(): void {
    this.close();
  }

  async create(
    input: CreateWorkspaceSessionInput = {},
  ): Promise<StoredWorkspaceSession> {
    return this.queue.request(async (kv) => {
      const explicitId = input.id !== undefined;
      for (let attempt = 0; attempt <= this.casRetries; attempt++) {
        this.assertActive(kv);
        const id = input.id ?? this.randomUUID();
        assertSessionId(id);
        if (
          !this.entries.has(id) &&
          this.catalogueKeyCount() >= WORKSPACE_SESSION_MAX_CATALOG_ENTRIES
        )
          throw new Error("Workspace catalogue limit exceeded");
        const record = createDefaultStoredWorkspaceSession({
          id,
          name:
            input.name ??
            nextWorkspaceName(
              [...this.entries.values()].map(({ record }) => record),
            ),
          activeRemotes: input.activeRemotes,
          workspace: input.workspace,
          nowUnixMs: checkedNow(this.now()),
        });
        try {
          await this.writeSession(kv, record, null);
          return record;
        } catch (error) {
          if (!(error instanceof WorkspaceSessionKvConflictError) || explicitId)
            throw error;
        }
      }
      throw new Error("Could not allocate a unique workspace id");
    });
  }

  rename(id: string, name: string): Promise<StoredWorkspaceSession> {
    return this.update(id, { name });
  }

  async update(
    id: string,
    patchValue: WorkspaceSessionPatch,
    base?: WorkspaceSessionPatchBase,
  ): Promise<StoredWorkspaceSession> {
    assertSessionId(id);
    const patch = parseWorkspaceSessionPatch(patchValue);
    const original: WorkspaceSessionPatchBase = {};
    if (base?.autoFill && base.autoFill === patch.workspace?.assignments?.["0"])
      original.autoFill = base.autoFill;
    if (base?.layout !== undefined) original.layout = layout(base.layout);
    if (base?.autoPlace) {
      const prior = layout(base.autoPlace.priorLayout ?? null);
      original.autoPlace =
        prior && original.layout && samePanePaths(original.layout, prior)
          ? { priorLayout: prior }
          : {};
    }
    if (base?.assignments) original.assignments = assignments(base.assignments);
    if (base?.parkedPlacements)
      original.parkedPlacements = parseWorkspacePanePlacements(
        base.parkedPlacements,
      );
    return this.mutateSession(id, (current) => {
      if (!patch.workspace) return applyPatch(current, patch, this.now);
      const workspace = rebaseWorkspacePatch(
        original,
        patch.workspace,
        current.workspace,
      );
      return applyPatch(current, { ...patch, workspace }, this.now);
    });
  }

  async setRemoteActive(
    id: string,
    remoteName: string,
    active: boolean,
  ): Promise<StoredWorkspaceSession> {
    assertSessionId(id);
    if (typeof active !== "boolean")
      throw new WorkspaceSessionValidationError(
        "workspace remote membership must be boolean",
      );
    const parsed = parseWorkspaceSessionPatch({
      activeRemotes: [remoteName],
    }).activeRemotes!;
    const name = parsed[0]!;
    return this.mutateSession(id, (current) => {
      const alreadyActive = current.activeRemotes.includes(name);
      if (alreadyActive === active) return current;
      const activeRemotes = active
        ? [...current.activeRemotes, name]
        : current.activeRemotes.filter((candidate) => candidate !== name);
      return applyPatch(current, { activeRemotes }, this.now);
    });
  }

  private async mutateSession(
    id: string,
    mutate: (current: StoredWorkspaceSession) => StoredWorkspaceSession,
  ): Promise<StoredWorkspaceSession> {
    assertSessionId(id);
    return this.queue.request(async (kv) => {
      let lastConflict: WorkspaceSessionKvConflictError | null = null;
      for (let attempt = 0; attempt <= this.casRetries; attempt++) {
        this.assertActive(kv);
        let current: IndexedSession | null;
        try {
          current = await this.fetchIndexed(kv, id);
        } catch (error) {
          if (error instanceof WorkspaceSessionValidationError) {
            this.assertActive(kv);
            this.quarantineLocal(id, error.message);
          }
          throw error;
        }
        this.assertActive(kv);
        if (!current) {
          this.removeLocal(id);
          throw new WorkspaceSessionNotFoundError(id);
        }
        const next = mutate(current.record);
        if (sameRecord(current.record, next)) {
          // A stale pane edit can become a no-op against a newer tree. Publish
          // that fetched tree to attachments even though there is no local put.
          return this.installFetched(current).record;
        }
        try {
          await this.writeSession(kv, next, current.hash);
          return next;
        } catch (error) {
          if (!(error instanceof WorkspaceSessionKvConflictError)) throw error;
          lastConflict = error;
        }
      }
      throw lastConflict ?? new Error("Workspace update conflicted");
    });
  }

  private async writeSession(
    kv: WorkspaceSessionKv,
    record: StoredWorkspaceSession,
    previousHash: WorkspaceSessionHash | null,
  ): Promise<void> {
    const bytes = encodeDocument(record);
    if (previousHash) this.assertInstallCapacity(record.id, bytes.length);
    else this.assertLocalCapacity(record.id, bytes.length);
    const generation = this.openGeneration;
    let revision: bigint | undefined;
    const result = await kv.kvPut(workspaceSessionKey(record.id), bytes, {
      ...(previousHash ? { ifHash: previousHash } : { create: true }),
      durable: true,
      onCommitted: (value) => {
        revision = value;
      },
    });
    const indexed = indexedSession(
      record,
      result.hash,
      result.mtimeNs,
      bytes.length,
    );
    if (revision !== undefined) indexed.observed = { generation, revision };
    this.installLocal(indexed, previousHash);
  }

  async delete(id: string): Promise<void> {
    assertSessionId(id);
    return this.queue.request(async (kv) => {
      let lastConflict: WorkspaceSessionKvConflictError | null = null;
      for (let attempt = 0; attempt <= this.casRetries; attempt++) {
        this.assertActive(kv);
        const current = await kv.kvFetch(workspaceSessionKey(id));
        this.assertActive(kv);
        if (!current) {
          this.removeLocal(id);
          return;
        }
        try {
          await kv.kvDelete(workspaceSessionKey(id), {
            ifHash: current.hash,
            durable: true,
          });
          this.removeLocal(id, current.hash);
          return;
        } catch (error) {
          if (!(error instanceof WorkspaceSessionKvConflictError)) throw error;
          lastConflict = error;
        }
      }
      throw lastConflict ?? new Error("Workspace delete conflicted");
    });
  }

  async attach(id: string): Promise<WorkspaceSessionAttachment> {
    assertSessionId(id);
    return this.queue.request(async (kv) => {
      this.assertActive(kv);
      const previous = this.entries.get(id) ?? null;
      let indexed: IndexedSession | null;
      try {
        const fetched = await this.fetchIndexed(kv, id);
        this.assertActive(kv);
        indexed = fetched && this.installFetched(fetched);
      } catch (error) {
        if (!(error instanceof WorkspaceSessionValidationError)) throw error;
        this.assertActive(kv);
        this.quarantineLocal(id, error.message);
        if (!previous) throw error;
        indexed = previous;
      }
      if (!indexed) {
        this.removeLocal(id);
        throw new WorkspaceSessionNotFoundError(id);
      }
      // Publishing the fetched record or a warning can synchronously close
      // the store and detach every existing subscription.
      this.assertActive(kv);
      const attachment = new WorkspaceSessionAttachment(this, indexed.record);
      let handles = this.attachments.get(id);
      if (!handles) this.attachments.set(id, (handles = new Set()));
      handles.add(attachment);
      return attachment;
    });
  }

  /** @internal */
  releaseAttachment(attachment: WorkspaceSessionAttachment): void {
    const handles = this.attachments.get(attachment.id);
    if (!handles) return;
    handles.delete(attachment);
    if (handles.size === 0) {
      this.attachments.delete(attachment.id);
      if (this.pending.get(attachment.id) === null) {
        this.pending.delete(attachment.id);
        this.rememberRemoval(attachment.id);
      }
    }
  }

  private assertActive(kv: WorkspaceSessionKv): void {
    if (this.snapshot.status === "closed")
      throw new Error("Workspace store is closed");
    if (!this.started || kv !== this.kv)
      throw new Error("Workspace KV is unavailable");
  }

  private async openWatch(): Promise<void> {
    if (!this.started) return;
    const generation = ++this.openGeneration;
    try {
      if (this.yasConnection) {
        this.ownedKv?.dispose();
        this.ownedKv = this.yasKvFactory(this.yasConnection);
        this.kv = this.ownedKv;
      }
      const kv = this.kv;
      if (!kv) throw new Error("Workspace KV is unavailable");
      const watch = await kv.watchKv(WORKSPACE_SESSION_KEY_PREFIX, {
        inlineMax: WATCH_INLINE_MAX,
        onUpdate: (mirror) => this.enqueueReconcile(generation, kv, mirror),
        onClosed: (error) => this.watchFailed(generation, error),
      });
      if (!this.started || generation !== this.openGeneration) {
        watch.close();
        return;
      }
      this.watch = watch;
      this.enqueueReconcile(generation, kv, watch.mirror);
    } catch (error) {
      this.watchFailed(generation, asError(error));
    }
  }

  private watchFailed(generation: number, error: Error): void {
    if (!this.started || generation !== this.openGeneration) return;
    this.openGeneration++;
    this.watch?.close();
    this.watch = null;
    this.rejectStart(error);
    if (!this.yasConnection) {
      this.started = false;
      this.fail(error);
      return;
    }
    this.ownedKv?.dispose();
    this.ownedKv = null;
    this.kv = null;
    this.setStatus("loading", error);
    const delay = Math.min(5_000, 100 * 2 ** Math.min(this.retryAttempt++, 6));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.openWatch();
    }, delay);
  }

  private enqueueReconcile(
    generation: number,
    kv: WorkspaceSessionKv,
    mirror: {
      readonly live: ReadonlyMap<string, WorkspaceSessionKvEntry>;
      snapshotDone: boolean;
    },
  ): void {
    // A snapshot can arrive before watchKv returns. openWatch queues
    // the current mirror as soon as the watch has opened successfully.
    if (!this.started || generation !== this.openGeneration || !this.watch)
      return;
    if (!mirror.snapshotDone) {
      // A RESET keeps this watch open, but its cleared mirror cannot
      // supply catalogue limits or a name for a new workspace yet.
      this.snapshotGeneration++;
      this.pendingReconcile = null;
      if (this.snapshot.status === "ready") this.setStatus("loading", null);
      return;
    }
    this.pendingReconcile = { generation, kv, mirror };
    this.scheduleReconcile();
  }

  private scheduleReconcile(): void {
    if (this.reconcileQueued || !this.pendingReconcile) return;
    this.reconcileQueued = true;
    void this.queue
      .update(async () => {
        const request = this.pendingReconcile;
        this.pendingReconcile = null;
        if (!request) return;
        try {
          await this.reconcile(request.generation, request.kv, request.mirror);
        } catch (error) {
          this.watchFailed(request.generation, asError(error));
        }
      })
      .finally(() => {
        this.reconcileQueued = false;
        // Updates observed while the previous reconciliation was running get one
        // fresh position at the tail, behind mutations queued in the meantime.
        if (this.pendingReconcile) this.scheduleReconcile();
      });
  }

  private async reconcile(
    generation: number,
    kv: WorkspaceSessionKv,
    mirror: {
      readonly live: ReadonlyMap<string, WorkspaceSessionKvEntry>;
      snapshotDone: boolean;
    },
  ): Promise<void> {
    // A reset can begin and finish while a large record is being fetched,
    // leaving the same mutable mirror marked complete again.
    const snapshotGeneration = this.snapshotGeneration;
    const active = () =>
      this.started &&
      generation === this.openGeneration &&
      snapshotGeneration === this.snapshotGeneration &&
      mirror.snapshotDone;
    if (!active()) return;
    const revision = this.watch?.mirror.revision;
    const records = [...mirror.live.entries()]
      .filter(([key]) => key.startsWith(WORKSPACE_SESSION_KEY_PREFIX))
      .sort(([a], [b]) => a.localeCompare(b));
    // Track omissions from this snapshot. The live mirror can advance
    // while a metadata-only entry for a different workspace is fetched.
    const unseen = new Set([
      ...this.pending.keys(),
      ...this.attachments.keys(),
    ]);
    const next = new Map<string, IndexedSession>();
    // A reset during any lookup discards the entire pass, including its
    // pending documents, deletion checks and acknowledgements.
    const nextPending = new Map(this.pending);
    const verified = new Set<string>();
    const confirmedDeletes = new Map<
      string,
      WorkspaceSessionKvEntry | undefined
    >();
    const quarantined = new Map<string, WorkspaceSessionInvalidRecord>();
    let retainedBytes = 0;
    const preserveLastGood = (id: string): void => {
      const current = this.entries.get(id);
      if (
        !current ||
        next.has(id) ||
        next.size >= WORKSPACE_SESSION_MAX_CATALOG_ENTRIES ||
        retainedBytes + current.retainedBytes >
          WORKSPACE_SESSION_MAX_RETAINED_BYTES
      )
        return;
      retainedBytes += current.retainedBytes;
      next.set(id, current);
    };
    for (let index = 0; index < records.length; index++) {
      const [key, entry] = records[index];
      const id = key.slice(WORKSPACE_SESSION_KEY_PREFIX.length);
      unseen.delete(id);
      if (index >= WORKSPACE_SESSION_MAX_CATALOG_ENTRIES) {
        quarantine(quarantined, key, "workspace catalogue limit exceeded");
        continue;
      }
      if (!isWorkspaceSessionId(id)) {
        quarantine(quarantined, key, "workspace key suffix is not a UUID");
        continue;
      }
      const pending = this.pending.get(id);
      // Every layout edit reconciles the entire prefix. Unchanged documents
      // above the inline limit would otherwise need a round trip per edit.
      const cached = pending?.indexed ?? this.entries.get(id);
      const verifyOnReturn = this.verifyOnReturn.has(id);
      if (
        cached &&
        pending !== null &&
        !verifyOnReturn &&
        entry.size === cached.byteLength &&
        workspaceSessionHashesEqual(entry.hash, cached.hash)
      ) {
        // The same bytes can also predate an intervening edit or deletion.
        // Keep checking both until the watch reaches our read or write.
        if (!this.aheadOfWatch(cached, revision)) nextPending.delete(id);
        if (
          retainedBytes + cached.retainedBytes >
          WORKSPACE_SESSION_MAX_RETAINED_BYTES
        ) {
          quarantine(
            quarantined,
            key,
            "workspace retained-byte limit exceeded",
          );
          continue;
        }
        retainedBytes += cached.retainedBytes;
        next.set(id, cached);
        continue;
      }
      // The watch can skip our exact echo. A later revision on the same
      // connection already orders the inline value after our write or read.
      const observed = pending?.indexed.observed;
      const newer =
        observed?.generation === generation &&
        revision !== undefined &&
        revision > observed.revision;
      const verifyInline = (pending !== undefined && !newer) || verifyOnReturn;
      try {
        if (
          retainedBytes + retainedEstimate(entry.size) >
          WORKSPACE_SESSION_MAX_RETAINED_BYTES
        ) {
          quarantine(
            quarantined,
            key,
            "workspace retained-byte limit exceeded",
          );
          preserveLastGood(id);
          continue;
        }
        const loaded = await this.loadMirrorEntry(kv, id, entry, verifyInline);
        if (!active()) return;
        if (!loaded) {
          confirmedDeletes.set(id, entry);
          continue;
        }
        if (
          retainedBytes + loaded.indexed.retainedBytes >
          WORKSPACE_SESSION_MAX_RETAINED_BYTES
        ) {
          quarantine(
            quarantined,
            key,
            "workspace retained-byte limit exceeded",
          );
          preserveLastGood(id);
          continue;
        }
        retainedBytes += loaded.indexed.retainedBytes;
        const current = this.entries.get(id);
        const indexed =
          current &&
          workspaceSessionHashesEqual(current.hash, loaded.indexed.hash)
            ? current
            : loaded.indexed;
        next.set(id, indexed);
        if (verifyOnReturn || pending === null) verified.add(id);
        if (loaded.previousHash !== undefined) {
          nextPending.set(id, {
            indexed: { ...indexed, observed: loaded.indexed.observed },
            previousHash: loaded.previousHash,
          });
        } else {
          nextPending.delete(id);
        }
      } catch (error) {
        if (!active()) return;
        quarantine(quarantined, key, asError(error).message);
        // A point read can see a malformed replacement ahead of the watch.
        // Verify the next inline value before clearing its warning.
        if (
          (verifyInline || entry.value === null) &&
          error instanceof WorkspaceSessionValidationError
        )
          nextPending.set(id, null);
        preserveLastGood(id);
      }
    }
    for (const id of unseen) {
      let pending = this.pending.get(id);
      if (pending === undefined && !this.attachments.has(id)) continue;
      // A watched delete can trail a restore, even for an acknowledged
      // workspace. Verify before detaching and keep the marker if neither
      // the document nor its warning fits in the catalogue.
      if (pending === undefined) nextPending.set(id, null);
      const key = workspaceSessionKey(id);
      try {
        const fetched = await this.fetchIndexed(kv, id);
        if (!active()) return;
        if (!fetched) {
          confirmedDeletes.set(id, undefined);
          nextPending.delete(id);
          continue;
        }
        if (
          !pending ||
          fetched.observed ||
          !workspaceSessionHashesEqual(fetched.hash, pending.indexed.hash)
        ) {
          pending = { indexed: fetched, previousHash: null };
        }
      } catch (error) {
        if (!active()) return;
        // As with an older inline entry, one failed verification leaves
        // this write pending and the watch available for the next update.
        quarantine(quarantined, key, asError(error).message);
        if (!pending || error instanceof WorkspaceSessionValidationError) {
          preserveLastGood(id);
          // A failed lookup confirmed neither deletion nor corruption.
          // Keep the warning, but let a later inline restore clear it.
          if (error instanceof WorkspaceSessionValidationError)
            nextPending.set(id, null);
          else if (
            pending === undefined &&
            next.has(id) &&
            quarantined.has(key)
          )
            nextPending.delete(id);
          continue;
        }
      }
      if (
        next.size >= WORKSPACE_SESSION_MAX_CATALOG_ENTRIES ||
        records.length >= WORKSPACE_SESSION_MAX_CATALOG_ENTRIES
      ) {
        quarantine(quarantined, key, "workspace catalogue limit exceeded");
        continue;
      }
      if (
        retainedBytes + pending.indexed.retainedBytes >
        WORKSPACE_SESSION_MAX_RETAINED_BYTES
      ) {
        quarantine(quarantined, key, "workspace retained-byte limit exceeded");
        preserveLastGood(id);
        continue;
      }
      nextPending.set(id, pending);
      retainedBytes += pending.indexed.retainedBytes;
      next.set(id, pending.indexed);
    }
    if (!active()) return;
    this.pending = nextPending;
    for (const id of verified) this.verifyOnReturn.delete(id);
    // A restore can overtake a snapshot or even a lookup that saw a
    // deletion. Keep the subscription until the queued pass verifies that
    // the new entry is a restore, not a delayed write acknowledgement.
    if (this.pendingReconcile) {
      for (const id of this.attachments.keys()) {
        const queued = this.pendingReconcile.mirror.live.get(
          workspaceSessionKey(id),
        );
        if (!queued) continue;
        if (confirmedDeletes.has(id)) {
          // A restore can have the same content hash. Conversely, an
          // unrelated update can rebuild the mirror with fresh objects.
          const observed = confirmedDeletes.get(id);
          if (
            observed?.mtimeNs === queued.mtimeNs &&
            workspaceSessionHashesEqual(observed.hash, queued.hash)
          )
            continue;
          confirmedDeletes.delete(id);
          this.pending.set(id, null);
        } else if (!unseen.has(id)) continue;
        if (records.length < WORKSPACE_SESSION_MAX_CATALOG_ENTRIES)
          preserveLastGood(id);
      }
    }
    // Keep an explicit marker for every evicted subscription. A full
    // warning list and a resetting watch can both omit its exact key.
    // Evicted writes without a subscriber still need verification on return.
    for (const id of new Set([
      ...this.pending.keys(),
      ...this.attachments.keys(),
    ])) {
      // A subscriber may have detached during a fetch. Its null marker
      // must then move out of pending even if the last good record fits.
      if (next.has(id) && this.pending.get(id) !== null) continue;
      if (this.attachments.has(id) && !confirmedDeletes.has(id)) {
        this.pending.set(id, null);
      } else {
        this.pending.delete(id);
        if (!confirmedDeletes.has(id)) this.rememberRemoval(id);
      }
    }
    // A delayed edit can reach the live mirror during any fetch above.
    // Mark that version absent before notifying the attachment of deletion.
    for (const [id, entry] of confirmedDeletes) {
      this.rememberRemoval(
        id,
        mirror.live.get(workspaceSessionKey(id))?.hash ?? entry?.hash,
      );
    }
    this.commitCatalog(next, quarantined);
    if (active()) {
      this.retryAttempt = 0;
      this.setStatus(
        "ready",
        quarantined.size === 0
          ? null
          : new WorkspaceSessionValidationError(
              `${quarantined.size} workspace record(s) quarantined`,
            ),
      );
      this.resolveInitial?.();
      this.resolveInitial = null;
      this.rejectInitial = null;
      this.startPromise = null;
    }
  }

  private aheadOfWatch(indexed: IndexedSession, revision: bigint | undefined) {
    const observed = indexed.observed;
    return (
      observed?.generation === this.openGeneration &&
      (revision === undefined || observed.revision > revision)
    );
  }

  private async loadMirrorEntry(
    kv: WorkspaceSessionKv,
    id: string,
    entry: WorkspaceSessionKvEntry,
    verifyInline: boolean,
  ): Promise<{
    indexed: IndexedSession;
    previousHash?: WorkspaceSessionHash;
  } | null> {
    if (entry.size > WORKSPACE_SESSION_MAX_DOCUMENT_BYTES)
      invalid("workspace document exceeds its byte limit");
    if (verifyInline || entry.value === null) {
      // A fetch can overtake the mirror. Index the fetched version with
      // its own size so a smaller document will hit the cache on catch-up.
      const indexed = await this.fetchIndexed(kv, id);
      if (!indexed) return null;
      return !this.aheadOfWatch(indexed, this.watch?.mirror.revision) &&
        workspaceSessionHashesEqual(indexed.hash, entry.hash)
        ? { indexed }
        : { indexed, previousHash: copyWorkspaceSessionHash(entry.hash) };
    }
    return {
      indexed: indexedSession(
        decodeDocument(entry.value, id),
        entry.hash,
        entry.mtimeNs,
        Math.max(entry.size, entry.value.length),
      ),
    };
  }

  private async fetchIndexed(
    kv: WorkspaceSessionKv,
    id: string,
  ): Promise<IndexedSession | null> {
    const generation = this.openGeneration;
    const fetched = await kv.kvFetch(workspaceSessionKey(id));
    if (!fetched) return null;
    const record = decodeDocument(new Uint8Array(fetched.value), id);
    const mirrorEntry = this.watch?.mirror.live.get(workspaceSessionKey(id));
    const matchesMirror =
      mirrorEntry &&
      workspaceSessionHashesEqual(mirrorEntry.hash, fetched.hash);
    const mirroredSize = matchesMirror
      ? mirrorEntry.size
      : fetched.value.length;
    if (mirroredSize > WORKSPACE_SESSION_MAX_DOCUMENT_BYTES)
      invalid("workspace document exceeds its byte limit");
    const indexed = indexedSession(
      record,
      fetched.hash,
      matchesMirror
        ? mirrorEntry.mtimeNs
        : (this.entries.get(id)?.mtimeNs ?? 0n),
      Math.max(mirroredSize, fetched.value.length),
    );
    const revision = fetched.modificationRevision;
    // A GET can repair a quarantined record even with the same hash.
    // Its revision still orders the next inline edit against that repair.
    if (revision !== undefined) indexed.observed = { generation, revision };
    return indexed;
  }

  private installFetched(indexed: IndexedSession): IndexedSession {
    const id = indexed.record.id;
    const previous = this.entries.get(id);
    if (
      previous?.byteLength === indexed.byteLength &&
      workspaceSessionHashesEqual(previous.hash, indexed.hash)
    ) {
      previous.observed = indexed.observed;
      // A byte-for-byte restore matches the last good record. An
      // intermediate edit can reach the mirror during the point read,
      // before reconciliation has updated the catalogue.
      const key = workspaceSessionKey(id);
      if (
        workspaceSessionHashesEqual(
          this.watch?.mirror.live.get(key)?.hash,
          indexed.hash,
        ) &&
        !this.aheadOfWatch(indexed, this.watch?.mirror.revision) &&
        !this.invalidRecords.has(key) &&
        this.pending.get(id) !== null &&
        !this.verifyOnReturn.has(id)
      )
        return previous;
      indexed = previous;
    } else {
      this.assertInstallCapacity(id, indexed.byteLength);
    }
    this.installLocal(indexed, previous?.hash ?? null);
    return indexed;
  }

  private installLocal(
    indexed: IndexedSession,
    previousHash: WorkspaceSessionHash | null,
  ): void {
    // An already dispatched write can still succeed after close. Return
    // its durable result without publishing to the closed catalogue.
    if (this.snapshot.status === "closed") return;
    const id = indexed.record.id;
    this.verifyOnReturn.delete(id);
    // A CAS retry can write on top of a peer edit the watch hasn't seen.
    // Remember the version still in the mirror across consecutive writes.
    const key = workspaceSessionKey(id);
    const mirrored = this.watch?.mirror.live.get(key);
    if (
      mirrored &&
      (this.invalidRecords.has(key) ||
        workspaceSessionHashesEqual(
          this.entries.get(id)?.hash,
          mirrored.hash,
        ) ||
        workspaceSessionHashesEqual(
          this.pending.get(id)?.previousHash,
          mirrored.hash,
        ))
    )
      previousHash = copyWorkspaceSessionHash(mirrored.hash);
    this.pending.set(id, { indexed, previousHash });
    const next = new Map(this.entries);
    next.set(id, indexed);
    const invalid = new Map(this.invalidRecords);
    invalid.delete(key);
    this.commitCatalog(next, invalid);
    this.updateReadyQuarantineError();
  }

  private rememberRemoval(
    id: string,
    deletedHash?: WorkspaceSessionHash,
  ): void {
    // A watch can predate a deletion or a write evicted without an active
    // subscription. Verify either on return, but only report a known
    // deleted version as absent while the watch is catching up.
    this.verifyOnReturn.delete(id);
    this.verifyOnReturn.set(
      id,
      deletedHash ? copyWorkspaceSessionHash(deletedHash) : null,
    );
    if (this.verifyOnReturn.size > WORKSPACE_SESSION_MAX_CATALOG_ENTRIES) {
      const oldest = this.verifyOnReturn.keys().next().value;
      if (oldest !== undefined) this.verifyOnReturn.delete(oldest);
    }
  }

  private removeLocal(id: string, deletedHash?: WorkspaceSessionHash): void {
    if (this.snapshot.status === "closed") return;
    const key = workspaceSessionKey(id);
    // A missing point read may also have been overtaken by a restore.
    // A reset clears even a queued restore. Let the next complete mirror
    // verify the key before detaching an existing subscriber. A successful
    // CAS delete is definitive for this attachment.
    if (
      !deletedHash &&
      this.attachments.has(id) &&
      (!this.watch?.mirror.snapshotDone ||
        this.pendingReconcile?.mirror.live.has(key))
    ) {
      this.pending.set(id, null);
      return;
    }
    this.pending.delete(id);
    this.rememberRemoval(
      id,
      this.watch?.mirror.live.get(key)?.hash ??
        deletedHash ??
        this.entries.get(id)?.hash,
    );
    if (
      !this.entries.has(id) &&
      !this.invalidRecords.has(key) &&
      !this.attachments.has(id)
    )
      return;
    const next = new Map(this.entries);
    next.delete(id);
    const invalid = new Map(this.invalidRecords);
    invalid.delete(key);
    this.commitCatalog(next, invalid);
    this.updateReadyQuarantineError();
  }

  private catalogueKeyCount(): number {
    const mirrored = this.watch
      ? [...this.watch.mirror.live.keys()].filter((key) =>
          key.startsWith(WORKSPACE_SESSION_KEY_PREFIX),
        ).length
      : 0;
    const localKeys = new Set(this.invalidRecords.keys());
    for (const id of this.entries.keys())
      localKeys.add(workspaceSessionKey(id));
    return Math.max(mirrored, localKeys.size);
  }

  private assertInstallCapacity(id: string, byteLength: number): void {
    if (!this.entries.has(id)) {
      const key = workspaceSessionKey(id);
      const known =
        this.invalidRecords.has(key) ||
        this.watch?.mirror.live.has(key) === true;
      const count = this.catalogueKeyCount();
      // The live mirror can replace a key while the point read is in
      // flight. The old entry still occupies its slot until reconciliation.
      if (
        this.entries.size >= WORKSPACE_SESSION_MAX_CATALOG_ENTRIES ||
        count > WORKSPACE_SESSION_MAX_CATALOG_ENTRIES ||
        (!known && count >= WORKSPACE_SESSION_MAX_CATALOG_ENTRIES)
      )
        invalid("workspace catalogue limit exceeded");
    }
    this.assertLocalCapacity(id, byteLength);
  }

  private assertLocalCapacity(id: string, byteLength: number): void {
    const retained = [...this.entries.entries()].reduce(
      (total, [entryId, value]) =>
        total + (entryId === id ? 0 : value.retainedBytes),
      0,
    );
    if (
      retained + retainedEstimate(byteLength) >
      WORKSPACE_SESSION_MAX_RETAINED_BYTES
    )
      invalid("workspace retained-byte limit exceeded");
  }

  private quarantineLocal(id: string, message: string): void {
    // A point read can discover corruption before the watch. Verify a
    // delayed entry even if its hash still matches the last good record.
    if (this.entries.has(id) || this.attachments.has(id))
      this.pending.set(id, null);
    else this.rememberRemoval(id);
    const invalidNext = new Map(this.invalidRecords);
    quarantine(invalidNext, workspaceSessionKey(id), message);
    this.commitCatalog(new Map(this.entries), invalidNext);
    this.updateReadyQuarantineError();
  }

  private updateReadyQuarantineError(): void {
    if (this.snapshot.status !== "ready") return;
    this.setStatus(
      "ready",
      this.invalidRecords.size === 0
        ? null
        : new WorkspaceSessionValidationError(
            `${this.invalidRecords.size} workspace record(s) quarantined`,
          ),
    );
  }

  private commitCatalog(
    next: Map<string, IndexedSession>,
    invalidNext: Map<string, WorkspaceSessionInvalidRecord>,
  ): void {
    const previousInvalid = this.invalidRecords;
    if (
      !sameCatalog(this.entries, next) ||
      !sameInvalid(previousInvalid, invalidNext)
    ) {
      this.entries = next;
      this.invalidRecords = invalidNext;
      this.publish();
    }
    // A quarantined workspace can fall outside both catalogue budgets.
    // Drop its document but keep the subscription until repair or deletion,
    // even if neither bounded list changes when the key disappears.
    for (const [id, handles] of this.attachments) {
      const record = this.entries.get(id)?.record;
      if (record || this.getPresence(id) === "quarantined") {
        for (const attachment of handles) attachment.replace(record ?? null);
      } else {
        this.attachments.delete(id);
        for (const attachment of handles) attachment.recordDeleted();
      }
    }
    for (const [key, record] of invalidNext) {
      if (previousInvalid.get(key)?.message !== record.message)
        this.onInvalidRecord?.(record);
    }
  }

  private fail(error: Error): void {
    this.setStatus("error", error);
    this.rejectStart(error);
  }

  private rejectStart(error: Error): void {
    this.rejectInitial?.(error);
    this.resolveInitial = null;
    this.rejectInitial = null;
    this.startPromise = null;
  }

  private setStatus(
    status: WorkspaceSessionStoreStatus,
    error: Error | null,
  ): void {
    if (this.snapshot.status === status && this.snapshot.error === error)
      return;
    this.snapshot = freezeStoreSnapshot({ ...this.snapshot, status, error });
    this.emit();
  }

  private publish(): void {
    const sessions = [...this.entries.values()]
      .map(({ record }) => record)
      .sort(
        (a, b) =>
          b.updatedAtUnixMs - a.updatedAtUnixMs || a.id.localeCompare(b.id),
      );
    const invalidRecords = [...this.invalidRecords.values()].sort((a, b) =>
      a.key.localeCompare(b.key),
    );
    const quarantinedSessionIds = invalidRecords
      .map(({ key }) => workspaceSessionIdFromKey(key))
      .filter((id): id is string => id !== null);
    this.snapshot = freezeStoreSnapshot({
      ...this.snapshot,
      sessions,
      invalidKeys: invalidRecords.map(({ key }) => key),
      invalidRecords,
      quarantinedSessionIds,
    });
    this.emit();
  }

  private emit(): void {
    this.revisionValue++;
    for (const listener of [...this.listeners]) listener();
  }
}

export class WorkspaceSessionAttachment {
  private readonly listeners = new Set<() => void>();
  private current: StoredWorkspaceSession | null;
  private attached = true;
  private revisionValue = 0;

  constructor(
    private readonly store: WorkspaceSessionStore,
    initial: StoredWorkspaceSession,
  ) {
    this.id = initial.id;
    this.current = initial;
  }

  readonly id: string;

  get revision(): number {
    return this.revisionValue;
  }

  get detached(): boolean {
    return !this.attached;
  }

  subscribe = (listener: () => void): (() => void) => {
    if (!this.attached) return () => undefined;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): StoredWorkspaceSession | null => this.current;

  update(patch: WorkspaceSessionPatch): Promise<StoredWorkspaceSession> {
    this.assertAttached();
    return this.store.update(this.id, patch);
  }

  rename(name: string): Promise<StoredWorkspaceSession> {
    this.assertAttached();
    return this.store.rename(this.id, name);
  }

  setRemoteActive(
    remoteName: string,
    active: boolean,
  ): Promise<StoredWorkspaceSession> {
    this.assertAttached();
    return this.store.setRemoteActive(this.id, remoteName, active);
  }

  delete(): Promise<void> {
    this.assertAttached();
    return this.store.delete(this.id);
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.store.releaseAttachment(this);
    this.current = null;
    this.notify();
    this.listeners.clear();
  }

  /** @internal */
  replace(value: StoredWorkspaceSession | null): void {
    if (!this.attached || this.current === value) return;
    this.current = value;
    this.notify();
  }

  /** @internal */
  storeClosed(): void {
    if (!this.attached) return;
    this.attached = false;
    this.current = null;
    this.notify();
    this.listeners.clear();
  }

  /** @internal */
  recordDeleted(): void {
    if (!this.attached) return;
    this.attached = false;
    this.current = null;
    this.notify();
    this.listeners.clear();
  }

  private assertAttached(): void {
    if (!this.attached) throw new Error("Workspace is detached");
  }

  private notify(): void {
    this.revisionValue++;
    for (const listener of [...this.listeners]) listener();
  }
}

function applyPatch(
  current: StoredWorkspaceSession,
  patch: WorkspaceSessionPatch,
  now: () => number,
): StoredWorkspaceSession {
  const workspacePatchValue = patch.workspace;
  const panelsPatchValue = workspacePatchValue?.panels;
  const next = parseStoredWorkspaceSession({
    ...current,
    name: patch.name ?? current.name,
    activeRemotes: patch.activeRemotes ?? current.activeRemotes,
    workspace: workspacePatchValue
      ? {
          ...current.workspace,
          ...(has(workspacePatchValue, "layout")
            ? { layout: workspacePatchValue.layout }
            : {}),
          ...(has(workspacePatchValue, "assignments")
            ? { assignments: workspacePatchValue.assignments }
            : {}),
          ...(has(workspacePatchValue, "parkedPlacements")
            ? { parkedPlacements: workspacePatchValue.parkedPlacements }
            : {}),
          ...(has(workspacePatchValue, "focusedPaneId")
            ? { focusedPaneId: workspacePatchValue.focusedPaneId }
            : {}),
          ...(has(workspacePatchValue, "soloedPaneId")
            ? { soloedPaneId: workspacePatchValue.soloedPaneId }
            : {}),
          ...(has(workspacePatchValue, "main")
            ? { main: workspacePatchValue.main }
            : {}),
          panels: panelsPatchValue
            ? { ...current.workspace.panels, ...panelsPatchValue }
            : current.workspace.panels,
        }
      : current.workspace,
    updatedAtUnixMs: current.updatedAtUnixMs,
  });
  if (sameRecord(current, next)) return current;
  const updatedAtUnixMs = Math.max(
    checkedNow(now()),
    current.updatedAtUnixMs + 1,
  );
  if (!Number.isSafeInteger(updatedAtUnixMs))
    invalid("workspace updated timestamp overflowed");
  return parseStoredWorkspaceSession({ ...next, updatedAtUnixMs });
}

function sameRecord(
  left: StoredWorkspaceSession,
  right: StoredWorkspaceSession,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function retainedEstimate(byteLength: number): number {
  if (!Number.isSafeInteger(byteLength) || byteLength < 0)
    invalid("workspace byte length is invalid");
  // UTF-16 strings, parsed object/array entries, and a bounded bookkeeping
  // allowance. Deliberately conservative relative to the encoded JSON.
  return byteLength * 4 + 4_096;
}

function indexedSession(
  record: StoredWorkspaceSession,
  hash: WorkspaceSessionHash,
  mtimeNs: bigint,
  byteLength: number,
): IndexedSession {
  return {
    record,
    hash: copyWorkspaceSessionHash(hash),
    mtimeNs,
    byteLength,
    retainedBytes: retainedEstimate(byteLength),
  };
}

function encodeDocument(record: StoredWorkspaceSession): Uint8Array {
  const canonical = parseStoredWorkspaceSession(record);
  const bytes = encoder.encode(JSON.stringify(canonical));
  if (bytes.length > WORKSPACE_SESSION_MAX_DOCUMENT_BYTES)
    invalid("workspace document exceeds its byte limit");
  return bytes;
}

function decodeDocument(
  bytesValue: Uint8Array,
  expectedId: string,
): StoredWorkspaceSession {
  const bytes = new Uint8Array(bytesValue);
  if (bytes.length > WORKSPACE_SESSION_MAX_DOCUMENT_BYTES)
    invalid("workspace document exceeds its byte limit");
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch (error) {
    throw new WorkspaceSessionValidationError(
      `workspace JSON is invalid: ${asError(error).message}`,
    );
  }
  const record = parseStoredWorkspaceSession(parsed);
  if (record.id !== expectedId)
    invalid("workspace key and document id do not match");
  return record;
}

function checkedNow(value: number): number {
  return timestamp(value, "current time");
}

function defaultRandomUUID(): string {
  const randomUUID = globalThis.crypto?.randomUUID;
  if (!randomUUID)
    throw new Error("crypto.randomUUID is unavailable for workspace creation");
  return randomUUID.call(globalThis.crypto);
}

function isWorkspaceSessionKv(value: unknown): value is WorkspaceSessionKv {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<WorkspaceSessionKv>;
  return (
    typeof candidate.kvPut === "function" &&
    typeof candidate.kvDelete === "function" &&
    typeof candidate.kvFetch === "function" &&
    typeof candidate.watchKv === "function"
  );
}

function quarantine(
  target: Map<string, WorkspaceSessionInvalidRecord>,
  key: string,
  message: string,
): void {
  if (!target.has(key) && target.size >= WORKSPACE_SESSION_MAX_CATALOG_ENTRIES)
    return;
  target.set(key, { key, message });
}

function sameCatalog(
  left: ReadonlyMap<string, IndexedSession>,
  right: ReadonlyMap<string, IndexedSession>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [id, entry] of left) {
    if (!workspaceSessionHashesEqual(entry.hash, right.get(id)?.hash))
      return false;
  }
  return true;
}

function sameInvalid(
  left: ReadonlyMap<string, WorkspaceSessionInvalidRecord>,
  right: ReadonlyMap<string, WorkspaceSessionInvalidRecord>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, record] of left) {
    if (right.get(key)?.message !== record.message) return false;
  }
  return true;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value))
    return value;
  for (const child of Object.values(value as Record<string, unknown>))
    deepFreeze(child);
  return Object.freeze(value) as T;
}

function freezeStoreSnapshot(
  value: WorkspaceSessionStoreSnapshot,
): WorkspaceSessionStoreSnapshot {
  for (const record of value.invalidRecords) Object.freeze(record);
  Object.freeze(value.sessions);
  Object.freeze(value.invalidKeys);
  Object.freeze(value.invalidRecords);
  Object.freeze(value.quarantinedSessionIds);
  return Object.freeze(value);
}
