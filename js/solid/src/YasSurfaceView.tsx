import {
  untrack,
  onSettled,
  createEffect,
  createMemo,
  createSignal,
  Show,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  YasSurfaceCanvas,
  detectCodecSupport,
  driveSurfaceResize,
} from "@yas-run/core";
import type { ConnectionId, SurfaceId, SurfaceTouchMode } from "@yas-run/core";
import { useRequiredYasWorkspace } from "./YasContext.js";

export interface YasSurfaceViewProps {
  connectionId: ConnectionId;
  surfaceId: SurfaceId;
  class?: string;
  style?: JSX.CSSProperties;
  /** When true the inner canvas is focused so it receives keyboard input. */
  focus?: boolean;
  /**
   * Whether this view owns its surface's size, resizing it to fill the
   * container.  Defaults to true.
   *
   * Pass `false` only for a passive preview — a dock card, a switcher
   * thumbnail — that shares another view's stream.  Such a view is served a
   * fixed downscale capped at a thumbnail cadence and takes no input at all:
   * every pointer, wheel, keyboard and IME path is gated on having a display
   * size.
   */
  resizable?: boolean;
  /** Changing this value measures the pane after layout, without rebuilding
   *  its stream or waiting for ResizeObserver. Useful for fullscreen toggles. */
  resizeKey?: string | number | null;
  /**
   * When false, render only frames already present in the shared cache and
   * do not create a server-side video subscription. Defaults to true.
   */
  live?: boolean;
  /** How touchscreen contacts are delivered. Defaults to `"direct"`, which
   * forwards every contact to the Wayland client's `wl_touch`; `"pointer"`
   * opts into single-finger click/scroll emulation. */
  touchMode?: SurfaceTouchMode;
  /**
   * Surface zoom factor, e.g. 1.25 for 125% or an exact 1.25x scale.
   *
   * How this value is interpreted is controlled by `zoomMode`. Defaults to
   * 1. Only resizable views drive the surface's scale, so it has no effect
   * elsewhere.
   */
  zoom?: number;
  /**
   * `relative` multiplies the display's DPI by `zoom`; `exact` uses `zoom`
   * as the absolute surface scale, independent of display DPI. Defaults to
   * `relative`.
   */
  zoomMode?: "relative" | "exact";
}

export function YasSurfaceView(props: YasSurfaceViewProps) {
  const workspace = useRequiredYasWorkspace();
  /** Interactive unless explicitly opted out; see
   *  {@link YasSurfaceViewProps.resizable}. */
  // Ancestors can recompute visibility when geometry changes without hiding
  // this pane. Only an actual boolean change should dispose the resize driver
  // and withdraw its size claim.
  const resizable = createMemo(() => props.resizable !== false);
  let containerRef!: HTMLDivElement;
  const [mounted, setMounted] = createSignal<YasSurfaceCanvas | null>(null);
  const [videoError, setVideoError] = createSignal<string | null>(null);

  onSettled(() => {
    // Unconditional: a page showing only passive previews still needs the probe,
    // or its subscribes carry codec_support=0 ("accept anything") forever.
    detectCodecSupport();
    const conn = workspace.getConnection(props.connectionId);
    if (conn?.surfaceStore.videoUnavailableReason) {
      setVideoError(conn.surfaceStore.videoUnavailableReason);
    }
    const surface = new YasSurfaceCanvas({
      workspace,
      connectionId: props.connectionId,
      surfaceId: props.surfaceId,
      live: props.live,
      resizable: resizable(),
      touchMode: props.touchMode,
    });
    surface.attach(containerRef);
    setMounted(surface);

    // Re-check after first frame attempt.
    const unsub = conn?.surfaceStore.onChange(() => {
      if (conn.surfaceStore.videoUnavailableReason) {
        setVideoError(conn.surfaceStore.videoUnavailableReason);
      }
    });
    return () => {
      unsub?.();
      surface.dispose();
    };
  });

  createEffect(
    () => [mounted(), props.connectionId] as const,
    ([target, value]) => target?.setConnectionId(value),
  );
  createEffect(
    () => [mounted(), props.surfaceId] as const,
    ([target, value]) => target?.setSurfaceId(value),
  );
  createEffect(
    () => [mounted(), props.live !== false] as const,
    ([target, value]) => target?.setLive(value),
  );
  createEffect(
    () => [mounted(), props.touchMode ?? "direct"] as const,
    ([target, value]) => target?.setTouchMode(value),
  );

  // Focus the canvas when props.focus is true AND the surface is mounted.
  createEffect(
    () => (props.focus ? mounted() : null),
    (target) => target?.canvasElement?.focus(),
  );

  /** Set by the resize effect while it owns an observer; re-sends the
   *  current box after the zoom factor changes. */
  let reapplyZoom: (() => void) | null = null;
  let remeasure: (() => void) | null = null;

  // Own the surface's size while resizable.  The policy — even extents, the
  // leading/trailing-edge resize debounce, the zoom modes — lives in core so
  // every binding drives it identically; this only wires it to Solid's
  // lifecycle.  The canvas resolution is set immediately via setDisplaySize so
  // there is no CSS-scaling gap while waiting for the Wayland app to resize.
  createEffect(
    () => (resizable() ? mounted() : null),
    (s) => {
      if (!s) return;
      // The apply phase is untracked: a zoom change must not tear this effect down and
      // rebuild the observer (that unsubscribes the view and costs a keyframe).
      // The dedicated effect below re-applies the last box instead.
      const driver = driveSurfaceResize(s, containerRef, () => ({
        zoom: untrack(() => props.zoom),
        mode: untrack(() => props.zoomMode),
      }));
      reapplyZoom = () => driver.reapply();
      remeasure = () => driver.remeasure();
      return () => {
        reapplyZoom = null;
        remeasure = null;
        driver.dispose();
      };
    },
  );

  // Tracks the zoom controls only, and `defer` skips the mount run — the
  // effect above has already applied the initial box with them.
  createEffect(
    () => [props.zoom, props.zoomMode],
    () => reapplyZoom?.(),
    {
      defer: true,
    },
  );

  // Wait until every ancestor has applied its display/flex changes. Hidden
  // siblings release their size claims above; the visible view then offers
  // its final box. Cancel stale work on another toggle or unmount.
  createEffect(
    () => [mounted(), resizable(), props.resizeKey] as const,
    ([target, active]) => {
      if (!target || !active) return;
      const frame = requestAnimationFrame(() => remeasure?.());
      return () => cancelAnimationFrame(frame);
    },
  );

  return (
    <div
      ref={containerRef}
      class={props.class}
      style={{
        display: "block",
        position: "relative",
        overflow: "hidden",
        ...props.style,
      }}
    >
      <Show when={videoError()}>
        {(err) => (
          <div
            style={{
              position: "absolute",
              inset: "0",
              display: "flex",
              "align-items": "center",
              "justify-content": "center",
              "text-align": "center",
              padding: "2em",
              color: "rgba(255,255,255,0.7)",
              "background-color": "rgba(0,0,0,0.8)",
              "font-size": "14px",
              "line-height": "1.5",
              "z-index": "1",
            }}
          >
            <div>
              <div style={{ "font-weight": "bold", "margin-bottom": "0.5em" }}>
                Surface video unavailable
              </div>
              <div>{err()}</div>
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}
