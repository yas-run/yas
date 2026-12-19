import { onSettled, createEffect, createMemo, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { YasTerminalSurface } from "@yas-run/core";
import type { SessionId, TerminalPalette } from "@yas-run/core";
import { useYasContext, useRequiredYasWorkspace } from "./YasContext.js";
import { createYasWorkspaceState } from "./hooks/createYasWorkspace.js";

export interface YasTerminalProps {
  sessionId: SessionId | null;
  fontFamily?: string;
  fontSize?: number;
  class?: string;
  style?: JSX.CSSProperties;
  palette?: TerminalPalette;
  readOnly?: boolean;
  /** Resize the remote session to this surface. Disable for passive previews. Default: true. */
  resizable?: boolean;
  /** Scale and center a passive preview to fit its container width. Ignored while resizable. */
  fitWidth?: boolean;
  showCursor?: boolean;
  onRender?: (renderMs: number) => void;
  scrollbarColor?: string;
  scrollbarWidth?: number;
  advanceRatio?: number;
  /** Coverage gamma for glyph antialiasing: 1 leaves antialiasing untouched,
   *  above 1 thins light-on-dark text. Default: DEFAULT_TEXT_GAMMA. */
  textGamma?: number;
  /** Callback to receive the underlying YasTerminalSurface after mount. */
  surfaceRef?: (surface: YasTerminalSurface | null) => void;
}

/**
 * YasTerminal renders a YAS terminal inside a WebGL canvas.
 *
 * This is a thin Solid wrapper over `YasTerminalSurface` from `@yas-run/core`.
 * It renders a container `<div>`, attaches the surface on mount, and uses
 * `createEffect` to forward reactive prop changes to the surface.
 */
export function YasTerminal(props: YasTerminalProps) {
  const ctx = useYasContext();
  const workspace = useRequiredYasWorkspace();
  const snapshot = createYasWorkspaceState(workspace);

  let containerRef!: HTMLDivElement;
  // Use a signal so that effects re-run when the surface is created in
  // onSettled.  Without this, effects that run during component init see
  // `null` and never retry after the surface is attached.
  const [surface, setSurface] = createSignal<YasTerminalSurface | null>(null);

  onSettled(() => {
    const s = new YasTerminalSurface({
      sessionId: props.sessionId,
      fontFamily: props.fontFamily ?? ctx.fontFamily,
      fontSize: props.fontSize ?? ctx.fontSize,
      palette: props.palette ?? ctx.palette,
      readOnly: props.readOnly,
      resizable: props.resizable,
      fitWidth: props.fitWidth,
      showCursor: props.showCursor,
      onRender: props.onRender,
      scrollbarColor: props.scrollbarColor,
      scrollbarWidth: props.scrollbarWidth,
      advanceRatio: props.advanceRatio ?? ctx.advanceRatio,
      textGamma: props.textGamma ?? ctx.textGamma,
    });
    s.setWorkspace(workspace);
    s.attach(containerRef);
    setSurface(s);
    props.surfaceRef?.(s);
    // The parent may store the ref in a signal. Release it in the writable
    // effect cleanup, including when a pane is removed during reconciliation.
    return () => {
      props.surfaceRef?.(null);
      s.dispose();
    };
  });

  // Forward connection changes. Reading snapshot() inside createEffect makes
  // this reactive — it re-runs whenever the workspace snapshot changes
  // (connection status transitions, new sessions, etc.).
  createEffect(
    () => {
      const snap = snapshot();
      const session = props.sessionId
        ? (snap.sessions.find((ss) => ss.id === props.sessionId) ?? null)
        : null;
      const conn = session
        ? workspace.getConnection(session.connectionId)
        : null;
      return [surface(), conn] as const;
    },
    ([target, conn]) => target?.setConnection(conn),
  );

  // Forward prop changes.
  createEffect(
    () => [surface(), props.sessionId] as const,
    ([target, value]) => target?.setSessionId(value),
  );
  createEffect(
    () => [surface(), props.palette ?? ctx.palette] as const,
    ([target, value]) => target?.setPalette(value),
  );
  createEffect(
    () => [surface(), props.fontFamily ?? ctx.fontFamily] as const,
    ([target, value]) => target?.setFontFamily(value),
  );
  createEffect(
    () => [surface(), props.fontSize ?? ctx.fontSize] as const,
    ([target, value]) => target?.setFontSize(value),
  );
  createEffect(
    () => [surface(), props.showCursor] as const,
    ([target, value]) => target?.setShowCursor(value),
  );
  createEffect(
    () => [surface(), props.onRender] as const,
    ([target, value]) => target?.setOnRender(value),
  );
  createEffect(
    () => [surface(), props.advanceRatio ?? ctx.advanceRatio] as const,
    ([target, value]) => target?.setAdvanceRatio(value),
  );
  createEffect(
    () => [surface(), props.textGamma ?? ctx.textGamma] as const,
    ([target, value]) => target?.setTextGamma(value),
  );
  createEffect(
    () => [surface(), props.readOnly] as const,
    ([target, value]) => target?.setReadOnly(value),
  );
  createEffect(
    () => [surface(), props.resizable] as const,
    ([target, value]) => target?.setResizable(value),
  );
  createEffect(
    () => [surface(), props.fitWidth] as const,
    ([target, value]) => target?.setFitWidth(value),
  );

  // Re-send dimensions only when this session's connection becomes ready.
  // Reading snapshot() directly in the effect made every unrelated workspace
  // update repeat CONFIGURE_VIEW, including terminal frames caused by the
  // preceding configure.
  const readySessionId = createMemo(() => {
    const snap = snapshot();
    const session = props.sessionId
      ? (snap.sessions.find((ss) => ss.id === props.sessionId) ?? null)
      : null;
    const connection = session
      ? (snap.connections.find((c) => c.id === session.connectionId) ?? null)
      : null;
    return connection?.status === "connected" ? props.sessionId : null;
  });
  createEffect(
    () => [surface(), readySessionId()] as const,
    ([target, id]) => {
      if (id !== null) target?.resendSize();
    },
  );

  return (
    <div
      ref={containerRef}
      class={props.class}
      style={{
        position: "relative",
        overflow: "hidden",
        ...props.style,
      }}
    />
  );
}
