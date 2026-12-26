/**
 * Page the DOM independently of the wire. Each section keeps its file header
 * while its rows scroll past. Only the visible blocks and their neighbours
 * are decoded and highlighted. Measure them since soft wrapping, modified
 * pairs and gaps all change the line count.
 */
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onSettled,
  untrack,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import { equalBytes, type GitPatchRecord } from "@yas-run/core";
import type { FileDiff } from "./commitCache";
import {
  PATCH_CHUNK_BYTES,
  PATCH_SCROLL_RANGE as SCROLL_RANGE,
} from "./diff-render";
import { lineWrap } from "./editorPrefs";

// Reserve the same width for both sides, including empty line numbers.
// Each border-box includes 4px of padding on either side and room for a rule.
const GUTTER_INSET = 9;
export const patchGutter: JSX.CSSProperties = {
  "min-width": "var(--patch-gutter)",
  "flex-shrink": 0,
  "text-align": "right",
  padding: "0 4px",
  "font-variant-numeric": "tabular-nums",
  "user-select": "none",
};

interface Block {
  file: FileDiff;
  header?: Block;
  start: number;
  end: number;
  height: number;
  diffKey?: symbol;
}

interface PatchWindowProps {
  files: FileDiff[];
  cell: { w: number; h: number };
  split: boolean;
  collapsed?: ReadonlySet<FileDiff>;
  header?: (file: FileDiff) => JSX.Element;
  children: (file: FileDiff, rows: Accessor<GitPatchRecord[]>) => JSX.Element;
}

// Browsers clamp very tall CSS boxes. Map the physical scroll range to the
// full patch, then lay out visible rows at their natural size.
function scrollScale(total: number, height: number) {
  return total > SCROLL_RANGE ? (total - height) / (SCROLL_RANGE - height) : 1;
}

function blockAt(offsets: Float64Array, position: number) {
  let start = 0;
  let hi = offsets.length - 1;
  while (start < hi) {
    const mid = (start + hi) >>> 1;
    if (offsets[mid + 1] <= position) start = mid + 1;
    else hi = mid;
  }
  return start;
}

// Only the two blocks containing the viewport centre need row-level
// offsets. Recompute them on reflow instead of retaining a table per row.
function rowOffsets(block: Block, estimate: (row: GitPatchRecord) => number) {
  const offsets = new Float64Array(block.end - block.start + 1);
  for (let i = 0; i < offsets.length - 1; i++)
    offsets[i + 1] = offsets[i] + estimate(block.file.rows[block.start + i]);
  return offsets;
}

// Within one worktree file the new line number identifies each row,
// except for deletions, which only have an old line number.
export function diffRowKey(row: GitPatchRecord) {
  return row.kind === "row" ? row.newLine || -row.oldLine : row;
}

// A worktree insertion can renumber the entire suffix.
function sameLine(row: GitPatchRecord, next?: GitPatchRecord) {
  return (
    row === next ||
    (row.kind === "row" &&
      next?.kind === "row" &&
      !!row.oldLine === !!next.oldLine &&
      !!row.newLine === !!next.newLine &&
      equalBytes(row.oldText, next.oldText) &&
      equalBytes(row.newText, next.newText))
  );
}

function anchorRow(
  prev: GitPatchRecord[],
  rows: GitPatchRecord[],
  row: number,
) {
  const anchor = prev[row];
  if (rows[row] === anchor) return row;
  const retained = rows.indexOf(anchor);
  if (retained !== -1) return retained;
  const shifted = row + rows.length - prev.length;
  if (shifted !== row && sameLine(anchor, rows[shifted])) return shifted;
  if (anchor.kind !== "row" || sameLine(anchor, rows[row])) return row;

  // A single save can renumber the centre line and edit both ends of
  // the file. The net row count then gives the wrong displacement.
  // Require a neighbouring match and avoid jumping to repeated text.
  let found = -1;
  for (let i = 0; i < rows.length; i++) {
    if (!sameLine(anchor, rows[i])) continue;
    if (
      !(row > 0 && sameLine(prev[row - 1], rows[i - 1])) &&
      !(row + 1 < prev.length && sameLine(prev[row + 1], rows[i + 1]))
    )
      continue;
    if (found !== -1) return row;
    found = i;
  }
  return found === -1 ? row : found;
}

function sameBlock(block: Block, file: FileDiff, start: number, end: number) {
  if (
    block.end - block.start !== end - start ||
    block.file.newPath !== file.newPath
  )
    return false;
  for (let i = 0; i < end - start; i++)
    if (block.file.rows[block.start + i] !== file.rows[start + i]) return false;
  return true;
}

// A worktree edit can trim leading context while leaving the selected
// rows intact. Match visible blocks by shared rows so the inner keyed
// list can reconcile them even when the first row is gone.
function reuseDiffKeys(previous: Block[], next: Block[]) {
  const keys = new Map<GitPatchRecord, symbol>();
  const used = new Set(next.map((block) => block.diffKey));
  for (const block of previous) {
    if (!block.diffKey || used.has(block.diffKey)) continue;
    for (let i = block.start; i < block.end; i++)
      keys.set(block.file.rows[i], block.diffKey);
  }
  for (const block of next) {
    if (block.diffKey) continue;
    for (let i = block.start; i < block.end; i++) {
      const key = keys.get(block.file.rows[i]);
      if (key && !used.has(key)) {
        block.diffKey = key;
        used.add(key);
        break;
      }
    }
  }
}

export function patchWindow(
  offsets: Float64Array,
  top: number,
  height: number,
) {
  const count = offsets.length - 1;
  const total = offsets[count];
  const extent = Math.min(total, SCROLL_RANGE);
  const scroll = Math.max(0, Math.min(top, extent - height));
  // The commit message and viewport can have fractional heights even
  // when the browser rounds the scroll limit to whole CSS pixels. Don't
  // magnify a subpixel shortfall at End into several unreachable rows.
  const logical =
    total > extent && extent - height - scroll < 1
      ? total - height
      : scroll * scrollScale(total, height);
  const overscan = height;
  const start = blockAt(offsets, logical - overscan);
  let end = start;
  while (end < count && offsets[end] < logical + height + overscan) end++;
  // A single wrapped row can be taller than its share of the scroll range.
  // Its start must then move above the patch so its tail remains reachable.
  const before = scroll - (logical - offsets[start]);
  return { start, end, before, extent };
}

export function PatchWindow(props: PatchWindowProps) {
  let root!: HTMLDivElement;
  // The window already renders at its corrected position during reflow.
  // Invalidate it only for new scroll input or a browser clamp.
  let viewportTop = 0;
  const [scrollRevision, setScrollRevision] = createSignal(0);
  const [width, setWidth] = createSignal(0);
  const [height, setHeight] = createSignal(1);
  const [revision, setRevision] = createSignal(0);

  const observed = new WeakMap<Element, Block>();
  let frame: number | undefined;
  const measure = new ResizeObserver((entries) => {
    let changed = false;
    for (const entry of entries) {
      const block = observed.get(entry.target);
      const h = entry.contentRect.height;
      if (block && h > 0 && h !== block.height) {
        block.height = h;
        changed = true;
      }
    }
    // A height correction can mount another block at the same DOM depth.
    // Wait until the observer delivery cycle ends before observing it.
    if (changed && frame === undefined)
      frame = requestAnimationFrame(() => {
        frame = undefined;
        setRevision((n) => n + 1);
      });
  });
  onCleanup(() => {
    measure.disconnect();
    if (frame !== undefined) cancelAnimationFrame(frame);
  });

  let offset = 0;
  let restoreTop = false;
  function observeTop(scroll: HTMLElement) {
    // Keep the signed position while part of the commit message is visible.
    // Folding a file can put the scroll limit above the start of the patch.
    const measured = scroll.scrollTop - offset;
    if (viewportTop === measured) return;
    viewportTop = measured;
    setScrollRevision((n) => n + 1);
  }

  onSettled(() => {
    const scroll = root.parentElement!;
    const readTop = () => {
      // A taller viewport may clamp scrollTop to the old patch height
      // before ResizeObserver delivers the new dimensions. Keep the
      // pre-resize anchor until we can account for the new row heights.
      if (
        !restoreTop &&
        scroll.clientHeight &&
        (viewportTop <= 0 || scroll.clientHeight === untrack(height))
      )
        observeTop(scroll);
    };
    const resize = () => {
      // Hidden tabs report zero dimensions and scrollTop. Keep the last
      // visible layout so the restored scrollTop uses the same row heights.
      if (!scroll.clientHeight) return;
      const previousOffset = offset;
      offset =
        root.getBoundingClientRect().top -
        scroll.getBoundingClientRect().top +
        scroll.scrollTop;
      // The commit message above the patch can reflow independently.
      // Once it has scrolled away, preserve the patch-relative position.
      if (
        restoreTop ||
        (viewportTop > 0 && Math.abs(offset - previousOffset) >= 0.5)
      ) {
        scroll.scrollTop = offset + viewportTop;
        restoreTop = false;
      }
      readTop();
      setWidth(scroll.clientWidth);
      setHeight(scroll.clientHeight);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(scroll);
    if (root.previousElementSibling)
      observer.observe(root.previousElementSibling);
    scroll.addEventListener("scroll", readTop, { passive: true });
    resize();
    return () => {
      observer.disconnect();
      scroll.removeEventListener("scroll", readTop);
    };
  });

  const digits = createMemo(() => {
    let largest = 0;
    for (const file of props.files)
      for (const row of file.rows)
        if (row.kind === "row")
          largest = Math.max(largest, row.oldLine, row.newLine);
    return String(largest).length;
  });
  const columns = createMemo(() => {
    const split = props.split;
    if (!width()) return 80;
    const { w } = props.cell;
    // Keep the usual allowance unless wider gutters need more space.
    // Split text columns have 24px of padding and a 1px separator.
    const extra = Math.max(112, 2 * (digits() * w + GUTTER_INSET) + 25);
    return Math.max(1, Math.floor((width() - extra) / w / (split ? 2 : 1)));
  });
  const maxLines = () => Math.floor(SCROLL_RANGE / props.cell.h);
  const estimateRow = createMemo(() => {
    const limit = maxLines();
    const split = props.split;
    // Without soft wrap, chunks stay on one line up to the CSS width limit.
    const cols = lineWrap() ? columns() : SCROLL_RANGE / props.cell.w;
    const lines = (length: number) =>
      Math.min(limit, Math.max(1, Math.ceil(length / cols)));
    return (r: GitPatchRecord) => {
      if (r.kind !== "row") return r.kind === "gap" ? 1 : 0;
      const before = r.oldText.length;
      const after = r.newText.length;
      // Modified pairs occupy two lines in unified mode. Use the cheap
      // indicators here so only visible rows need a byte comparison.
      if (
        !split &&
        r.oldLine &&
        r.newLine &&
        (before !== after || r.oldSpans.length || r.newSpans.length)
      )
        return lines(before) + lines(after);
      return lines(Math.max(before, after));
    };
  });
  const allBlocks = createMemo<{
    list: Block[];
    estimate: ReturnType<typeof estimateRow>;
  }>((prev) => {
    const { h } = props.cell;
    const estimate = estimateRow();
    const result: Block[] = [];
    // YasDiff retains unchanged records even when an earlier hunk shifts
    // both the block and the row indices. Match by the first record.
    const previous = new Map<GitPatchRecord, Block>();
    if (!props.header && prev?.estimate === estimate)
      for (const block of prev.list)
        previous.set(block.file.rows[block.start], block);
    for (const file of props.files) {
      const header = props.header
        ? { file, start: 0, end: 0, height: h }
        : undefined;
      if (header) result.push(header);
      for (let start = 0; start < file.rows.length; ) {
        // A worktree patch includes its wire header. Only a visible row
        // can identify the first block when a hunk is inserted above it.
        const first = file.rows[start];
        if (first.kind !== "row" && first.kind !== "gap") {
          start++;
          continue;
        }
        let end = start;
        let lines = 0;
        // Group by estimated screen lines so a wide minified row can occupy
        // a block by itself. Estimates are replaced as blocks enter the DOM.
        while (end < file.rows.length && lines < 64) {
          const row = file.rows[end];
          const rowLines = estimate(row);
          // Keep huge rows separate even with wrapping off. They then
          // retain their horizontal scroll and selection across edits to
          // neighbouring rows and don't get decoded again with each edit.
          const isolate =
            rowLines >= 64 ||
            (row.kind === "row" &&
              Math.max(row.oldText.length, row.newText.length) >
                PATCH_CHUNK_BYTES);
          // An insertion or deletion rarely spans exactly 64 lines. Stop
          // at the next intact block instead of regrouping the whole suffix.
          // Keep short blocks at the ends too: a lone hunk becomes the
          // last block when a new one appears above it. Let short interior
          // blocks merge so tiny edits don't accumulate one block per row.
          const prior = previous.get(row);
          if (
            end > start &&
            (isolate ||
              (prior &&
                (prior === prev?.list[0] ||
                  prior === prev?.list.at(-1) ||
                  prior.height >= 32 * h)))
          )
            break;
          lines += rowLines;
          end++;
          if (isolate) break;
        }
        if (lines) {
          const prior = previous.get(first);
          if (prior && sameBlock(prior, file, start, end)) {
            // Keep the DOM, measured height and anchor on the same records.
            // Replace the file and indices together to release the old patch.
            previous.delete(first);
            prior.file = file;
            prior.start = start;
            prior.end = end;
            result.push(prior);
          } else result.push({ file, header, start, end, height: h * lines });
        }
        start = end;
      }
    }
    return { list: result, estimate };
  });
  // Keep the measurements above a toggled file. Re-estimating those blocks
  // can move its header far from the position the user clicked.
  const blocks = createMemo(() => {
    const { list } = allBlocks();
    const hidden = props.collapsed;
    return hidden?.size
      ? list.filter((b) => b.end === 0 || !hidden.has(b.file))
      : list;
  });
  const offsets = createMemo(() => {
    revision();
    const list = blocks();
    const result = new Float64Array(list.length + 1);
    for (let i = 0; i < list.length; i++)
      result[i + 1] = result[i] + list[i].height;
    return result;
  });
  // A worktree refresh replaces the single file object even for a
  // one-row edit. Commit files have stable identities across reflow.
  const fileKey = (file?: FileDiff) => (props.header ? file : file?.newPath);
  const layout = createMemo(() => ({
    list: blocks(),
    estimate: estimateRow(),
    collapsed: props.collapsed,
    offsets: offsets(),
    viewport: height(),
  }));
  type Layout = ReturnType<typeof layout>;
  // Compute the window at its new position before reconciling the DOM.
  // An edit can shift a block beyond the overscan. Rendering once at the
  // old scrollTop would unmount it before the scroll correction runs.
  const position = createMemo<{
    layout: Layout;
    top: number;
    adjust: boolean;
    toggled?: { index: number; y: number };
  }>((prior) => {
    const current = layout();
    scrollRevision();
    const scrollTop = viewportTop;
    // Keep the clicked header anchored through measurements of newly
    // exposed rows. Drop it on user scroll or reflow. The browser may
    // round a programmatic scroll to a whole pixel.
    let toggled =
      prior?.layout.list === current.list &&
      prior.layout.viewport === current.viewport &&
      Math.abs(prior.top - scrollTop) < 1
        ? prior.toggled
        : undefined;
    function anchoredTop(prev: Layout) {
      const { list, offsets, collapsed, estimate, viewport } = current;
      if (scrollTop <= 0 && collapsed === prev.collapsed && !toggled) return;
      if (fileKey(list[0]?.file) !== fileKey(prev.list[0]?.file)) return;
      const total = offsets.at(-1)!;
      const previous = prev.offsets.at(-1)!;
      // Scroll compression applies only inside the patch.
      let logical =
        scrollTop <= 0
          ? scrollTop
          : scrollTop * scrollScale(previous, prev.viewport);
      if (collapsed !== prev.collapsed) {
        const wasCollapsed = prev.collapsed;
        if (!collapsed || !wasCollapsed) return;
        // A sticky header may be thousands of lines above its visible
        // position. Keep it under the pointer when its rows disappear,
        // even when folding changes the physical scroll scale.
        const index = list.findIndex(
          (b) =>
            b.end === 0 && collapsed.has(b.file) !== wasCollapsed.has(b.file),
        );
        if (index < 0 || list[index] !== prev.list[index]) return;
        if (wasCollapsed.has(list[index].file)) {
          // A collapsed header can sit flush with the bottom. Expose one
          // line below it, leaving the header in place if there's room.
          const minimum = Math.min(
            offsets[index],
            offsets[index + 1] + props.cell.h - viewport,
          );
          if (logical < minimum) {
            toggled = { index, y: offsets[index] - minimum };
            const target =
              minimum <= 0 ? minimum : minimum / scrollScale(total, viewport);
            return Math.ceil(offset + target) - offset;
          }
        }
        logical = Math.min(logical, offsets[index]);
        toggled = { index, y: offsets[index] - logical };
      } else if (toggled) {
        logical = offsets[toggled.index] - toggled.y;
      } else if (
        Math.min(previous, SCROLL_RANGE) - scrollTop <=
        prev.viewport + 1
      ) {
        // Only follow the bottom if the user was there before reflow.
        logical = total - viewport;
      } else {
        // A newly measured block can grow both above and within the
        // viewport. Keep the centre at the same fraction of that block.
        const centre = logical + prev.viewport / 2;
        let index = blockAt(prev.offsets, centre);
        const old = prev.list[index];
        if (!old) return;
        const oldHeight = prev.offsets[index + 1] - prev.offsets[index];
        let fraction = (centre - prev.offsets[index]) / oldHeight;
        if (list !== prev.list) {
          // Map through the centre row, preserving the position within
          // it. A single wrapped row can span almost the whole block.
          let row = old.start;
          if (old.end) {
            const lines = rowOffsets(old, prev.estimate);
            const position = fraction * lines.at(-1)!;
            const i = blockAt(lines, position);
            row += i;
            fraction = (position - lines[i]) / (lines[i + 1] - lines[i]);
            if (!props.header)
              row = anchorRow(old.file.rows, list[0].file.rows, row);
          }
          index = list.findIndex(
            (b) =>
              fileKey(b.file) === fileKey(old.file) &&
              (old.end === 0 ? b.end === 0 : b.start <= row && row < b.end),
          );
          if (index < 0) return;
          const block = list[index];
          if (block.end) {
            const lines = rowOffsets(block, estimate);
            const i = row - block.start;
            fraction =
              (lines[i] + fraction * (lines[i + 1] - lines[i])) / lines.at(-1)!;
          }
        }
        logical = offsets[index] + fraction * list[index].height - viewport / 2;
      }
      // Folding the last file can leave less than a viewport below its
      // header. Anchor to the new bottom before applying scroll compression.
      const target = Math.min(logical, total - viewport);
      const next =
        target > 0
          ? target / scrollScale(total, viewport)
          : Math.max(toggled ? -offset : 0, target);
      if (viewport === prev.viewport && Math.abs(next - scrollTop) < 0.5)
        return;
      return next;
    }
    const next =
      prior && current !== prior.layout ? anchoredTop(prior.layout) : undefined;
    return {
      layout: current,
      top: next ?? scrollTop,
      adjust: next !== undefined,
      toggled,
    };
  });
  createEffect(position, ({ top: next, adjust }) => {
    if (!adjust) return;
    const scroll = root.parentElement!;
    viewportTop = next;
    // A shared preference like soft wrap can still change in another
    // tab. The browser ignores scroll writes while this one is hidden.
    if (!scroll.clientHeight) {
      restoreTop = true;
      return;
    }
    scroll.scrollTop = offset + next;
    observeTop(scroll);
  });
  const visible = createMemo<{
    list: Block[];
    items: Block[];
    before: number;
    extent: number;
  }>((prev) => {
    const {
      layout: { list, offsets, viewport },
      top,
    } = position();
    const { start, end, before, extent } = patchWindow(offsets, top, viewport);
    const items = list.slice(start, end);
    if (!props.header) {
      if (prev && prev.list !== list) reuseDiffKeys(prev.items, items);
      for (const block of items) block.diffKey ??= Symbol();
    }
    const header = items[0]?.header;
    if (header) items.unshift(header);
    return { list, items, before: before - (header?.height ?? 0), extent };
  });

  return (
    <div
      ref={root}
      data-patch=""
      style={{
        // Keep the signed spacer margin inside a fixed scroll range. Clip
        // excess rows without becoming a scroll container for sticky headers.
        display: "flow-root",
        // In very narrow split panes let the parent scroll horizontally
        // before the gutters squeeze either text column down to zero.
        "min-width": "calc(2 * max(40px, var(--patch-gutter)) + 25px + 2ch)",
        height: `${visible().extent}px`,
        overflow: "clip",
        // Anchoring any retained row would undo the scroll mapping above.
        "overflow-anchor": "none",
        "--patch-gutter": `calc(${digits()}ch + ${GUTTER_INSET}px)`,
        "--patch-columns": String(columns()),
        "--patch-max-lines": String(maxLines()),
      }}
    >
      <div style={{ "margin-bottom": `${visible().before}px` }} />
      <For
        each={visible().items}
        keyed={(block) =>
          !props.header
            ? block.diffKey!
            : block.end === block.start + 1
              ? block.file.rows[block.start]
              : block
        }
      >
        {(current) => {
          // A resize replaces layout blocks, but an isolated row keeps its
          // content. Decode it once and preserve its selection. Observe the
          // same element again so the new estimate gets corrected even if
          // the rendered height did not change.
          const header = untrack(current).end === 0;
          // Worktree edits can replace some records in a retained block.
          // Reconcile those rows without remounting their neighbours.
          const rows = createMemo<GitPatchRecord[]>((prev) => {
            const { file, start, end } = current();
            if (
              prev?.length === end - start &&
              prev.every((row, i) => row === file.rows[start + i])
            )
              return prev;
            return file.rows.slice(start, end);
          });
          let el!: HTMLDivElement;
          createEffect(current, (layout) => {
            observed.set(el, layout);
            measure.observe(el);
            return () => measure.unobserve(el);
          });
          return (
            <div
              ref={el}
              style={
                header
                  ? { position: "sticky", top: 0, "z-index": 1 }
                  : undefined
              }
            >
              {header
                ? props.header!(untrack(current).file)
                : props.children(untrack(current).file, rows)}
            </div>
          );
        }}
      </For>
    </div>
  );
}
