/**
 * Shared hunk-line renderer for the diff and commit views. Merges syntax
 * foreground (`colors`, per-char from {@link lineColors}) with the intraline
 * change background (`spans`, byte offsets), emitting runs of same
 * (color, changed) so a token that's only partly changed still colours right.
 */

import {
  equalBytes,
  type GitPatchRecord,
  YAS_GIT_PATCH_FILE_BINARY,
  YAS_GIT_PATCH_FILE_FILTERED,
} from "@yas-run/core";
import type { JSX } from "@solidjs/web";
import { createMemo, onSettled } from "solid-js";
import { t } from "../i18n";
import { LINE_COLOR_MAX_CHARS } from "./diff-highlight";
import { lineWrap } from "./editorPrefs";

/** A file header with no rows still represents a change. */
export function fileOnlyLabel(flags = 0): string {
  if (flags & YAS_GIT_PATCH_FILE_BINARY) return t("diff.binaryFile");
  if (flags & YAS_GIT_PATCH_FILE_FILTERED) return t("diff.filteredFile");
  return t("diff.noTextChanges");
}

/** One line of the unified (single-column) view. */
export type UnifiedEntry =
  | { kind: "gap" }
  | {
      kind: "line";
      sign: " " | "-" | "+";
      oldLine: number;
      newLine: number;
      text: Uint8Array;
      spans: Array<[number, number]>;
    };

/** Expand a visible aligned pair into a deletion followed by an addition.
 * Context, single-sided changes and gaps still occupy one line each. */
export function unifiedFor(row: GitPatchRecord): UnifiedEntry[] {
  if (row.kind === "gap") return [{ kind: "gap" }];
  if (row.kind !== "row") return [];
  const { oldLine, newLine, oldText, newText, oldSpans, newSpans } = row;
  if (
    oldLine &&
    newLine &&
    !oldSpans.length &&
    !newSpans.length &&
    equalBytes(oldText, newText)
  )
    return [
      { kind: "line", sign: " ", oldLine, newLine, text: newText, spans: [] },
    ];
  const lines: UnifiedEntry[] = [];
  if (oldLine)
    lines.push({
      kind: "line",
      sign: "-",
      oldLine,
      newLine: 0,
      text: oldText,
      spans: oldSpans,
    });
  if (newLine)
    lines.push({
      kind: "line",
      sign: "+",
      oldLine: 0,
      newLine,
      text: newText,
      spans: newSpans,
    });
  return lines;
}

const dec = new TextDecoder();

export type PatchLine = Extract<
  GitPatchRecord | UnifiedEntry,
  { kind: "row" | "line" }
>;

/** Match the clicked gutter's text and line number in the live file.
 * A blank gutter on an addition or deletion opens its populated side. */
export function patchLineReveal(row: PatchLine, side: "old" | "new") {
  const old = side === "old" ? row.oldLine !== 0 : row.newLine === 0;
  const bytes =
    row.kind === "line" ? row.text : old ? row.oldText : row.newText;
  return {
    line: old ? row.oldLine : row.newLine,
    text: dec.decode(bytes).replace(/[\r\n]+$/, ""),
  };
}

// A single multi-MiB text node exceeds browser line layout limits even with
// soft wrapping. Give the browser small, independently laid out runs. Inline
// boxes preserve the original text when selecting across their boundaries.
export const PATCH_CHUNK_BYTES = 8192;

// Stay below browser layout limits in both dimensions.
export const PATCH_SCROLL_RANGE = 8_000_000;

// Git compares bytes and can mark just one byte of a multibyte character.
// Include the whole character. Bound the scan even for malformed UTF-8.
function charStart(bytes: Uint8Array, at: number): number {
  let i = at;
  while (i > 0 && at - i < 3 && (bytes[i] & 0xc0) === 0x80) i--;
  if (i === at) return at;
  const lead = bytes[i];
  if (lead < 0xc2 || lead > 0xf4) return at;
  const size = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  return at - i < size ? i : at;
}

// Convert sorted wire spans to runs in one pass. Carry partial characters
// over layout chunk boundaries and decode each byte just once.
function* textRuns(
  bytes: Uint8Array,
  spans: Array<[number, number]>,
  nextChunk?: (offset: number) => number,
) {
  const decoder = new TextDecoder();
  let offset = 0;
  let chunkEnd = nextChunk?.(0) ?? bytes.length;
  function* emit(end: number, changed: boolean) {
    while (offset < end) {
      const next = Math.min(end, chunkEnd);
      const text = decoder.decode(bytes.subarray(offset, next), {
        stream: next < bytes.length,
      });
      offset = next;
      yield { text, changed, last: next === chunkEnd };
      if (nextChunk && next === chunkEnd && next < bytes.length)
        chunkEnd = nextChunk(next);
    }
  }
  for (const [start, length] of spans) {
    let end = start + length;
    while (charStart(bytes, end) < end) end++;
    yield* emit(charStart(bytes, start), false);
    yield* emit(end, true);
  }
  yield* emit(bytes.length, false);
}

// Each inline block starts its own tab stops. Highlight spans within
// the same block continue from the preceding text's column.
const TAB_SIZE = 8;
function advanceColumns(column: number, text: string) {
  let start = 0;
  for (let i = text.indexOf("\t"); i !== -1; i = text.indexOf("\t", start)) {
    column += i - start;
    column += TAB_SIZE - (column % TAB_SIZE);
    start = i + 1;
  }
  return column + text.length - start;
}

// Inline blocks reset tab stops. If another tab follows, end the
// unwrapped chunk on a stop. Count UTF-16 units like advanceColumns,
// without decoding the bytes twice or splitting a UTF-8 character.
function unwrappedChunkEnd(bytes: Uint8Array, offset: number, lastTab: number) {
  const end = charStart(
    bytes,
    Math.min(offset + PATCH_CHUNK_BYTES, bytes.length),
  );
  if (end > lastTab) return end;
  let stop = offset + bytes.subarray(offset, end).lastIndexOf(9) + 1;
  let columns = 0;
  for (let i = stop; i < end; i++) {
    if ((bytes[i] & 0xc0) === 0x80) continue;
    if (columns % TAB_SIZE === 0) stop = i;
    columns += bytes[i] >= 0xf0 ? 2 : 1;
  }
  return columns % TAB_SIZE && stop > offset ? stop : end;
}

// With break-spaces, a tab can take eight columns and force a line
// break in a narrow pane. Thousands of such breaks in a single inline
// box can stall layout. Charge their full width to the chunk budget.
function wrappedChunkEnd(bytes: Uint8Array, offset: number) {
  const end = Math.min(offset + PATCH_CHUNK_BYTES, bytes.length);
  const chunk = bytes.subarray(offset, end);
  let limit = PATCH_CHUNK_BYTES;
  for (
    let i = chunk.indexOf(9);
    i >= 0 && i < limit;
    i = chunk.indexOf(9, i + 1)
  )
    limit = Math.max(i + 1, limit - (TAB_SIZE - 1));
  return Math.min(end, offset + limit);
}

function renderLongLine(
  bytes: Uint8Array,
  spans: Array<[number, number]>,
  changedBg: () => string,
  colors: (string | null)[] = [],
): JSX.Element {
  const wrap = lineWrap();
  let strip!: HTMLSpanElement;
  if (!wrap)
    onSettled(() => {
      // Wide glyphs can still exceed the intrinsic width. Follow the
      // right edge across layout corrections only if the user was there.
      const line = strip.parentElement!;
      let width = 0;
      const observer = new ResizeObserver(([entry]) => {
        const next = entry.contentRect.width;
        if (!next) return;
        if (
          width &&
          next > width &&
          line.scrollLeft > 0 &&
          line.scrollLeft + line.clientWidth >= width - 1
        )
          line.scrollLeft = next - line.clientWidth;
        width = next;
      });
      observer.observe(strip);
      return () => observer.disconnect();
    });
  const chunks: JSX.Element[] = [];
  let parts: JSX.Element[] = [];
  let length = 0;
  let columns = 0;
  let colorOffset = 0;
  const lastTab = wrap ? -1 : bytes.lastIndexOf(9);
  for (const { text, changed, last } of textRuns(bytes, spans, (offset) =>
    wrap
      ? wrappedChunkEnd(bytes, offset)
      : unwrappedChunkEnd(bytes, offset, lastTab),
  )) {
    length = advanceColumns(length, text);
    appendRun(
      parts,
      text,
      changed ? "var(--patch-highlight)" : undefined,
      colors,
      colorOffset,
    );
    colorOffset += text.length;
    if (!last) continue;
    const estimate = wrap
      ? `calc(1lh + ${length}lh / max(var(--patch-columns, 80), var(--min-columns)))`
      : "1lh";
    chunks.push(
      <span
        style={{
          display: "inline-block",
          "vertical-align": "top",
          "content-visibility": "auto",
          "contain-intrinsic-size": `auto ${length}ch auto ${estimate}`,
          width: wrap ? "100%" : undefined,
          "min-width": wrap ? "calc(var(--min-columns) * 1ch)" : undefined,
          "white-space": wrap ? "break-spaces" : "pre",
          "tab-size": TAB_SIZE,
        }}
      >
        {parts}
      </span>,
    );
    parts = [];
    columns += length;
    length = 0;
  }
  return (
    <span
      style={{
        display: "block",
        "--patch-highlight": changedBg(),
        "white-space": "normal",
        // A single row can itself exceed the browser's maximum box height.
        // In that case wrap into a wider, horizontally scrollable column.
        // Reserve a partial line per chunk. Going wider than a full
        // chunk cannot reduce the number of lines any further.
        "--min-columns": `min(${PATCH_CHUNK_BYTES}, 1 + ${Math.max(bytes.length, columns)} / max(1, var(--patch-max-lines, ${bytes.length}) - ${chunks.length}))`,
        "overflow-x": "auto",
      }}
    >
      {wrap ? (
        chunks
      ) : (
        // Size the line to its contents so chunks stay side by side. Only
        // break between them when the line would exceed the layout limit.
        <span
          ref={strip}
          style={{
            display: "block",
            width: "max-content",
            "max-width": `${PATCH_SCROLL_RANGE}px`,
          }}
        >
          {chunks}
        </span>
      )}
    </span>
  );
}

export function renderHunkText(
  bytes: Uint8Array,
  spans: Array<[number, number]>,
  changedBg: () => string,
  colorize: (text: Uint8Array) => (string | null)[],
): JSX.Element {
  if (bytes.length <= LINE_COLOR_MAX_CHARS)
    return renderShortLine(bytes, spans, changedBg(), colorize(bytes));
  // A multibyte line may still fit the parser's character budget. When
  // it doesn't, resolving its grammar or changing the palette should
  // leave the chunks, horizontal scroll and selection intact.
  const colors = createMemo(() => {
    const result = colorize(bytes);
    return result.length ? result : null;
  });
  return (
    <>
      {colors()
        ? renderShortLine(bytes, spans, changedBg(), colors()!)
        : renderLongLine(bytes, spans, changedBg)}
    </>
  );
}

function renderShortLine(
  bytes: Uint8Array,
  spans: Array<[number, number]>,
  changedBg: string,
  colors: (string | null)[],
): JSX.Element {
  // A line below the parser limit can still have thousands of wrapped
  // tabs. Bound each layout pass just as for oversized plain text.
  if (bytes.length > PATCH_CHUNK_BYTES / TAB_SIZE) {
    let count = 0;
    for (let i = bytes.indexOf(9); i >= 0; i = bytes.indexOf(9, i + 1)) {
      if (++count * TAB_SIZE <= PATCH_CHUNK_BYTES) continue;
      if (lineWrap())
        return renderLongLine(bytes, spans, () => changedBg, colors);
      break;
    }
  }
  if (!spans.length && !colors.length) return <>{dec.decode(bytes)}</>;
  // Added and deleted plain-text lines have one span covering the whole
  // line. Avoid allocating and scanning a flag for every character.
  if (
    !colors.length &&
    spans.length === 1 &&
    spans[0][0] === 0 &&
    spans[0][1] === bytes.length
  )
    return <span style={{ background: changedBg }}>{dec.decode(bytes)}</span>;
  const parts: JSX.Element[] = [];
  let offset = 0;
  for (const { text, changed } of textRuns(bytes, spans)) {
    appendRun(parts, text, changed ? changedBg : undefined, colors, offset);
    offset += text.length;
  }
  return <>{parts}</>;
}

function appendRun(
  parts: JSX.Element[],
  text: string,
  background: string | undefined,
  colors: (string | null)[],
  offset: number,
) {
  for (let i = 0; i < text.length; ) {
    const color = colors[offset + i] ?? null;
    let j = colors.length ? i + 1 : text.length;
    while (j < text.length && (colors[offset + j] ?? null) === color) j++;
    const seg = text.slice(i, j);
    if (!color && !background) {
      parts.push(seg);
    } else {
      parts.push(
        <span
          style={{
            color: color ?? undefined,
            background,
            // Square corners. A change span is a region of the file, and the
            // rows of one edit have to read as one block — a 2px radius drew
            // a notch between every pair of vertically adjacent spans. The
            // inline background already covers the row's full height, so
            // nothing else is needed to make them meet.
          }}
        >
          {seg}
        </span>,
      );
    }
    i = j;
  }
}
