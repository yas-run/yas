import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { FileDiff } from "../ide/commitCache";
import { setLineWrap } from "../ide/editorPrefs";
import { PatchWindow, patchWindow } from "../ide/PatchWindow";

function mockMeasurements() {
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    frame = fn;
    return 1;
  });
  const observers = new Map<Element, ResizeObserverCallback>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(el: Element) {
        observers.set(el, this.callback);
      }
      unobserve(el: Element) {
        observers.delete(el);
      }
      disconnect() {}
    },
  );
  return (target: Element, height: number) => {
    observers.get(target)!(
      [{ target, contentRect: { height } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    const run = frame;
    frame = undefined;
    run?.(0);
    flush();
  };
}

describe("patch window", () => {
  it("uses measured heights and keeps space for rows outside the viewport", () => {
    const offsets = Float64Array.of(0, 20, 200, 300, 360, 700, 1600);
    expect(patchWindow(offsets, 300, 100)).toEqual({
      start: 2,
      end: 5,
      before: 200,
      extent: 1600,
    });
    expect(patchWindow(offsets, 2000, 100)).toEqual({
      start: 5,
      end: 6,
      before: 700,
      extent: 1600,
    });
  });

  it("keeps all rows reachable when the patch exceeds browser layout dimensions", () => {
    const offsets = Float64Array.from({ length: 100_001 }, (_, i) => i * 1000);
    const height = 800;
    const first = patchWindow(offsets, 0, height);
    expect(first.start).toBe(0);
    const { extent } = first;
    expect(extent).toBeLessThan(offsets.at(-1)!);
    const middle = patchWindow(offsets, (extent - height) / 2, height);
    expect(middle.start).toBeLessThan(50_000);
    expect(middle.end).toBeGreaterThan(50_000);
    expect(middle.extent).toBe(extent);
    const last = patchWindow(offsets, extent - height, height);
    expect(last.end).toBe(100_000);
    expect(last.before + offsets[last.end] - offsets[last.start]).toBeCloseTo(
      extent,
    );
  });

  it("reveals the last row when the browser rounds down the scroll limit", () => {
    // At End the commit message is 100.375px tall, but the browser can
    // scroll only 100px beyond the patch's own physical scroll range.
    const offsets = Float64Array.from({ length: 101 }, (_, i) => i * 8_000_000);
    const height = 400;
    const { extent } = patchWindow(offsets, 0, height);
    const top = extent - height - 0.375;
    const last = patchWindow(offsets, top, height);
    expect(last.end).toBe(100);
    expect(last.before + offsets[last.end] - offsets[last.start]).toBeCloseTo(
      top + height,
    );
  });

  it("shows the tail of a wrapped row before moving to the next row", () => {
    const offsets = Float64Array.of(0, 6_000_000, 12_000_000);
    const height = 400;
    const { extent } = patchWindow(offsets, 0, height);
    const top = (extent - height) / 2;
    const middle = patchWindow(offsets, top, height);
    expect(middle.start).toBe(0);
    expect(middle.end).toBe(2);
    // Both rows are mounted. Their boundary must be in the viewport,
    // even though the first row starts above the physical scroll range.
    expect(middle.before + offsets[1] - top).toBeCloseTo(height / 2);
    expect(middle.extent).toBe(extent);
  });

  it.each([16, 100])(
    "keeps a toggled sticky file header visible at a cell height of %i",
    (h) => {
      const measure = mockMeasurements();
      const scroll = document.createElement("div");
      const height = 400;
      Object.defineProperty(scroll, "clientHeight", { value: height });
      const row = { kind: "gap" as const, oldLine: 1, newLine: 1 };
      const rows = Array.from({ length: 32_000 }, () => row);
      const files = ["a", "b", "c"].map((path) => ({
        oldPath: path,
        newPath: path,
        rows,
      }));
      const [collapsed, setCollapsed] = createSignal(new Set<FileDiff>());
      const dispose = render(
        () =>
          PatchWindow({
            files,
            cell: { w: 8, h },
            split: false,
            get collapsed() {
              return collapsed();
            },
            header: (file) => file.newPath,
            children: (file) => file.newPath + " rows",
          }),
        scroll,
      );
      try {
        flush();
        const fileHeight = (rows.length + 1) * h;
        // For the taller cells, collapsing b uncompresses the scroll range.
        const scale = (total: number) =>
          (Math.min(total, 8_000_000) - height) / (total - height);
        scroll.scrollTop = 1.5 * fileHeight * scale(3 * fileHeight);
        scroll.dispatchEvent(new Event("scroll"));
        flush();
        expect(scroll.textContent).toContain("b");
        setCollapsed(new Set([files[1]]));
        flush();
        expect(scroll.scrollTop).toBeCloseTo(fileHeight);
        expect(scroll.textContent).toContain("b");
        // The last block in a only just mounted above the collapsed b.
        // Don't let its wrapped rows push b back out of view.
        const preceding = [
          ...scroll.querySelectorAll("[data-patch] > div"),
        ].find((el) => el.textContent === "a rows")!;
        measure(preceding, 2 * 64 * h);
        const adjusted = fileHeight + 64 * h;
        expect(scroll.scrollTop).toBeCloseTo(adjusted);
        expect(scroll.textContent).toContain("b");
        // The newly revealed c starts with wrapped tabs. Anchoring to
        // the viewport centre inside c would scroll b out of sight.
        const following = [
          ...scroll.querySelectorAll("[data-patch] > div"),
        ].find((el) => el.textContent === "c rows")!;
        measure(following, 5 * 64 * h);
        expect(scroll.scrollTop).toBeCloseTo(adjusted);
        measure(following, 64 * h);
        setCollapsed(new Set<FileDiff>());
        flush();
        expect(scroll.scrollTop).toBeCloseTo(
          adjusted * scale(2 * fileHeight + adjusted),
        );
        expect(scroll.textContent).toContain("b");

        // Folding the last file at End must land at the new bottom
        // without waiting for a browser scroll event to clamp it.
        scroll.scrollTop =
          Math.min(2 * fileHeight + adjusted, 8_000_000) - height;
        scroll.dispatchEvent(new Event("scroll"));
        flush();
        setCollapsed(new Set([files[2]]));
        flush();
        const headerBottom = adjusted + fileHeight + h;
        expect(scroll.scrollTop).toBe(headerBottom - height);
        // On expansion leave exactly one line of its contents in view.
        setCollapsed(new Set<FileDiff>());
        flush();
        const firstLine =
          (headerBottom + h - height) * scale(2 * fileHeight + adjusted);
        expect(scroll.scrollTop).toBe(Math.ceil(firstLine));
        expect(scroll.textContent).toContain("c rows");
      } finally {
        dispose();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([0, 260])(
    "keeps the last folded header visible as a short patch grows below a %ipx message",
    (messageHeight) => {
      const measure = mockMeasurements();
      const scroll = document.createElement("div");
      const height = 400;
      let width = 112 + 160 * 8;
      Object.defineProperties(scroll, {
        clientHeight: { value: height },
        clientWidth: { get: () => width },
      });
      const row = {
        kind: "row" as const,
        oldLine: 0,
        newLine: 1,
        oldText: new Uint8Array(),
        newText: new Uint8Array(40).fill(9),
        oldSpans: [],
        newSpans: [],
      };
      const files = [10, 640].map((length, i) => ({
        oldPath: String(i),
        newPath: String(i),
        rows: Array.from({ length }, () => row),
      }));
      const [collapsed, setCollapsed] = createSignal(new Set<FileDiff>());
      const dispose = render(
        () =>
          PatchWindow({
            files,
            cell: { w: 8, h: 20 },
            split: false,
            get collapsed() {
              return collapsed();
            },
            header: (file) => file.newPath,
            children: (file) => file.newPath + " rows",
          }),
        scroll,
      );
      try {
        flush();
        const patch = scroll.querySelector<HTMLElement>("[data-patch]")!;
        patch.getBoundingClientRect = () =>
          new DOMRect(0, messageHeight - scroll.scrollTop);
        const end = () =>
          messageHeight + parseFloat(patch.style.height) - height;
        const preceding = () =>
          [...patch.children].find((el) => el.textContent === "0 rows")!;
        measure(scroll, height);
        measure(preceding(), 2 * 10 * 20);
        scroll.scrollTop = end();
        scroll.dispatchEvent(new Event("scroll"));
        flush();
        // Resizing at End leaves the first file offscreen and unmeasured.
        width = 112 + 80 * 8;
        measure(scroll, height);
        expect(preceding()).toBeUndefined();
        setCollapsed(new Set([files[1]]));
        flush();
        // Both headers and the estimated rows fit in the viewport. The
        // tabs wrap to four lines each when the first file mounts again.
        expect(scroll.scrollTop).toBe(Math.max(0, end()));
        measure(preceding(), 4 * 10 * 20);
        expect(scroll.scrollTop).toBe(end());
        expect(scroll.textContent).toContain("1");
      } finally {
        dispose();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([280, 160])(
    "reveals expanded rows below a visible %ipx message",
    (messageHeight) => {
      const measure = mockMeasurements();
      const scroll = document.createElement("div");
      Object.defineProperty(scroll, "clientHeight", { value: 400 });
      const message = document.createElement("div");
      scroll.append(message);
      const row = { kind: "gap" as const, oldLine: 1, newLine: 1 };
      const files = ["a", "b"].map((path) => ({
        oldPath: path,
        newPath: path,
        rows: Array.from({ length: 4 }, () => row),
      }));
      const [collapsed, setCollapsed] = createSignal(
        new Set<FileDiff>([files[1]]),
      );
      const dispose = render(
        () =>
          PatchWindow({
            files,
            cell: { w: 8, h: 20 },
            split: false,
            get collapsed() {
              return collapsed();
            },
            header: (file) => file.newPath,
            children: (file) => file.newPath + " rows",
          }),
        scroll,
      );
      try {
        flush();
        const patch = scroll.querySelector<HTMLElement>("[data-patch]")!;
        patch.getBoundingClientRect = () =>
          new DOMRect(0, messageHeight - scroll.scrollTop);
        measure(message, messageHeight);
        setCollapsed(new Set<FileDiff>());
        flush();
        // Two headers and four rows occupy 120px before b's first row.
        expect(scroll.scrollTop).toBe(Math.max(0, messageHeight + 140 - 400));
      } finally {
        dispose();
        vi.unstubAllGlobals();
      }
    },
  );

  it("keeps the last row visible when measuring a taller final block after End", () => {
    const measure = mockMeasurements();
    const scroll = document.createElement("div");
    Object.defineProperty(scroll, "clientHeight", { value: 400 });
    const row = { kind: "gap" as const, oldLine: 1, newLine: 1 };
    const rows = Array.from({ length: 640 }, () => row);
    const dispose = render(
      () =>
        PatchWindow({
          files: [{ newPath: "a", oldPath: "a", rows }],
          cell: { w: 8, h: 16 },
          split: false,
          children: () => "rows",
        }),
      scroll,
    );
    try {
      flush();
      const patch = scroll.querySelector<HTMLElement>("[data-patch]")!;
      // A modified pair occupies two lines in a unified diff.
      const measureLast = () => measure(patch.lastElementChild!, 2 * 64 * 16);
      measureLast();
      expect(scroll.scrollTop).toBe(0);
      scroll.scrollTop = parseFloat(patch.style.height) - scroll.clientHeight;
      scroll.dispatchEvent(new Event("scroll"));
      flush();
      measureLast();
      expect(scroll.scrollTop + scroll.clientHeight).toBe(
        parseFloat(patch.style.height),
      );
    } finally {
      dispose();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the centre or bottom anchored across resizes and tab switches", () => {
    const measure = mockMeasurements();
    const scroll = document.createElement("div");
    let height = 400;
    let width = 112 + 80 * 8;
    Object.defineProperties(scroll, {
      clientHeight: { get: () => height },
      clientWidth: { get: () => width },
    });
    const row = {
      kind: "row" as const,
      oldLine: 0,
      newLine: 1,
      oldText: new Uint8Array(),
      newText: new Uint8Array(80),
      oldSpans: [],
      newSpans: [],
    };
    const rows = Array.from({ length: 640 }, () => row);
    const dispose = render(
      () =>
        PatchWindow({
          files: [{ newPath: "a", oldPath: "a", rows }],
          cell: { w: 8, h: 16 },
          split: false,
          children: () => "rows",
        }),
      scroll,
    );
    try {
      flush();
      const patch = scroll.querySelector<HTMLElement>("[data-patch]")!;
      patch.getBoundingClientRect = () => new DOMRect(0, -scroll.scrollTop);
      const moveTo = (top: number) => {
        scroll.scrollTop = top;
        scroll.dispatchEvent(new Event("scroll"));
        flush();
      };
      // Rotating a pane makes it taller and narrower. Scrolling can be
      // clamped to the old height before the rows wrap to the new width.
      moveTo(600 * 16 - height / 2);
      // A sub-column resize leaves the wrapping estimate unchanged.
      const current = patch.lastElementChild;
      width++;
      measure(scroll, height);
      expect(patch.lastElementChild).toBe(current);
      width = 112 + 40 * 8;
      height = 1000;
      moveTo(parseFloat(patch.style.height) - height);
      measure(scroll, height);
      expect(scroll.scrollTop + height / 2).toBe(600 * 32);
      width = 112 + 80 * 8;
      height = 400;
      measure(scroll, height);

      moveTo(320 * 16 - height / 2);
      width = 112 + 40 * 8;
      height = 240;
      measure(scroll, height);
      expect(scroll.scrollTop + height / 2).toBe(320 * 32);

      // Inactive tabs use display:none. The browser reports zeroes while
      // hidden and restores the scroller's position when the tab reopens.
      const switchTabs = (toggleWrap: boolean) => {
        const saved = scroll.scrollTop;
        width = 0;
        height = 0;
        moveTo(0);
        measure(scroll, height);
        if (toggleWrap) {
          setLineWrap(false);
          flush();
        }
        width = 112 + 40 * 8;
        height = 240;
        moveTo(saved);
        measure(scroll, height);
      };
      switchTabs(false);
      expect(scroll.scrollTop + height / 2).toBe(320 * 32);
      // A preference changed in the other tab reflows this one too.
      switchTabs(true);
      expect(scroll.scrollTop + height / 2).toBe(320 * 16);

      // Without wrapping, narrowing the pane must not remount rows
      // and reset their horizontal scroll.
      patch.lastElementChild!.scrollLeft = 100;
      width -= 80;
      measure(scroll, height);
      expect(patch.lastElementChild!.scrollLeft).toBe(100);

      moveTo(parseFloat(patch.style.height) - height);
      height = 160;
      measure(scroll, height);
      expect(scroll.scrollTop + height).toBe(parseFloat(patch.style.height));
    } finally {
      dispose();
      setLineWrap(true);
      flush();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the patch in place as the commit message reflows above it", () => {
    const measure = mockMeasurements();
    const scroll = document.createElement("div");
    Object.defineProperty(scroll, "clientHeight", { value: 400 });
    const message = document.createElement("div");
    scroll.append(message);
    const row = { kind: "gap" as const, oldLine: 1, newLine: 1 };
    const rows = Array.from({ length: 640 }, () => row);
    const dispose = render(
      () =>
        PatchWindow({
          files: [{ newPath: "a", oldPath: "a", rows }],
          cell: { w: 8, h: 16 },
          split: false,
          children: () => "rows",
        }),
      scroll,
    );
    try {
      flush();
      const patch = scroll.querySelector<HTMLElement>("[data-patch]")!;
      let messageHeight = 80;
      patch.getBoundingClientRect = () =>
        new DOMRect(0, messageHeight - scroll.scrollTop);
      measure(message, messageHeight);
      expect(scroll.scrollTop).toBe(0);
      scroll.scrollTop = messageHeight + 320 * 16;
      scroll.dispatchEvent(new Event("scroll"));
      flush();
      messageHeight = 880;
      measure(message, messageHeight);
      expect(scroll.scrollTop).toBe(messageHeight + 320 * 16);
    } finally {
      dispose();
      vi.unstubAllGlobals();
    }
  });

  it("stays on the same file and row when switching to split view", () => {
    const measure = mockMeasurements();
    const scroll = document.createElement("div");
    const height = 400;
    Object.defineProperties(scroll, {
      clientHeight: { value: height },
      clientWidth: { value: 112 + 80 * 8 },
    });
    const text = new Uint8Array(80);
    const rows = Array.from({ length: 4000 }, (_, i) => ({
      kind: "row" as const,
      oldLine: 0,
      newLine: i + 1,
      oldText: new Uint8Array(),
      newText: text,
      oldSpans: [],
      newSpans: [],
    }));
    const files = ["a", "b"].map((path) => ({
      newPath: path,
      oldPath: path,
      rows,
    }));
    const [split, setSplit] = createSignal(false);
    const dispose = render(
      () =>
        PatchWindow({
          files,
          cell: { w: 8, h: 16 },
          get split() {
            return split();
          },
          header: (file) => file.newPath,
          children: (file, block) =>
            block().map((r) => r.kind === "row" && file.newPath + r.newLine),
        }),
      scroll,
    );
    try {
      flush();
      const patch = scroll.querySelector<HTMLElement>("[data-patch]")!;
      const moveTo = (top: number) => {
        scroll.scrollTop = top;
        scroll.dispatchEvent(new Event("scroll"));
        flush();
      };
      // The centre of row 2,001 in file b. Split mode wraps each row
      // onto two lines and cuts the number of rows per block in half.
      moveTo((2 + 6000.5) * 16 - height / 2);
      expect(scroll.textContent).toContain("b2001");
      setSplit(true);
      flush();
      expect(scroll.textContent).toContain("b2001");
      const splitTop = (2 + 6000.5 * 2) * 16 - height / 2;
      expect(scroll.scrollTop).toBe(splitTop);
      // The centre block actually wraps to three lines per row.
      const centre = [...patch.children].find((el) =>
        el.textContent?.includes("b2001"),
      )!;
      measure(centre, 32 * 3 * 16);
      expect(scroll.scrollTop).toBe(splitTop + 16.5 * 16);
      setSplit(false);
      flush();
      expect(scroll.scrollTop).toBe((2 + 6000.5) * 16 - height / 2);
      moveTo(parseFloat(patch.style.height) - height);
      setSplit(true);
      flush();
      expect(scroll.textContent).toContain("b4000");
      expect(scroll.scrollTop + height).toBe(parseFloat(patch.style.height));
    } finally {
      dispose();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the middle of a wrapped row when split view regroups its neighbours", () => {
    mockMeasurements();
    const scroll = document.createElement("div");
    const height = 160;
    Object.defineProperties(scroll, {
      clientHeight: { value: height },
      clientWidth: { value: 112 + 80 * 8 },
    });
    const row = { kind: "gap" as const, oldLine: 1, newLine: 1 };
    const file = {
      oldPath: "a",
      newPath: "a",
      rows: [
        ...Array.from({ length: 20 }, () => row),
        {
          kind: "row" as const,
          oldLine: 21,
          newLine: 21,
          oldText: new Uint8Array(320),
          newText: new Uint8Array(4000),
          oldSpans: [],
          newSpans: [],
        },
        ...Array.from({ length: 80 }, () => row),
      ],
    };
    const [split, setSplit] = createSignal(false);
    const dispose = render(
      () =>
        PatchWindow({
          files: [file],
          cell: { w: 8, h: 16 },
          get split() {
            return split();
          },
          children: (_, rows) =>
            rows().some((r) => r.kind === "row") ? "long line" : "gaps",
        }),
      scroll,
    );
    try {
      flush();
      // In unified view the 20 gaps and the modified pair (4 old +
      // 50 new lines) occupy a single block.
      const centre = (lines: number) => (20 + lines / 2) * 16 - height / 2;
      scroll.scrollTop = centre(54);
      scroll.dispatchEvent(new Event("scroll"));
      flush();
      // The same row occupies a block of its own at 40 columns.
      setSplit(true);
      flush();
      expect(scroll.textContent).toContain("long line");
      expect(scroll.scrollTop).toBeCloseTo(centre(100));
      setSplit(false);
      flush();
      expect(scroll.scrollTop).toBeCloseTo(centre(54));
    } finally {
      dispose();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the visible row when worktree hunks change above or below it", () => {
    const measure = mockMeasurements();
    const scroll = document.createElement("div");
    Object.defineProperty(scroll, "clientHeight", { value: 160 });
    const rows = Array.from({ length: 640 }, (_, i) => ({
      kind: "row" as const,
      oldLine: 0,
      newLine: i + 1,
      oldText: new Uint8Array(),
      newText: new TextEncoder().encode(i + "\t".repeat(32)),
      oldSpans: [],
      newSpans: [],
    }));
    const file = (rows: FileDiff["rows"]) => ({
      oldPath: "a",
      newPath: "a",
      rows,
    });
    const [files, setFiles] = createSignal([file(rows.slice(128))]);
    const dispose = render(
      () =>
        PatchWindow({
          get files() {
            return files();
          },
          cell: { w: 8, h: 16 },
          split: false,
          children: (_, block) =>
            block().map((r) => r.kind === "row" && `row ${r.newLine}.`),
        }),
      scroll,
    );
    try {
      flush();
      const patch = scroll.querySelector<HTMLElement>("[data-patch]")!;
      // Earlier measurements put the second block much lower than estimated.
      measure(patch.lastElementChild!, 3 * 64 * 16);
      scroll.scrollTop = (3 * 64 + 32) * 16;
      scroll.dispatchEvent(new Event("scroll"));
      flush();
      expect(scroll.textContent).toContain("row 225.");
      const selected = patch.lastElementChild;
      setFiles([file(rows.slice(128, -1))]);
      flush();
      // An edit below the viewport keeps the selected block mounted
      // and retains the measured height of the block above it.
      expect(patch.lastElementChild).toBe(selected);
      expect(scroll.textContent).toContain("row 225.");
      expect(scroll.scrollTop).toBe((3 * 64 + 32) * 16);
      // An earlier hunk need not span a whole number of blocks. Keep
      // the suffix's DOM and measured heights in either case.
      for (const added of [128, 7]) {
        setFiles([file(rows.slice(128 - added, -1))]);
        flush();
        expect(patch.lastElementChild).toBe(selected);
        expect(scroll.scrollTop).toBe((added + 3 * 64 + 32) * 16);
        expect(scroll.textContent).toContain("row 225.");
        setFiles([file(rows.slice(128, -1))]);
        flush();
        expect(patch.lastElementChild).toBe(selected);
        expect(scroll.scrollTop).toBe((3 * 64 + 32) * 16);
        expect(scroll.textContent).toContain("row 225.");
      }
      // Inserting lines at the start renumbers the entire suffix.
      // These records share no identity with the earlier response.
      const renumbered = rows.slice(0, -1).map((r) => ({
        ...r,
        newLine: r.newLine + 128,
        newText: r.newText.slice(),
      }));
      setFiles([file(renumbered)]);
      flush();
      expect(scroll.scrollTop).toBe(224 * 16);
      expect(scroll.textContent).toContain("row 353.");

      // One update adds a hunk above the viewport and removes one
      // below it. The total row count stays the same, but row 41 moves
      // within a block which cannot be reused as a whole.
      setFiles([file(rows.slice(24, 80))]);
      flush();
      scroll.scrollTop = 16 * 16 - scroll.clientHeight / 2;
      scroll.dispatchEvent(new Event("scroll"));
      flush();
      setFiles([file(rows.slice(0, 56))]);
      flush();
      expect(scroll.scrollTop + scroll.clientHeight / 2).toBe(40 * 16);

      // A single save prepends 24 rows and drops 24 at the end. In an
      // untracked file every line number now names different text, so
      // neither record identity nor the net row count locates the anchor.
      const edited = (start: number) =>
        rows.slice(start, start + 512).map((r, i) => ({
          ...r,
          newLine: i + 1,
          newText: r.newText.slice(),
        }));
      setFiles([file(edited(24))]);
      flush();
      scroll.scrollTop = 216 * 16 - scroll.clientHeight / 2;
      scroll.dispatchEvent(new Event("scroll"));
      flush();
      setFiles([file(edited(0))]);
      flush();
      expect(scroll.scrollTop + scroll.clientHeight / 2).toBe(240 * 16);

      // Two identical runs provide no reliable displacement.
      const duplicate = edited(24);
      for (const delta of [-1, 0, 1])
        duplicate[400 + delta].newText = rows[240 + delta].newText.slice();
      setFiles([file(duplicate)]);
      flush();
      expect(scroll.scrollTop + scroll.clientHeight / 2).toBe(240 * 16);
    } finally {
      dispose();
      vi.unstubAllGlobals();
    }
  });

  it.each([false, true])(
    "keeps a wrapped line mounted while resizing (commit header: %s)",
    (commit) => {
      const measure = mockMeasurements();
      const scroll = document.createElement("div");
      let width = 112 + 80 * 8;
      Object.defineProperties(scroll, {
        clientHeight: { value: 400 },
        clientWidth: { get: () => width },
      });
      const row = {
        kind: "row" as const,
        oldLine: 0,
        newLine: 1,
        oldText: new Uint8Array(),
        newText: new Uint8Array(100_000),
        oldSpans: [],
        newSpans: [],
      };
      const files = [{ oldPath: "a", newPath: "a", rows: [row] }];
      const children = vi.fn(() => "long line");
      const dispose = render(
        () =>
          PatchWindow({
            files,
            cell: { w: 8, h: 16 },
            split: false,
            header: commit ? () => "header" : undefined,
            children,
          }),
        scroll,
      );
      try {
        flush();
        const patch = scroll.querySelector<HTMLElement>("[data-patch]")!;
        const line = patch.lastElementChild!;
        const range = document.createRange();
        range.selectNodeContents(line.firstChild!);
        for (const columns of [40, 100]) {
          width = 112 + columns * 8;
          measure(scroll, 400);
          expect(patch.lastElementChild).toBe(line);
          expect(range.toString()).toBe("long line");
          expect(patch.style.getPropertyValue("--patch-columns")).toBe(
            String(columns),
          );
          // Measurements of the retained node must update the new layout.
          const height = 16 * (100_000 / columns + 1);
          measure(line, height);
          expect(parseFloat(patch.style.height)).toBe(
            height + (commit ? 16 : 0),
          );
        }
        expect(children).toHaveBeenCalledTimes(1);
      } finally {
        dispose();
        vi.unstubAllGlobals();
      }
    },
  );

  it("retains a long unwrapped line when neighbouring worktree rows change", () => {
    mockMeasurements();
    setLineWrap(false);
    const scroll = document.createElement("div");
    Object.defineProperty(scroll, "clientHeight", { value: 400 });
    const row = {
      kind: "row" as const,
      oldLine: 0,
      newLine: 102,
      oldText: new Uint8Array(),
      newText: new Uint8Array(100_000),
      oldSpans: [],
      newSpans: [],
    };
    const short = (line: number, length: number) => ({
      ...row,
      newLine: line,
      newText: new Uint8Array(length),
    });
    const file = {
      kind: "file" as const,
      st: 0,
      similarity: 0,
      flags: 0,
      oldPath: "a",
      newPath: "a",
    };
    const [rows, setRows] = createSignal<FileDiff["rows"]>([
      file,
      row,
      short(103, 1),
    ]);
    const dispose = render(
      () =>
        PatchWindow({
          get files() {
            return [{ newPath: "a", oldPath: "a", rows: rows() }];
          },
          cell: { w: 8, h: 16 },
          split: false,
          children: (_, block) => (block().includes(row) ? "long" : "short"),
        }),
      scroll,
    );
    try {
      flush();
      const long = () =>
        [...scroll.querySelectorAll("[data-patch] > div")].find(
          (el) => el.textContent === "long",
        )!;
      long().scrollLeft = 1_000;
      const after = short(103, 2);
      setRows([file, row, after]);
      flush();
      expect(long().scrollLeft).toBe(1_000);
      // A separate earlier hunk appears, changes, then disappears again.
      // The record is still shared, but its block and row indices shift.
      const gap = { kind: "gap" as const, oldLine: 2, newLine: 2 };
      for (const before of [[short(1, 1), gap], [short(1, 2), gap], []]) {
        setRows([file, ...before, row, after]);
        flush();
        expect(long().scrollLeft).toBe(1_000);
      }
    } finally {
      dispose();
      setLineWrap(true);
      flush();
      vi.unstubAllGlobals();
    }
  });

  it("keeps retained rows out of scroll anchoring during compression", () => {
    mockMeasurements();
    const scroll = document.createElement("div");
    Object.defineProperty(scroll, "clientHeight", { value: 400 });
    // Scale up the test cell to exercise compression with two short rows.
    const row = { kind: "gap" as const, oldLine: 1, newLine: 1 };
    const dispose = render(
      () =>
        PatchWindow({
          files: [{ newPath: "a", oldPath: "a", rows: [row, row] }],
          cell: { w: 8, h: 6_000_000 },
          split: false,
          children: () => "rows",
        }),
      scroll,
    );
    try {
      flush();
      scroll.scrollTop = 3_999_800;
      scroll.dispatchEvent(new Event("scroll"));
      flush();
      const patch = scroll.querySelector<HTMLElement>("[data-patch]")!;
      expect(patch.style.overflowAnchor).toBe("none");
      expect(patch.style.overflow).toBe("clip");
      expect(parseFloat(patch.style.height)).toBe(8_000_000);
      const spacer = patch.firstElementChild as HTMLElement;
      expect(parseFloat(spacer.style.marginBottom)).toBe(-2_000_000);
    } finally {
      dispose();
      vi.unstubAllGlobals();
    }
  });
});
