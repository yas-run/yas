import { render } from "@solidjs/web";
import {
  GIT_ENDPOINT_COMMIT,
  GIT_ENDPOINT_EMPTY,
  PALETTES,
  YAS_GIT_REPOSITORY_SHALLOW,
  type YasWorkspace,
} from "@yas-run/core";
import { flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { t } from "../i18n";
import { activeEditor } from "../ide/activeEditor";
import { dropCachedCommits } from "../ide/commitCache";
import { consumeReveal } from "../ide/reveal";
import { YasCommit } from "../ide/YasCommit";
import { YasDiff } from "../ide/YasDiff";
import { themeFor, uiScale } from "../theme";

vi.mock("@yas-run/core", async (original) => ({
  ...(await original<typeof import("@yas-run/core")>()),
  measureCell: () => ({ w: 8, h: 16 }),
}));

let dispose: () => void;
afterEach(() => {
  dispose();
  dropCachedCommits("local");
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const enc = new TextEncoder();
const addedText = "added" + " ".repeat(128);
function row(
  oldLine: number,
  newLine: number,
  oldText: string,
  newText: string,
) {
  return {
    kind: "row",
    oldLine,
    newLine,
    oldText: enc.encode(oldText),
    newText: enc.encode(newText),
    oldSpans: [],
    newSpans: [],
  };
}

async function renderPatch(
  kind: "commit" | "diff",
  waitForReset = false,
  history?: { shallow: boolean; parent?: Uint8Array },
) {
  vi.useFakeTimers();
  class Observer {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("ResizeObserver", Observer);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
  let generation = 1;
  let closed!: () => void;
  let notify!: () => void;
  const patch = vi.fn(
    async (
      _old: unknown,
      _next: unknown,
      _options: { signal: AbortSignal },
    ) => ({
      records: [
        { kind: "file", oldPath: "a.txt", newPath: "a.txt", flags: 0 },
        row(21, 31, "old\r", "new"),
        row(22, 32, "context", "context"),
        row(23, 0, "deleted", ""),
        row(0, 33, "", addedText),
      ],
    }),
  );
  if (waitForReset)
    patch.mockImplementationOnce(
      (_old, _next, { signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
  const openRepo = vi.fn(
    async (_id: string, _path: string, options: { onClosed: () => void }) => {
      closed = options.onClosed;
      return {
        workdir: "/repo",
        repoFlags: history?.shallow ? YAS_GIT_REPOSITORY_SHALLOW : 0,
        state: { head: null, refs: new Map() },
        subscribe: () => () => {},
        log: async () => ({
          records: [
            {
              kind: "commit",
              parents: history?.parent ? [history.parent] : [],
              message: "test",
              authorName: "A",
              authorEmail: "",
              authorTime: 1n,
              committerName: "A",
              committerEmail: "",
              committerTime: 1n,
            },
          ],
        }),
        patch,
      };
    },
  );
  const workspace = {
    getSnapshot: () => ({
      connections: [
        { id: "local", status: "connected", supportsGit: true, generation },
      ],
    }),
    subscribe: (cb: () => void) => {
      notify = cb;
      return () => {};
    },
    openRepo,
  } as unknown as YasWorkspace;
  const props = {
    workspace,
    connectionId: "local",
    theme: themeFor(PALETTES[0]),
    palette: PALETTES[0],
    scale: uiScale(14),
    fontFamily: "monospace",
    fontSize: 14,
    onOpenTile: vi.fn(),
  };
  dispose = render(
    () =>
      kind === "commit" ? (
        <YasCommit {...props} repoPath="/repo" oid={"ab".repeat(20)} />
      ) : (
        <YasDiff {...props} path="/repo/a.txt" />
      ),
    document.body,
  );
  await vi.advanceTimersByTimeAsync(0);
  flush();

  return {
    props,
    patch,
    openRepo,
    async reconnect() {
      closed();
      generation++;
      notify();
      flush();
      await vi.advanceTimersByTimeAsync(0);
      flush();
    },
  };
}

it.each(["commit", "diff"] as const)(
  "opens the clicked %s gutter and falls back on a blank side",
  async (kind) => {
    const { props } = await renderPatch(kind);
    const jumps = () =>
      [
        ...document.querySelectorAll<HTMLElement>(
          `[data-patch] [title="${t("ide.openEditorAtLine")}"]`,
        ),
      ].map((el) => {
        el.click();
        expect(props.onOpenTile).toHaveBeenLastCalledWith(
          "editor:local:/repo/a.txt",
        );
        return consumeReveal("local", "/repo/a.txt");
      });
    const old = { line: 21, text: "old" };
    const next = { line: 31, text: "new" };
    const deleted = { line: 23, text: "deleted" };
    const added = { line: 33, text: addedText };
    const unchanged = [
      { line: 22, text: "context" },
      { line: 32, text: "context" },
    ];
    const rest = [...unchanged, deleted, deleted, added, added];
    expect(jumps()).toEqual([old, old, next, next, ...rest]);

    const controller = activeEditor();
    if (controller?.kind !== "diff" && controller?.kind !== "commit")
      throw new Error("Missing patch controller");
    controller.toggleViewMode();
    flush();
    expect(jumps()).toEqual([old, next, ...rest]);
  },
);

it.each(["commit", "diff"] as const)(
  "wraps trailing whitespace inside the clipped %s patch window",
  async (kind) => {
    await renderPatch(kind);
    const text = [
      ...document.querySelectorAll<HTMLElement>("[data-patch] div"),
    ].find((el) => el.textContent === addedText);
    // pre-wrap hangs trailing whitespace outside the cell on a single
    // line, where the patch window clips its highlight.
    expect(text?.style.whiteSpace).toBe("break-spaces");
  },
);

it.each(["commit", "diff"] as const)(
  "cancels and retries an interrupted %s patch after reconnecting",
  async (kind) => {
    const { patch, reconnect } = await renderPatch(kind, true);
    const { signal } = patch.mock.calls[0][2];
    expect(signal.aborted).toBe(false);
    await reconnect();
    expect(signal.aborted).toBe(true);
    expect(patch).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("context");
  },
);

it.each([true, false])(
  "updates the patch after deepening a clone (still shallow: %s)",
  async (shallow) => {
    const history: { shallow: boolean; parent?: Uint8Array } = {
      shallow: true,
    };
    const { patch, reconnect } = await renderPatch("commit", false, history);
    expect(patch.mock.calls[0][0]).toMatchObject({ kind: GIT_ENDPOINT_EMPTY });
    expect(document.body.textContent).toContain(t("commit.rootCommit"));
    await reconnect();
    expect(patch).toHaveBeenCalledOnce();

    history.shallow = shallow;
    history.parent = new Uint8Array(32).fill(0xcd, 0, 20);
    await reconnect();
    expect(patch).toHaveBeenCalledTimes(2);
    expect(patch.mock.calls[1][0]).toEqual({
      kind: GIT_ENDPOINT_COMMIT,
      oid: history.parent,
    });
    expect(document.body.textContent).toContain("cdcdcdcdcd");

    // A shallower checkout can hide that parent again. Reuse the
    // original empty-tree comparison only after checking the boundary.
    history.shallow = true;
    delete history.parent;
    await reconnect();
    expect(document.body.textContent).toContain(t("commit.rootCommit"));
    expect(patch).toHaveBeenCalledTimes(2);
  },
);

it.each(["cached", "evicted"])(
  "keeps the mounted %s commit and its collapsed files after reconnecting",
  async (state) => {
    const { patch, openRepo, reconnect } = await renderPatch("commit");
    const header = document.querySelector<HTMLElement>(
      '[data-patch] [title="a.txt"]',
    )!;
    expect(document.body.textContent).toContain("context");
    header.click();
    flush();
    expect(document.body.textContent).not.toContain("context");
    if (state === "evicted") dropCachedCommits("local");
    await reconnect();
    expect(openRepo).toHaveBeenCalledTimes(2);
    expect(patch).toHaveBeenCalledOnce();
    expect(header.isConnected).toBe(true);
    expect(document.body.textContent).not.toContain("context");
    header.click();
    flush();
    expect(document.body.textContent).toContain("context");
  },
);
