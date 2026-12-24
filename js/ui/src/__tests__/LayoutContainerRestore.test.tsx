import type { LayoutNode, WorkspaceLayout } from "@yas-run/core/layout";
import { PALETTES } from "@yas-run/core";
import { createSignal, flush } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LayoutContainer } from "../layout/LayoutContainer";
import { tabId } from "../ide/tabRegistry";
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

  it("keeps a split when its tab registers after the first snapshot", async () => {
    const [registered, register] = createSignal(false);
    const url = "https://example.test/";
    const assignment = webAssignment("dev", url);
    const change = vi.fn();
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
          connectionId="dev"
          palette={PALETTES[0]}
          fontFamily="monospace"
          fontSize={14}
          focusedSessionId="parked"
          lruSessionIds={["parked"]}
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
    register(true);
    flush();
    expect(
      document.querySelector('[data-yas-web-pane-host="pane:1"]'),
    ).toBeTruthy();
  });
});
