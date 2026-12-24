import type { LayoutNode, WorkspaceLayout } from "@yas-run/core/layout";
import { PALETTES } from "@yas-run/core";
import { createSignal, flush } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LayoutContainer } from "../layout/LayoutContainer";
import { tabId } from "../ide/tabRegistry";
import { TILE_DND_MIME } from "../ide/tileDrag";
import {
  tabWorkspaceRef,
  terminalWorkspaceRef,
  webAssignment,
  type LayoutAssignments,
} from "../layout/store";

vi.mock("@yas-run/solid", () => {
  const sessions = [
    { id: "parked", connectionId: "dev", state: "running", ptyId: 7n },
  ];
  const snapshot = {
    sessions,
    connections: [
      { id: "dev", status: "connected", ready: true, supportsKv: true },
    ],
    focusedSessionId: "parked",
  };
  const workspace = {
    getConnection: () => null,
    setVisibleSessions: () => {},
    kvFetch: async () => null,
  };
  return {
    createYasWorkspace: () => workspace,
    createYasWorkspaceState: () => () => snapshot,
    createYasSessions: () => () => sessions,
    YasTerminal: () => null,
    YasSurfaceView: () => null,
  };
});

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
});

describe("layout assignment hydration", () => {
  it.each<{
    name: string;
    stored: Readonly<Record<string, string>> | undefined;
    expected: string | null;
  }>([
    {
      name: "leaves parked terminals out of an empty saved layout",
      stored: {},
      expected: null,
    },
    {
      name: "restores an explicitly assigned terminal",
      stored: { "0": terminalWorkspaceRef("dev", 7n) },
      expected: "parked",
    },
    {
      name: "populates a fresh layout without saved assignments",
      stored: undefined,
      expected: "parked",
    },
  ])("$name", ({ stored, expected }) => {
    let assignments: LayoutAssignments | undefined;
    const layout = {
      name: "Test layout",
      root: { type: "leaf" } as LayoutNode,
    } as WorkspaceLayout;
    dispose = render(
      () => (
        <LayoutContainer
          layout={layout}
          onLayoutChange={() => {}}
          connectionId="dev"
          palette={PALETTES[0]}
          fontFamily="monospace"
          fontSize={14}
          focusedSessionId="parked"
          lruSessionIds={["parked"]}
          storedAssignments={stored}
          onAssignmentsChange={(value) => {
            assignments = value;
          }}
          onFocusSession={() => {}}
        />
      ),
      document.body,
    );
    expect(assignments?.assignments).toEqual({ "0": expected });
  });

  async function mountReservedTab() {
    const [registered, register] = createSignal(false);
    const url = "https://example.test/";
    const assignment = webAssignment("dev", url);
    const change = vi.fn();
    let open!: (value: string, paneId: string) => boolean;
    let addFloating!: (value: string) => boolean;
    let move!: (value: string, paneId: string) => void;
    let assignments: LayoutAssignments | undefined;
    dispose = render(
      () => (
        <LayoutContainer
          layout={{
            name: "Terminal and web",
            root: {
              type: "split",
              direction: "horizontal",
              children: [
                { node: { type: "leaf" }, weight: 1 },
                { node: { type: "leaf" }, weight: 1 },
              ],
            },
          }}
          onLayoutChange={change}
          onOpenInContainer={(fn) => {
            open = fn;
          }}
          onAddFloatingWindow={(fn) => {
            addFloating = fn;
          }}
          onMoveToPane={(fn) => {
            move = fn;
          }}
          onDropTile={() => {}}
          onAssignmentsChange={(next) => {
            assignments = next;
          }}
          connectionId="dev"
          palette={PALETTES[0]}
          fontFamily="monospace"
          fontSize={14}
          focusedSessionId="parked"
          lruSessionIds={["parked"]}
          storedSoloedPaneId="0"
          storedAssignments={{
            "0": terminalWorkspaceRef("dev", 7n),
            "1": tabWorkspaceRef("dev", tabId(`web:${url}`)),
          }}
          openTabs={registered() ? [{ assignment, mtimeNs: 1n }] : []}
          registerWebPaneHost={() => {}}
          onFocusSession={() => {}}
        />
      ),
      document.body,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(change).not.toHaveBeenCalled();
    return {
      assignment,
      change,
      assignments: () => assignments?.assignments,
      watch: () => register(true),
      open: () => open(assignment, "0"),
      float: () => addFloating(assignment),
      move: () => move(assignment, "0"),
    };
  }

  it.each(["watch", "open", "float", "move"] as const)(
    "reuses a reserved pane for a late tab on %s",
    async (action) => {
      const mounted = await mountReservedTab();
      mounted[action]();
      flush();
      const pane = action === "move" ? "0" : "1";
      const host = document.querySelector(
        `[data-yas-web-pane-host="pane:${pane}"]`,
      );
      expect(host).toBeTruthy();
      // A watch must leave the other pane soloed, but selecting the tab
      // explicitly should reveal and focus it.
      expect(!!host?.closest('[style*="display: none"]')).toBe(
        action === "watch",
      );
      expect(!!host?.closest("[data-yas-pane-focused]")).toBe(
        action !== "watch",
      );
      mounted.watch();
      flush();
      expect(mounted.change).not.toHaveBeenCalled();
      expect(mounted.assignments()).toEqual({
        [pane]: mounted.assignment,
        [action === "move" ? "1" : "0"]: "parked",
      });
    },
  );

  it("moves a late tab from its reserved pane to the requested edge", async () => {
    const mounted = await mountReservedTab();
    const pane = document.querySelector<HTMLElement>('[data-yas-pane-id="0"]')!;
    pane.getBoundingClientRect = () => new DOMRect(0, 0, 500, 300);
    const event = new MouseEvent("drop", {
      bubbles: true,
      clientX: 1,
      clientY: 150,
    });
    Object.defineProperty(event, "dataTransfer", {
      value: {
        getData: (type: string) =>
          type === TILE_DND_MIME ? mounted.assignment : "",
      },
    });
    pane.dispatchEvent(event);
    flush();
    expect(mounted.assignments()).toEqual({
      "0": mounted.assignment,
      "1": "parked",
    });
    mounted.watch();
    flush();
    expect(mounted.assignments()).toEqual({
      "0": mounted.assignment,
      "1": "parked",
    });
  });
});
