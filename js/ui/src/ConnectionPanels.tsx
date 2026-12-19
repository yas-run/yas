/**
 * ConnectionPanels — everything there is to say about ONE remote, as tabs.
 *
 * Hosted by {@link ./ManageTile.tsx}, which is a layout tile: these are pane
 * content, not a dialog. They were a dialog, and the thing that finally settled
 * it was Enable in the XDG Desktop tab — the application it started raised itself,
 * an activation closes whatever overlay is up, and the panel dismissed itself
 * one second after being used.
 *
 * An expanded remote row used to stack its sections; it now switches between
 * them, because the set stopped being two short lists. XDG Desktop and clients are
 * still short, but a unit table is a thousand rows and a journal page is a
 * scroller of its own — stacked, either one buries whatever is under it.
 *
 * Which tabs exist is a property of the server, discovered rather than assumed:
 * XDG Desktop, Muster and systemd are extensions, so their tabs exist only while
 * the channel each publishes has a listener. That is followed rather than
 * sampled (`channelPresence.ts`), so installing an extension adds its tab and
 * removing one takes it away while the row stays open — the panel that installs
 * them is one tab over, which is exactly where a stale answer would be noticed.
 *
 * Hence the order: the two tabs every server has come first, and the ones an
 * extension provides follow, so the set grows and shrinks at the end of the
 * row instead of shuffling what the viewer was aiming at.
 */

import { TapButton } from "./TapButton";
import { createSignal, For, Show, createEffect } from "solid-js";
import type {
  YasSession,
  YasSurface,
  YasWorkspace,
  ConnectionId,
  TerminalPalette,
} from "@yas-run/core";
import { ConnectionClients } from "./ConnectionClients";
import { ConnectionXdgDesktop } from "./ConnectionXdgDesktop";
import { ExtensionsPanel } from "./ExtensionsPanel";
import { MusterPanel } from "./MusterPanel";
import { SystemdPanel } from "./SystemdPanel";
import {
  pickedTab,
  pickTab,
  setShownTab,
  TAB_LABELS as LABELS,
  type ConnectionTab,
} from "./connectionTab";
import { followChannelNames } from "./channelPresence";
import { XDG_DESKTOP_CHANNEL } from "./xdgDesktop";
import { MUSTER_CHANNEL } from "./muster";
import { SYSTEMD_CHANNEL } from "./systemd";
import { scrollbarStyle, themeFor, ui, uiScale } from "./theme";
import { t } from "./i18n";

type Tab = ConnectionTab;

export function ConnectionPanels(props: {
  workspace: YasWorkspace;
  connectionId: ConnectionId;
  palette: TerminalPalette;
  fontSize: number;
  sessions?: readonly YasSession[];
  surfaces?: readonly YasSurface[];
  /** Place an assignment (notably a Muster terminal) in the focused view. */
  onOpenAssignment?: (assignment: string) => void;
  /** The server advertises the client-control family, and we may use it. */
  canListClients: boolean;
  /** The server advertises the extension family. */
  canManageExtensions: boolean;
}) {
  const theme = () => themeFor(props.palette);
  const scale = () => uiScale(props.fontSize);

  const [served, setServed] = createSignal<ReadonlySet<string>>(
    new Set<string>(),
  );

  // One watch per connection, for both extension channels at once — the answer
  // is a property of the server's registry, not of either panel.
  createEffect(
    () => props.workspace.getConnection(props.connectionId),
    (connection) => {
      setServed(new Set<string>());
      if (!connection) return;
      let live = true;
      let stop: (() => void) | null = null;
      void followChannelNames(
        connection,
        [XDG_DESKTOP_CHANNEL, MUSTER_CHANNEL, SYSTEMD_CHANNEL],
        (present) => {
          // Copied, because the watch keeps one set and mutates it in place: a
          // signal handed the same object twice never sees a change.
          if (live) setServed(new Set(present));
        },
      ).then((release) => {
        // A watch that arrives after this effect was torn down is released at
        // once; it holds a channel ID on the server until it is.
        if (live) stop = release;
        else release();
      });
      return () => {
        live = false;
        stop?.();
      };
    },
  );

  const tabs = (): Tab[] => {
    const available: Tab[] = [];
    if (props.canListClients) available.push("clients");
    if (props.canManageExtensions) available.push("extensions");
    if (served().has(XDG_DESKTOP_CHANNEL)) available.push("xdg-desktop");
    if (served().has(MUSTER_CHANNEL)) available.push("muster");
    if (served().has(SYSTEMD_CHANNEL)) available.push("systemd");
    return available;
  };

  /** The tab actually shown: the pick if it still exists, else the first. */
  const tab = (): Tab | null => {
    const available = tabs();
    const picked = pickedTab(props.connectionId);
    if (picked && available.includes(picked)) return picked;
    return available[0] ?? null;
  };

  // Published for the tile's own card, which has to name this tab while these
  // panels are unmounted (`connectionTab.ts`). Only the mounted panels know
  // which tabs the server serves, so only they can resolve it.
  createEffect(
    () => [props.connectionId, tab()] as const,
    ([id, current]) => setShownTab(id, current),
  );

  return (
    <Show
      when={tabs().length > 0}
      fallback={
        // A pane cannot render nothing the way an overlay section could: the
        // viewer asked for this server's panels and is owed the answer that it
        // has none.
        <p
          style={{
            margin: "0",
            padding: `${scale().controlX}px`,
            color: theme().dimFg,
            "font-size": `${scale().sm}px`,
          }}
        >
          {t("connectionPanels.empty")}
        </p>
      }
    >
      <div
        style={{
          display: "flex",
          "flex-direction": "column",
          "background-color": theme().panelBg,
          "min-width": "0",
          // Fills the tile and passes the height on. `min-height: 0` is what
          // lets it: a flex item defaults to its content's height as a floor,
          // so without it a thousand-row unit table makes this taller than the
          // pane and every bound below is measured against the wrong box.
          flex: "1 1 auto",
          "min-height": "0",
        }}
      >
        <div
          role="tablist"
          style={{
            display: "flex",
            gap: `${scale().tightGap}px`,
            padding: `${scale().tightGap}px ${scale().controlX}px`,
            "border-bottom": `1px solid ${theme().subtleBorder}`,
            // The strip is how a viewer leaves a long list; it does not scroll
            // away with it.
            flex: "0 0 auto",
          }}
        >
          <For each={tabs()}>
            {(name) => (
              <TapButton
                type="button"
                role="tab"
                data-connection-tab={name}
                aria-selected={tab() === name ? "true" : "false"}
                onClick={() => pickTab(props.connectionId, name)}
                style={{
                  ...ui.btn,
                  "border-radius": "0",
                  border: "none",
                  "border-bottom": `2px solid ${
                    tab() === name ? theme().accent : "transparent"
                  }`,
                  "background-color": "transparent",
                  color: "inherit",
                  "font-size": `${scale().sm}px`,
                  padding: `${scale().controlY}px ${scale().controlX}px`,
                  cursor: "pointer",
                  opacity: tab() === name ? 1 : 0.6,
                }}
              >
                {t(LABELS[name])}
              </TapButton>
            )}
          </For>
        </div>

        {/* One bounded region for whichever panel is up, and the only scroller
            the chrome owns. A panel with a long list of its own bounds that
            list to this box instead (`flex: 1; min-height: 0`), so it scrolls
            there and this never has to — which is what keeps one list to one
            scrollbar. The clients panel has no list of its own and scrolls
            here. */}
        <div
          style={{
            display: "flex",
            "flex-direction": "column",
            flex: "1 1 auto",
            "min-height": "0",
            "min-width": "0",
            "overflow-y": "auto",
            ...scrollbarStyle(theme()),
          }}
        >
          <Show when={tab() === "clients"}>
            <ConnectionClients
              workspace={props.workspace}
              connectionId={props.connectionId}
              sessions={props.sessions ?? []}
              surfaces={props.surfaces ?? []}
              palette={props.palette}
              fontSize={props.fontSize}
            />
          </Show>
          {/* Extensions owns its toolbar, row padding, and scrolling. */}
          <Show when={tab() === "extensions"}>
            <div
              style={{
                "min-width": "0",
                display: "flex",
                "flex-direction": "column",
                flex: "1 1 auto",
                "min-height": "0",
              }}
            >
              <ExtensionsPanel
                workspace={props.workspace}
                connectionId={props.connectionId}
                palette={props.palette}
                fontSize={props.fontSize}
              />
            </div>
          </Show>
          <Show when={tab() === "xdg-desktop"}>
            <ConnectionXdgDesktop
              workspace={props.workspace}
              connectionId={props.connectionId}
              palette={props.palette}
              fontSize={props.fontSize}
            />
          </Show>
          <Show when={tab() === "muster"}>
            <div
              style={{
                padding: `${scale().controlX}px`,
                "min-width": "0",
                display: "flex",
                "flex-direction": "column",
                flex: "1 1 auto",
                "min-height": "0",
              }}
            >
              <MusterPanel
                workspace={props.workspace}
                connectionId={props.connectionId}
                palette={props.palette}
                fontSize={props.fontSize}
                sessions={props.sessions}
                onOpenAssignment={props.onOpenAssignment}
              />
            </div>
          </Show>
          <Show when={tab() === "systemd"}>
            <div
              style={{
                padding: `${scale().controlX}px`,
                "min-width": "0",
                display: "flex",
                "flex-direction": "column",
                flex: "1 1 auto",
                "min-height": "0",
              }}
            >
              <SystemdPanel
                workspace={props.workspace}
                connectionId={props.connectionId}
                palette={props.palette}
                fontSize={props.fontSize}
              />
            </div>
          </Show>
        </div>
      </div>
    </Show>
  );
}
