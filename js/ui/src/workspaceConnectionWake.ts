import type { YasWorkspaceConnection } from "@yas-run/core";

/** The home connection already sends a Core PING every second. If a reply
 * never arrives, that probe stays in flight and the socket can still report
 * "connected". Count foreground timer ticks so sleep itself doesn't expire a
 * healthy connection, even if the browser never emitted visibilitychange. */
export function watchWorkspaceConnection(
  connection: Pick<YasWorkspaceConnection, "transport" | "reconnect">,
): () => void {
  const { transport } = connection;
  let quietTicks = 0;
  const reset = () => {
    quietTicks = 0;
  };
  const wake = () => {
    reset();
    if (document.visibilityState === "hidden" || transport.authRejected) return;
    if (transport.status === "disconnected" || transport.status === "error")
      connection.reconnect();
  };
  const timer = setInterval(() => {
    // Let each transport own its handshake timeouts and retry backoff.
    if (
      document.visibilityState === "hidden" ||
      transport.status !== "connected" ||
      transport.authRejected
    )
      return;
    // The first tick can fall immediately after the last reliable frame.
    if (++quietTicks <= 5) return;
    reset();
    connection.reconnect();
  }, 1_000);

  transport.addEventListener("message", reset);
  transport.addEventListener("statuschange", reset);
  window.addEventListener("online", wake);
  document.addEventListener("visibilitychange", wake);
  return () => {
    clearInterval(timer);
    transport.removeEventListener("message", reset);
    transport.removeEventListener("statuschange", reset);
    window.removeEventListener("online", wake);
    document.removeEventListener("visibilitychange", wake);
  };
}
