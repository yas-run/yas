import { javascript } from "@codemirror/lang-javascript";
import { render } from "@solidjs/web";
import {
  GIT_STATUS_CONFLICT,
  type GitPatchRecord,
  GitStatusError,
  PALETTES,
  YAS_GIT_PATCH_FILE_BINARY,
  YAS_GIT_PATCH_FILE_FILTERED,
  type YasWorkspace,
} from "@yas-run/core";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { activeEditor } from "../ide/activeEditor";
import * as languages from "../ide/languages";
import { YasDiff } from "../ide/YasDiff";
import { setLineWrap } from "../ide/editorPrefs";
import { themeFor, uiScale } from "../theme";

vi.mock("@yas-run/solid", () => ({
  createYasWorkspaceState: () => () => ({
    connections: [{ id: "dev", status: "connected", supportsGit: true }],
  }),
}));
vi.mock("@yas-run/core", async (original) => ({
  ...(await original<typeof import("@yas-run/core")>()),
  measureCell: () => ({ w: 8, h: 16 }),
}));

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function renderDiff(
  conflicts = 0,
  line = 1,
  rows?: (n: number) => GitPatchRecord[],
  path = "/repo/a.txt",
) {
  vi.useFakeTimers();
  class Observer {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("ResizeObserver", Observer);
  let notify!: () => void;
  const signals: AbortSignal[] = [];
  const [theme, setTheme] = createSignal(themeFor(PALETTES[0]));
  const workspace = {
    openRepo: async () => ({
      workdir: "/repo",
      state: { head: null },
      subscribe(fn: () => void) {
        notify = fn;
        return () => {};
      },
      async patch(
        _old: unknown,
        _next: unknown,
        { signal }: { signal: AbortSignal },
      ) {
        const n = signals.push(signal);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (n <= conflicts)
          throw new GitStatusError("patch", GIT_STATUS_CONFLICT);
        return {
          records: rows?.(n) ?? [
            {
              kind: "row",
              oldLine: 0,
              newLine: line,
              oldText: new Uint8Array(),
              newText: new TextEncoder().encode(`const x = "result ${n}"`),
              oldSpans: [],
              newSpans: [],
            },
          ],
        };
      },
    }),
  } as unknown as YasWorkspace;
  dispose = render(
    () => (
      <YasDiff
        workspace={workspace}
        connectionId="dev"
        path={path}
        theme={theme()}
        palette={PALETTES[0]}
        scale={uiScale(14)}
        fontFamily="monospace"
        fontSize={14}
      />
    ),
    document.body,
  );
  await vi.advanceTimersByTimeAsync(0);
  flush();
  return { notify, signals, setTheme };
}

it.each([
  ["file", "directory", false],
  ["directory", "file", true],
] as const)(
  "shows only the selected path when replacing a %s with a %s",
  async (_before, _after, added) => {
    const file = (
      name: string,
      added: boolean,
      text: string,
    ): GitPatchRecord[] => [
      {
        kind: "file",
        st: added ? 65 : 68,
        similarity: 0,
        flags: 0,
        oldPath: added ? "" : name,
        newPath: added ? name : "",
      },
      {
        kind: "row",
        oldLine: added ? 0 : 1,
        newLine: added ? 1 : 0,
        oldText: new TextEncoder().encode(added ? "" : text),
        newText: new TextEncoder().encode(added ? text : ""),
        oldSpans: [],
        newSpans: [],
      },
    ];
    const { notify } = await renderDiff(
      0,
      1,
      (n) => [
        ...(n === 1 ? file("dir/a.txt", added, "selected") : []),
        ...file("dir/a.txt/child", !added, "descendant"),
      ],
      added ? "/repo/dir/a.txt" : "/repo/dir\\a.txt",
    );
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(document.body.textContent).toContain("selected");
    expect(document.body.textContent).not.toContain("descendant");
    notify();
    flush();
    await vi.advanceTimersByTimeAsync(1200);
    flush();
    expect(document.body.textContent).toBe("No changes");
  },
);

it("distinguishes files without text rows from an empty patch on refresh", async () => {
  const flags = [YAS_GIT_PATCH_FILE_BINARY, YAS_GIT_PATCH_FILE_FILTERED, 0];
  const { notify } = await renderDiff(0, 1, (n) =>
    n > flags.length
      ? []
      : [
          {
            kind: "file",
            st: 77,
            similarity: 0,
            flags: flags[n - 1],
            oldPath: "a.txt",
            newPath: "a.txt",
          },
        ],
  );
  for (const [i, label] of [
    "Binary file or file too large for a text diff",
    "Text diff unavailable for files with a Git filter",
    "No text changes",
    "No changes",
  ].entries()) {
    if (i) {
      notify();
      flush();
    }
    await vi.advanceTimersByTimeAsync(i ? 1200 : 1000);
    flush();
    expect(document.body.textContent).toBe(label);
  }
});

it("highlights visible rows when their grammar finishes loading", async () => {
  const [loaded, setLoaded] = createSignal(false);
  const lang = javascript();
  vi.spyOn(languages, "langForFile").mockImplementation(() =>
    loaded() ? lang : null,
  );
  const { signals } = await renderDiff();
  await vi.advanceTimersByTimeAsync(1000);
  flush();
  expect(document.body.textContent).toContain("result 1");
  const keyword = () => document.querySelector("[data-patch] span");
  expect(keyword()).toBeNull();
  setLoaded(true);
  flush();
  expect(keyword()?.textContent).toBe("const");
  expect(signals).toHaveLength(1);
});

it("updates the colors of visible rows when the theme changes", async () => {
  const { signals, setTheme } = await renderDiff();
  await vi.advanceTimersByTimeAsync(1000);
  flush();
  const gutter = [
    ...document.querySelectorAll<HTMLElement>("[data-patch] div"),
  ].find((el) => el.textContent === "1")!;
  const row = gutter.parentElement!;
  const background = row.style.background;
  expect(background).toBeTruthy();
  setTheme({ ...themeFor(PALETTES[0]), success: "red", dimFg: "blue" });
  flush();
  expect(row.style.background).not.toBe(background);
  expect(gutter.style.color).toBe("blue");
  expect(signals).toHaveLength(1);
});

it("retains a long line's selection and scroll as grammar and theme change", async () => {
  const [loaded, setLoaded] = createSignal(false);
  const lang = javascript();
  vi.spyOn(languages, "langForFile").mockImplementation(() =>
    loaded() ? lang : null,
  );
  setLineWrap(false);
  try {
    const text = new TextEncoder().encode("x".repeat(100_000));
    const { setTheme } = await renderDiff(0, 1, () => [
      {
        kind: "row",
        oldLine: 0,
        newLine: 1,
        oldText: new Uint8Array(),
        newText: text,
        oldSpans: [],
        newSpans: [[0, text.length]],
      },
    ]);
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    const line = document.querySelector<HTMLElement>("[data-patch] span")!;
    const highlight = () => line.style.getPropertyValue("--patch-highlight");
    const original = highlight();
    const selected = document
      .createTreeWalker(line, NodeFilter.SHOW_TEXT)
      .nextNode()!;
    const range = document.createRange();
    range.selectNodeContents(selected);
    line.scrollLeft = 1000;
    setLoaded(true);
    flush();
    expect(line.isConnected).toBe(true);
    setTheme({ ...themeFor(PALETTES[0]), success: "red" });
    flush();
    expect(line.isConnected).toBe(true);
    expect(line.scrollLeft).toBe(1000);
    expect(range.startContainer).toBe(selected);
    expect(highlight()).not.toBe(original);
    expect(highlight()).toContain("red");
  } finally {
    setLineWrap(true);
    flush();
  }
});

it("reserves enough space for large line numbers in both gutters", async () => {
  await renderDiff(0, 1234567);
  await vi.advanceTimersByTimeAsync(1000);
  flush();
  const patch = document.querySelector<HTMLElement>("[data-patch]")!;
  const number = [...patch.querySelectorAll("div")].find(
    (el) => el.textContent === "1234567",
  )!;
  expect(patch.style.getPropertyValue("--patch-gutter")).toContain("7ch");
  expect(number.style.minWidth).toBe("var(--patch-gutter)");
  expect((number.previousElementSibling as HTMLElement).style.minWidth).toBe(
    number.style.minWidth,
  );
});

it("allows horizontal scrolling for unwrapped lines below the chunk threshold", async () => {
  await renderDiff();
  await vi.advanceTimersByTimeAsync(1000);
  flush();
  try {
    setLineWrap(false);
    flush();
    const text = [
      ...document.querySelectorAll<HTMLElement>("[data-patch] div"),
    ].find((el) => el.textContent?.startsWith("const x"));
    expect(text?.style.whiteSpace).toBe("pre");
    expect(text?.style.overflowX).toBe("auto");
  } finally {
    setLineWrap(true);
    flush();
  }
});

it("keeps long additions and deletions mounted across edits above and below", async () => {
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
  setLineWrap(false);
  try {
    const row = (
      oldLine: number,
      newLine: number,
      text: string,
    ): GitPatchRecord => ({
      kind: "row",
      oldLine,
      newLine,
      oldText: new TextEncoder().encode(oldLine ? text : ""),
      newText: new TextEncoder().encode(newLine ? text : ""),
      oldSpans: [],
      newSpans: [],
    });
    const { notify } = await renderDiff(0, 1, (n) => {
      const middle = [
        row(0, 5, "x".repeat(100_000)),
        row(5, 6, "context"),
        row(6, 0, "y".repeat(100_000)),
      ];
      return n === 1
        ? [
            ...middle,
            { kind: "gap", oldLine: 7, newLine: 7 },
            row(9, 9, "after"),
          ]
        : [
            row(1, 1, "before"),
            { kind: "gap", oldLine: 2, newLine: 2 },
            ...middle,
          ];
    });
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    const long = () =>
      [...document.querySelectorAll<HTMLElement>("[data-patch] span")].filter(
        (el) => el.style.overflowX === "auto",
      );
    const [added, deleted] = long();
    added.scrollLeft = 1000;
    deleted.scrollLeft = 2000;
    notify();
    flush();
    await vi.advanceTimersByTimeAsync(1200);
    flush();
    expect(document.body.textContent).toContain("before");
    expect(document.body.textContent).not.toContain("after");
    expect(long().map((el) => el.scrollLeft)).toEqual([1000, 2000]);
  } finally {
    setLineWrap(true);
    flush();
  }
});

it.each(["unified", "split"])(
  "keeps selection and horizontal scroll across nearby edits and trimmed context in %s view",
  async (mode) => {
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
    setLineWrap(false);
    try {
      const text = "untouched".repeat(100);
      const enc = new TextEncoder();
      const { notify } = await renderDiff(0, 1, (n) => {
        // Reverting the edit on line 10 removes context lines 7 and 8.
        // The edit on line 12 (and the user's selection) has not changed.
        const first = n === 3 ? 9 : 7;
        return Array.from({ length: 18 - first }, (_, i) => {
          const line = i + first;
          let next = "context";
          if (line === 10 && n !== 3) next = `before ${n}`;
          if (line === 12) next = text;
          if (line === 14) next = `after ${n}`;
          return {
            kind: "row" as const,
            oldLine: line,
            newLine: line,
            oldText: enc.encode("context"),
            newText: enc.encode(next),
            oldSpans: [],
            newSpans: [],
          };
        });
      });
      await vi.advanceTimersByTimeAsync(1000);
      flush();
      const controller = activeEditor();
      if (controller?.kind !== "diff")
        throw new Error("Missing diff controller");
      if (mode === "split") controller.toggleViewMode();
      flush();
      expect(controller.viewMode()).toBe(mode);
      const line = [
        ...document.querySelectorAll<HTMLElement>("[data-patch] div"),
      ].find((el) => el.textContent === text)!;
      line.scrollLeft = 1000;
      const range = document.createRange();
      range.selectNodeContents(line);
      for (const n of [2, 3, 4]) {
        notify();
        flush();
        await vi.advanceTimersByTimeAsync(1200);
        flush();
        expect(document.body.textContent?.includes("before")).toBe(n !== 3);
        expect(document.body.textContent).toContain(`after ${n}`);
        expect(line.isConnected).toBe(true);
        expect(line.scrollLeft).toBe(1000);
        expect(range.toString()).toBe(text);
      }
    } finally {
      setLineWrap(true);
      flush();
    }
  },
);

it.each(["unified", "split", "short"])(
  "keeps the first hunk's selection when a new hunk precedes it (%s)",
  async (mode) => {
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
    setLineWrap(false);
    try {
      const split = mode === "split";
      const short = mode === "short";
      // The added hunk would push the selected row out of a 64-line block.
      // A small first hunk can stay visible in its entirety.
      const selected = short ? 103 : split ? 160 : 130;
      const text = "untouched".repeat(100);
      const row = (line: number): GitPatchRecord => ({
        kind: "row",
        oldLine: line,
        newLine: line,
        oldText: new TextEncoder().encode("before"),
        newText: new TextEncoder().encode(line === selected ? text : "new"),
        oldSpans: [],
        newSpans: [],
      });
      let added = 0;
      const { notify } = await renderDiff(0, 1, () => [
        {
          kind: "file",
          st: 77,
          similarity: 0,
          flags: 0,
          oldPath: "a.txt",
          newPath: "a.txt",
        },
        ...(added === 0
          ? []
          : [
              ...Array.from({ length: added }, (_, i) => row(i + 1)),
              { kind: "gap" as const, oldLine: added + 1, newLine: added + 1 },
            ]),
        ...Array.from({ length: short ? 5 : 128 }, (_, i) => row(i + 101)),
      ]);
      await vi.advanceTimersByTimeAsync(1000);
      flush();
      const controller = activeEditor();
      if (controller?.kind !== "diff")
        throw new Error("Missing diff controller");
      if (split) controller.toggleViewMode();
      flush();
      const patch = document.querySelector<HTMLElement>("[data-patch]")!;
      const scroll = patch.parentElement!;
      scroll.scrollTop = short ? 0 : 48 * 16;
      scroll.dispatchEvent(new Event("scroll"));
      flush();
      const line = [...patch.querySelectorAll("div")].find(
        (el) => el.textContent === text,
      )!;
      line.scrollLeft = 1000;
      const range = document.createRange();
      range.selectNodeContents(line);
      for (added of [10, 11, 0]) {
        notify();
        flush();
        await vi.advanceTimersByTimeAsync(1200);
        flush();
        const lines = added ? added * (split ? 1 : 2) + 1 : 0;
        expect(scroll.scrollTop).toBe(short ? 0 : (48 + lines) * 16);
        expect(line.isConnected).toBe(true);
        expect(range.toString()).toBe(text);
        expect(line.scrollLeft).toBe(1000);
      }
    } finally {
      setLineWrap(true);
      flush();
    }
  },
);

it("restarts a changed patch without waiting for another watch event", async () => {
  const { signals } = await renderDiff(1);
  expect(document.body.textContent).toContain("Loading…");
  await vi.advanceTimersByTimeAsync(1000);
  flush();
  expect(signals).toHaveLength(2);
  expect(document.body.textContent).toContain("Loading…");
  await vi.advanceTimersByTimeAsync(1000);
  flush();
  expect(document.body.textContent).toContain("result 2");
});

it("stops after one restart if the patch keeps changing", async () => {
  const { signals } = await renderDiff(2);
  await vi.advanceTimersByTimeAsync(3000);
  flush();
  expect(signals).toHaveLength(2);
  expect(document.body.textContent).toContain("patch failed: conflict");
});

it("includes pending watch updates in a conflict retry", async () => {
  const { signals, notify } = await renderDiff(1);
  await vi.advanceTimersByTimeAsync(900);
  notify();
  flush();
  await vi.advanceTimersByTimeAsync(2200);
  flush();
  expect(signals).toHaveLength(2);
  expect(document.body.textContent).toContain("result 2");
});

it.each([100, 300])(
  "coalesces updates every %i ms into one refresh after a slow diff",
  async (interval) => {
    const { notify, signals } = await renderDiff();
    await vi.advanceTimersByTimeAsync(50);
    for (let elapsed = 0; elapsed < 900; elapsed += interval) {
      notify();
      flush();
      await vi.advanceTimersByTimeAsync(interval);
    }
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    flush();
    expect(document.body.textContent).toContain("result 1");
    expect(signals).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(document.body.textContent).toContain("result 2");
    expect(signals).toHaveLength(2);
  },
);
