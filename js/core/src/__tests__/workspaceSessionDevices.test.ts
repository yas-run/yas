import { afterEach, describe, expect, it, vi } from "vitest";

import {
  WORKSPACE_SESSION_DEVICE_ID_STORAGE_KEY,
  WORKSPACE_SESSION_DEVICE_KEY_PREFIX,
  WORKSPACE_SESSION_DEVICE_MAX_ATTACHED_SESSIONS,
  WORKSPACE_SESSION_DEVICE_MAX_QUARANTINED_KEYS,
  WorkspaceSessionDeviceStore,
  createDefaultStoredWorkspaceSessionDevice,
  createWorkspaceSessionDeviceId,
  parseStoredWorkspaceSessionDevice,
  workspaceSessionDeviceKey,
  type StoredWorkspaceSessionDevice,
} from "../workspaceSessionDevices";
import {
  WorkspaceSessionKvConflictError,
  WorkspaceSessionValidationError,
  type WorkspaceSessionKv,
  type WorkspaceSessionKvDeleteOptions,
  type WorkspaceSessionKvEntry,
  type WorkspaceSessionKvMirror,
  type WorkspaceSessionKvPutOptions,
  type WorkspaceSessionKvWatchOptions,
  workspaceSessionKey,
} from "../workspaceSessions";
import type { YasConnection } from "../yas/session";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Entry {
  value: Uint8Array;
  hash: Uint8Array;
  mtimeNs: bigint;
  forceMetadata: boolean;
}

interface Watch {
  prefix: string;
  inlineMax: number;
  mirror: WorkspaceSessionKvMirror & {
    readonly live: Map<string, WorkspaceSessionKvEntry>;
  };
  options: WorkspaceSessionKvWatchOptions;
}

class Backend {
  readonly entries = new Map<string, Entry>();
  readonly watches = new Set<Watch>();
  readonly puts: Array<{
    key: string;
    options: WorkspaceSessionKvPutOptions;
  }> = [];
  readonly deletes: Array<{
    key: string;
    options: WorkspaceSessionKvDeleteOptions;
  }> = [];
  conflicts = 0;
  fetches = 0;
  beforeCasPut: ((key: string) => Promise<void>) | null = null;
  private hash = 1n;

  client(): WorkspaceSessionKv {
    const backend = this;
    return {
      async kvPut(key, value, options = {}) {
        backend.puts.push({ key, options: { ...options } });
        if (options.ifHash !== undefined && backend.beforeCasPut) {
          const hook = backend.beforeCasPut;
          backend.beforeCasPut = null;
          await hook(key);
        }
        const current = backend.entries.get(key);
        if (
          (options.create && current !== undefined) ||
          (options.ifHash !== undefined &&
            !hashesEqual(current?.hash, options.ifHash))
        ) {
          backend.conflicts++;
          throw new WorkspaceSessionKvConflictError(
            current?.hash ?? testHash(0n),
          );
        }
        const entry: Entry = {
          value: new Uint8Array(value),
          hash: testHash(backend.hash++),
          mtimeNs: backend.hash * 1_000n,
          forceMetadata: false,
        };
        backend.entries.set(key, entry);
        backend.refresh();
        return { hash: new Uint8Array(entry.hash), mtimeNs: entry.mtimeNs };
      },
      async kvDelete(key, options = {}) {
        backend.deletes.push({ key, options: { ...options } });
        const current = backend.entries.get(key);
        if (
          options.ifHash !== undefined &&
          !hashesEqual(current?.hash, options.ifHash)
        ) {
          backend.conflicts++;
          throw new WorkspaceSessionKvConflictError(
            current?.hash ?? testHash(0n),
          );
        }
        backend.entries.delete(key);
        backend.refresh();
      },
      async kvFetch(key) {
        backend.fetches++;
        const entry = backend.entries.get(key);
        return entry
          ? {
              hash: new Uint8Array(entry.hash),
              value: new Uint8Array(entry.value),
            }
          : null;
      },
      async watchKv(prefix, options = {}) {
        const watch: Watch = {
          prefix,
          inlineMax: options.inlineMax ?? 0,
          mirror: { live: new Map(), snapshotDone: false },
          options,
        };
        backend.watches.add(watch);
        backend.fill(watch, true);
        return {
          namespaceHandle: BigInt(backend.watches.size),
          mirror: watch.mirror,
          close: () => backend.watches.delete(watch),
        };
      },
    };
  }

  setRaw(
    key: string,
    record: StoredWorkspaceSessionDevice,
    forceMetadata = false,
  ): void {
    this.entries.set(key, {
      value: encode(record),
      hash: testHash(this.hash++),
      mtimeNs: this.hash * 1_000n,
      forceMetadata,
    });
    this.refresh();
  }

  setBytes(key: string, value: Uint8Array): void {
    this.entries.set(key, {
      value: new Uint8Array(value),
      hash: testHash(this.hash++),
      mtimeNs: this.hash * 1_000n,
      forceMetadata: false,
    });
    this.refresh();
  }

  partialSnapshot(): void {
    for (const watch of this.watches) {
      watch.mirror.live.clear();
      watch.mirror.snapshotDone = false;
      watch.options.onUpdate?.(watch.mirror);
    }
  }

  finishSnapshot(): void {
    this.refresh();
  }

  closeWatches(error: Error): void {
    for (const watch of [...this.watches]) {
      this.watches.delete(watch);
      watch.options.onClosed?.(error);
    }
  }

  private refresh(): void {
    for (const watch of this.watches) this.fill(watch, true);
  }

  private fill(watch: Watch, snapshotDone: boolean): void {
    watch.mirror.live.clear();
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(watch.prefix)) continue;
      watch.mirror.live.set(key, {
        hash: new Uint8Array(entry.hash),
        size: entry.value.length,
        mtimeNs: entry.mtimeNs,
        value:
          !entry.forceMetadata && entry.value.length <= watch.inlineMax
            ? new Uint8Array(entry.value)
            : null,
      });
    }
    watch.mirror.snapshotDone = snapshotDone;
    watch.options.onUpdate?.(watch.mirror);
  }
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function testHash(value: bigint): Uint8Array {
  const hash = new Uint8Array(32);
  new DataView(hash.buffer).setBigUint64(0, value, true);
  return hash;
}

function hashesEqual(
  left: Uint8Array | undefined,
  right: Uint8Array | undefined,
): boolean {
  return Boolean(
    left &&
    right &&
    left.length === right.length &&
    left.every((byte, index) => byte === right[index]),
  );
}

function encode(record: StoredWorkspaceSessionDevice): Uint8Array {
  return encoder.encode(JSON.stringify(record));
}

function stored(
  backend: Backend,
  deviceId: string,
): StoredWorkspaceSessionDevice | null {
  const entry = backend.entries.get(workspaceSessionDeviceKey(deviceId));
  return entry
    ? parseStoredWorkspaceSessionDevice(JSON.parse(decoder.decode(entry.value)))
    : null;
}

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index++) await Promise.resolve();
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

describe("workspace device DTO", () => {
  it("exports a stable localStorage key, UUID helpers, bounds, and frozen defaults", () => {
    const deviceId = uuid(1);
    expect(WORKSPACE_SESSION_DEVICE_ID_STORAGE_KEY).toBe(
      "yas.workspaceSessionDeviceId",
    );
    expect(createWorkspaceSessionDeviceId(() => deviceId)).toBe(deviceId);
    const record = createDefaultStoredWorkspaceSessionDevice({
      deviceId,
      nowUnixMs: 1,
    });
    expect(record.attachedSessionIds).toEqual([]);
    expect(Object.isFrozen(record)).toBe(true);
    expect(Object.isFrozen(record.attachedSessionIds)).toBe(true);
    expect(() =>
      createDefaultStoredWorkspaceSessionDevice({
        deviceId,
        attachedSessionIds: Array.from(
          { length: WORKSPACE_SESSION_DEVICE_MAX_ATTACHED_SESSIONS + 1 },
          (_, index) => uuid(index + 100),
        ),
      }),
    ).toThrow(WorkspaceSessionValidationError);
  });
});

describe("WorkspaceSessionDeviceStore", () => {
  it("serializes delayed device mutations so an older response cannot win", async () => {
    const backend = new Backend();
    const base = backend.client();
    const firstCasApplied = deferred();
    const releaseFirstCas = deferred();
    let delayFirstCas = true;
    const kv: WorkspaceSessionKv = {
      ...base,
      async kvPut(key, value, options) {
        const result = await base.kvPut(key, value, options);
        if (options?.ifHash !== undefined && delayFirstCas) {
          delayFirstCas = false;
          firstCasApplied.resolve();
          await releaseFirstCas.promise;
        }
        return result;
      },
    };
    const deviceId = uuid(100);
    const initial = uuid(101);
    const latest = uuid(102);
    const store = new WorkspaceSessionDeviceStore(kv, deviceId, {
      now: () => 100,
    });
    await store.start();
    await store.attach(initial);
    await settle();

    const detaching = store.detach(initial);
    await firstCasApplied.promise;
    const attaching = store.attach(latest);
    await settle();
    releaseFirstCas.resolve();
    await Promise.all([detaching, attaching]);
    await settle();

    expect(stored(backend, deviceId)?.attachedSessionIds).toEqual([latest]);
    expect(store.getSnapshot().device?.attachedSessionIds).toEqual([latest]);
  });

  it("stops pending and queued attaches when the device store closes during a read", async () => {
    const backend = new Backend();
    const kv = backend.client();
    const store = new WorkspaceSessionDeviceStore(kv, uuid(1));
    await store.start();
    const gate = deferred();
    const fetch = vi.spyOn(kv, "kvFetch").mockImplementationOnce(async () => {
      await gate.promise;
      return null;
    });
    const pending = store.attach(uuid(10));
    const queued = store.attach(uuid(11));
    await settle();
    expect(fetch).toHaveBeenCalledOnce();
    store.close();
    gate.resolve();
    await expect(pending).rejects.toThrow("closed");
    await expect(queued).rejects.toThrow("closed");
    expect(fetch).toHaveBeenCalledOnce();
    expect(backend.puts).toHaveLength(0);
  });

  it("returns a committed attach without changing the closed store", async () => {
    const backend = new Backend();
    const kv = backend.client();
    const store = new WorkspaceSessionDeviceStore(kv, uuid(1));
    await store.start();
    const put = kv.kvPut;
    vi.spyOn(kv, "kvPut").mockImplementationOnce(async (...args) => {
      const result = await put(...args);
      store.close();
      return result;
    });
    const committed = await store.attach(uuid(10));
    expect(stored(backend, uuid(1))).toEqual(committed);
    expect(store.getSnapshot().device).toBeNull();
  });

  it("stays closed when a listener disposes the device store during a watch update", async () => {
    const backend = new Backend();
    const deviceId = uuid(1);
    const store = new WorkspaceSessionDeviceStore(backend.client(), deviceId);
    await store.start();
    const unsubscribe = store.subscribe(() => {
      unsubscribe();
      store.close();
    });
    backend.setRaw(
      workspaceSessionDeviceKey(deviceId),
      createDefaultStoredWorkspaceSessionDevice({ deviceId, nowUnixMs: 1 }),
    );
    await settle();
    expect(store.getSnapshot().status).toBe("closed");
    await expect(store.start()).rejects.toThrow("closed");
  });

  it("keeps the selected tab when the device watch trails several attaches", async () => {
    const backend = new Backend();
    const deviceId = uuid(1);
    const store = new WorkspaceSessionDeviceStore(backend.client(), deviceId);
    await store.start();
    const [watch] = backend.watches;
    backend.watches.delete(watch);
    const key = workspaceSessionDeviceKey(deviceId);
    await store.attach(uuid(10));
    const { hash, value, mtimeNs } = backend.entries.get(key)!;
    await store.attach(uuid(11));
    const latest = await store.attach(uuid(12));

    // The first echo omits the selected workspace. Publishing it would
    // make the controller switch tabs as if a peer had detached it.
    const changed = vi.fn();
    store.subscribe(changed);
    watch.mirror.live.set(key, { hash, value, mtimeNs, size: value.length });
    watch.options.onUpdate?.(watch.mirror);
    await settle();
    expect(store.getSnapshot().device).toEqual(latest);
    expect(changed).not.toHaveBeenCalled();

    // A real detach can also arrive before the last local echo.
    backend.watches.add(watch);
    const detached = { ...latest, attachedSessionIds: [uuid(10), uuid(11)] };
    backend.setRaw(key, detached);
    await settle();
    expect(store.getSnapshot().device).toEqual(detached);
  });

  it.each(["read", "write"])(
    "does not acknowledge a device %s from matching bytes at an older revision",
    async (source) => {
      const backend = new Backend();
      const kv = backend.client();
      const deviceId = uuid(1);
      const key = workspaceSessionDeviceKey(deviceId);
      const store = new WorkspaceSessionDeviceStore(kv, deviceId);
      await store.start();
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      if (source === "read") {
        backend.setRaw(
          key,
          createDefaultStoredWorkspaceSessionDevice({
            deviceId,
            attachedSessionIds: [uuid(10)],
            nowUnixMs: 10,
          }),
        );
        const fetch = kv.kvFetch;
        vi.spyOn(kv, "kvFetch").mockImplementation(async (key) => {
          const result = await fetch(key);
          return result && { ...result, modificationRevision: 3n };
        });
      } else {
        const put = kv.kvPut;
        vi.spyOn(kv, "kvPut").mockImplementation(
          async (key, value, options) => {
            const result = await put(key, value, options);
            options?.onCommitted?.(3n);
            return result;
          },
        );
      }
      const restored = await store.attach(uuid(10));
      const changed = vi.fn();
      store.subscribe(changed);
      // The first echo matches our restore at revision 3, but the
      // intervening removal at 2 must not switch away from that tab.
      const { hash, value, mtimeNs } = backend.entries.get(key)!;
      watch.mirror.live.set(key, { hash, value, mtimeNs, size: value.length });
      watch.mirror.revision = 1n;
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      const empty = encode({ ...restored, attachedSessionIds: [] });
      watch.mirror.live.set(key, {
        hash: testHash(2n),
        value: empty,
        mtimeNs: 3000n,
        size: empty.length,
      });
      watch.mirror.revision = 2n;
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(store.getSnapshot().device).toEqual(restored);
      expect(changed).not.toHaveBeenCalled();
    },
  );

  it.each(["delta", "reset"])(
    "accepts a newer inline device %s before the local write echo",
    async (event) => {
      const backend = new Backend();
      const kv = backend.client();
      const deviceId = uuid(1);
      const store = new WorkspaceSessionDeviceStore(kv, deviceId);
      await store.start();
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      const put = kv.kvPut;
      vi.spyOn(kv, "kvPut").mockImplementationOnce(
        async (key, value, options) => {
          const result = await put(key, value, options);
          options?.onCommitted?.(10n);
          return result;
        },
      );
      const local = await store.attach(uuid(10));

      // The peer edit supersedes the write without a separate echo. A
      // failing point read must not quarantine an authoritative inline value.
      const peer = { ...local, attachedSessionIds: [uuid(10), uuid(11)] };
      const fetch = vi
        .spyOn(kv, "kvFetch")
        .mockRejectedValue(new Error("busy"));
      backend.watches.add(watch);
      if (event === "reset") {
        backend.partialSnapshot();
        await settle();
        expect(store.getSnapshot().status).toBe("loading");
      }
      watch.mirror.revision = 11n;
      backend.setRaw(workspaceSessionDeviceKey(deviceId), peer);
      await settle();
      expect(store.getSnapshot().device).toEqual(peer);
      expect(store.getSnapshot().error).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each(["newer", "unchanged", "missing"])(
    "clears a failed device verification after a direct read (%s record)",
    async (result) => {
      const backend = new Backend();
      const kv = backend.client();
      const deviceId = uuid(1);
      const key = workspaceSessionDeviceKey(deviceId);
      const store = new WorkspaceSessionDeviceStore(kv, deviceId);
      await store.start();
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      const initial = await store.attach(uuid(10));
      const original = backend.entries.get(key)!;

      // A peer update outruns our write echo, but verifying it fails.
      const newer = { ...initial, attachedSessionIds: [uuid(10), uuid(11)] };
      vi.spyOn(kv, "kvFetch").mockRejectedValueOnce(new Error("unavailable"));
      backend.watches.add(watch);
      backend.setRaw(key, newer);
      await settle();
      expect(store.getSnapshot().error).toBeInstanceOf(
        WorkspaceSessionValidationError,
      );
      expect(store.getSnapshot().device).toEqual(initial);

      // An idempotent operation confirms the record without a fresh echo.
      backend.watches.delete(watch);
      if (result === "unchanged") backend.entries.set(key, original);
      if (result === "missing") backend.entries.delete(key);
      await store.detach(uuid(12));
      expect(backend.puts).toHaveLength(1);
      expect(store.getSnapshot().device).toEqual(stored(backend, deviceId));
      expect(store.getSnapshot().invalidRecords).toEqual([]);
      expect(store.getSnapshot().error).toBeNull();
    },
  );

  it("accepts a peer restoring the previous device record before the watch catches up", async () => {
    const backend = new Backend();
    const deviceId = uuid(1);
    const store = new WorkspaceSessionDeviceStore(backend.client(), deviceId);
    await store.start();
    const original = await store.attach(uuid(10));
    await settle();
    const key = workspaceSessionDeviceKey(deviceId);
    const entry = backend.entries.get(key)!;
    const [watch] = backend.watches;
    backend.watches.delete(watch);
    await store.attach(uuid(11));

    // Native KV hashes content. The new write has the old record's hash.
    backend.entries.set(key, { ...entry, mtimeNs: entry.mtimeNs + 10_000n });
    backend.watches.add(watch);
    backend.finishSnapshot();
    await settle();
    expect(store.getSnapshot().device).toEqual(original);
  });

  it.each(["detach", "reorder", "prune", "prune conflict"])(
    "clears stale membership when %s sees a device deletion before the watch",
    async (operation) => {
      const backend = new Backend();
      const deviceId = uuid(1);
      const key = workspaceSessionDeviceKey(deviceId);
      const store = new WorkspaceSessionDeviceStore(backend.client(), deviceId);
      await store.start();
      const initial = await store.attach(uuid(10));
      await settle();
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      if (operation === "prune conflict") {
        backend.beforeCasPut = async () => {
          backend.entries.delete(key);
        };
      } else backend.entries.delete(key);

      const result =
        operation === "detach"
          ? await store.detach(uuid(10))
          : operation === "reorder"
            ? await store.reorder([uuid(10)])
            : await store.pruneDeleted([]);
      expect(result).toBeNull();
      expect(store.getSnapshot().device).toBeNull();

      // An older echo must not resurrect the removed attachment.
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(store.getSnapshot().device).toBeNull();
      backend.watches.add(watch);
      const restored = { ...initial, attachedSessionIds: [uuid(11)] };
      backend.setRaw(key, restored);
      await settle();
      expect(store.getSnapshot().device).toEqual(restored);
    },
  );

  it("keeps a restored device when its watch update overtakes a missing read", async () => {
    const backend = new Backend();
    const kv = backend.client();
    const deviceId = uuid(1);
    const key = workspaceSessionDeviceKey(deviceId);
    const store = new WorkspaceSessionDeviceStore(kv, deviceId);
    await store.start();
    const initial = await store.attach(uuid(10));
    await settle();
    const restored = { ...initial, attachedSessionIds: [uuid(10), uuid(11)] };
    const seen: (StoredWorkspaceSessionDevice | null)[] = [];
    store.subscribe(() => seen.push(store.getSnapshot().device));
    backend.entries.delete(key);
    const fetch = kv.kvFetch;
    vi.spyOn(kv, "kvFetch").mockImplementationOnce((key) => {
      const result = fetch(key);
      backend.setRaw(key, restored);
      return result;
    });

    await store.pruneDeleted([]);
    await settle();
    expect(seen).toEqual([restored]);
  });

  it("does not retain an initial claim deleted before its delayed response", async () => {
    const backend = new Backend();
    const base = backend.client();
    const createApplied = deferred();
    const releaseCreate = deferred();
    const kv: WorkspaceSessionKv = {
      ...base,
      async kvPut(key, value, options) {
        const result = await base.kvPut(key, value, options);
        if (options?.create) {
          createApplied.resolve();
          await releaseCreate.promise;
        }
        return result;
      },
    };
    const deviceId = uuid(103);
    const store = new WorkspaceSessionDeviceStore(kv, deviceId);
    await store.start();

    const claiming = store.claimInitialSession(uuid(104));
    await createApplied.promise;
    backend.entries.delete(workspaceSessionDeviceKey(deviceId));
    backend.finishSnapshot();
    releaseCreate.resolve();
    await claiming;
    await settle();

    expect(stored(backend, deviceId)).toBeNull();
    expect(store.getSnapshot().device).toBeNull();

    const reads = backend.fetches;
    backend.finishSnapshot();
    await settle();
    expect(backend.fetches).toBe(reads);
  });

  it("keeps concurrent attaches bounded at the device tab limit", async () => {
    const backend = new Backend();
    const deviceId = uuid(105);
    backend.setRaw(
      workspaceSessionDeviceKey(deviceId),
      createDefaultStoredWorkspaceSessionDevice({
        deviceId,
        attachedSessionIds: Array.from(
          { length: WORKSPACE_SESSION_DEVICE_MAX_ATTACHED_SESSIONS - 1 },
          (_, index) => uuid(1_000 + index),
        ),
        nowUnixMs: 105,
      }),
    );
    const store = new WorkspaceSessionDeviceStore(backend.client(), deviceId);
    await store.start();

    const results = await Promise.allSettled([
      store.attach(uuid(2_000)),
      store.attach(uuid(2_001)),
    ]);
    await settle();

    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(
      1,
    );
    expect(results.filter(({ status }) => status === "rejected")).toHaveLength(
      1,
    );
    expect(store.getSnapshot().device?.attachedSessionIds).toHaveLength(
      WORKSPACE_SESSION_DEVICE_MAX_ATTACHED_SESSIONS,
    );
    expect(stored(backend, deviceId)?.attachedSessionIds).toHaveLength(
      WORKSPACE_SESSION_DEVICE_MAX_ATTACHED_SESSIONS,
    );
  });

  it("starts absent without writing and preserves an intentionally empty record", async () => {
    const backend = new Backend();
    const deviceId = uuid(2);
    const store = new WorkspaceSessionDeviceStore(backend.client(), deviceId, {
      now: () => 2,
    });
    await store.start();
    expect(store.getSnapshot().device).toBeNull();
    expect(backend.puts).toHaveLength(0);

    await store.attach(uuid(20));
    await store.detach(uuid(20));
    expect(store.getSnapshot().device?.attachedSessionIds).toEqual([]);
    const claim = await store.claimInitialSession(uuid(21));
    expect(claim.claimed).toBe(false);
    expect(claim.device.attachedSessionIds).toEqual([]);
  });

  it("allows exactly one simultaneous absent-device bootstrap claim", async () => {
    const backend = new Backend();
    const deviceId = uuid(3);
    const first = new WorkspaceSessionDeviceStore(backend.client(), deviceId, {
      now: () => 3,
    });
    const second = new WorkspaceSessionDeviceStore(backend.client(), deviceId, {
      now: () => 4,
    });
    await Promise.all([first.start(), second.start()]);

    const claims = await Promise.all([
      first.claimInitialSession(uuid(30)),
      second.claimInitialSession(uuid(31)),
    ]);
    const winner = claims.find(({ claimed }) => claimed)!;
    const loser = claims.find(({ claimed }) => !claimed)!;
    expect(claims.filter(({ claimed }) => claimed)).toHaveLength(1);
    expect(loser.device.attachedSessionIds).toEqual(
      winner.device.attachedSessionIds,
    );
    expect(stored(backend, deviceId)?.attachedSessionIds).toEqual(
      winner.device.attachedSessionIds,
    );
    expect(backend.conflicts).toBeGreaterThan(0);
    expect(backend.puts.every(({ options }) => options.durable)).toBe(true);
  });

  it("rebases concurrent attaches and reorder while synchronizing both tabs", async () => {
    const backend = new Backend();
    const deviceId = uuid(4);
    const first = new WorkspaceSessionDeviceStore(backend.client(), deviceId, {
      now: () => 10,
    });
    const second = new WorkspaceSessionDeviceStore(backend.client(), deviceId, {
      now: () => 11,
    });
    await Promise.all([first.start(), second.start()]);
    await first.attach(uuid(40));
    await Promise.all([first.attach(uuid(41)), second.attach(uuid(42))]);
    await Promise.all([
      first.reorder([uuid(42), uuid(40)]),
      second.attach(uuid(43)),
    ]);
    await settle();

    expect(stored(backend, deviceId)?.attachedSessionIds).toEqual([
      uuid(42),
      uuid(40),
      uuid(41),
      uuid(43),
    ]);
    expect(first.getSnapshot().device?.attachedSessionIds).toEqual(
      second.getSnapshot().device?.attachedSessionIds,
    );

    await Promise.all([second.detach(uuid(40)), first.attach(uuid(44))]);
    await settle();
    expect(first.getSnapshot().device?.attachedSessionIds).not.toContain(
      uuid(40),
    );
    expect(first.getSnapshot().device?.attachedSessionIds).toContain(uuid(44));
  });

  it("prunes confirmed stale IDs but aborts safely on a concurrent attachment", async () => {
    const backend = new Backend();
    const deviceId = uuid(5);
    const first = new WorkspaceSessionDeviceStore(backend.client(), deviceId, {
      now: () => 20,
    });
    const second = new WorkspaceSessionDeviceStore(backend.client(), deviceId, {
      now: () => 21,
    });
    await Promise.all([first.start(), second.start()]);
    await first.attach(uuid(50));
    await first.attach(uuid(51));
    await first.attach(uuid(52));
    await first.pruneDeleted([uuid(50), uuid(52)]);
    expect(stored(backend, deviceId)?.attachedSessionIds).toEqual([
      uuid(50),
      uuid(52),
    ]);

    await first.attach(uuid(54));
    backend.setBytes(workspaceSessionKey(uuid(54)), encoder.encode("exists"));
    await first.pruneDeleted([uuid(50), uuid(52)]);
    expect(stored(backend, deviceId)?.attachedSessionIds).toContain(uuid(54));

    await first.attach(uuid(51));
    backend.beforeCasPut = async () => {
      await second.attach(uuid(53));
    };
    const result = await first.pruneDeleted([uuid(50), uuid(52)]);
    expect(result?.attachedSessionIds).toEqual([
      uuid(50),
      uuid(52),
      uuid(54),
      uuid(51),
      uuid(53),
    ]);
  });

  it.each(["delta", "reset"])(
    "keeps the device watch when a %s supersedes a failed deletion check",
    async (event) => {
      const backend = new Backend();
      const kv = backend.client();
      const deviceId = uuid(1);
      const key = workspaceSessionDeviceKey(deviceId);
      const store = new WorkspaceSessionDeviceStore(kv, deviceId);
      await store.attach(uuid(9));
      await settle();
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      const put = kv.kvPut;
      vi.spyOn(kv, "kvPut").mockImplementationOnce(
        async (key, value, options) => {
          const result = await put(key, value, options);
          options?.onCommitted?.(2n);
          return result;
        },
      );
      const initial = await store.attach(uuid(10));
      const restored = { ...initial, attachedSessionIds: [uuid(11)] };

      // The deletion arrives before the write echo. Its verification
      // fails after the watch already delivered the restored device.
      vi.spyOn(kv, "kvFetch").mockImplementationOnce(async () => {
        if (event === "reset") backend.partialSnapshot();
        watch.mirror.revision = 4n;
        backend.setRaw(key, restored);
        throw new Error("unavailable");
      });
      backend.watches.add(watch);
      watch.mirror.revision = 3n;
      backend.entries.delete(key);
      backend.finishSnapshot();
      await settle();
      expect(backend.watches.has(watch)).toBe(true);
      expect(store.getSnapshot().status).toBe("ready");
      expect(store.getSnapshot().device).toEqual(restored);
      expect(store.getSnapshot().error).toBeNull();
    },
  );

  it.each(["delta", "reset", "invalid", "caught up"])(
    "keeps a device verification ahead of the watch (%s)",
    async (event) => {
      const backend = new Backend();
      const kv = backend.client();
      const deviceId = uuid(1);
      const key = workspaceSessionDeviceKey(deviceId);
      const store = new WorkspaceSessionDeviceStore(kv, deviceId);
      await store.start();
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      const put = kv.kvPut;
      vi.spyOn(kv, "kvPut").mockImplementationOnce(
        async (key, value, options) => {
          const result = await put(key, value, options);
          options?.onCommitted?.(1n);
          return result;
        },
      );
      const local = await store.attach(uuid(10));
      const restored = { ...local, attachedSessionIds: [uuid(10), uuid(11)] };
      const seen: (readonly string[] | undefined)[] = [];
      store.subscribe(() =>
        seen.push(store.getSnapshot().device?.attachedSessionIds),
      );

      // A deletion at 2 triggers verification. Its GET sees revision 4,
      // but the watch has only reached an empty device at 3.
      if (event === "invalid") backend.setBytes(key, encoder.encode("{"));
      else backend.setRaw(key, restored);
      const fetched = deferred();
      const fetch = kv.kvFetch;
      vi.spyOn(kv, "kvFetch").mockImplementationOnce(async (key) => {
        const result = await fetch(key);
        if (event === "reset") backend.partialSnapshot();
        fetched.resolve();
        return result && { ...result, modificationRevision: 4n };
      });
      backend.watches.add(watch);
      watch.mirror.revision = 2n;
      watch.options.onUpdate?.(watch.mirror);
      await fetched.promise;
      if (event === "reset" || event === "invalid") await settle();
      if (event === "caught up") {
        watch.mirror.revision = 4n;
        backend.finishSnapshot();
      } else {
        const empty = encode({ ...local, attachedSessionIds: [] });
        watch.mirror.revision = 3n;
        watch.mirror.snapshotDone = true;
        watch.mirror.live.set(key, {
          hash: testHash(33n),
          mtimeNs: 3000n,
          value: empty,
          size: empty.length,
        });
        watch.options.onUpdate?.(watch.mirror);
      }
      await settle();
      await settle();
      expect(seen).not.toContainEqual([]);
      expect(kv.kvFetch).toHaveBeenCalledOnce();
      expect(store.getSnapshot().device).toEqual(
        event === "invalid" ? local : restored,
      );
      expect(store.getSnapshot().invalidRecords).toHaveLength(
        event === "invalid" ? 1 : 0,
      );

      // A newer change can legitimately close the tab.
      watch.mirror.revision = 5n;
      backend.setRaw(key, { ...local, attachedSessionIds: [] });
      await settle();
      expect(store.getSnapshot().device?.attachedSessionIds).toEqual([]);
      expect(store.getSnapshot().error).toBeNull();
    },
  );

  it("discards a device lookup interrupted by a complete watch reset", async () => {
    const backend = new Backend();
    const kv = backend.client();
    const deviceId = uuid(1);
    const key = workspaceSessionDeviceKey(deviceId);
    const store = new WorkspaceSessionDeviceStore(kv, deviceId);
    await store.start();
    const initial = await store.attach(uuid(10));
    await settle();
    const seen: (readonly string[] | undefined)[] = [];
    let previous = store.getSnapshot().device;
    store.subscribe(() => {
      const { device } = store.getSnapshot();
      if (device !== previous) seen.push(device?.attachedSessionIds);
      previous = device;
    });
    const fetch = kv.kvFetch;
    vi.spyOn(kv, "kvFetch").mockImplementationOnce((key) => {
      const result = fetch(key);
      backend.partialSnapshot();
      backend.setRaw(key, {
        ...initial,
        attachedSessionIds: [uuid(10), uuid(11)],
      });
      return result;
    });

    backend.setRaw(key, { ...initial, attachedSessionIds: [] }, true);
    await vi.waitFor(() =>
      expect(store.getSnapshot().device?.attachedSessionIds).toEqual([
        uuid(10),
        uuid(11),
      ]),
    );
    expect(seen).toEqual([[uuid(10), uuid(11)]]);
  });

  it.each(["reset", "reconnect"])(
    "keeps device writes queued in order through a watch %s",
    async (recovery) => {
      vi.useFakeTimers();
      const backend = new Backend();
      const first = backend.client();
      const put = first.kvPut;
      const applied = deferred();
      const release = deferred();
      const firstWrites = vi
        .spyOn(first, "kvPut")
        .mockImplementationOnce(async (...args) => {
          const result = await put(...args);
          applied.resolve();
          await release.promise;
          return result;
        });
      const store = new WorkspaceSessionDeviceStore(
        {} as YasConnection,
        uuid(1),
        {
          yasKvFactory: vi
            .fn(() => ({ ...backend.client(), dispose: vi.fn() }))
            .mockReturnValueOnce({ ...first, dispose: vi.fn() }),
        },
      );
      await store.start();
      const initial = store.attach(uuid(10));
      await applied.promise;
      const queued = store.attach(uuid(11));
      await settle();
      if (recovery === "reset") backend.partialSnapshot();
      else backend.closeWatches(new Error("disconnected"));
      const later = store.attach(uuid(12));
      release.resolve();
      await initial;
      await settle();
      expect(backend.puts).toHaveLength(1);
      if (recovery === "reset") backend.finishSnapshot();
      else await vi.advanceTimersByTimeAsync(100);
      await queued;
      expect((await later).attachedSessionIds).toEqual([
        uuid(10),
        uuid(11),
        uuid(12),
      ]);
      expect(firstWrites).toHaveBeenCalledTimes(recovery === "reset" ? 3 : 1);
      expect(backend.watches.size).toBe(1);
    },
  );

  it("keeps the last complete device state during a partial reconnect snapshot", async () => {
    const backend = new Backend();
    const deviceId = uuid(6);
    backend.setRaw(
      workspaceSessionDeviceKey(deviceId),
      createDefaultStoredWorkspaceSessionDevice({
        deviceId,
        attachedSessionIds: [uuid(60)],
        nowUnixMs: 30,
      }),
    );
    const store = new WorkspaceSessionDeviceStore(backend.client(), deviceId);
    await store.start();
    backend.partialSnapshot();
    await settle();
    expect(store.getSnapshot().device?.attachedSessionIds).toEqual([uuid(60)]);
    backend.finishSnapshot();
  });

  it("fetches metadata-only values and bounds exact-prefix suffix quarantine", async () => {
    const backend = new Backend();
    const deviceId = uuid(7);
    const key = workspaceSessionDeviceKey(deviceId);
    backend.setRaw(
      key,
      createDefaultStoredWorkspaceSessionDevice({
        deviceId,
        attachedSessionIds: [uuid(70)],
        nowUnixMs: 40,
      }),
      true,
    );
    for (let index = 0; index < 40; index++)
      backend.setBytes(`${key}/suffix-${index}`, encoder.encode("null"));
    const store = new WorkspaceSessionDeviceStore(backend.client(), deviceId);
    await store.start();
    expect(backend.fetches).toBeGreaterThan(0);
    expect(store.getSnapshot().device?.attachedSessionIds).toEqual([uuid(70)]);
    expect(store.getSnapshot().invalidRecords).toHaveLength(
      WORKSPACE_SESSION_DEVICE_MAX_QUARANTINED_KEYS,
    );
    expect(store.getSnapshot().error).toBeInstanceOf(
      WorkspaceSessionValidationError,
    );
    expect([...backend.watches][0]?.prefix).toBe(
      `${WORKSPACE_SESSION_DEVICE_KEY_PREFIX}${deviceId}`,
    );

    // A write to the exact device key does not repair malformed suffixes.
    const warnings = store.getSnapshot().invalidRecords;
    backend.watches.clear();
    await store.attach(uuid(71));
    expect(store.getSnapshot().invalidRecords).toEqual(warnings);
  });

  it("surfaces a raw-YAS first failure and recovers with a fresh adapter", async () => {
    vi.useFakeTimers();
    const backend = new Backend();
    const good = backend.client();
    let factories = 0;
    const store = new WorkspaceSessionDeviceStore(
      {} as YasConnection,
      uuid(8),
      {
        yasKvFactory: () => {
          factories++;
          return {
            ...good,
            watchKv:
              factories === 1
                ? async () => {
                    throw new Error("KV family unavailable");
                  }
                : good.watchKv,
            dispose: () => undefined,
          };
        },
      },
    );
    await expect(store.start()).rejects.toThrow("KV family unavailable");
    const retry = store.start();
    await vi.advanceTimersByTimeAsync(100);
    await retry;
    expect(factories).toBe(2);
    expect(store.getSnapshot().status).toBe("ready");
  });

  it("reopens its exact watch and atomically replaces state after link loss", async () => {
    vi.useFakeTimers();
    const backend = new Backend();
    const good = backend.client();
    const deviceId = uuid(9);
    let factories = 0;
    let disposals = 0;
    const store = new WorkspaceSessionDeviceStore(
      {} as YasConnection,
      deviceId,
      {
        yasKvFactory: () => {
          factories++;
          return { ...good, dispose: () => disposals++ };
        },
      },
    );
    await store.start();
    await store.attach(uuid(90));
    await settle();

    backend.closeWatches(new Error("link lost"));
    expect(store.getSnapshot().status).toBe("loading");
    backend.setRaw(
      workspaceSessionDeviceKey(deviceId),
      createDefaultStoredWorkspaceSessionDevice({
        deviceId,
        attachedSessionIds: [uuid(91)],
        nowUnixMs: 91,
      }),
    );
    await vi.advanceTimersByTimeAsync(100);
    await settle();

    expect(factories).toBe(2);
    expect(disposals).toBe(1);
    expect(store.getSnapshot().status).toBe("ready");
    expect(store.getSnapshot().device?.attachedSessionIds).toEqual([uuid(91)]);
    expect([...backend.watches][0]?.prefix).toBe(
      workspaceSessionDeviceKey(deviceId),
    );
  });
});
