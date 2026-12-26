import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PATCH_CHUNK_BYTES,
  PATCH_SCROLL_RANGE,
  renderHunkText,
} from "../ide/diff-render";
import { setLineWrap } from "../ide/editorPrefs";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  setLineWrap(true);
  flush();
});

describe("patch lines", () => {
  it.each([0, 100_000])(
    "highlights whole characters even when Git changed only some UTF-8 bytes (%i trailing bytes)",
    (trailing) => {
      // The engine compares bytes. é → ĩ changes only the first byte,
      // whereas é → è changes only the second.
      const prefix = "x".repeat(PATCH_CHUNK_BYTES - 1);
      const text = prefix + "é-è" + "z".repeat(trailing);
      const bytes = new TextEncoder().encode(text);
      const spans: Array<[number, number]> = [
        [prefix.length, 1],
        [prefix.length + 4, 1],
      ];
      dispose = render(
        () =>
          renderHunkText(
            bytes,
            spans,
            () => "red",
            () => [],
          ),
        document.body,
      );
      flush();
      expect(document.body.textContent).toBe(text);
      const tint = trailing ? "var(--patch-highlight)" : "red";
      const changes = [...document.body.querySelectorAll("span")]
        .filter((node) => node.style.background === tint)
        .map((node) => node.textContent);
      expect(changes.join("")).toBe("éè");
    },
  );

  it("preserves syntax colors after a multibyte change", () => {
    const bytes = new TextEncoder().encode("a🍎b");
    dispose = render(
      () =>
        renderHunkText(
          bytes,
          [[2, 1]],
          () => "red",
          () => ["blue", null, null, "green"],
        ),
      document.body,
    );
    flush();
    const parts = [...document.body.querySelectorAll("span")];
    expect(
      parts.map((s) => [s.textContent, s.style.color, s.style.background]),
    ).toEqual([
      ["a", "blue", ""],
      ["🍎", "", "red"],
      ["b", "green", ""],
    ]);
  });

  it("keeps all text selectable and colors UTF-8 changes across chunk boundaries", () => {
    const before = "x".repeat(PATCH_CHUNK_BYTES - 1);
    const changed = "🍎" + "y".repeat(PATCH_CHUNK_BYTES) + "é";
    const text = before + changed + "z".repeat(5 * 1024 * 1024) + "END";
    const bytes = new TextEncoder().encode(text);
    const spans: Array<[number, number]> = [
      [before.length, new TextEncoder().encode(changed).length],
      [bytes.length - 3, 3],
    ];
    dispose = render(
      () =>
        renderHunkText(
          bytes,
          spans,
          () => "red",
          () => [],
        ),
      document.body,
    );
    flush();
    const line = document.body.firstElementChild as HTMLElement;
    expect(line.style.getPropertyValue("--patch-highlight")).toBe("red");
    expect(line.children.length).toBeGreaterThan(1);
    const range = document.createRange();
    range.selectNodeContents(line);
    expect(range.toString()).toBe(text);
    const highlighted = [...line.querySelectorAll("span")]
      .filter((node) => node.style.background === "var(--patch-highlight)")
      .map((node) => node.textContent);
    expect(highlighted.join("")).toBe(changed + "END");
  });

  it("chunks wrapped tabs below the syntax limit without losing colors", () => {
    const tabs = "\t".repeat(4096);
    const text = tabs + "END";
    const bytes = new TextEncoder().encode(text);
    const colors = new Array<string | null>(text.length).fill(null);
    colors.fill("blue", tabs.length);
    dispose = render(
      () =>
        renderHunkText(
          bytes,
          [[tabs.length - 1, 4]],
          () => "red",
          () => colors,
        ),
      document.body,
    );
    flush();
    const line = document.body.firstElementChild as HTMLElement;
    expect(line.textContent).toBe(text);
    expect(line.firstElementChild!.textContent!.length * 8).toBe(
      PATCH_CHUNK_BYTES,
    );
    const end = line.lastElementChild!.lastElementChild as HTMLElement;
    expect(end.textContent).toBe("END");
    expect(end.style.color).toBe("blue");
    expect(end.style.background).toBe("var(--patch-highlight)");
  });

  it("bounds layout work and reserves space for wrapped tabs", () => {
    const tabs = "\t".repeat(100_000);
    const text = tabs + "END";
    const bytes = new TextEncoder().encode(text);
    dispose = render(
      () =>
        renderHunkText(
          bytes,
          [[1, tabs.length - 2]],
          () => "red",
          () => [],
        ),
      document.body,
    );
    flush();
    const line = document.body.firstElementChild as HTMLElement;
    expect(line.textContent).toBe(text);
    const first = line.firstElementChild as HTMLElement;
    expect(first.textContent!.length * 8).toBe(PATCH_CHUNK_BYTES);
    expect(first.style.containIntrinsicSize).toContain(
      `${PATCH_CHUNK_BYTES}lh`,
    );
    expect(line.style.getPropertyValue("--min-columns")).toContain(
      String(tabs.length * 8 + 3),
    );
  });

  it.each([
    "a\t" + "x".repeat(PATCH_CHUNK_BYTES - 2),
    "é" + "x".repeat(PATCH_CHUNK_BYTES - 2),
    "x".repeat(PATCH_CHUNK_BYTES - 1) + "🍏",
  ])("aligns unwrapped tabs across chunk boundaries (case %#)", (before) => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    setLineWrap(false);
    flush();
    const text = before + "\tEND" + "z".repeat(100_000);
    const bytes = new TextEncoder().encode(text);
    dispose = render(
      () =>
        renderHunkText(
          bytes,
          [[PATCH_CHUNK_BYTES - 3, 8]],
          () => "red",
          () => [],
        ),
      document.body,
    );
    flush();
    const strip = document.body.firstElementChild!.firstElementChild!;
    expect(strip.textContent).toBe(text);
    const first = strip.children[0].textContent!;
    const second = strip.children[1].textContent!;
    const width = (s: string) =>
      s
        .split("\t")
        .reduce((n, part, i) => (i ? n + 8 - (n % 8) : 0) + part.length, 0);
    expect(second).toContain("\tEND");
    expect(width(first) + width(second.split("END")[0])).toBe(
      width(before + "\t"),
    );
  });

  it("keeps the end visible as unwrapped chunks acquire their real widths", () => {
    let updateWidth!: (width: number) => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element) {
          updateWidth = (width) =>
            this.callback(
              [{ target, contentRect: { width } } as ResizeObserverEntry],
              this,
            );
        }
        unobserve() {}
        disconnect() {}
      },
    );
    setLineWrap(false);
    flush();
    // The first tab crosses a highlight boundary. Both tabs should
    // advance to their layout chunk's next 8-column stop.
    const text = "abc\txyz\t" + "a".repeat(100_000);
    const bytes = new TextEncoder().encode(text);
    dispose = render(
      () =>
        renderHunkText(
          bytes,
          [[3, 5]],
          () => "green",
          () => [],
        ),
      document.body,
    );
    flush();
    const line = document.body.firstElementChild as HTMLElement;
    expect(line.style.overflowX).toBe("auto");
    expect(line.textContent).toBe(text);
    const strip = line.firstElementChild as HTMLElement;
    expect(strip.style.width).toBe("max-content");
    expect(strip.style.maxWidth).toBe(`${PATCH_SCROLL_RANGE}px`);
    expect(strip.children.length).toBeGreaterThan(1);
    const chunk = strip.firstElementChild as HTMLElement;
    expect(chunk.style.whiteSpace).toBe("pre");
    expect(chunk.style.containIntrinsicSize).toContain(
      `${PATCH_CHUNK_BYTES + 8}ch`,
    );
    Object.defineProperty(line, "clientWidth", { value: 500 });
    updateWidth(100_000);
    line.scrollLeft = 99_500;
    updateWidth(110_000);
    expect(line.scrollLeft).toBe(109_500);
    line.scrollLeft = 1000;
    updateWidth(120_000);
    expect(line.scrollLeft).toBe(1000);
  });
});
