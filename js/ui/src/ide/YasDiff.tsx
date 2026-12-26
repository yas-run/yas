/**
 * PR-6 — YasDiff (docs/ide-plan.md): a read-only git diff tile.
 *
 * Renders `GitRepoHandle.patch()` aligned rows side-by-side with intraline
 * change spans — no diff parser. v1 shows INDEX×WORKTREE (unstaged) for one
 * file, discovering the repo from the file's absolute path (self-contained,
 * so it survives layout churn) and relativizing against the returned
 * `workdir`.
 */

import {
  type Accessor,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack,
  createEffect,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import type {
  YasWorkspace,
  ConnectionId,
  YasNativeGitRepoHandle,
  GitPatchRecord,
  TerminalPalette,
} from "@yas-run/core";
import {
  measureCell,
  GIT_ENDPOINT_INDEX,
  GIT_ENDPOINT_WORKTREE,
  GIT_ENDPOINT_COMMIT,
  GIT_ENDPOINT_EMPTY,
  GIT_HEAD_UNBORN,
  GIT_OID_NONE,
  GIT_DIFF_UNTRACKED,
  GIT_STATUS_CONFLICT,
  GitStatusError,
} from "@yas-run/core";
import type { DiffSide } from "@yas-run/core/layout";
import { editorAssignment } from "@yas-run/core/layout";
import { createYasWorkspaceState } from "@yas-run/solid";
import type { Theme, UIScale } from "../theme";
import { scrollbarStyle } from "../theme";
import {
  useOwnedHandle,
  isConnReady,
  connGeneration,
  isTransientConnError,
} from "./reactive";
import {
  registerActiveEditor,
  clearActiveEditor,
  setActiveEditorFocused,
  type DiffController,
} from "./activeEditor";
import { acquireRepo } from "./repoRegistry";
import { langForFile } from "./languages";
import { buildDiffHighlighter, lineColors } from "./diff-highlight";
import {
  fileOnlyLabel,
  renderHunkText,
  unifiedFor,
  patchLineReveal,
  type PatchLine,
  type UnifiedEntry,
} from "./diff-render";
import { diffRowKey, patchGutter, PatchWindow } from "./PatchWindow";
import { lineWrap } from "./editorPrefs";
import { setReveal } from "./reveal";
import { t } from "../i18n";

function basename(p: string): string {
  const s = p.replace(/\/+$/, "");
  const i = s.lastIndexOf("/");
  return i === -1 ? s : s.slice(i + 1);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameSpans(
  a: Array<[number, number]>,
  b: Array<[number, number]>,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++)
    if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1]) return false;
  return true;
}

/** Structural equality of two patch records — the per-row key for keeping
 *  DOM across refetches. */
function sameRecord(x: GitPatchRecord, y: GitPatchRecord): boolean {
  if (x.kind !== y.kind) return false;
  if (x.kind === "row" && y.kind === "row") {
    if (x.oldLine !== y.oldLine || x.newLine !== y.newLine) return false;
    if (!bytesEqual(x.oldText, y.oldText) || !bytesEqual(x.newText, y.newText))
      return false;
    if (
      !sameSpans(x.oldSpans, y.oldSpans) ||
      !sameSpans(x.newSpans, y.newSpans)
    )
      return false;
  } else if (x.kind === "gap" && y.kind === "gap") {
    if (x.oldLine !== y.oldLine || x.newLine !== y.newLine) return false;
  } else if (x.kind === "file" && y.kind === "file") {
    if (
      x.flags !== y.flags ||
      x.oldPath !== y.oldPath ||
      x.newPath !== y.newPath
    )
      return false;
  } else if (x.kind === "base" && y.kind === "base") {
    if (!bytesEqual(x.oid, y.oid)) return false;
  }
  return true;
}

// PATCH treats the path as a subtree. When a file and directory replace
// each other, descendant sections belong to separate diff tiles. Keep the
// selected file's header even if it has no text rows.
function patchForPath(
  records: GitPatchRecord[],
  path: string,
): GitPatchRecord[] {
  let start = -1;
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.kind !== "file") continue;
    if (start >= 0) return records.slice(start, i);
    if (record.oldPath === path || record.newPath === path) start = i;
  }
  if (start === -1)
    return records.some((r) => r.kind === "file") ? [] : records;
  return start === 0 ? records : records.slice(start);
}

/** The shared repo notifier fans a worktree change out to *every* diff tile,
 *  so an edit in one pane re-runs `patch()` in all of them; without this
 *  guard each unrelated re-fetch would replace the records array and rebuild
 *  the DOM (a visible flash + scroll jump). An identical result keeps the
 *  previous array outright. Changed results share unchanged rows even
 *  between edits coalesced into a single refresh. */
function reuseRecords(
  prev: GitPatchRecord[],
  next: GitPatchRecord[],
): GitPatchRecord[] {
  const n = Math.min(prev.length, next.length);
  let head = 0;
  while (head < n && sameRecord(prev[head], next[head])) head++;
  if (head === prev.length && prev.length === next.length) return prev;
  if (!n) return next;
  const out = next.slice();
  for (let i = 0; i < head; i++) out[i] = prev[i];
  // Within this file each side's nonzero line numbers increase. Walk
  // the new side for ordinary rows and the old side for deletions so
  // insertions and gaps don't require an index of the entire patch.
  const cursor = { oldLine: head, newLine: head };
  for (let i = head; i < next.length; i++) {
    const row = next[i];
    if (row.kind !== "row" && row.kind !== "gap") continue;
    const side = row.newLine ? "newLine" : "oldLine";
    while (cursor[side] < prev.length) {
      const before = prev[cursor[side]];
      if (
        (before.kind === "row" || before.kind === "gap") &&
        before[side] >= row[side]
      ) {
        if (sameRecord(before, row)) out[i] = before;
        break;
      }
      cursor[side]++;
    }
  }
  return out;
}

// A nearby edit can replace the rows on both sides of a selection.
// Keep the aligned row in its DOM slot so moving it doesn't clear the range.
function DiffRows(props: {
  rows: Accessor<GitPatchRecord[]>;
  children: (row: GitPatchRecord) => JSX.Element;
}) {
  return (
    <For each={props.rows()} keyed={diffRowKey}>
      {(row) => (
        <div style={{ display: "contents" }}>{props.children(row())}</div>
      )}
    </For>
  );
}

function UnifiedRows(props: {
  rows: Accessor<GitPatchRecord[]>;
  children: (entry: UnifiedEntry) => JSX.Element;
}) {
  return (
    <DiffRows rows={props.rows}>
      {(row) => <For each={unifiedFor(row)}>{props.children}</For>}
    </DiffRows>
  );
}

export function YasDiff(props: {
  workspace: YasWorkspace;
  connectionId: ConnectionId;
  path: string;
  /** Which side to show; defaults to "unstaged" (INDEX×WORKTREE). "staged" =
   *  HEAD×INDEX; "untracked" = INDEX×WORKTREE with the untracked walk so a new
   *  file shows fully added instead of "No changes". */
  side?: DiffSide;
  theme: Theme;
  palette: TerminalPalette;
  scale: UIScale;
  fontFamily: string;
  fontSize: number;
  /** Switch this tile to another view of the same file (diffs ⇄ editor). */
  onOpenTile?: (assignment: string) => void;
  /** Read-only dock preview: no status-bar registration. */
  preview?: boolean;
  /** Whether this tile's workspace pane is focused. */
  focused?: boolean;
}) {
  // Syntax highlighting: the language's Lezer parser drives per-line coloring,
  // recolored on theme/palette change.
  const lang = createMemo(() => langForFile(basename(props.path)));
  const highlighter = createMemo(() =>
    buildDiffHighlighter(props.theme, props.palette),
  );
  const cellColors = (bytes: Uint8Array): (string | null)[] =>
    lineColors(bytes, lang(), highlighter());
  // Gate the repo open on the connection actually being connected, so a diff
  // tile restored on reload waits for the transport instead of erroring.
  const wsState = createYasWorkspaceState(props.workspace);
  // Memo so it only notifies when readiness flips (a plain accessor re-runs on
  // every snapshot, re-opening the repo). Gate on the git capability so a tile
  // on a session-less root connection (stuck "authenticating") still opens.
  const connConnected = createMemo(() =>
    isConnReady(wsState(), props.connectionId, "supportsGit"),
  );
  // Re-acquire the repo after a connection reset (the old handle is dead).
  const connGen = createMemo(() =>
    connGeneration(wsState(), props.connectionId),
  );
  const repo = useOwnedHandle<YasNativeGitRepoHandle>(
    () => {
      connGen();
      return connConnected()
        ? acquireRepo(props.workspace, props.connectionId, props.path, {
            untracked: props.side === "untracked" || props.side === "worktree",
          })
        : null;
    },
    (h) => h.close(),
  );

  const [records, setRecords] = createSignal<GitPatchRecord[] | null>(null);
  const [diffError, setDiffError] = createSignal<string | null>(null);
  // Default to the unified (single-column) view; toggle to side-by-side.
  const [viewMode, setViewMode] = createSignal<"unified" | "split">("unified");

  // The diff's chrome (filename, view switcher, unified/split toggle) lives
  // in the StatusBar, like the editor's. A layout keeps background tiles mounted,
  // so its pane's focus state owns registration.
  const controller: DiffController = {
    kind: "diff",
    connectionId: props.connectionId,
    path: props.path,
    side: props.side ?? "unstaged",
    sideLabel:
      props.side === "staged"
        ? t("diff.headIndex")
        : props.side === "worktree"
          ? t("diff.headWorktree")
          : props.side === "untracked"
            ? t("diff.newFile")
            : t("diff.indexWorktree"),
    viewMode,
    toggleViewMode: () =>
      setViewMode((m) => (m === "unified" ? "split" : "unified")),
    onOpenTile: props.onOpenTile,
  };
  createEffect(
    () => !props.preview && props.focused !== false,
    (focused) => {
      setActiveEditorFocused(controller, focused);
    },
  );
  onCleanup(() => clearActiveEditor(controller));

  const emptyMessage = createMemo(() => {
    const patch = records();
    if (!patch)
      return repo.handle() ? t("common.loading") : t("common.opening");
    if (patch.some((r) => r.kind === "row")) return null;
    const file = patch.find((r) => r.kind === "file");
    return file ? fileOnlyLabel(file.flags) : t("diff.noChanges");
  });

  const files = createMemo(() => [
    { oldPath: props.path, newPath: props.path, rows: records() ?? [] },
  ]);

  const rel = (h: YasNativeGitRepoHandle) => {
    // File headers use the same slash-separated components as the query.
    const root = h.workdir.replaceAll("\\", "/").replace(/\/+$/, "");
    const path = props.path.replaceAll("\\", "/");
    if (!h.workdir || !path.startsWith(root + "/")) return path;
    return path
      .slice(root.length)
      .split("/")
      .filter((part) => part && part !== ".")
      .join("/");
  };

  // Click-to-open lives only on the line-number gutter so the diff text stays
  // selectable without navigating away.
  const numCursor = props.onOpenTile ? "pointer" : "default";
  const numTitle = props.onOpenTile ? t("ide.openEditorAtLine") : "";
  const numJump = (row: PatchLine, side: "old" | "new") => {
    if (!props.onOpenTile) return;
    return () => {
      setReveal(props.connectionId, props.path, patchLineReveal(row, side));
      props.onOpenTile?.(editorAssignment(props.connectionId, props.path));
    };
  };

  let activePatch: AbortController | undefined;
  const runPatch = (h: YasNativeGitRepoHandle, retryConflict = true) => {
    // Busy repositories can change faster than a patch loads. Finish this
    // handle's current read, then fold all intervening changes into one read.
    if (activePatch) {
      refetchPending = true;
      return;
    }
    // A restart also covers changes waiting for the timer.
    clearRefetchTimer();
    refetchPending = false;
    activePatch = new AbortController();
    const { signal } = activePatch;
    // Endpoints by side:
    //  - staged:    HEAD × INDEX     (git diff --cached)
    //  - worktree:  HEAD × WORKTREE  (all changes since HEAD)
    //  - unstaged:  INDEX × WORKTREE
    //  - untracked: INDEX × WORKTREE + the untracked walk — a new file isn't in
    //    the index, so without GIT_DIFF_UNTRACKED the diff is empty; the flag
    //    pulls in its worktree content so it shows fully added.
    const head = h.state.head;
    const born = head != null && (head.flags & GIT_HEAD_UNBORN) === 0;
    const headEp = born
      ? { kind: GIT_ENDPOINT_COMMIT, oid: head!.oid }
      : { kind: GIT_ENDPOINT_EMPTY, oid: GIT_OID_NONE };
    let oldEp;
    let newEp;
    let flags = 0;
    if (props.side === "staged") {
      oldEp = headEp;
      newEp = { kind: GIT_ENDPOINT_INDEX, oid: GIT_OID_NONE };
    } else if (props.side === "worktree") {
      oldEp = headEp;
      newEp = { kind: GIT_ENDPOINT_WORKTREE, oid: GIT_OID_NONE };
      flags |= GIT_DIFF_UNTRACKED;
    } else {
      oldEp = { kind: GIT_ENDPOINT_INDEX, oid: GIT_OID_NONE };
      newEp = { kind: GIT_ENDPOINT_WORKTREE, oid: GIT_OID_NONE };
      if (props.side === "untracked") flags |= GIT_DIFF_UNTRACKED;
    }
    let restart = false;
    const path = rel(h);
    h.patch(oldEp, newEp, {
      path,
      flags,
      signal,
    })
      .then((res) => {
        if (signal.aborted) return;
        setDiffError(null);
        // Only swap in new records when the diff actually changed, so an
        // unrelated worktree change elsewhere doesn't rebuild this pane.
        const selected = patchForPath(res.records, path);
        setRecords((prev) => reuseRecords(prev ?? [], selected));
      })
      .catch((e: unknown) => {
        // A reset mid-request re-acquires the repo and refetches; showing
        // the transport's own message would just flash a dead end.
        if (signal.aborted || isTransientConnError(e)) return;
        // A mutable file can change between fragments. Restart from its
        // current contents once, even if the watch has already settled.
        if (
          retryConflict &&
          e instanceof GitStatusError &&
          e.status === GIT_STATUS_CONFLICT
        ) {
          restart = true;
          return;
        }
        setDiffError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (signal.aborted) return;
        activePatch = undefined;
        if (restart) runPatch(h, false);
        else if (refetchPending && canFetch()) runPatch(h);
      });
  };

  // Refetch pacing: the shared repo notifier fans every worktree settle out
  // to every diff tile. Coalesce from the first notification so a stream
  // of changes cannot postpone a refresh forever. Hidden tiles defer until
  // they become visible.
  const REFETCH_WINDOW_MS = 200;
  let refetchTimer: ReturnType<typeof setTimeout> | null = null;
  const clearRefetchTimer = () => {
    if (refetchTimer !== null) clearTimeout(refetchTimer);
    refetchTimer = null;
  };
  let refetchPending = false;
  let fetchedHandle: YasNativeGitRepoHandle | null = null;
  let rootEl!: HTMLDivElement;
  const [tileVisible, setTileVisible] = createSignal(true);
  const [docHidden, setDocHidden] = createSignal(document.hidden);
  onSettled(() => {
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) setTileVisible(entry.isIntersecting);
    });
    io.observe(rootEl);
    const onVisibility = () => setDocHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      io.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  });
  onCleanup(() => {
    activePatch?.abort();
    clearRefetchTimer();
  });
  const canFetch = () => tileVisible() && !docHidden();

  // Re-run when the worktree, index or HEAD changes.
  createEffect(
    () => [repo.handle(), repo.version()] as const,
    ([h]) => {
      if (h !== fetchedHandle) {
        clearRefetchTimer();
        activePatch?.abort();
        activePatch = undefined;
        fetchedHandle = h;
        refetchPending = false;
        setRecords(null);
        setDiffError(null);
        // A freshly (re)acquired handle fetches immediately — first paint
        // must not wait on visibility (embedded panes can be permanently
        // hidden documents); only refetches defer while unseen.
        if (h) runPatch(h);
        return;
      }
      if (!h || refetchPending || refetchTimer !== null) return;
      if (!untrack(canFetch)) {
        refetchPending = true;
        return;
      }
      refetchTimer = setTimeout(() => {
        refetchTimer = null;
        if (canFetch()) runPatch(h);
        else refetchPending = true;
      }, REFETCH_WINDOW_MS);
    },
  );

  // A refetch deferred while unseen runs once the tile is visible again.
  createEffect(canFetch, (visible) => {
    if (!visible || !refetchPending) return;
    const h = untrack(() => repo.handle());
    if (!h) return;
    runPatch(h);
  });

  // Row tints and the change-span tints on top of them are OPAQUE, mixed
  // against what they sit on rather than left translucent. An inline
  // background covers the font's content box, which is taller than a
  // line-height-1 row, so vertically adjacent spans overlap — with
  // translucent colours that overlap paints twice and draws a dark band
  // across every row boundary. Composited to the same values up front, the
  // overlap is invisible and one edit reads as one block.
  const over = (color: string, pct: number, base: string) =>
    `color-mix(in srgb, ${color} ${pct}%, ${base})`;
  const addBg = () => over(props.theme.success, 14, props.theme.bg);
  const delBg = () => over(props.theme.error, 14, props.theme.bg);
  const addSpan = () => over(props.theme.success, 32, addBg());
  const delSpan = () => over(props.theme.error, 32, delBg());

  // A diff row is exactly one terminal cell tall, measured the way the
  // terminal measures it: ascent + descent, snapped to device pixels
  // (js/core/src/measure.ts). Rounding the font size instead made the row
  // shorter than the glyphs it holds, and everything followed from that —
  // spacing that did not match a terminal beside it, change-span
  // backgrounds (which cover the font's content box, not the line box)
  // overlapping their neighbours, and the next row's background painting
  // over the tail of a descender, so the bottom of a `g` went missing.
  const cell = createMemo(() => measureCell(props.fontFamily, props.fontSize));
  const rowH = () => `${cell().h}px`;
  const numCol = createMemo<JSX.CSSProperties>(() => ({
    width: "38px",
    ...patchGutter,
    color: props.theme.dimFg,
  }));
  // Follows the editor's shared soft-wrap preference (./editorPrefs), so
  // one toggle covers every code pane. Wrapped rows grow past one line —
  // hence min-height rather than height on the rows, and `break-word` so
  // an unbroken minified line still wraps instead of forcing a scrollbar.
  const textCol = (): JSX.CSSProperties => ({
    flex: 1,
    "min-width": 0,
    padding: "0 6px",
    "white-space": lineWrap() ? "break-spaces" : "pre",
    "overflow-wrap": lineWrap() ? "break-word" : "normal",
    "overflow-x": lineWrap() ? "visible" : "auto",
    "overflow-y": lineWrap() ? "visible" : "hidden",
  });

  return (
    <div
      ref={rootEl}
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        "flex-direction": "column",
        background: props.theme.bg,
        color: props.theme.fg,
        "font-family": props.fontFamily,
        // Code renders at the configured font size, same as the editor and
        // the terminal — a diff is the same text, not chrome.
        "font-size": `${props.fontSize}px`,
        outline: "none",
      }}
      tabindex={-1}
      onPointerDown={() => {
        if (!props.preview) registerActiveEditor(controller);
      }}
      onFocusIn={() => {
        if (!props.preview) registerActiveEditor(controller);
      }}
    >
      <div
        style={{
          flex: "1 1 0",
          "min-height": 0,
          overflow: "auto",
          ...scrollbarStyle(props.theme),
        }}
      >
        <Show
          when={!repo.error() && !diffError()}
          fallback={
            <div
              style={{
                padding: `${props.scale.panelPadding}px`,
                color: props.theme.errorText,
              }}
            >
              {repo.error() ?? diffError()}
            </div>
          }
        >
          <Show
            when={!emptyMessage()}
            fallback={
              <div
                style={{
                  padding: `${props.scale.panelPadding}px`,
                  color: props.theme.dimFg,
                }}
              >
                {emptyMessage()}
              </div>
            }
          >
            <PatchWindow
              files={files()}
              cell={cell()}
              split={viewMode() === "split"}
            >
              {(_, rows) => (
                <Show
                  when={viewMode() === "split"}
                  fallback={
                    <UnifiedRows rows={rows}>
                      {(e) => {
                        if (e.kind === "gap") {
                          return (
                            <div
                              style={{
                                padding: `0 ${props.scale.panelPadding}px`,
                                color: props.theme.dimFg,
                                background: props.theme.hoverBg,
                                "font-size": `${props.scale.xs}px`,
                              }}
                            >
                              {"⋯"}
                            </div>
                          );
                        }
                        const bg = () =>
                          e.sign === "+"
                            ? addBg()
                            : e.sign === "-"
                              ? delBg()
                              : "transparent";
                        const spanBg = () =>
                          e.sign === "+"
                            ? addSpan()
                            : e.sign === "-"
                              ? delSpan()
                              : "transparent";
                        return (
                          <div
                            style={{
                              display: "flex",
                              "min-height": rowH(),
                              "line-height": rowH(),
                              background: bg(),
                            }}
                          >
                            <div
                              style={{ ...numCol(), cursor: numCursor }}
                              onClick={numJump(e, "old")}
                              title={numTitle}
                            >
                              {e.oldLine || ""}
                            </div>
                            <div
                              style={{ ...numCol(), cursor: numCursor }}
                              onClick={numJump(e, "new")}
                              title={numTitle}
                            >
                              {e.newLine || ""}
                            </div>
                            <div
                              style={{
                                width: "14px",
                                "flex-shrink": 0,
                                "text-align": "center",
                                "user-select": "none",
                                color:
                                  e.sign === "+"
                                    ? props.theme.success
                                    : e.sign === "-"
                                      ? props.theme.error
                                      : props.theme.dimFg,
                              }}
                            >
                              {e.sign.trim()}
                            </div>
                            <div
                              style={{ ...textCol(), "padding-left": "2px" }}
                            >
                              {renderHunkText(
                                e.text,
                                e.spans,
                                spanBg,
                                cellColors,
                              )}
                            </div>
                          </div>
                        );
                      }}
                    </UnifiedRows>
                  }
                >
                  <DiffRows rows={rows}>
                    {(r) => {
                      if (r.kind === "file") return null;
                      if (r.kind === "base") return null;
                      // A truncated patch ends with a cursor naming where it
                      // stopped; it is a resume point, not a row to draw.
                      if (r.kind === "cursor") return null;
                      if (r.kind === "gap") {
                        return (
                          <div
                            style={{
                              padding: `0 ${props.scale.panelPadding}px`,
                              color: props.theme.dimFg,
                              background: props.theme.hoverBg,
                              "font-size": `${props.scale.xs}px`,
                            }}
                          >
                            {"⋯"}
                          </div>
                        );
                      }
                      const added = r.oldLine === 0;
                      const deleted = r.newLine === 0;
                      return (
                        <div
                          style={{
                            display: "flex",
                            "min-height": rowH(),
                            "line-height": rowH(),
                          }}
                        >
                          <div
                            style={{
                              ...numCol(),
                              cursor: numCursor,
                              background: deleted ? delBg() : "transparent",
                            }}
                            onClick={numJump(r, "old")}
                            title={numTitle}
                          >
                            {r.oldLine || ""}
                          </div>
                          <div
                            style={{
                              ...textCol(),
                              background: deleted ? delBg() : "transparent",
                              "border-right": `1px solid ${props.theme.subtleBorder}`,
                            }}
                          >
                            {renderHunkText(
                              r.oldText,
                              r.oldSpans,
                              delSpan,
                              cellColors,
                            )}
                          </div>
                          <div
                            style={{
                              ...numCol(),
                              cursor: numCursor,
                              background: added ? addBg() : "transparent",
                            }}
                            onClick={numJump(r, "new")}
                            title={numTitle}
                          >
                            {r.newLine || ""}
                          </div>
                          <div
                            style={{
                              ...textCol(),
                              background: added ? addBg() : "transparent",
                            }}
                          >
                            {renderHunkText(
                              r.newText,
                              r.newSpans,
                              addSpan,
                              cellColors,
                            )}
                          </div>
                        </div>
                      );
                    }}
                  </DiffRows>
                </Show>
              )}
            </PatchWindow>
          </Show>
        </Show>
      </div>
    </div>
  );
}
