/**
 * Server-side tab registry (docs/design/kv.md): every opened tab — editors,
 * diffs, commits, and web panes — is tracked under `tabs/<id>` in the host's
 * KV store. Workspaces persist the short id instead of duplicating a
 * potentially long assignment string such as a web pane URL.
 *
 * The id is deterministic — FNV-1a 64 over the CONNECTION-LESS assignment,
 * 8 base36 chars — so two clients opening the same file on the same host
 * mint the same id and NO_CAS puts dedupe idempotently. The stored value is
 * the bare assignment (`editor:/abs/path`, `diff:staged:/abs/path`,
 * `commit:<oid>:<repo>`): connection names are client-local labels and
 * never go server-side (kv.md § First consumer). Collision math: 36^8 ≈
 * 2.8e12; at human tab counts the birthday probability is ~1e-9, accepted.
 *
 * Registration is fire-and-forget crash insurance, the serverState.ts
 * posture: failures (no native KV family or transport down) are silent.
 */

import type {
  YasWorkspace,
  YasWorkspaceConnection,
  ConnectionId,
} from "@yas-run/core";
import {
  parseTileAssignment,
  isTileAssignment,
  isWebAssignment,
  parseWebAssignment,
} from "@yas-run/core/layout";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const U64 = 0xffffffffffffffffn;

/** Short id for a bare (connection-less) assignment. */
export function tabId(bare: string): string {
  let h = FNV_OFFSET;
  for (const byte of textEncoder.encode(bare)) {
    h = ((h ^ BigInt(byte)) * FNV_PRIME) & U64;
  }
  return (h % 36n ** 8n).toString(36).padStart(8, "0");
}

/** Split an assignment into its connection and the bare server-side form. */
export function stripConn(
  assignment: string,
): { connectionId: ConnectionId; bare: string } | null {
  const web = parseWebAssignment(assignment);
  if (web) {
    return {
      connectionId: web.connectionId as ConnectionId,
      bare: `web:${web.url}`,
    };
  }
  const t = parseTileAssignment(assignment);
  if (!t) return null;
  return {
    connectionId: t.connectionId as ConnectionId,
    bare: `${t.kind}:${t.arg}`,
  };
}

/** Re-insert a connection into a bare assignment; null when malformed. */
export function withConn(
  bare: string,
  connectionId: ConnectionId,
): string | null {
  const colon = bare.indexOf(":");
  if (colon <= 0) return null;
  const full = `${bare.slice(0, colon)}:${connectionId}:${bare.slice(colon + 1)}`;
  return isTileAssignment(full) || isWebAssignment(full) ? full : null;
}

/** Key namespace for the registry; also the prefix `openTabs.ts` watches. */
export const TAB_PREFIX = "tabs/";

const tabKey = (id: string): string => `${TAB_PREFIX}${id}`;

// A large PUT stages its bytes before sending the mutation. A DELETE can
// otherwise overtake it and leave a closed tab registered. Serialize just
// the mutations of the same key on the same connection.
const mutations = new WeakMap<
  YasWorkspaceConnection,
  Map<string, Promise<bigint | undefined>>
>();
// The newest open or close of each key. An older close must not be sent
// again after a reconnect once the user has reopened the tab.
const newest = new WeakMap<YasWorkspaceConnection, Map<string, symbol>>();

/** Wait for a reset connection to come back. False if it never can, or if
 * the caller no longer needs it. */
function reconnected(
  workspace: YasWorkspace,
  connectionId: ConnectionId,
  wanted: () => boolean,
): Promise<boolean> {
  const state = () =>
    !wanted()
      ? false
      : workspace.getSnapshot().connections.find((c) => c.id === connectionId)
            ?.ready
        ? true
        : undefined;
  const now = state();
  if (now !== undefined) return Promise.resolve(now);
  return new Promise((resolve) => {
    const release = workspace.subscribe(() => {
      const next = state();
      if (next === undefined) return;
      release();
      resolve(next);
    });
  });
}

async function mutateTab(
  workspace: YasWorkspace,
  assignment: string,
  action: "open" | "close",
): Promise<bigint | undefined> {
  const tab = stripConn(assignment);
  if (!tab) return;
  const { connectionId, bare } = tab;
  const connection = workspace.getConnection(connectionId);
  if (!connection) return;
  const key = tabKey(tabId(bare));
  let pending = mutations.get(connection);
  if (!pending) mutations.set(connection, (pending = new Map()));
  // KV can already be waiting for HELLO. Keep the queue across that
  // handshake and unrelated family changes, but retire it on disconnect.
  let lost = false;
  const unsubscribe = connection.session?.onInvalidation(({ family }) => {
    if (family !== undefined) return;
    lost = true;
    if (mutations.get(connection) === pending) mutations.delete(connection);
  });
  const previous = pending.get(key);
  const operation = Symbol(action);
  let latest = newest.get(connection);
  if (!latest) newest.set(connection, (latest = new Map()));
  latest.set(key, operation);
  // A replacement connection under the same name can be a different host.
  const wanted = () =>
    workspace.getConnection(connectionId) === connection &&
    latest.get(key) === operation;
  const apply = async () => {
    if (previous && workspace.getConnection(connectionId) !== connection)
      return;
    if (previous && mutations.get(connection) !== pending) {
      // The reset can hide whether the upload ahead of this close reached
      // the server. Send the close on the new session, or the tab returns.
      if (action === "open") return;
      if (!(await reconnected(workspace, connectionId, wanted))) return;
    }
    let revision: bigint | undefined;
    const onCommitted = (value: bigint) => {
      revision = value;
    };
    if (action === "open")
      await workspace.kvPut(connectionId, key, textEncoder.encode(bare), {
        onCommitted,
      });
    else
      for (;;) {
        lost = false;
        try {
          await workspace.kvDelete(connectionId, key, { onCommitted });
          break;
        } catch (error) {
          // Retry only if the connection went away under the request. The
          // server's own refusal would just repeat.
          const live = workspace
            .getSnapshot()
            .connections.find((c) => c.id === connectionId)?.ready;
          if (
            (live && !lost) ||
            !(await reconnected(workspace, connectionId, wanted))
          )
            throw error;
        }
      }
    return revision;
  };
  const write = previous ? previous.then(apply, apply) : apply();
  pending.set(key, write);
  try {
    return await write;
  } finally {
    unsubscribe?.();
    if (pending.get(key) === write) pending.delete(key);
    if (latest.get(key) === operation) latest.delete(key);
  }
}

/** A failed registration leaves the tab in the local fallback list. */
export function registerTab(workspace: YasWorkspace, assignment: string) {
  return mutateTab(workspace, assignment, "open").catch(() => undefined);
}

/** Drop a registration known only by the short id in a workspace layout. */
export function unregisterTabId(
  workspace: YasWorkspace,
  connectionId: ConnectionId,
  id: string,
): void {
  void workspace.kvDelete(connectionId, tabKey(id)).catch(() => {});
}

/** Keep the tab hidden until this mutation and the registry watch agree. */
export function unregisterTab(workspace: YasWorkspace, assignment: string) {
  return mutateTab(workspace, assignment, "close");
}

/** Resolve a short id back to a full assignment for `connectionId`.
 *  null = DEFINITIVELY absent or malformed (give up); transport/feature
 *  failures THROW so callers can retry — a boot-time re-establish rejects
 *  in-flight fetches, and treating that as "absent" would silently drop
 *  workspace-session tiles. */
export async function resolveTab(
  workspace: YasWorkspace,
  connectionId: ConnectionId,
  id: string,
) {
  const res = await workspace.kvFetch(connectionId, tabKey(id));
  if (!res) return null;
  const assignment = withConn(textDecoder.decode(res.value), connectionId);
  return assignment ? { assignment, revision: res.modificationRevision } : null;
}
