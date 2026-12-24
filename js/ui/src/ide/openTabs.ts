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

interface Watch {
  generation?: number;
  retry?: ReturnType<typeof setTimeout>;
  handle: WorkspaceSessionKvWatch | null;
  mirror: WorkspaceSessionKvMirror;
}

export function createOpenTabs(
  workspace: YasWorkspace,
  connections: () => readonly ConnectionInfo[],
) {
  // KvMirror.live is a plain Map mutated outside Solid's graph, so the memo
  // below is driven by this counter rather than by the map itself.
  const [version, setVersion] = createSignal(0);
  const bump = () => setVersion((n) => n + 1);
  const watches = new Map<string, Watch>();

  function open(id: string, generation?: number, attempts = 0) {
    const watch: Watch = {
      generation,
      handle: null,
      mirror: { live: new Map(), snapshotDone: false },
    };
    watches.set(id, watch);
    let closed = false;
    const active = () => !closed && watches.get(id) === watch;
    const update = (mirror: WorkspaceSessionKvMirror) => {
      if (!active()) return;
      watch.mirror = mirror;
      if (mirror.snapshotDone) attempts = 0;
      bump();
    };
    // A point lookup can miss a newly assigned tab. Retry failed opens
    // and dropped watches, keeping the slot through backoff so connection
    // updates cannot trigger extra attempts or bypass the retry limit.
    const retry = () => {
      if (!active()) return;
      closed = true;
      watch.handle = null;
      watch.mirror = { live: new Map(), snapshotDone: false };
      if (++attempts <= MAX_REOPEN_ATTEMPTS) {
        watch.retry = setTimeout(
          () => open(id, generation, attempts),
          250 * attempts,
        );
      }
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

  const tabs = createMemo<OpenTab[]>(() => {
    version();
    const tabs: OpenTab[] = [];
    for (const [connectionId, watch] of watches) {
      for (const [key, entry] of watch.mirror.live) {
        if (!key.startsWith(TAB_PREFIX)) continue;
        // Tab values are a handful of bytes, so they always arrive inline;
        // a metadata-only entry would mean someone else wrote the key.
        if (!entry.value) continue;
        const assignment = withConn(
          textDecoder.decode(entry.value),
          connectionId as ConnectionId,
        );
        if (assignment) tabs.push({ assignment, mtimeNs: entry.mtimeNs });
      }
    }
    tabs.sort((a, b) =>
      a.mtimeNs === b.mtimeNs ? 0 : a.mtimeNs > b.mtimeNs ? -1 : 1,
    );
    return tabs;
  });

  return Object.assign(tabs, {
    /** A reset or a dropped watch temporarily empties the native mirror.
     * Only a complete snapshot can confirm that a tab was closed. */
    has(connectionId: string, key: string): boolean | undefined {
      version();
      const mirror = watches.get(connectionId)?.mirror;
      return mirror?.snapshotDone ? mirror.live.has(key) : undefined;
    },
  });
}
