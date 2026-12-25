/**
 * The host-wide open-tab list, mirrored from each server's `tabs/` KV prefix
 * (docs/design/kv.md).
 *
 * `tabRegistry.ts` already writes every opened tab to `tabs/<id>`; until now
 * that record was only ever point-read, by `resolveTab`, to expand one hash
 * ref. Watching the prefix instead is what makes the RFC's actual claim true —
 * open files become "always-on server-backed state that a client _views_, not
 * state a client _owns_": every frontend on a host sees the same set of tabs,
 * and a tile that leaves one client's viewport is still listed everywhere,
 * rather than surviving only in that client's session-local dock signal.
 *
 * Values are the bare (connection-less) assignment, so each mirror's entries
 * are re-tagged with the connection they came from. Ordering is by `mtimeNs` —
 * registration is a NO_CAS put on every open, so newest-touched sorts first,
 * which is the recency order the dock already wanted.
 *
 * Degradation matches the rest of the KV consumers: a connection without the
 * native KV family (or one that refuses the watch) simply contributes no
 * entries, and the caller's local fallback list carries the dock alone.
 */

import { createMemo, createSignal, onCleanup, createEffect } from "solid-js";
import type {
  YasWorkspace,
  ConnectionId,
  WorkspaceSessionKvEntry,
  WorkspaceSessionKvMirror,
  WorkspaceSessionKvWatch,
} from "@yas-run/core";
import { TAB_PREFIX, withConn } from "./tabRegistry";

const textDecoder = new TextDecoder();

/** One registered tab, tagged with the connection whose store it came from. */
export interface OpenTab {
  /** Full assignment, connection re-inserted (`editor:<conn>:/abs/path`). */
  readonly assignment: string;
  readonly mtimeNs: bigint;
}

/** The connection fields the watch is gated on — `wsState().connections`. */
interface ConnectionInfo {
  readonly id: string;
  readonly ready: boolean;
  readonly supportsKv: boolean;
  readonly generation?: number;
  readonly bootGeneration?: bigint | null;
}

/** A native KV watch close (for example a resource limit) is worth
 *  retrying quickly a few times, then slowly: nothing else would notice the
 *  server recovering. A dropped connection isn't retried here at all, since
 *  `ready` flips false and re-running on reconnect is the effect's job. */
const FAST_REOPEN_ATTEMPTS = 5;
const FAST_REOPEN_MS = 250;
const SLOW_REOPEN_MS = 30_000;

function readTabs(
  connectionId: ConnectionId,
  mirror: WorkspaceSessionKvMirror,
  bootGeneration?: bigint | null,
) {
  const tabs: OpenTab[] = [];
  const keys = new Set<string>();
  const metadata = new Map<string, WorkspaceSessionKvEntry>();
  for (const [key, entry] of mirror.live) {
    if (!key.startsWith(TAB_PREFIX)) continue;
    // A metadata-only entry still confirms the tab is registered.
    keys.add(key);
    if (!entry.value) {
      metadata.set(key, entry);
      continue;
    }
    const assignment = withConn(textDecoder.decode(entry.value), connectionId);
    if (assignment) tabs.push({ assignment, mtimeNs: entry.mtimeNs });
  }
  return { tabs, keys, metadata, revision: mirror.revision, bootGeneration };
}

interface Watch {
  generation?: number;
  connection: ReturnType<YasWorkspace["getConnection"]>;
  current: boolean;
  retry?: ReturnType<typeof setTimeout>;
  handle: WorkspaceSessionKvWatch | null;
}

export function createOpenTabs(
  workspace: YasWorkspace,
  connections: () => readonly ConnectionInfo[],
  onSnapshot?: (
    connectionId: string,
    keys: ReadonlySet<string>,
    revision: bigint | undefined,
  ) => void,
) {
  // KvMirror.live is a plain Map mutated outside Solid's graph, so the memo
  // below is driven by this counter rather than by the map itself.
  const [version, setVersion] = createSignal(0);
  const bump = () => setVersion((n) => n + 1);
  const watches = new Map<string, Watch>();
  // The host outlives each watch. A transport reconnect must not unmount
  // its web previews before the new registry snapshot arrives.
  const snapshots = new Map<string, ReturnType<typeof readTabs>>();

  function open(host: ConnectionInfo, attempts = 0) {
    const { id, generation, bootGeneration } = host;
    const watch: Watch = {
      generation,
      connection: workspace.getConnection(id as ConnectionId),
      current: false,
      handle: null,
    };
    watches.set(id, watch);
    let closed = false;
    const active = () => !closed && watches.get(id) === watch;
    const update = (mirror: WorkspaceSessionKvMirror) => {
      if (!active()) return;
      watch.current = mirror.snapshotDone;
      if (mirror.snapshotDone) {
        attempts = 0;
        // Capture the last complete state here. The native mirror is mutated
        // in place and may reset after a deletion before Solid renders.
        const snapshot = readTabs(id as ConnectionId, mirror, bootGeneration);
        snapshots.set(id, snapshot);
        onSnapshot?.(id, snapshot.keys, mirror.revision);
      }
      bump();
    };
    // A point lookup can miss a newly assigned tab. Retry failed opens
    // and dropped watches, keeping the slot through backoff so connection
    // updates cannot trigger extra attempts or bypass the delay.
    const retry = () => {
      if (!active()) return;
      closed = true;
      watch.handle = null;
      watch.current = false;
      attempts++;
      watch.retry = setTimeout(
        () => open(host, attempts),
        attempts <= FAST_REOPEN_ATTEMPTS
          ? FAST_REOPEN_MS * attempts
          : SLOW_REOPEN_MS,
      );
      // A failed watch says nothing about which tabs were closed.
      // Keep the dock snapshot until the host leaves or its watch recovers.
      bump();
    };
    void workspace
      .watchKv(id as ConnectionId, TAB_PREFIX, {
        onUpdate: update,
        onClosed: retry,
      })
      .then((handle) => {
        if (!active()) {
          handle.close();
          return;
        }
        watch.handle = handle;
        update(handle.mirror);
      })
      .catch(retry);
  }

  function close(id: string, watch: Watch) {
    watches.delete(id);
    clearTimeout(watch.retry);
    watch.handle?.close();
  }

  createEffect(connections, (current) => {
    const hosts = new Map(current.map((c) => [c.id, c]));
    for (const id of snapshots.keys()) {
      const host = hosts.get(id);
      if (host && (!host.ready || host.supportsKv)) continue;
      snapshots.delete(id);
      bump();
    }
    for (const [id, watch] of watches) {
      const host = hosts.get(id);
      if (
        host?.ready &&
        host.supportsKv &&
        host.generation === watch.generation &&
        workspace.getConnection(id as ConnectionId) === watch.connection
      )
        continue;
      close(id, watch);
      bump();
    }
    for (const c of current) {
      if (c.ready && c.supportsKv && !watches.has(c.id)) open(c);
    }
  });

  onCleanup(() => {
    for (const [id, watch] of watches) close(id, watch);
    snapshots.clear();
  });

  const byRecency = (a: OpenTab, b: OpenTab) =>
    a.mtimeNs === b.mtimeNs ? 0 : a.mtimeNs > b.mtimeNs ? -1 : 1;
  const tabs = createMemo<OpenTab[]>(() => {
    version();
    return [...snapshots]
      .flatMap(([id, snapshot]) =>
        watches.get(id)?.current ? snapshot.tabs : [],
      )
      .sort(byRecency);
  });

  return Object.assign(tabs, {
    // Only fetch large values for reserved panes. An unchanged native entry
    // keeps its identity across unrelated watch deltas.
    tabMetadata(connectionId: string, id: string) {
      version();
      if (!watches.get(connectionId)?.current) return;
      return snapshots.get(connectionId)?.metadata.get(TAB_PREFIX + id);
    },
    // Peer-only previews have no local fallback. Keep their place in the
    // dock while a watch recovers, without resolving panes from stale tabs.
    forDock: createMemo(() => {
      version();
      // Sort in host order even when a watch resets. Moving retained
      // entries after equally recent live ones can evict a live preview.
      if ([...snapshots.keys()].every((id) => watches.get(id)?.current))
        return tabs();
      return [...snapshots.values()]
        .flatMap((snapshot) => snapshot.tabs)
        .sort(byRecency);
    }),
    /** Only the last complete snapshot can confirm that a tab was closed. */
    lastKnownRegistration(
      connectionId: string,
      key: string,
      readRevision?: bigint,
      bootGeneration?: bigint | null,
    ): boolean | undefined {
      version();
      const snapshot = snapshots.get(connectionId);
      // A retained dock snapshot from a previous boot cannot order a
      // new read: the restarted store may have recovered an older revision.
      if (
        bootGeneration != null &&
        snapshot?.bootGeneration != null &&
        snapshot.bootGeneration !== bootGeneration
      )
        return undefined;
      if (
        readRevision != null &&
        snapshot?.revision != null &&
        snapshot.revision < readRevision
      )
        return undefined;
      return snapshot?.keys.has(key);
    },
  });
}
