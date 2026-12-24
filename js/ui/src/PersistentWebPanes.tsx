import {
  For,
  Show,
  createMemo,
  createSignal,
  onCleanup,
  createEffect,
} from "solid-js";
import { type JSX, Portal } from "@solidjs/web";
import { parseWebAssignment } from "./layout/store";
import { WebPane, type WebPaneHandle } from "./WebPane";
import type {
  WebPaneHostRegistrar,
  WebPaneHostRegistration,
} from "./WebPaneHost";
import { clipInsetsFor, type ClipInsets } from "./webPaneClipping";
import { selectWebPaneHost } from "./webPaneHostSelection";

interface RegisteredHost extends WebPaneHostRegistration {
  hostId: string;
}

export interface WebPaneHostRegistry {
  register: WebPaneHostRegistrar;
  hosts: (assignment: string) => readonly RegisteredHost[];
  version: () => number;
  refresh: () => void;
}

/** Registry shared by lightweight hosts and the persistent iframe layer. */
export function createWebPaneHostRegistry(): WebPaneHostRegistry {
  const hosts = new Map<string, Map<string, WebPaneHostRegistration>>();
  const [version, setVersion] = createSignal(0);
  const bump = () => setVersion((value) => value + 1);
  const observer = new ResizeObserver(bump);

  const register: WebPaneHostRegistrar = (assignment, hostId, registration) => {
    let assignmentHosts = hosts.get(assignment);
    const previous = assignmentHosts?.get(hostId);
    if (previous) observer.unobserve(previous.element);

    if (registration) {
      if (!assignmentHosts) {
        assignmentHosts = new Map();
        hosts.set(assignment, assignmentHosts);
      }
      assignmentHosts.set(hostId, registration);
      observer.observe(registration.element);
    } else if (assignmentHosts) {
      assignmentHosts.delete(hostId);
      if (assignmentHosts.size === 0) hosts.delete(assignment);
    }
    bump();
  };

  // ResizeObserver covers size changes. Capture scroll as well because a host
  // can move without resizing when an ancestor scrolls.
  window.addEventListener("scroll", bump, true);
  window.addEventListener("resize", bump);
  onCleanup(() => {
    observer.disconnect();
    window.removeEventListener("scroll", bump, true);
    window.removeEventListener("resize", bump);
  });

  return {
    register,
    hosts: (assignment) =>
      Array.from(hosts.get(assignment) ?? [], ([hostId, registration]) => ({
        hostId,
        ...registration,
      })),
    version,
    refresh: bump,
  };
}

interface HostPlacement {
  host: RegisteredHost;
  rect: DOMRect;
  clipInsets: ClipInsets;
}

function clippingAncestorRects(element: HTMLElement): DOMRect[] {
  const rects: DOMRect[] = [];
  for (
    let ancestor = element.parentElement;
    ancestor;
    ancestor = ancestor.parentElement
  ) {
    const style = getComputedStyle(ancestor);
    const clipsX = /^(auto|scroll|hidden|clip)$/.test(style.overflowX);
    const clipsY = /^(auto|scroll|hidden|clip)$/.test(style.overflowY);
    if (clipsX || clipsY) rects.push(ancestor.getBoundingClientRect());
  }
  return rects;
}

function placementFor(
  registry: WebPaneHostRegistry,
  assignment: string,
): HostPlacement | null {
  void registry.version();
  const visible = registry
    .hosts(assignment)
    .map((host) => {
      const rect = host.element.getBoundingClientRect();
      return {
        host,
        rect,
        clipInsets: clipInsetsFor(rect, clippingAncestorRects(host.element)),
      };
    })
    .filter(
      ({ host, rect }) =>
        host.element.isConnected && rect.width > 0 && rect.height > 0,
    );
  const selected = selectWebPaneHost(visible.map(({ host }) => host));
  return selected
    ? (visible.find(({ host }) => host === selected) ?? null)
    : null;
}

/**
 * One stable WebPane per assignment. Hosts can appear and disappear around it;
 * a one-turn removal grace period bridges foreground↔dock transfers so Solid
 * never destroys the iframe browsing context during background/restore.
 */
export function PersistentWebPanes(props: {
  assignments: readonly string[];
  registry: WebPaneHostRegistry;
  onHandle: (assignment: string, handle: WebPaneHandle) => void;
}): JSX.Element {
  const [mounted, setMounted] = createSignal<string[]>([]);
  const removalTimers = new Map<string, ReturnType<typeof setTimeout>>();

  createEffect(
    () => new Set(props.assignments),
    (next) => {
      for (const assignment of next) {
        const timer = removalTimers.get(assignment);
        if (timer !== undefined) {
          clearTimeout(timer);
          removalTimers.delete(assignment);
        }
      }
      setMounted((previous) => {
        const additions = Array.from(next).filter(
          (assignment) => !previous.includes(assignment),
        );
        for (const assignment of previous) {
          if (next.has(assignment) || removalTimers.has(assignment)) continue;
          removalTimers.set(
            assignment,
            setTimeout(() => {
              removalTimers.delete(assignment);
              if (!props.assignments.includes(assignment)) {
                setMounted((current) =>
                  current.filter((value) => value !== assignment),
                );
              }
            }, 0),
          );
        }
        return additions.length > 0 ? [...previous, ...additions] : previous;
      });
    },
  );

  onCleanup(() => {
    for (const timer of removalTimers.values()) clearTimeout(timer);
  });

  // Solid's Portal always renders a container element, so mounting it
  // unconditionally leaves an empty <div> in the body on every page that has
  // never opened a web pane — which is most of them. Mount it when there is
  // something to put in it.
  return (
    <Show when={mounted().length > 0}>
      <Portal mount={document.body}>
        <For each={mounted()}>
          {(assignment) => {
            const web = parseWebAssignment(assignment)!;
            const placement = createMemo(() =>
              placementFor(props.registry, assignment),
            );
            let overlay!: HTMLDivElement;
            // A peer can remove the focused sibling while this iframe stays
            // mounted. Claim unowned focus before workspace recovery picks an
            // unrelated editor or terminal outside the surviving pane.
            // Keep shortcuts in YAS until the user clicks into the page.
            createEffect(
              () => {
                const host = placement()?.host;
                return !!host?.interactive && host.focused;
              },
              (focused, wasFocused) => {
                if (
                  focused &&
                  wasFocused === false &&
                  document.activeElement === document.body
                )
                  overlay.focus({ preventScroll: true });
              },
            );
            const style = (): JSX.CSSProperties => {
              const current = placement();
              if (!current) return { display: "none" };
              return {
                position: "fixed",
                left: `${current.rect.left}px`,
                top: `${current.rect.top}px`,
                width: `${current.rect.width}px`,
                height: `${current.rect.height}px`,
                overflow: "hidden",
                "clip-path": `inset(${current.clipInsets.top}px ${current.clipInsets.right}px ${current.clipInsets.bottom}px ${current.clipInsets.left}px)`,
                "z-index": 5,
                "pointer-events": current.host.interactive ? "auto" : "none",
              };
            };
            return (
              <div
                // The iframe is portaled outside its logical pane. Keep it
                // in the workspace focus graph so pane/session shortcuts can
                // hand focus away from it without treating it as app chrome.
                ref={overlay}
                tabindex={-1}
                data-yas-workspace-focus-owner="web-pane"
                // The portal is outside the dock card's inert subtree.
                inert={!placement()?.host.interactive}
                style={style()}
              >
                <WebPane
                  dest={web.connectionId}
                  url={web.url}
                  onHandle={(handle) => props.onHandle(assignment, handle)}
                  onFocusRequest={() => placement()?.host.onFocusRequest?.()}
                />
              </div>
            );
          }}
        </For>
      </Portal>
    </Show>
  );
}
