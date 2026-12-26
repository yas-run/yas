import {
  createDefaultStoredWorkspaceSession,
  PALETTES,
  YAS_KV_MAX_INLINE_BYTES,
  type WorkspaceSessionPatch,
  type WorkspaceSessionWorkspace,
  type YasSession,
  type YasWasmModule,
  type YasWorkspace,
} from "@yas-run/core";
import { YasWorkspaceProvider } from "@yas-run/solid";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { defaultKeymap } from "@codemirror/commands";
import { openSearchPanel, search } from "@codemirror/search";
import { createSignal, onCleanup, createEffect, flush } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Workspace } from "../Workspace";
import { disarmPrefix } from "../keyPrefix";
import {
  saveActiveLayoutState,
  tabWorkspaceRef,
  terminalWorkspaceRef,
} from "../layout/store";
import { tabId } from "../ide/tabRegistry";
import { TILE_DND_MIME } from "../ide/tileDrag";
import { LayoutContainer } from "../layout/LayoutContainer";

const state = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const surfaceListeners = new Set<() => void>();
  const session = {
    id: "dev:1",
    connectionId: "dev",
    ptyId: 1n,
    state: "active",
    title: "Terminal",
    tag: "",
  } as YasSession;
  let snapshot = {
    connections: [
      {
        id: "dev",
        status: "connected",
        ready: true,
        supportsKv: true,
        generation: 1,
      },
    ],
    sessions: [session],
    focusedSessionId: session.id,
  };
  const connection = {
    onTermAttention: () => () => {},
    surfaceStore: {
      getSurfaces: () => new Map(),
      onChange: (fn: () => void) => {
        surfaceListeners.add(fn);
        return () => surfaceListeners.delete(fn);
      },
      onActivated: () => () => {},
      setPresentationSmoothingEnabled: () => {},
    },
    setFontSize: () => {},
    setFontFamily: () => {},
    setSurfaceMaxFpsCap: () => {},
  };
  return {
    listeners,
    surfaceListeners,
    publish: () => {
      snapshot = {
        ...snapshot,
        connections: snapshot.connections.map((connection) => ({
          ...connection,
        })),
        sessions: snapshot.sessions.map((session) => ({ ...session })),
      };
      for (const listener of listeners) listener();
    },
    workspace: {
      activities: { getSnapshot: () => [], subscribe: () => () => {} },
      getSnapshot: () => snapshot,
      getConnection: () => connection,
      addConnection: () => {},
      removeConnection: () => {},
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      dispose: () => {},
      setVisibleSessions: () => {},
      setSurfaceDiagnosticsEnabled: () => {},
      getConnectionDebugStats: () => null,
      focusSession: vi.fn(),
      closeSession: vi.fn(async (_id: string) => {}),
      getSession: () => session,
      createSession: vi.fn(() => new Promise<YasSession>(() => {})),
      search: async () => [],
      sessionCwd: async () => null,
      kvFetch: async (_connectionId: string, key: string) =>
        key.startsWith("tabs/")
          ? { value: new TextEncoder().encode("editor:/src/example.ts") }
          : null,
      kvPut: async (..._args: Parameters<YasWorkspace["kvPut"]>) => ({
        mtimeNs: 1n,
      }),
      kvDelete: async (
        ...[, , options]: Parameters<YasWorkspace["kvDelete"]>
      ) => {
        options?.onCommitted?.(2n);
      },
      watchKv: async (..._args: Parameters<YasWorkspace["watchKv"]>) => ({
        mirror: { live: new Map() },
        close: () => {},
      }),
    },
  };
});

vi.mock("@yas-run/core", async (original) => ({
  ...(await original<typeof import("@yas-run/core")>()),
  measureCell: () => ({ w: 8, h: 16, pw: 8, ph: 16 }),
  YasWorkspace: class {
    constructor() {
      return state.workspace;
    }
  },
}));

// Keep the workspace, pane tree, and focus management real. Only the server
// and rendered terminal/editor internals sit outside this regression.
vi.mock("@yas-run/solid", async (original) => ({
  ...(await original<typeof import("@yas-run/solid")>()),
  YasTerminal: (props: {
    sessionId: string;
    focus?: boolean;
    readOnly?: boolean;
  }) => {
    const input = document.createElement("textarea");
    createEffect(
      () => props.sessionId,
      (id) => {
        input.dataset.terminal = id;
      },
    );
    createEffect(
      () => props.focus && !props.readOnly,
      (focused) => {
        if (focused) input.focus();
      },
    );
    return input;
  },
  YasSurfaceView: () => null,
}));

vi.mock("../ide/YasTile", () => ({
  YasTile: () => {
    const host = document.createElement("div");
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: "const answer = 42;",
        extensions: [keymap.of(defaultKeymap), search()],
      }),
    });
    view.contentDOM.dataset.editor = "";
    openSearchPanel(view);
    host.querySelector<HTMLInputElement>(
      'input[name="search"]',
    )!.dataset.editorSearch = "";
    onCleanup(() => view.destroy());
    return host;
  },
}));

let dispose: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([
    {} as DOMRect,
  ] as unknown as DOMRectList);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  disarmPrefix();
  state.listeners.clear();
  state.surfaceListeners.clear();
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function key(key: string, ctrlKey = false, altKey = false) {
  document.activeElement!.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      ctrlKey,
      altKey,
      bubbles: true,
      cancelable: true,
    }),
  );
  flush();
}

it.each(["[data-editor]", "[data-editor-search]"])(
  "preserves %s focus through prefix arm/cancel and workspace updates",
  async (selector) => {
    saveActiveLayoutState(
      {
        name: "Editor and terminal",
        root: {
          type: "split",
          direction: "horizontal",
          children: [
            { node: { type: "leaf" }, weight: 1 },
            { node: { type: "leaf" }, weight: 1 },
          ],
        },
      },
      {
        "0": tabWorkspaceRef("dev", tabId("editor:/src/example.ts")),
        "1": terminalWorkspaceRef("dev", 1n),
      },
      "0",
    );
    dispose = render(
      () => (
        <Workspace
          connections={[{ id: "dev", label: "Development" }]}
          wasm={{} as YasWasmModule}
          onAuthError={() => {}}
        />
      ),
      document.body,
    );
    await vi.advanceTimersByTimeAsync(50);
    const editor = document.querySelector<HTMLElement>(selector)!;
    expect(editor).not.toBeNull();
    expect(document.querySelector('[data-terminal="dev:1"]')).not.toBeNull();
    const view = EditorView.findFromDOM(editor.closest(".cm-editor")!)!;
    view.dispatch({ selection: { anchor: 5 } });
    if (editor instanceof HTMLInputElement) {
      editor.value = "unfinished query";
      editor.setSelectionRange(3, 7);
    }
    editor.focus();
    await vi.advanceTimersByTimeAsync(50);
    expect(document.activeElement).toBe(editor);

    const check = () => {
      expect(document.querySelector(selector)).toBe(editor);
      expect(document.activeElement).toBe(editor);
      expect(view.state.selection.main.anchor).toBe(5);
      if (editor instanceof HTMLInputElement) {
        expect(editor.value).toBe("unfinished query");
        expect([editor.selectionStart, editor.selectionEnd]).toEqual([3, 7]);
      }
      expect(
        editor
          .closest("[data-yas-pane-focused]")
          ?.getAttribute("data-yas-pane-id"),
      ).toBe("0");
    };
    key("b", true);
    expect(
      document.querySelector('[aria-label="Keys behind Ctrl+B"]'),
    ).not.toBeNull();
    check();
    state.publish();
    await vi.advanceTimersByTimeAsync(50);
    check();
    key("Escape");
    expect(
      document.querySelector('[aria-label="Keys behind Ctrl+B"]'),
    ).toBeNull();
    check();
    state.publish();
    await vi.advanceTimersByTimeAsync(50);
    check();

    // Selecting a different pane remains an explicit focus handoff.
    key("b", true);
    key("2");
    await vi.advanceTimersByTimeAsync(50);
    expect(document.activeElement).toBe(
      document.querySelector('[data-yas-pane-id="1"] [data-terminal="dev:1"]'),
    );
    key("b", true);
    key("1");
    await vi.advanceTimersByTimeAsync(50);
    expect(document.activeElement).toBe(view.contentDOM);
    expect(view.state.selection.main.anchor).toBe(5);
  },
);

it("does not autofocus an editor while its layout is hidden", async () => {
  const [visible, setVisible] = createSignal(true);
  dispose = render(
    () => (
      <YasWorkspaceProvider
        workspace={state.workspace as unknown as YasWorkspace}
      >
        <LayoutContainer
          layout={{ name: "Editor", root: { type: "leaf" } }}
          onLayoutChange={() => {}}
          connectionId="dev"
          palette={PALETTES[0]}
          fontFamily="monospace"
          fontSize={14}
          focusedSessionId={null}
          lruSessionIds={[]}
          manageVisibility={visible()}
          storedAssignments={{
            "0": tabWorkspaceRef("dev", tabId("editor:/src/example.ts")),
          }}
          storedFocusedPaneId="0"
          onFocusSession={() => {}}
        />
      </YasWorkspaceProvider>
    ),
    document.body,
  );
  await vi.advanceTimersByTimeAsync(50);
  const editor = document.querySelector<HTMLElement>("[data-editor]")!;
  editor.focus();
  const focus = vi.spyOn(editor, "focus");
  setVisible(false);
  await vi.advanceTimersByTimeAsync(50);
  expect(document.activeElement).toBe(editor);
  expect(focus).not.toHaveBeenCalled();

  // Hiding also must not reclaim focus that became unowned just beforehand.
  setVisible(true);
  editor.blur();
  setVisible(false);
  state.publish();
  await vi.advanceTimersByTimeAsync(50);
  expect(document.activeElement).toBe(document.body);
  expect(focus).not.toHaveBeenCalled();
  expect(document.querySelector("[data-editor]")).toBe(editor);
});

function mountPane(
  ref: string | null,
  {
    legacyMain = false,
    initialSplit = false,
  }: { legacyMain?: boolean; initialSplit?: boolean } = {},
) {
  const record = createDefaultStoredWorkspaceSession({
    id: "00000000-0000-4000-8000-000000000001",
  });
  const [current, publish] = createSignal<typeof record>({
    ...record,
    workspace: {
      ...record.workspace,
      layout:
        legacyMain || !ref ? null : { name: "Single", root: { type: "leaf" } },
      assignments: legacyMain || !ref ? {} : { "0": ref },
      ...(initialSplit && ref ? editorSplit(ref) : {}),
      main: legacyMain ? ref : null,
      panels: { ...record.workspace.panels, previewOpen: true },
    },
  });
  const patch = vi.fn(async (_edit: WorkspaceSessionPatch) => {});
  const [restoring, setRestoring] = createSignal(initialSplit);
  dispose = render(
    () => (
      <Workspace
        connections={[{ id: "dev", label: "Development" }]}
        wasm={{} as YasWasmModule}
        workspaceSession={{
          id: record.id,
          current,
          patch,
          restoring,
          finishRestoring: () => setRestoring(false),
          setRemoteActive: async () => {},
        }}
        onAuthError={() => {}}
      />
    ),
    document.body,
  );
  return { current, publish, patch, restoring };
}

async function mountWatchedPane(ref: string, legacyMain = false) {
  const mounted = mountPane(ref, { legacyMain });
  await vi.advanceTimersByTimeAsync(50);
  mounted.patch.mockClear();
  return mounted;
}

function editorSplit(
  ref: string,
  weight = 1,
): Pick<WorkspaceSessionWorkspace, "layout" | "assignments"> {
  return {
    layout: {
      name: "Split",
      root: {
        type: "split",
        direction: "horizontal",
        children: [
          { node: { type: "leaf" }, weight },
          { node: { type: "leaf" }, weight: 1 },
        ],
      },
    },
    assignments: { "0": terminalWorkspaceRef("dev", 1n), "1": ref },
  };
}

it.each(["miss", "delay", "retry"])("restores a split on %s", async (read) => {
  const put = vi.spyOn(state.workspace, "kvPut");
  const watchKv = state.workspace.watchKv;
  let failWatch = read === "retry";
  const watch = vi
    .spyOn(state.workspace, "watchKv")
    .mockImplementation(async (...args) => {
      if (failWatch && args[1] === "tabs/") {
        failWatch = false;
        throw new Error("tab watch temporarily unavailable");
      }
      return watchKv(...args);
    });
  const fetchTab = vi
    .spyOn(state.workspace, "kvFetch")
    .mockImplementation(async (_connectionId, key) =>
      read === "delay" && key.startsWith("tabs/")
        ? new Promise<null>(() => {})
        : null,
    );
  const { current, publish, patch } = await mountWatchedPane(
    terminalWorkspaceRef("dev", 1n),
  );
  put.mockClear();
  const bare = "editor:/src/example.ts";
  const id = tabId(bare);
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      ...editorSplit(tabWorkspaceRef("dev", id)),
    },
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(fetchTab).toHaveBeenCalledWith("dev", `tabs/${id}`);
  expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(2);
  expect(patch).not.toHaveBeenCalled();

  if (read === "retry") await vi.advanceTimersByTimeAsync(500);
  const tabs = watch.mock.calls.filter(([, prefix]) => prefix === "tabs/");
  expect(tabs).toHaveLength(read === "retry" ? 2 : 1);
  const value = new TextEncoder().encode(bare);
  tabs.at(-1)![2]!.onUpdate!({
    snapshotDone: true,
    live: new Map([
      [
        `tabs/${id}`,
        { value, size: value.length, hash: new Uint8Array(32), mtimeNs: 1n },
      ],
    ]),
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(
    document.querySelector('[data-yas-pane-id="1"] [data-editor]'),
  ).toBeTruthy();
  expect(patch).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();

  // The watch has resolved the pane. A slow point read must no longer
  // block edits to this workspace.
  key("b", true);
  key("z");
  await vi.advanceTimersByTimeAsync(100);
  expect(patch.mock.calls.map(([edit]) => edit)).toEqual([
    { workspace: { soloedPaneId: "0" } },
  ]);
});

it("retries a missed web tab lookup when its metadata arrives without inline content", async () => {
  const watch = vi.spyOn(state.workspace, "watchKv");
  const bare = "web:localhost:8080/#" + "a".repeat(YAS_KV_MAX_INLINE_BYTES);
  const value = new TextEncoder().encode(bare);
  const id = tabId(bare);
  const key = `tabs/${id}`;
  let registered = false;
  const fetchTab = vi.fn(async () => (registered ? { value } : null));
  vi.spyOn(state.workspace, "kvFetch").mockImplementation(async (_, k) =>
    k === key ? fetchTab() : null,
  );
  const { current, publish, patch } = await mountWatchedPane(
    terminalWorkspaceRef("dev", 1n),
  );
  const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      ...editorSplit(tabWorkspaceRef("dev", id)),
    },
  });
  await vi.advanceTimersByTimeAsync(50);
  expect(fetchTab).toHaveBeenCalledOnce();
  const host = () =>
    document.querySelector('[data-yas-web-pane-host="pane:1"]');
  expect(host()).toBeNull();
  tabs.onUpdate!({ snapshotDone: true, live: tabSnapshot("editor:/other") });
  await vi.advanceTimersByTimeAsync(50);
  expect(fetchTab).toHaveBeenCalledOnce();

  registered = true;
  const entry = {
    value: null,
    size: value.length,
    hash: new Uint8Array(32),
    mtimeNs: 2n,
  };
  tabs.onUpdate!({ snapshotDone: true, live: new Map([[key, entry]]) });
  await vi.advanceTimersByTimeAsync(50);
  expect(fetchTab).toHaveBeenCalledTimes(2);
  expect(host()).toBeTruthy();
  expect(patch).not.toHaveBeenCalled();
});

it("bounds tab watch retries across connection updates and cancels them on detach", async () => {
  const watchKv = state.workspace.watchKv;
  const attempts = vi.fn();
  vi.spyOn(state.workspace, "watchKv").mockImplementation(async (...args) => {
    if (args[1] !== "tabs/") return watchKv(...args);
    attempts();
    throw new Error("tab watch unavailable");
  });
  const ref = terminalWorkspaceRef("dev", 1n);
  mountPane(ref);
  await vi.advanceTimersByTimeAsync(0);
  for (let attempt = 1; attempt <= 5; attempt++) {
    state.publish();
    await vi.advanceTimersByTimeAsync(250 * attempt - 1);
    expect(attempts).toHaveBeenCalledTimes(attempt);
    await vi.advanceTimersByTimeAsync(1);
  }
  state.publish();
  await vi.advanceTimersByTimeAsync(2000);
  expect(attempts).toHaveBeenCalledTimes(6);

  dispose!();
  await mountWatchedPane(ref);
  expect(attempts).toHaveBeenCalledTimes(7);
  dispose!();
  dispose = undefined;
  await vi.advanceTimersByTimeAsync(500);
  expect(attempts).toHaveBeenCalledTimes(7);
});

function dropBesideFirstPane(assignment: string, side: "left" | "right") {
  const pane = document.querySelector<HTMLElement>('[data-yas-pane-id="0"]')!;
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 500, 300);
  const event = new MouseEvent("drop", {
    bubbles: true,
    clientX: side === "left" ? 1 : 499,
    clientY: 150,
  });
  Object.defineProperty(event, "dataTransfer", {
    value: {
      getData: (type: string) => (type === TILE_DND_MIME ? assignment : ""),
    },
  });
  pane.dispatchEvent(event);
}

it.each([
  "hide",
  "detach",
  "timer",
  "collapse",
  "solo",
  "second resize",
  "launch",
])(
  "rebases a pending resize while a peer's tab lookup stalls (%s)",
  async (event) => {
    const { current, publish, patch } = await mountWatchedPane(
      terminalWorkspaceRef("dev", 1n),
    );
    function split(path: string) {
      const ref = tabWorkspaceRef("dev", tabId("editor:" + path));
      publish({
        ...current(),
        workspace: { ...current().workspace, ...editorSplit(ref) },
      });
    }
    const single = current();
    split("/src/example.ts");
    await vi.advanceTimersByTimeAsync(100);
    expect(
      document.querySelector('[data-yas-pane-id="1"] [data-editor]'),
    ).toBeTruthy();
    patch.mockClear();
    key("b", true);
    key("ArrowRight", false, true);
    await vi.advanceTimersByTimeAsync(10);
    expect(patch).not.toHaveBeenCalled();
    const read = vi
      .spyOn(state.workspace, "kvFetch")
      .mockImplementation(async () => new Promise<null>(() => {}));
    split("/src/pending.ts");
    await vi.advanceTimersByTimeAsync(5);
    expect(read).toHaveBeenCalledWith(
      "dev",
      "tabs/" + tabId("editor:/src/pending.ts"),
    );
    expect(patch).not.toHaveBeenCalled();
    if (event === "collapse") {
      publish(single);
      await vi.advanceTimersByTimeAsync(50);
      expect(patch).not.toHaveBeenCalled();
      return;
    }
    if (event === "hide") window.dispatchEvent(new Event("pagehide"));
    if (event === "detach") {
      dispose!();
      dispose = undefined;
    }
    if (event === "solo" || event === "second resize") {
      key("b", true);
      if (event === "solo") key("z");
      else key("ArrowRight", false, true);
    }
    if (event === "launch") {
      key("b", true);
      key("Enter");
      await vi.advanceTimersByTimeAsync(1_100);
      expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(3);
    } else if (event !== "hide" && event !== "detach") {
      await vi.advanceTimersByTimeAsync(34);
      expect(patch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(patch).toHaveBeenCalledOnce();
    const edit = patch.mock.calls[0][0].workspace!;
    expect(edit.assignments).toBeUndefined();
    expect(edit.layout?.root).toMatchObject({
      type: "split",
      children: [{ weight: 1.1 }, { weight: 0.9 }],
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(patch).toHaveBeenCalledOnce();
    if (event === "solo" || event === "second resize") {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(patch).toHaveBeenCalledTimes(2);
      const later = patch.mock.calls[1][0].workspace!;
      if (event === "solo") expect(later).toEqual({ soloedPaneId: "0" });
      else
        expect(later.layout?.root).toMatchObject({
          children: [{ weight: 1.2 }, { weight: 0.8 }],
        });
    }
  },
);

it.each([
  { change: "resize", panes: 3, editorPane: "2" },
  { change: "swap", panes: 3, editorPane: "0" },
  { change: "collapse", panes: 1, editorPane: null },
  { change: "split", panes: 2, editorPane: "1" },
])(
  "does not undo a peer edit during a local terminal launch ($change)",
  async ({ change, panes, editorPane }) => {
    let finish!: (session: YasSession) => void;
    state.workspace.createSession.mockReturnValueOnce(
      new Promise<YasSession>((resolve) => (finish = resolve)),
    );
    const terminal = terminalWorkspaceRef("dev", 1n);
    const { current, publish, patch } = await mountWatchedPane(terminal);
    const single = current();
    const editor = tabWorkspaceRef("dev", tabId("editor:/src/example.ts"));
    if (change !== "split") {
      publish({
        ...current(),
        workspace: { ...current().workspace, ...editorSplit(editor) },
      });
      await vi.advanceTimersByTimeAsync(100);
    }
    patch.mockClear();
    key("b", true);
    key("Enter");
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(
      change === "split" ? 2 : 3,
    );

    const next = editorSplit(editor, change === "resize" ? 2 : 1);
    if (change === "swap") next.assignments = { "0": editor, "1": terminal };
    publish(
      change === "collapse"
        ? single
        : {
            ...current(),
            workspace: { ...current().workspace, ...next },
          },
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(panes);
    if (editorPane !== null) {
      expect(
        document.querySelector(
          `[data-yas-pane-id="${editorPane}"] [data-editor]`,
        ),
      ).toBeTruthy();
    }
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(50);
    expect(patch).not.toHaveBeenCalled();

    const sessions = state.workspace.getSnapshot().sessions;
    const created = { ...sessions[0], id: "dev:2", ptyId: 2n };
    sessions.push(created);
    state.publish();
    try {
      finish(created);
      await vi.advanceTimersByTimeAsync(100);
      const saved = patch.mock.calls.at(-1)?.[0].workspace;
      const launched = terminalWorkspaceRef("dev", 2n);
      expect(saved?.assignments).toEqual(
        change === "collapse"
          ? { "0": terminal, "1": launched }
          : change === "swap"
            ? { "0": editor, "1": launched, "2": terminal }
            : { "0": terminal, "1": launched, "2": editor },
      );
      if (change === "resize")
        expect(saved?.layout?.root).toMatchObject({
          children: [{ weight: 2 }, { weight: 1 }, { weight: 1 }],
        });
    } finally {
      sessions.pop();
      state.publish();
    }
  },
);

it.each(["hide", "detach", "wait"])(
  "saves edits made during a terminal launch without its empty pane (%s)",
  async (event) => {
    const { current, publish, patch } = await mountWatchedPane(
      terminalWorkspaceRef("dev", 1n),
    );
    const editor = tabWorkspaceRef("dev", tabId("editor:/src/example.ts"));
    publish({
      ...current(),
      workspace: { ...current().workspace, ...editorSplit(editor) },
    });
    await vi.advanceTimersByTimeAsync(100);
    patch.mockClear();
    key("b", true);
    key("Enter");
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(3);
    // The reservation alone is not an edit.
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(50);
    expect(patch).not.toHaveBeenCalled();

    key("b", true);
    key("1");
    key("b", true);
    key("ArrowRight", false, true);
    await vi.advanceTimersByTimeAsync(100);
    expect(patch).not.toHaveBeenCalled();
    if (event === "hide") window.dispatchEvent(new Event("pagehide"));
    else if (event === "wait") await vi.advanceTimersByTimeAsync(1_000);
    else {
      dispose!();
      dispose = undefined;
    }
    expect(patch).toHaveBeenCalledOnce();
    const edit = patch.mock.calls[0][0].workspace!;
    expect(edit.assignments ?? current().workspace.assignments).toEqual(
      current().workspace.assignments,
    );
    const root = edit.layout!.root;
    if (root.type !== "split") throw new Error("expected a split");
    expect(root.children).toHaveLength(2);
    expect(root.children[0].weight).toBeGreaterThan(1);
  },
);

it.each(["hide", "detach", "launch", "wait"])(
  "keeps a divider edit during the initial tab lookup (%s)",
  async (event) => {
    vi.spyOn(state.workspace, "kvFetch").mockImplementation(
      async () => new Promise<null>(() => {}),
    );
    const ref = tabWorkspaceRef("dev", tabId("editor:/src/pending.ts"));
    const { patch, restoring } = mountPane(ref, { initialSplit: true });
    await vi.advanceTimersByTimeAsync(event === "wait" ? 1_100 : 100);
    expect(restoring()).toBe(true);
    if (event === "launch") {
      key("b", true);
      key("Enter");
      await vi.advanceTimersByTimeAsync(50);
      expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(3);
      key("b", true);
      key("1");
    }
    window.dispatchEvent(new Event("pagehide"));
    expect(patch).not.toHaveBeenCalled();
    key("b", true);
    key("ArrowRight", false, true);
    await vi.advanceTimersByTimeAsync(100);
    expect(patch).not.toHaveBeenCalled();
    if (event === "wait") {
      await vi.advanceTimersByTimeAsync(900);
      expect(restoring()).toBe(true);
    } else if (event === "detach") {
      dispose!();
      dispose = undefined;
    } else window.dispatchEvent(new Event("pagehide"));
    expect(patch).toHaveBeenCalledOnce();
    const edit = patch.mock.calls[0][0].workspace!;
    expect(Object.keys(edit)).toEqual(["layout"]);
    expect(edit.layout?.root).toMatchObject({
      children: [{ weight: 1.1 }, { weight: event === "launch" ? 1 : 0.9 }],
    });
  },
);

it.each(["hide", "detach", "wait"])(
  "saves a resize made while a peer's tab is loading (%s)",
  async (event) => {
    const { current, publish, patch } = await mountWatchedPane(
      terminalWorkspaceRef("dev", 1n),
    );
    vi.spyOn(state.workspace, "kvFetch").mockImplementation(
      async () => new Promise<null>(() => {}),
    );
    const pending = tabWorkspaceRef("dev", tabId("editor:/src/pending.ts"));
    publish({
      ...current(),
      workspace: { ...current().workspace, ...editorSplit(pending) },
    });
    await vi.advanceTimersByTimeAsync(100);
    patch.mockClear();
    key("b", true);
    key("ArrowRight", false, true);
    await vi.advanceTimersByTimeAsync(100);
    expect(patch).not.toHaveBeenCalled();
    if (event === "hide") window.dispatchEvent(new Event("pagehide"));
    else if (event === "wait") await vi.advanceTimersByTimeAsync(1_000);
    else {
      dispose!();
      dispose = undefined;
    }
    expect(patch).toHaveBeenCalledOnce();
    const edit = patch.mock.calls[0][0].workspace!;
    expect(edit.assignments).toBeUndefined();
    expect(edit.layout?.root).toMatchObject({
      children: [{ weight: 1.1 }, { weight: 0.9 }],
    });
  },
);

it("registers and parks a local editor while another tab is loading", async () => {
  const put = vi.spyOn(state.workspace, "kvPut");
  const pending = tabId("editor:/src/pending.ts");
  vi.spyOn(state.workspace, "kvFetch").mockImplementation(async (_, key) =>
    key === `tabs/${pending}` ? new Promise<null>(() => {}) : null,
  );
  const { current, publish, patch } = await mountWatchedPane(
    terminalWorkspaceRef("dev", 1n),
  );
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      ...editorSplit(tabWorkspaceRef("dev", pending)),
    },
  });
  flush();
  put.mockClear();
  dropBesideFirstPane("editor:dev:/src/example.ts", "left");
  await vi.advanceTimersByTimeAsync(50);
  expect(
    document.querySelector("[data-yas-pane-focused] [data-editor]"),
  ).toBeTruthy();
  const bare = "editor:/src/example.ts";
  expect(put).toHaveBeenCalledWith(
    "dev",
    `tabs/${tabId(bare)}`,
    new TextEncoder().encode(bare),
    expect.objectContaining({ onCommitted: expect.any(Function) }),
  );

  key("b", true);
  key("q");
  await vi.advanceTimersByTimeAsync(50);
  expect(
    document.querySelector(
      '[data-yas-preview-assignment="editor:dev:/src/example.ts"]',
    ),
  ).toBeTruthy();
  expect(patch).not.toHaveBeenCalled();
});

it("keeps a pending tab lookup through a peer's pane move", async () => {
  const bare = "editor:/src/example.ts";
  const id = tabId(bare);
  const ref = tabWorkspaceRef("dev", id);
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => (finish = resolve));
  const read = vi
    .spyOn(state.workspace, "kvFetch")
    .mockImplementation(async (_connectionId, key) => {
      if (key !== `tabs/${id}`) return null;
      await pending;
      return { value: new TextEncoder().encode(bare) };
    });
  const { current, publish } = await mountWatchedPane(ref);
  expect(read).toHaveBeenCalledWith("dev", `tabs/${id}`);
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      ...editorSplit(ref),
    },
  });
  flush();
  finish();
  await vi.advanceTimersByTimeAsync(50);
  expect(
    read.mock.calls.filter(([, key]) => key === `tabs/${id}`),
  ).toHaveLength(1);
  expect(
    document.querySelector('[data-yas-pane-id="1"] [data-editor]'),
  ).toBeTruthy();
  expect(
    document.querySelector('[data-yas-pane-id="0"] [data-terminal]'),
  ).toBeTruthy();
});

it("does not mutate the tab registry when a peer parks an editor and shows its preview", async () => {
  const put = vi.spyOn(state.workspace, "kvPut");
  const remove = vi.spyOn(state.workspace, "kvDelete");
  const editor = tabWorkspaceRef("dev", tabId("editor:/src/example.ts"));
  const { current, publish } = await mountWatchedPane(editor);
  put.mockClear();
  const preview = "preview:/src/example.ts";
  const fetchTab = vi.spyOn(state.workspace, "kvFetch").mockResolvedValue({
    value: new TextEncoder().encode(preview),
  });
  const id = tabId(preview);
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      assignments: { "0": tabWorkspaceRef("dev", id) },
      parkedPlacements: { [editor]: { mode: "tiled" } },
    },
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(fetchTab).toHaveBeenCalledWith("dev", `tabs/${id}`);
  expect(remove).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
});

it("keeps a focused editor in place when a peer splits and resizes its pane", async () => {
  const put = vi.spyOn(state.workspace, "kvPut");
  const ref = tabWorkspaceRef("dev", tabId("editor:/src/example.ts"));
  const { current, publish, patch } = await mountWatchedPane(ref);
  put.mockClear();
  const search = document.querySelector<HTMLInputElement>(
    "[data-editor-search]",
  )!;
  search.focus();
  expect(document.activeElement).toBe(search);
  for (const weight of [1, 2]) {
    publish({
      ...current(),
      workspace: {
        ...current().workspace,
        ...editorSplit(ref, weight),
      },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(
      document.querySelector('[data-yas-pane-id="1"] [data-editor-search]'),
    ).toBe(search);
    expect(document.activeElement).toBe(search);
    expect(patch).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  }
});

it("keeps a parked terminal mounted during a local terminal launch", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  const editor = tabWorkspaceRef("dev", tabId("editor:/src/example.ts"));
  const { patch } = await mountWatchedPane(editor);
  const terminal = () =>
    document.querySelector(
      '[data-yas-preview-assignment] [data-terminal="dev:1"]',
    );
  const preview = terminal();
  expect(preview).toBeTruthy();
  key("b", true);
  key("Enter");
  await vi.advanceTimersByTimeAsync(50);
  expect(state.workspace.createSession).toHaveBeenCalledOnce();
  expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(2);
  expect(terminal()).toBe(preview);
  expect(patch).not.toHaveBeenCalled();
});

it.each(["q", "x"])(
  "honors a pane removal with Ctrl+B %s before terminal creation completes",
  async (action) => {
    const { workspace } = state;
    let finish!: (session: YasSession) => void;
    workspace.createSession.mockReturnValueOnce(
      new Promise<YasSession>((resolve) => (finish = resolve)),
    );
    const editor = tabWorkspaceRef("dev", tabId("editor:/src/example.ts"));
    const { patch } = await mountWatchedPane(editor);
    key("b", true);
    key("Enter");
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(2);
    key("b", true);
    key(action);
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(1);
    workspace.focusSession.mockClear();

    const sessions = workspace.getSnapshot().sessions;
    const created = { ...sessions[0], id: "dev:2", ptyId: 2n };
    sessions.push(created);
    state.publish();
    try {
      finish(created);
      await vi.advanceTimersByTimeAsync(50);
      expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(1);
      expect(
        document.querySelector("[data-yas-pane-id] [data-editor]"),
      ).toBeTruthy();
      expect(workspace.focusSession).not.toHaveBeenCalledWith(created.id);
      if (action === "x") {
        expect(workspace.closeSession).toHaveBeenCalledExactlyOnceWith(
          created.id,
        );
      } else {
        expect(workspace.closeSession).not.toHaveBeenCalled();
        expect(
          patch.mock.calls.at(-1)?.[0].workspace?.parkedPlacements,
        ).toEqual({
          [terminalWorkspaceRef("dev", 2n)]: { mode: "tiled" },
        });
      }
    } finally {
      workspace.getSnapshot().sessions.pop();
      state.publish();
    }
  },
);

it("keeps a parked terminal mounted while a peer opens a pending tab", async () => {
  const editor = tabWorkspaceRef("dev", tabId("editor:/src/example.ts"));
  const { current, publish } = await mountWatchedPane(editor);
  const terminal = () =>
    document.querySelector(
      '[data-yas-preview-assignment] [data-terminal="dev:1"]',
    );
  const preview = terminal();
  expect(preview).toBeTruthy();
  const pending = tabId("editor:/src/pending.ts");
  const read = vi
    .spyOn(state.workspace, "kvFetch")
    .mockImplementation(async (_, key) =>
      key === `tabs/${pending}` ? new Promise<null>(() => {}) : null,
    );
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      ...editorSplit(editor),
      assignments: { "0": editor, "1": tabWorkspaceRef("dev", pending) },
    },
  });
  await vi.advanceTimersByTimeAsync(50);
  expect(read).toHaveBeenCalledWith("dev", `tabs/${pending}`);
  expect(terminal()).toBe(preview);
});

it("keeps a legacy main editor in the dock when a peer parks it", async () => {
  const put = vi.spyOn(state.workspace, "kvPut");
  const fetchTab = vi.spyOn(state.workspace, "kvFetch");
  const editor = tabWorkspaceRef("dev", tabId("editor:/src/example.ts"));
  const { current, publish } = await mountWatchedPane(editor, true);
  expect(
    document.querySelector("[data-yas-pane-id] [data-editor]"),
  ).toBeTruthy();
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      main: null,
      assignments: { "0": terminalWorkspaceRef("dev", 1n) },
      parkedPlacements: { [editor]: { mode: "tiled" } },
    },
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(
    document.querySelector("[data-yas-pane-id] [data-terminal]"),
  ).toBeTruthy();
  expect(
    document.querySelector(
      '[data-yas-preview-assignment="editor:dev:/src/example.ts"]',
    ),
  ).toBeTruthy();
  expect(
    fetchTab.mock.calls.filter(([, key]) => key.startsWith("tabs/")),
  ).toHaveLength(1);
  expect(put).not.toHaveBeenCalled();
});

it.each([
  "layout first",
  "registry first",
  "during reconnect",
  "reset after deletion",
  "before first tab snapshot",
  "during point read",
])("drops a peer-closed editor from the dock (%s)", async (order) => {
  const watch = vi.spyOn(state.workspace, "watchKv");
  const bare = "editor:/src/example.ts";
  const id = tabId(bare);
  const value = new TextEncoder().encode(bare);
  let resolveRead!: () => void;
  if (order === "during point read") {
    vi.spyOn(state.workspace, "kvFetch").mockImplementation(
      async (_id, key) => {
        if (key !== `tabs/${id}`) return null;
        await new Promise<void>((resolve) => (resolveRead = resolve));
        return { value };
      },
    );
  }
  const { current, publish, patch } = await mountWatchedPane(
    tabWorkspaceRef("dev", id),
  );
  const tabs = () =>
    watch.mock.calls.filter(([, prefix]) => prefix === "tabs/").at(-1)![2]!;
  const update = tabs().onUpdate!;
  const live = new Map([
    [
      `tabs/${id}`,
      { value, size: value.length, hash: new Uint8Array(32), mtimeNs: 1n },
    ],
  ]);
  if (order !== "before first tab snapshot") {
    update({ snapshotDone: true, live });
    flush();
  }
  const closePane = () => {
    publish({
      ...current(),
      workspace: {
        ...current().workspace,
        assignments: { "0": terminalWorkspaceRef("dev", 1n) },
      },
    });
    flush();
  };
  const closeTab = () => {
    live.clear();
    tabs().onUpdate!({ snapshotDone: true, live });
    flush();
  };
  if (order === "during point read") {
    closeTab();
    resolveRead();
    await vi.advanceTimersByTimeAsync(50);
    // The delayed read also delayed initial panel hydration.
    for (const [edit] of patch.mock.calls) {
      expect(edit).toEqual({ workspace: { panels: expect.any(Object) } });
    }
    patch.mockClear();
    closePane();
  } else if (order === "reset after deletion") {
    closePane();
    live.clear();
    update({ snapshotDone: true, live });
    update({ snapshotDone: false, live });
  } else if (order !== "registry first") {
    closePane();
    // A watch reset or dropped connection alone does not close a tab.
    if (order === "during reconnect") {
      tabs().onClosed!(new Error("transport closed"));
      await vi.advanceTimersByTimeAsync(300);
      expect(tabs().onUpdate).not.toBe(update);
    } else {
      update({ snapshotDone: false, live: new Map() });
    }
    flush();
    expect(
      document.querySelector(
        '[data-yas-preview-assignment="editor:dev:/src/example.ts"]',
      ),
    ).toBeTruthy();
    closeTab();
  } else {
    closeTab();
    closePane();
  }
  await vi.advanceTimersByTimeAsync(100);
  expect(
    document.querySelector("[data-yas-pane-id] [data-terminal]"),
  ).toBeTruthy();
  expect(
    document.querySelector(
      '[data-yas-preview-assignment="editor:dev:/src/example.ts"]',
    ),
  ).toBeNull();
  expect(patch).not.toHaveBeenCalled();
});

it.each(["together", "layout first", "assignment only"])(
  "does not replace a peer's first editor with an auto-filled terminal (%s)",
  async (order) => {
    const { current, publish, patch } = mountPane(null);
    flush();
    expect(
      document.querySelector("[data-yas-pane-id] [data-terminal]"),
    ).toBeTruthy();
    const layout = { name: "Single", root: { type: "leaf" as const } };
    if (order === "layout first") {
      publish({
        ...current(),
        workspace: { ...current().workspace, layout },
      });
      flush();
    }
    publish({
      ...current(),
      workspace: {
        ...current().workspace,
        layout: order === "assignment only" ? null : layout,
        assignments: {
          "0": tabWorkspaceRef("dev", tabId("editor:/src/example.ts")),
        },
      },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(
      document.querySelector("[data-yas-pane-id] [data-editor]"),
    ).toBeTruthy();
    for (const [edit] of patch.mock.calls) {
      expect(edit.workspace).not.toHaveProperty("assignments");
    }
  },
);

it("keeps an auto-filled terminal parked if a peer parks it during attach", async () => {
  const { current, publish, patch } = mountPane(null);
  flush();
  const pane = "[data-yas-pane-id] [data-terminal]";
  expect(document.querySelector(pane)).toBeTruthy();
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      layout: { name: "Single", root: { type: "leaf" } },
      parkedPlacements: {
        [terminalWorkspaceRef("dev", 1n)]: { mode: "tiled" },
      },
    },
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(document.querySelector(pane)).toBeNull();
  for (const [edit] of patch.mock.calls) {
    expect(edit.workspace).not.toHaveProperty("assignments");
    expect(edit.workspace).not.toHaveProperty("parkedPlacements");
  }
});

it.each([false, true])(
  "opens a watched web command in its reserved pane (floating: %s)",
  async (floating) => {
    const { current, publish, patch } = await mountWatchedPane(
      terminalWorkspaceRef("dev", 1n),
    );
    const url = "localhost:8080";
    publish({
      ...current(),
      workspace: {
        ...current().workspace,
        layout: {
          name: "Web command",
          root: {
            type: "split",
            direction: floating ? "workspace" : "horizontal",
            children: [
              { node: { type: "leaf" }, weight: 1 },
              {
                node: { type: "leaf", command: url },
                weight: 1,
                rect: floating
                  ? { x: 10, y: 10, width: 40, height: 50 }
                  : undefined,
              },
            ],
          },
        },
      },
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(2);
    expect(
      document.querySelector('[data-yas-web-pane-host="pane:1"]'),
    ).toBeTruthy();
    expect(patch).toHaveBeenCalledWith(
      {
        workspace: {
          assignments: {
            "0": terminalWorkspaceRef("dev", 1n),
            "1": tabWorkspaceRef("dev", tabId(`web:${url}`)),
          },
        },
      },
      expect.anything(),
      expect.any(Function),
    );
  },
);

it.each([
  "pending",
  "lagging",
  "caught up",
  "restarted",
  "restarted after close",
  "reconnected after close",
])(
  "checks web tab reads against the registry before restoring or parking (%s)",
  async (watchState) => {
    const snapshot = state.workspace.getSnapshot;
    let generation = 1;
    vi.spyOn(state.workspace, "getSnapshot").mockImplementation(() => ({
      ...snapshot(),
      connections: snapshot().connections.map((connection) => ({
        ...connection,
        generation,
        bootGeneration:
          watchState === "reconnected after close" ? 1n : BigInt(generation),
      })),
    }));
    const watch = vi.spyOn(state.workspace, "watchKv");
    const bare = "web:localhost:8080";
    const ref = tabWorkspaceRef("dev", tabId(bare));
    const terminal = terminalWorkspaceRef("dev", 1n);
    const { current, publish } = await mountWatchedPane(terminal);
    const tabs = () =>
      watch.mock.calls.filter(([, prefix]) => prefix === "tabs/").at(-1)![2]!;
    const absent = (revision: bigint) =>
      tabs().onUpdate!({ snapshotDone: true, revision, live: new Map() });
    const finishDelete =
      watchState === "reconnected after close" ? delayTabDelete() : undefined;
    if (watchState === "lagging") absent(1n);
    if (watchState === "restarted" || watchState.endsWith("after close")) {
      if (watchState === "restarted") {
        // The old watch saw a higher revision before the store restarted.
        absent(10n);
      } else {
        // The watch misses the DELETE at revision 2.
        tabs().onUpdate!({
          snapshotDone: true,
          revision: 1n,
          live: tabSnapshot(bare),
        });
        flush();
        closeWebPreview();
        await vi.advanceTimersByTimeAsync(50);
      }
      generation++;
      state.publish();
      await vi.advanceTimersByTimeAsync(50);
      expect(document.querySelector("iframe")).toBeNull();
    }
    flush();
    const lookup = vi
      .spyOn(state.workspace, "kvFetch")
      .mockImplementation(async (_, key) => {
        if (key !== `tabs/${tabId(bare)}`) return null;
        // A peer can close the tab while the read is in flight.
        if (watchState === "caught up") absent(4n);
        return {
          value: new TextEncoder().encode(bare),
          modificationRevision: 3n,
        };
      });
    const show = (assignment: string) =>
      publish({
        ...current(),
        workspace: { ...current().workspace, assignments: { "0": assignment } },
      });
    show(ref);
    if (finishDelete) {
      await vi.advanceTimersByTimeAsync(50);
      expect(lookup).not.toHaveBeenCalledWith("dev", `tabs/${tabId(bare)}`);
      finishDelete();
    }
    await vi.advanceTimersByTimeAsync(50);
    const original = document.querySelector("iframe");
    if (watchState === "caught up") {
      expect(original).toBeNull();
      // The pane remains reserved for a later reopen.
      tabs().onUpdate!({
        snapshotDone: true,
        revision: 5n,
        live: tabSnapshot(bare),
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(
        document.querySelector('[data-yas-web-pane-host="pane:0"]'),
      ).toBeTruthy();
      return;
    }
    expect(original).toBeTruthy();
    show(terminal);
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector("iframe")).toBe(original);

    absent(2n);
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector("iframe")).toBe(original);
    absent(4n);
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector("iframe")).toBeNull();
  },
);

it("moves a floating web pane with its host when a peer changes only its position", async () => {
  const bare = "web:localhost:8080";
  const ref = tabWorkspaceRef("dev", tabId(bare));
  const terminal = terminalWorkspaceRef("dev", 1n);
  vi.spyOn(state.workspace, "kvFetch").mockImplementation(async (_, key) =>
    key === `tabs/${tabId(bare)}`
      ? { value: new TextEncoder().encode(bare) }
      : null,
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const frame = this.closest<HTMLElement>(
        "[data-yas-floating-frame-index]",
      );
      return frame
        ? new DOMRect(parseFloat(frame.style.left) * 10, 100, 400, 300)
        : new DOMRect(0, 0, 1000, 600);
    },
  );
  const { current, publish } = await mountWatchedPane(terminal);
  const move = async (x: number) => {
    publish({
      ...current(),
      workspace: {
        ...current().workspace,
        layout: {
          name: "Floating",
          root: {
            type: "split",
            direction: "workspace",
            children: [
              { node: { type: "leaf" }, weight: 1 },
              {
                node: { type: "leaf" },
                weight: 1,
                rect: { x, y: 10, width: 40, height: 50 },
              },
            ],
          },
        },
        assignments: { "0": terminal, "1": ref },
      },
    });
    await vi.advanceTimersByTimeAsync(50);
  };
  await move(10);
  const frame = document.querySelector("iframe")!;
  const overlay = frame.closest<HTMLElement>(
    '[data-yas-workspace-focus-owner="web-pane"]',
  )!;
  expect(overlay.style.left).toBe("100px");
  await move(30);
  expect(document.querySelector("iframe")).toBe(frame);
  expect(overlay.style.left).toBe("300px");
});

it("moves a web preview when a peer puts another card above it", async () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const card = this.closest("[data-yas-preview-assignment]");
      if (!card) return new DOMRect(0, 0, 1000, 600);
      const cards = Array.from(
        document.querySelectorAll("[data-yas-preview-assignment]"),
      );
      return new DOMRect(800, 100 * cards.indexOf(card), 200, 100);
    },
  );
  const watch = vi.spyOn(state.workspace, "watchKv");
  await mountWatchedPane(terminalWorkspaceRef("dev", 1n));
  const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
  const live = tabSnapshot("web:localhost:8080");
  tabs.onUpdate!({ snapshotDone: true, revision: 1n, live });
  await vi.advanceTimersByTimeAsync(50);
  const frame = document.querySelector("iframe")!;
  const overlay = frame.closest<HTMLElement>(
    '[data-yas-workspace-focus-owner="web-pane"]',
  )!;
  expect(overlay.style.top).toBe("0px");
  tabs.onUpdate!({
    snapshotDone: true,
    revision: 2n,
    live: new Map([...live, ...tabSnapshot("manage:", 2n)]),
  });
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector("iframe")).toBe(frame);
  expect(overlay.style.top).toBe("100px");
});

it.each([
  { direction: "horizontal", owner: "pane" },
  { direction: "tabs", owner: "pane" },
  { direction: "horizontal", owner: "chrome" },
] as const)(
  "keeps keyboard focus with the $owner when a peer closes a web pane sibling in a $direction group",
  async ({ direction, owner }) => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return this.hasAttribute("data-yas-web-pane-host") &&
          !this.closest('[style*="display: none"]')
          ? new DOMRect(0, 0, 400, 300)
          : new DOMRect();
      },
    );
    const watch = vi.spyOn(state.workspace, "watchKv");
    const terminal = terminalWorkspaceRef("dev", 1n);
    const { current, publish } = await mountWatchedPane(terminal);
    const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
    const web = "web:localhost:8080";
    const editor = "editor:/src/example.ts";
    const webRef = tabWorkspaceRef("dev", tabId(web));
    const editorRef = tabWorkspaceRef("dev", tabId(editor));
    tabs.onUpdate!({
      snapshotDone: true,
      revision: 1n,
      live: new Map([...tabSnapshot(web), ...tabSnapshot(editor)]),
    });
    const split = editorSplit(editorRef);
    split.assignments = { "0": webRef, "1": editorRef };
    const nested = structuredClone(split);
    if (nested.layout?.root.type !== "split") throw new Error("Missing row");
    const group = editorSplit(webRef).layout!.root;
    if (group.type !== "split") throw new Error("Missing group");
    group.direction = direction;
    nested.layout.root.children[0].node = group;
    nested.assignments = { "0.0": terminal, "0.1": webRef, "1": editorRef };
    publish({ ...current(), workspace: { ...current().workspace, ...nested } });
    await vi.advanceTimersByTimeAsync(50);
    const frame = document.querySelector("iframe")!;
    expect(frame).not.toBeNull();
    const input = document.querySelector<HTMLElement>(
      '[data-yas-pane-id="0.0"] [data-terminal]',
    )!;
    input.focus();
    expect(document.activeElement).toBe(input);
    const button = document.createElement("button");
    document.body.append(button);
    if (owner === "chrome") button.focus();

    // The terminal disappears. Without a DOM handoff the keyboard recovery
    // timer chooses the editor on the right, taking layout focus with it.
    publish({ ...current(), workspace: { ...current().workspace, ...split } });
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector("iframe")).toBe(frame);
    expect(
      document
        .querySelector("[data-yas-pane-focused]")
        ?.getAttribute("data-yas-pane-id"),
    ).toBe("0");
    const overlay = frame.closest(
      '[data-yas-workspace-focus-owner="web-pane"]',
    );
    expect(document.activeElement).toBe(owner === "pane" ? overlay : button);
    if (owner === "pane") {
      key("b", true);
      expect(
        document.querySelector('[aria-label="Keys behind Ctrl+B"]'),
      ).not.toBeNull();
    }
  },
);

it("skips a parked web preview when recovering keyboard focus", async () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 400, 300),
  );
  const watch = vi.spyOn(state.workspace, "watchKv");
  const { current, publish } = await mountWatchedPane(
    terminalWorkspaceRef("dev", 1n),
  );
  const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
  const bare = "web:localhost:8080";
  tabs.onUpdate!({ snapshotDone: true, revision: 1n, live: tabSnapshot(bare) });
  await vi.advanceTimersByTimeAsync(50);
  const frame = document.querySelector("iframe")!;
  const wake = async () => {
    frame.focus();
    window.dispatchEvent(new Event("blur"));
    frame.blur();
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(50);
  };
  await wake();
  expect(document.activeElement).not.toBe(frame);

  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      ...editorSplit(tabWorkspaceRef("dev", tabId(bare))),
    },
  });
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector("iframe")).toBe(frame);
  await wake();
  expect(document.activeElement).toBe(frame);
});

it("keeps a parked web pane alive until its registry resolves after a watched restore", async () => {
  const watch = vi.spyOn(state.workspace, "watchKv");
  const bare = "web:localhost:8080";
  const value = new TextEncoder().encode(bare);
  const id = tabId(bare);
  const ref = tabWorkspaceRef("dev", id);
  const fetchTab = vi
    .spyOn(state.workspace, "kvFetch")
    .mockImplementation(async (_, key) =>
      key === `tabs/${id}` ? { value } : null,
    );
  const { current, publish } = await mountWatchedPane(ref);
  const preview = () =>
    document.querySelector(
      '[data-yas-preview-assignment="web:dev:localhost:8080"]',
    );
  const original = document.querySelector("iframe");
  expect(original).toBeTruthy();
  const win = original!.contentWindow;
  expect(win).toBeTruthy();
  const shown = current();
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      assignments: { "0": terminalWorkspaceRef("dev", 1n) },
      parkedPlacements: { [ref]: { mode: "tiled" } },
    },
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(preview()).toBeTruthy();
  expect(document.querySelector("iframe")).toBe(original);
  fetchTab.mockImplementation(async (_, key) =>
    key === `tabs/${id}` ? new Promise<null>(() => {}) : null,
  );
  publish(shown);
  await vi.advanceTimersByTimeAsync(100);
  expect(preview()).toBeTruthy();
  expect(document.querySelector("iframe")).toBe(original);
  const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/");
  tabs![2]!.onUpdate!({
    snapshotDone: true,
    live: new Map([
      [
        `tabs/${id}`,
        { value, size: value.length, hash: new Uint8Array(32), mtimeNs: 1n },
      ],
    ]),
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(
    document.querySelector('[data-yas-web-pane-host="pane:0"]'),
  ).toBeTruthy();
  expect(preview()).toBeNull();
  expect(document.querySelector("iframe")).toBe(original);
  for (const weight of [1, 2]) {
    publish({
      ...current(),
      workspace: { ...current().workspace, ...editorSplit(ref, weight) },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(
      document.querySelector('[data-yas-web-pane-host="pane:1"]'),
    ).toBeTruthy();
    expect(preview()).toBeNull();
    expect(document.querySelector("iframe")).toBe(original);
    expect(original!.contentWindow).toBe(win);
  }
});

function tabSnapshot(bare: string, mtimeNs = 1n) {
  const value = new TextEncoder().encode(bare);
  return new Map([
    [
      `tabs/${tabId(bare)}`,
      { value, size: value.length, hash: new Uint8Array(32), mtimeNs },
    ],
  ]);
}

function closeWebPreview() {
  const card = document.querySelector('[data-yas-preview-assignment^="web:"]')!;
  for (const type of ["touchstart", "touchmove", "touchend"]) {
    const clientX = type === "touchstart" ? 0 : 200;
    const changedTouches = [{ clientX, clientY: 0 }];
    card.dispatchEvent(
      Object.assign(new Event(type, { bubbles: true }), {
        changedTouches,
        touches: type === "touchend" ? [] : changedTouches,
      }),
    );
  }
}

it("releases a pending pane when its web preview is closed during a restore", async () => {
  const watch = vi.spyOn(state.workspace, "watchKv");
  const remove = vi.spyOn(state.workspace, "kvDelete");
  const terminal = terminalWorkspaceRef("dev", 1n);
  const { current, publish, patch } = await mountWatchedPane(terminal);
  const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
  const bare = "web:localhost:8080";
  const ref = tabWorkspaceRef("dev", tabId(bare));
  tabs.onUpdate!({ snapshotDone: true, live: tabSnapshot(bare) });
  flush();
  expect(document.querySelector("iframe")).toBeTruthy();
  tabs.onUpdate!({ snapshotDone: false, live: new Map() });
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => (finish = resolve));
  const read = vi
    .spyOn(state.workspace, "kvFetch")
    .mockImplementation(async (_, key) => {
      if (key !== `tabs/${tabId(bare)}`) return null;
      await pending;
      return { value: new TextEncoder().encode(bare) };
    });
  publish({
    ...current(),
    workspace: { ...current().workspace, ...editorSplit(ref) },
  });
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(2);
  expect(read).toHaveBeenCalledWith("dev", `tabs/${tabId(bare)}`);
  publish({
    ...current(),
    workspace: {
      ...current().workspace,
      assignments: { "0": ref, "1": terminal },
    },
  });
  await vi.advanceTimersByTimeAsync(50);
  closeWebPreview();
  await vi.advanceTimersByTimeAsync(50);
  expect(remove).toHaveBeenCalledWith(
    "dev",
    `tabs/${tabId(bare)}`,
    expect.anything(),
  );
  expect(document.querySelector("iframe")).toBeNull();
  finish();
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector("iframe")).toBeNull();
  expect(document.querySelectorAll("[data-yas-pane-id]")).toHaveLength(1);
  const saved = patch.mock.calls.at(-1)?.[0].workspace;
  expect(saved?.assignments).toEqual({ "0": terminal });
  expect(saved?.parkedPlacements).toBeUndefined();
});

it.each(["reset", "retry", "local close"])(
  "preserves a peer's web preview through watch recovery until closed (%s)",
  async (event) => {
    const watch = vi.spyOn(state.workspace, "watchKv");
    await mountWatchedPane(terminalWorkspaceRef("dev", 1n));
    const tabs = () =>
      watch.mock.calls.filter(([, prefix]) => prefix === "tabs/").at(-1)![2]!;
    const bare = "web:localhost:8080";
    const live = tabSnapshot(bare);
    tabs().onUpdate!({ snapshotDone: true, live });
    flush();
    const original = document.querySelector("iframe");
    expect(original).toBeTruthy();
    if (event !== "retry") {
      tabs().onUpdate!({ snapshotDone: false, live: new Map() });
    } else {
      tabs().onClosed!(new Error("watch closed"));
    }
    await vi.advanceTimersByTimeAsync(300);
    expect(document.querySelector("iframe")).toBe(original);
    if (event === "local close") {
      closeWebPreview();
      await vi.advanceTimersByTimeAsync(100);
      expect(document.querySelector("iframe")).toBeNull();
    } else {
      tabs().onUpdate!({ snapshotDone: true, live });
      flush();
      expect(document.querySelector("iframe")).toBe(original);
    }
    tabs().onUpdate!({ snapshotDone: true, live: new Map() });
    await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelector("iframe")).toBeNull();
  },
);

it("keeps a parked editor registered when its neighboring preview moves into its slot", async () => {
  const remove = vi.spyOn(state.workspace, "kvDelete");
  const editor = tabWorkspaceRef("dev", tabId("editor:/src/example.ts"));
  await mountWatchedPane(editor);
  dropBesideFirstPane("preview:dev:/src/example.ts", "right");
  await vi.advanceTimersByTimeAsync(50);
  expect(
    document.querySelectorAll("[data-yas-pane-id] [data-editor]"),
  ).toHaveLength(2);
  key("b", true);
  key("1");
  key("b", true);
  key("q");
  await vi.advanceTimersByTimeAsync(50);
  expect(
    document.querySelectorAll("[data-yas-pane-id] [data-editor]"),
  ).toHaveLength(1);
  expect(remove).not.toHaveBeenCalled();
  expect(
    document.querySelector(
      '[data-yas-preview-assignment="editor:dev:/src/example.ts"]',
    ),
  ).toBeTruthy();
});

it("does not reopen a just-closed tab when cycling before the watch echoes the delete", async () => {
  const watch = vi.spyOn(state.workspace, "watchKv");
  const remove = vi.spyOn(state.workspace, "kvDelete");
  const bare = "editor:/src/example.ts";
  const editor = tabWorkspaceRef("dev", tabId(bare));
  await mountWatchedPane(editor);
  const live = tabSnapshot(bare);
  const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
  tabs.onUpdate!({ snapshotDone: true, live });
  flush();
  key("b", true);
  key("x");
  await vi.advanceTimersByTimeAsync(50);
  expect(remove).toHaveBeenCalledOnce();
  expect(document.querySelector("[data-yas-pane-id] [data-editor]")).toBeNull();
  key("b", true);
  key("[");
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector("[data-yas-pane-id] [data-editor]")).toBeNull();
  expect(
    document.querySelector("[data-yas-pane-id] [data-terminal]"),
  ).toBeTruthy();
});

it("drops a parked local tab when its registration and a peer close arrive together", async () => {
  const watch = vi.spyOn(state.workspace, "watchKv");
  await mountWatchedPane(terminalWorkspaceRef("dev", 1n));
  const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
  tabs.onUpdate!({ snapshotDone: true, live: new Map() });
  flush();
  const bare = "editor:/src/example.ts";
  const selector = '[data-yas-preview-assignment="editor:dev:/src/example.ts"]';
  dropBesideFirstPane("editor:dev:/src/example.ts", "left");
  await vi.advanceTimersByTimeAsync(50);
  key("b", true);
  key("q");
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector(selector)).toBeTruthy();

  const live = tabSnapshot(bare);
  tabs.onUpdate!({ snapshotDone: true, live });
  live.clear();
  tabs.onUpdate!({ snapshotDone: true, live });
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector(selector)).toBeNull();
});

it.each([
  ["before", false],
  ["before", true],
  ["after", false],
  ["after", true],
] as const)(
  "drops a parked tab when recovery skips its registration %s the put reply (reopen: %s)",
  async (when, reopen) => {
    const watch = vi.spyOn(state.workspace, "watchKv");
    let finishPut!: () => void;
    vi.spyOn(state.workspace, "kvPut").mockImplementation(
      async (_host, key, _value, options) => {
        if (key.startsWith("tabs/")) {
          await new Promise<void>((resolve) => (finishPut = resolve));
          options?.onCommitted?.(3n);
        }
        return { mtimeNs: 1n };
      },
    );
    await mountWatchedPane(terminalWorkspaceRef("dev", 1n));
    const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
    const empty = (revision: bigint) =>
      tabs.onUpdate!({ snapshotDone: true, revision, live: new Map() });
    if (reopen)
      tabs.onUpdate!({
        snapshotDone: true,
        revision: 1n,
        live: tabSnapshot("editor:/src/example.ts"),
      });
    else empty(1n);
    flush();
    const selector =
      '[data-yas-preview-assignment="editor:dev:/src/example.ts"]';
    dropBesideFirstPane("editor:dev:/src/example.ts", "left");
    await vi.advanceTimersByTimeAsync(50);
    key("b", true);
    key("q");
    if (when === "after") finishPut();
    await vi.advanceTimersByTimeAsync(50);
    // The local registration is ahead of this watch delta. Even a delete
    // of an earlier registration must leave the reopened preview intact.
    empty(2n);
    flush();
    expect(document.querySelector(selector)).toBeTruthy();

    // A recovering watch can miss both the PUT and a subsequent peer DELETE.
    tabs.onUpdate!({ snapshotDone: false, live: new Map() });
    empty(4n);
    flush();
    if (when === "before") finishPut();
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector(selector)).toBeNull();
  },
);

it.each(["reply", "snapshot"])(
  "forgets a pre-handshake tab on restart after learning its boot from the %s",
  async (source) => {
    const snapshot = state.workspace.getSnapshot;
    let generation = 0;
    vi.spyOn(state.workspace, "getSnapshot").mockImplementation(() => ({
      ...snapshot(),
      connections: snapshot().connections.map((connection) => ({
        ...connection,
        generation,
        bootGeneration: generation ? BigInt(generation) : null,
        ready: !!generation,
      })),
    }));
    const watch = vi.spyOn(state.workspace, "watchKv");
    let finish!: () => void;
    vi.spyOn(state.workspace, "kvPut").mockImplementation(
      async (_, key, _value, options) => {
        if (key.startsWith("tabs/")) {
          await new Promise<void>((resolve) => (finish = resolve));
          options?.onCommitted?.(10n);
        }
        return { mtimeNs: 1n };
      },
    );
    await mountWatchedPane(terminalWorkspaceRef("dev", 1n));
    dropBesideFirstPane("editor:dev:/src/example.ts", "left");
    await vi.advanceTimersByTimeAsync(50);
    key("b", true);
    key("q");
    await vi.advanceTimersByTimeAsync(50);
    const selector =
      '[data-yas-preview-assignment="editor:dev:/src/example.ts"]';
    const restart = () => {
      generation++;
      state.publish();
      flush();
      return watch.mock.calls
        .filter(([, prefix]) => prefix === "tabs/")
        .at(-1)![2]!;
    };
    const first = restart();
    if (source === "reply") finish();
    else first.onUpdate!({ snapshotDone: true, revision: 9n, live: new Map() });
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector(selector)).toBeTruthy();

    // The restarted host's complete snapshot can have a lower revision.
    restart().onUpdate!({ snapshotDone: true, revision: 1n, live: new Map() });
    if (source === "snapshot") finish();
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector(selector)).toBeNull();
  },
);

it.each([
  { put: 4n, read: 1n },
  { put: 2n, read: 4n },
])(
  "keeps a parked web preview across a concurrent PUT at $put and restore at $read",
  async ({ put, read }) => {
    const watch = vi.spyOn(state.workspace, "watchKv");
    const bare = "web:localhost:8080";
    const ref = tabWorkspaceRef("dev", tabId(bare));
    const tabKey = `tabs/${tabId(bare)}`;
    let finishPut!: () => void;
    vi.spyOn(state.workspace, "kvPut").mockImplementation(
      async (_host, key, _value, options) => {
        if (key === tabKey) {
          await new Promise<void>((resolve) => (finishPut = resolve));
          options?.onCommitted?.(put);
        }
        return { mtimeNs: 1n };
      },
    );
    const { current, publish } = await mountWatchedPane(
      terminalWorkspaceRef("dev", 1n),
    );
    const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
    tabs.onUpdate!({
      snapshotDone: true,
      revision: 1n,
      live: tabSnapshot(bare),
    });
    flush();
    const original = document.querySelector("iframe");
    expect(original).toBeTruthy();
    dropBesideFirstPane("web:dev:localhost:8080", "left");
    await vi.advanceTimersByTimeAsync(50);
    key("b", true);
    key("q");
    await vi.advanceTimersByTimeAsync(50);
    expect(finishPut).toBeTruthy();
    expect(document.querySelector("iframe")).toBe(original);
    tabs.onUpdate!({ snapshotDone: false, live: new Map() });
    const fetchTab = vi
      .spyOn(state.workspace, "kvFetch")
      .mockImplementation(async (_, key) =>
        key === tabKey
          ? {
              value: new TextEncoder().encode(bare),
              modificationRevision: read,
            }
          : null,
      );
    const parked = current();
    publish({
      ...parked,
      workspace: { ...parked.workspace, ...editorSplit(ref) },
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(fetchTab).toHaveBeenCalledWith("dev", tabKey);
    expect(
      document.querySelector('[data-yas-web-pane-host="pane:1"]'),
    ).toBeTruthy();
    publish(parked);
    finishPut();
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector("iframe")).toBe(original);
    // The watch can lag behind both replies, then skip the newer registration.
    tabs.onUpdate!({ snapshotDone: true, revision: 3n, live: new Map() });
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector("iframe")).toBe(original);
    tabs.onUpdate!({ snapshotDone: true, revision: 5n, live: new Map() });
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector("iframe")).toBeNull();
  },
);

function delayTabDelete() {
  let finishDelete!: () => void;
  vi.spyOn(state.workspace, "kvDelete").mockImplementation(
    (_connection, _key, options) =>
      new Promise<void>((resolve) => {
        finishDelete = () => {
          options?.onCommitted?.(2n);
          resolve();
        };
      }),
  );
  return () => finishDelete();
}

it.each([
  "before render",
  "during watch reset",
  "during reset before delete reply",
])("shows a tab reopened by a peer after a local close (%s)", async (when) => {
  let finishDelete: (() => void) | undefined;
  if (when === "during reset before delete reply") {
    finishDelete = delayTabDelete();
  }
  const watch = vi.spyOn(state.workspace, "watchKv");
  const bare = "editor:/src/example.ts";
  await mountWatchedPane(tabWorkspaceRef("dev", tabId(bare)));
  const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
  tabs.onUpdate!({ snapshotDone: true, revision: 1n, live: tabSnapshot(bare) });
  flush();
  key("b", true);
  key("x");
  await vi.advanceTimersByTimeAsync(50);
  const selector = '[data-yas-preview-assignment="editor:dev:/src/example.ts"]';
  expect(document.querySelector(selector)).toBeNull();
  tabs.onUpdate!({
    snapshotDone: when === "before render",
    revision: 2n,
    live: new Map(),
  });
  tabs.onUpdate!({
    snapshotDone: true,
    revision: 3n,
    live: tabSnapshot(bare, 2n),
  });
  flush();
  finishDelete?.();
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector(selector)).toBeTruthy();
});

it.each([
  "delayed put",
  "first snapshot",
  "reset",
  "peer reopen",
  "peer reopen before reply",
])("keeps local closes ahead of a lagging tab registry (%s)", async (event) => {
  const watch = vi.spyOn(state.workspace, "watchKv");
  const put = vi.spyOn(state.workspace, "kvPut");
  let finishDelete: (() => void) | undefined;
  if (event === "peer reopen before reply") {
    finishDelete = delayTabDelete();
  }
  await mountWatchedPane(terminalWorkspaceRef("dev", 1n));
  const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
  if (event !== "first snapshot")
    tabs.onUpdate!({ snapshotDone: true, live: new Map() });
  flush();
  const bare = "editor:/src/example.ts";
  const selector = '[data-yas-preview-assignment="editor:dev:/src/example.ts"]';
  dropBesideFirstPane("editor:dev:/src/example.ts", "left");
  await vi.advanceTimersByTimeAsync(50);
  key("b", true);
  key("x");
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector(selector)).toBeNull();

  // An unrelated delta can precede both our put and its removal.
  tabs.onUpdate!({ snapshotDone: true, live: tabSnapshot("editor:/other") });
  if (event !== "delayed put" && event !== "first snapshot")
    tabs.onUpdate!({ snapshotDone: false, live: new Map() });
  const reopened = event.startsWith("peer reopen");
  tabs.onUpdate!({
    snapshotDone: true,
    revision: reopened ? 3n : 1n,
    live: tabSnapshot(bare, reopened ? 2n : 1n),
  });
  flush();
  finishDelete?.();
  await vi.advanceTimersByTimeAsync(50);
  expect(!!document.querySelector(selector)).toBe(reopened);
  if (reopened) return;

  put.mockClear();
  key("b", true);
  key("[");
  await vi.advanceTimersByTimeAsync(50);
  expect(put).not.toHaveBeenCalled();
  tabs.onUpdate!({ snapshotDone: true, revision: 2n, live: new Map() });
  tabs.onUpdate!({
    snapshotDone: true,
    revision: 3n,
    live: tabSnapshot(bare, 2n),
  });
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector(selector)).toBeTruthy();
});

it.each(["point read", "local reopen"])(
  "keeps a closed tab hidden through a late registry snapshot after %s",
  async (source) => {
    const watch = vi.spyOn(state.workspace, "watchKv");
    const bare = "editor:/src/example.ts";
    const assignment = "editor:dev:/src/example.ts";
    const selector =
      '[data-yas-preview-assignment="editor:dev:/src/example.ts"]';
    await mountWatchedPane(
      source === "point read"
        ? tabWorkspaceRef("dev", tabId(bare))
        : terminalWorkspaceRef("dev", 1n),
    );
    const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
    if (source === "local reopen") {
      tabs.onUpdate!({ snapshotDone: true, live: tabSnapshot(bare, 0n) });
      flush();
      dropBesideFirstPane(assignment, "left");
      await vi.advanceTimersByTimeAsync(50);
    }
    key("b", true);
    key("x");
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector(selector)).toBeNull();

    tabs.onUpdate!({ snapshotDone: false, live: new Map() });
    tabs.onUpdate!({
      snapshotDone: true,
      revision: 1n,
      live: tabSnapshot(bare),
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector(selector)).toBeNull();

    // The delete and peer reopen can be folded into one snapshot with
    // exactly the same timestamp as the original registration.
    tabs.onUpdate!({ snapshotDone: false, live: new Map() });
    tabs.onUpdate!({
      snapshotDone: true,
      revision: 3n,
      live: tabSnapshot(bare),
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector(selector)).toBeTruthy();
  },
);

it("keeps a closed web preview out of a late workspace assignment until the registry catches up", async () => {
  const watch = vi.spyOn(state.workspace, "watchKv");
  const bare = "web:localhost:8080";
  const ref = tabWorkspaceRef("dev", tabId(bare));
  const { current, publish } = await mountWatchedPane(
    terminalWorkspaceRef("dev", 1n),
  );
  const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
  const live = tabSnapshot(bare);
  tabs.onUpdate!({ snapshotDone: true, revision: 1n, live });
  flush();
  expect(document.querySelector("iframe")).toBeTruthy();
  closeWebPreview();
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector("iframe")).toBeNull();

  const lookup = vi.spyOn(state.workspace, "kvFetch").mockResolvedValue(null);
  // A workspace edit from before the close can arrive ahead of the delete
  // delta. The tab watch still has the old registration.
  publish({
    ...current(),
    workspace: { ...current().workspace, ...editorSplit(ref) },
  });
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector("iframe")).toBeNull();
  expect(lookup).not.toHaveBeenCalledWith("dev", `tabs/${tabId(bare)}`);
  tabs.onUpdate!({ snapshotDone: true, revision: 2n, live: new Map() });
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector("iframe")).toBeNull();

  // Reopening the tab from a peer should still fill its reserved pane.
  tabs.onUpdate!({ snapshotDone: true, revision: 3n, live });
  await vi.advanceTimersByTimeAsync(50);
  expect(
    document.querySelector('[data-yas-web-pane-host="pane:1"]'),
  ).toBeTruthy();
});

it("keeps a parked web preview mounted after all registry watch retries fail", async () => {
  const watch = vi.spyOn(state.workspace, "watchKv");
  await mountWatchedPane(terminalWorkspaceRef("dev", 1n));
  const tabs = watch.mock.calls.find(([, prefix]) => prefix === "tabs/")![2]!;
  const live = tabSnapshot("web:localhost:8080");
  tabs.onUpdate!({ snapshotDone: true, revision: 1n, live });
  flush();
  const original = document.querySelector("iframe");
  expect(original).toBeTruthy();
  watch.mockRejectedValue(new Error("watch unavailable"));
  tabs.onClosed!(new Error("watch closed"));
  await vi.advanceTimersByTimeAsync(4000);
  expect(document.querySelector("iframe")).toBe(original);
});

it("retries an unresolved tab when its connection is replaced at the same generation", async () => {
  const bare = "editor:/src/example.ts";
  const id = tabId(bare);
  const replacement = { ...state.workspace.getConnection() };
  const read = vi.spyOn(state.workspace, "kvFetch").mockResolvedValue(null);
  const tabReads = () =>
    read.mock.calls.filter(([, key]) => key === `tabs/${id}`);
  await mountWatchedPane(tabWorkspaceRef("dev", id));
  expect(tabReads()).toHaveLength(1);
  expect(document.querySelector("[data-editor]")).toBeNull();

  // Removing and re-adding a remote in the same turn can reuse both its
  // name and generation. A miss on the old host says nothing about the new one.
  vi.spyOn(state.workspace, "getConnection").mockReturnValue(replacement);
  read.mockResolvedValue({ value: new TextEncoder().encode(bare) });
  state.publish();
  await vi.advanceTimersByTimeAsync(50);
  expect(tabReads()).toHaveLength(2);
  expect(
    document.querySelector("[data-yas-pane-id] [data-editor]"),
  ).toBeTruthy();
});
