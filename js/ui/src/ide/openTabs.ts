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
}

/** A native KV watch close (for example a resource limit) is worth
 *  retrying a few times; a dropped connection isn't retried here at all, since
 *  `ready` flips false and re-running on reconnect is the effect's job. */
const MAX_REOPEN_ATTEMPTS = 5;

function readTabs(
  connectionId: ConnectionId,
  mirror: WorkspaceSessionKvMirror,
) {
  const tabs: OpenTab[] = [];
  const keys = new Set<string>();
  for (const [key, entry] of mirror.live) {
    if (!key.startsWith(TAB_PREFIX)) continue;
    // A metadata-only entry still confirms the tab is registered.
    keys.add(key);
    if (!entry.value) continue;
    const assignment = withConn(textDecoder.decode(entry.value), connectionId);
    if (assignment) tabs.push({ assignment, mtimeNs: entry.mtimeNs });
  }
  return { tabs, keys };
}

interface Watch {
  generation?: number;
  snapshot?: ReturnType<typeof readTabs>;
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
    previousKeys?: ReadonlySet<string>,
  ) => void,
) {
  // KvMirror.live is a plain Map mutated outside Solid's graph, so the memo
  // below is driven by this counter rather than by the map itself.
  const [version, setVersion] = createSignal(0);
  const bump = () => setVersion((n) => n + 1);
  const watches = new Map<string, Watch>();

  function open(id: string, generation?: number, attempts = 0) {
    const watch: Watch = {
      generation,
      snapshot: watches.get(id)?.snapshot,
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
        const previousKeys = watch.snapshot?.keys;
        watch.snapshot = readTabs(id as ConnectionId, mirror);
        onSnapshot?.(id, watch.snapshot.keys, previousKeys);
      }
      bump();
    };
    // A point lookup can miss a newly assigned tab. Retry failed opens
    // and dropped watches, keeping the slot through backoff so connection
    // updates cannot trigger extra attempts or bypass the retry limit.
    const retry = () => {
      if (!active()) return;
      closed = true;
      watch.handle = null;
      watch.current = false;
      if (++attempts <= MAX_REOPEN_ATTEMPTS) {
        watch.retry = setTimeout(
          () => open(id, generation, attempts),
          250 * attempts,
        );
      } else watch.snapshot = undefined;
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
    const wanted = new Set<string>();
    for (const c of current) {
      if (!c.ready || !c.supportsKv) continue;
      wanted.add(c.id);
      const watch = watches.get(c.id);
      if (watch) {
        if (watch.generation === c.generation) continue;
        close(c.id, watch);
        bump();
      }
      open(c.id, c.generation);
    }
    for (const [id, watch] of watches) {
      if (wanted.has(id)) continue;
      close(id, watch);
      bump();
    }
  });

  onCleanup(() => {
    for (const [id, watch] of watches) close(id, watch);
  });

  const byRecency = (a: OpenTab, b: OpenTab) =>
    a.mtimeNs === b.mtimeNs ? 0 : a.mtimeNs > b.mtimeNs ? -1 : 1;
  const tabs = createMemo<OpenTab[]>(() => {
    version();
    return [...watches.values()]
      .flatMap((watch) => (watch.current ? (watch.snapshot?.tabs ?? []) : []))
      .sort(byRecency);
  });

  return Object.assign(tabs, {
    // Peer-only previews have no local fallback. Keep their place in the
    // dock while a watch recovers, without resolving panes from stale tabs.
    forDock: createMemo(() => {
      const live = tabs();
      const retained = [...watches.values()].flatMap((watch) =>
        watch.current ? [] : (watch.snapshot?.tabs ?? []),
      );
      return retained.length ? live.concat(retained).sort(byRecency) : live;
    }),
    /** Only the last complete snapshot can confirm that a tab was closed. */
    lastKnownRegistration(
      connectionId: string,
      key: string,
    ): boolean | undefined {
      version();
      return watches.get(connectionId)?.snapshot?.keys.has(key);
    },
  });
}
