import { onSettled } from "solid-js";
import type {
  YasTransport,
  YasWorkspace,
  ConnectionId,
  TransportConfig,
} from "@yas-run/core";

/**
 * Manage a connection's lifecycle within a Solid component.
 * Adds the connection after render and removes it on cleanup.
 */
export function createYasWorkspaceConnection(
  workspace: YasWorkspace,
  connectionId: ConnectionId,
  transport: YasTransport | TransportConfig,
): void {
  onSettled(() => {
    workspace.addConnection({ id: connectionId, transport });
    return () => workspace.removeConnection(connectionId);
  });
}
