import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LAYOUT_MAX_DEPTH,
  LAYOUT_MAX_PANES,
  type LayoutNode,
} from "../layout/model";
import {
  WORKSPACE_SESSION_KEY_PREFIX,
  WORKSPACE_SESSION_MAX_CATALOG_ENTRIES,
  WORKSPACE_SESSION_MAX_DOCUMENT_BYTES,
  WORKSPACE_SESSION_MAX_RETAINED_BYTES,
  WorkspaceSessionNotFoundError,
  WorkspaceSessionKvConflictError,
  WorkspaceSessionStore,
  WorkspaceSessionValidationError,
  createDefaultStoredWorkspaceSession,
  parseStoredWorkspaceSession,
  parseWorkspacePanePlacements,
  type StoredWorkspaceSession,
  type WorkspaceSessionKv,
  type WorkspaceSessionKvDeleteOptions,
  type WorkspaceSessionKvEntry,
  type WorkspaceSessionKvMirror,
  type WorkspaceSessionKvPutOptions,
  type WorkspaceSessionKvWatchOptions,
  type WorkspaceSessionWorkspace,
} from "../workspaceSessions";
import type { YasConnection } from "../yas/session";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface BackendEntry {
  value: Uint8Array;
  hash: Uint8Array;
  mtimeNs: bigint;
  reportedSize: number;
}

interface BackendWatch {
  prefix: string;
  inlineMax: number;
  mirror: WorkspaceSessionKvMirror & {
    readonly live: Map<string, WorkspaceSessionKvEntry>;
  };
  options: WorkspaceSessionKvWatchOptions;
}

class FakeKvBackend {
  readonly entries = new Map<string, BackendEntry>();
  readonly watches = new Set<BackendWatch>();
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
  private nextHash = 1n;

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
        const entry: BackendEntry = {
          value: new Uint8Array(value),
          hash: testHash(backend.nextHash++),
          mtimeNs: backend.nextHash * 1_000n,
          reportedSize: value.length,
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
        const watch: BackendWatch = {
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

  setRaw(key: string, value: Uint8Array, reportedSize = value.length): void {
    this.entries.set(key, {
      value: new Uint8Array(value),
      hash: testHash(this.nextHash++),
      mtimeNs: this.nextHash * 1_000n,
      reportedSize,
    });
    this.refresh();
  }

  deleteRaw(key: string): void {
    this.entries.delete(key);
    this.refresh();
  }

  partialSnapshot(keys: readonly string[]): void {
    for (const watch of this.watches) {
      watch.mirror.live.clear();
      for (const key of keys) {
        const entry = this.entries.get(key);
        if (entry && key.startsWith(watch.prefix))
          watch.mirror.live.set(key, this.mirrorEntry(entry, watch.inlineMax));
      }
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

  private fill(watch: BackendWatch, snapshotDone: boolean): void {
    watch.mirror.live.clear();
    for (const [key, entry] of this.entries) {
      if (key.startsWith(watch.prefix))
        watch.mirror.live.set(key, this.mirrorEntry(entry, watch.inlineMax));
    }
    watch.mirror.snapshotDone = snapshotDone;
    watch.options.onUpdate?.(watch.mirror);
  }

  private mirrorEntry(entry: BackendEntry, inlineMax: number) {
    return {
      hash: new Uint8Array(entry.hash),
      size: entry.reportedSize,
      mtimeNs: entry.mtimeNs,
      value:
        entry.value.length <= inlineMax ? new Uint8Array(entry.value) : null,
    };
  }
}

function id(n: number): string {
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

function workspace(
  layout: WorkspaceSessionWorkspace["layout"] = null,
): WorkspaceSessionWorkspace {
  return {
    layout,
    assignments: {},
    focusedPaneId: null,
    main: null,
    panels: {
      leftOpen: false,
      previewOpen: false,
      expandedSections: [],
      project: null,
      musterExpanded: false,
      debugOpen: false,
    },
  };
}

function document(record: StoredWorkspaceSession): Uint8Array {
  return encoder.encode(JSON.stringify(record));
}

function backendRecord(
  backend: FakeKvBackend,
  sessionId: string,
): StoredWorkspaceSession | null {
  const entry = backend.entries.get(
    `${WORKSPACE_SESSION_KEY_PREFIX}${sessionId}`,
  );
  return entry
    ? parseStoredWorkspaceSession(JSON.parse(decoder.decode(entry.value)))
    : null;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

/** A tree big enough to push a record past the inline limit. */
function largeTree(): LayoutNode {
  return {
    type: "split",
    direction: "tabs",
    children: [
      { node: { type: "leaf" }, weight: 1, label: "x".repeat(39_980) },
      { node: { type: "leaf" }, weight: 1 },
    ],
  };
}

describe("workspace DTO", () => {
  it("accepts legacy solo state and validates an optional soloed pane", () => {
    const record = createDefaultStoredWorkspaceSession({ id: id(1) });
    expect(record.workspace.soloedPaneId).toBeUndefined();
    for (const soloedPaneId of [null, "1.0"]) {
      expect(
        parseStoredWorkspaceSession({
          ...record,
          workspace: { ...record.workspace, soloedPaneId },
        }).workspace.soloedPaneId,
      ).toBe(soloedPaneId);
    }
    for (const soloedPaneId of [42, "", "1".repeat(65536)]) {
      expect(() =>
        parseStoredWorkspaceSession({
          ...record,
          workspace: { ...record.workspace, soloedPaneId },
        }),
      ).toThrow(WorkspaceSessionValidationError);
    }
  });

  it("copies parked frames and their reference viewports", () => {
    const placements = {
      "surface:dev:7": {
        mode: "floating",
        rect: { x: 17, y: 23, width: 43, height: 51 },
        viewport: { left: 10, top: 20, width: 1000, height: 800 },
      },
    };
    const parsed = parseWorkspacePanePlacements(placements);
    placements["surface:dev:7"].viewport.width = 760;
    placements["surface:dev:7"].rect.width = 10;
    expect(parsed["surface:dev:7"]).toEqual({
      mode: "floating",
      rect: { x: 17, y: 23, width: 43, height: 51 },
      viewport: { left: 10, top: 20, width: 1000, height: 800 },
    });
  });

  it.each([
    null,
    { left: 0, top: 0, width: 0, height: 800 },
    { left: NaN, top: 0, width: 1000, height: 800 },
    { left: 0, top: 0, width: 1000 },
  ])("rejects invalid parked viewports: %j", (viewport) => {
    expect(() =>
      parseWorkspacePanePlacements({
        "surface:dev:7": {
          mode: "floating",
          rect: { x: 17, y: 23, width: 43, height: 51 },
          viewport,
        },
      }),
    ).toThrow(WorkspaceSessionValidationError);
  });

  it.each([
    null,
    [],
    { "surface:dev:7": { mode: "floating" } },
    { "surface:dev:7": { mode: "tiled", rect: {} } },
    { "surface:dev:7": { mode: "other" } },
    {
      "surface:dev:7": {
        mode: "floating",
        rect: { x: 0, y: 0, width: -1, height: 50 },
      },
    },
    {
      "surface:dev:7": {
        mode: "floating",
        rect: { x: 0, y: 0, width: 50, height: Infinity },
      },
    },
    {
      "surface:dev:7": {
        mode: "floating",
        rect: { x: 201, y: 0, width: 50, height: 50 },
      },
    },
  ])("rejects invalid parked placement metadata: %j", (value) => {
    expect(() => parseWorkspacePanePlacements(value)).toThrow(
      WorkspaceSessionValidationError,
    );
  });

  it("uses conservative defaults and rejects ambiguous or unsafe state", () => {
    const record = createDefaultStoredWorkspaceSession({
      id: id(1),
      nowUnixMs: 1,
    });
    expect(record.workspace).toEqual(workspace());
    expect(record.activeRemotes).toEqual([]);

    expect(() =>
      parseStoredWorkspaceSession({ ...record, activeRemotes: ["local"] }),
    ).toThrow(WorkspaceSessionValidationError);
    expect(() =>
      parseStoredWorkspaceSession({
        ...record,
        workspace: { ...record.workspace, layout: { name: "bad", dsl: "" } },
      }),
    ).toThrow(WorkspaceSessionValidationError);
    expect(() =>
      parseStoredWorkspaceSession({
        ...record,
        workspace: {
          ...record.workspace,
          assignments: JSON.parse('{"__proto__":"terminal:1"}'),
        },
      }),
    ).toThrow(WorkspaceSessionValidationError);
  });

  it("rejects structurally hostile layout trees before accepting a record", () => {
    const record = createDefaultStoredWorkspaceSession({
      id: id(12),
      nowUnixMs: 1,
    });
    const wide: LayoutNode = {
      type: "split",
      direction: "horizontal",
      children: Array.from({ length: LAYOUT_MAX_PANES + 1 }, () => ({
        node: { type: "leaf" },
        weight: 1,
      })),
    };
    let deep: LayoutNode = { type: "leaf" };
    for (let index = 0; index <= LAYOUT_MAX_DEPTH; index++)
      deep = {
        type: "split",
        direction: "horizontal",
        children: [
          { node: { type: "leaf" }, weight: 1 },
          { node: deep, weight: 1 },
        ],
      };
    for (const root of [wide, deep]) {
      expect(() =>
        parseStoredWorkspaceSession({
          ...record,
          workspace: {
            ...record.workspace,
            layout: { name: "hostile", root },
          },
        }),
      ).toThrow(WorkspaceSessionValidationError);
    }
  });
});

describe("WorkspaceSessionStore", () => {
  it("auto-names workspaces with the first available positive integer", async () => {
    const backend = new FakeKvBackend();
    let sequence = 9_000;
    const store = new WorkspaceSessionStore(backend.client(), {
      randomUUID: () => id(sequence++),
    });
    await store.start();

    const first = await store.create();
    const custom = await store.create({ name: "project" });
    const second = await store.create();
    expect([first.name, custom.name, second.name]).toEqual([
      "1",
      "project",
      "2",
    ]);

    await store.delete(first.id);
    expect((await store.create()).name).toBe("1");
  });

  it("serializes a delayed update with a following delete", async () => {
    vi.useFakeTimers();
    const backend = new FakeKvBackend();
    const base = backend.client();
    const firstCasApplied = deferred();
    let delayFirstCas = true;
    const kv: WorkspaceSessionKv = {
      ...base,
      async kvPut(key, value, options) {
        const result = await base.kvPut(key, value, options);
        if (options?.ifHash !== undefined && delayFirstCas) {
          delayFirstCas = false;
          firstCasApplied.resolve();
          await new Promise<void>((resolve) => setTimeout(resolve, 1));
        }
        return result;
      },
    };
    const sessionId = id(8_000);
    const store = new WorkspaceSessionStore(kv, {
      randomUUID: () => sessionId,
      now: () => 8_000,
    });
    await store.start();
    await store.create();

    const updating = store.rename(sessionId, "Updated before deletion");
    await firstCasApplied.promise;
    const deleting = store.delete(sessionId);
    await settle();
    await vi.runAllTimersAsync();
    await Promise.all([updating, deleting]);
    await settle();

    expect(backendRecord(backend, sessionId)).toBeNull();
    expect(store.get(sessionId)).toBeNull();
    expect(store.getPresence(sessionId)).toBe("absent");
  });

  it("does not retain a create deleted before its delayed response", async () => {
    const backend = new FakeKvBackend();
    const base = backend.client();
    const createApplied = deferred();
    const releaseCreate = deferred();
    const sessionId = id(8_001);
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${sessionId}`;
    const kv: WorkspaceSessionKv = {
      ...base,
      async kvPut(keyValue, value, options) {
        const result = await base.kvPut(keyValue, value, options);
        if (options?.create) {
          createApplied.resolve();
          await releaseCreate.promise;
        }
        return result;
      },
    };
    const store = new WorkspaceSessionStore(kv);
    await store.start();

    const creating = store.create({ id: sessionId });
    await createApplied.promise;
    backend.deleteRaw(key);
    releaseCreate.resolve();
    await creating;
    await settle();

    expect(backendRecord(backend, sessionId)).toBeNull();
    expect(store.get(sessionId)).toBeNull();
    expect(store.getPresence(sessionId)).toBe("absent");
  });

  it("does not re-add a pending create beyond a full reconciled catalogue", async () => {
    const backend = new FakeKvBackend();
    const base = backend.client();
    const createApplied = deferred();
    const releaseCreate = deferred();
    const sessionId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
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
    const store = new WorkspaceSessionStore(kv);
    await store.start();

    const creating = store.create({ id: sessionId });
    await createApplied.promise;
    for (
      let index = 1;
      index <= WORKSPACE_SESSION_MAX_CATALOG_ENTRIES;
      index++
    ) {
      const peerId = id(index);
      const value = document(
        createDefaultStoredWorkspaceSession({
          id: peerId,
          nowUnixMs: index,
        }),
      );
      backend.entries.set(`${WORKSPACE_SESSION_KEY_PREFIX}${peerId}`, {
        value,
        hash: testHash(BigInt(10_000 + index)),
        mtimeNs: BigInt(index) * 1_000n,
        reportedSize: value.length,
      });
    }
    backend.finishSnapshot();
    releaseCreate.resolve();
    await creating;
    const barrier = await store.attach(id(1));
    barrier.detach();

    expect(store.getSnapshot().sessions).toHaveLength(
      WORKSPACE_SESSION_MAX_CATALOG_ENTRIES,
    );
    expect(store.get(sessionId)).toBeNull();
    expect(store.getPresence(sessionId)).toBe("quarantined");
  });

  it("coalesces watch bursts behind one delayed durable mutation", async () => {
    const backend = new FakeKvBackend();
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
    const sessionId = id(8_004);
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${sessionId}`;
    const store = new WorkspaceSessionStore(kv, {
      randomUUID: () => sessionId,
      now: () => 8_004,
    });
    await store.start();
    await store.create();
    await settle();

    const updating = store.rename(sessionId, "Delayed local update");
    await firstCasApplied.promise;
    backend.fetches = 0;
    for (let index = 1; index <= 64; index++) {
      backend.setRaw(
        key,
        document(
          createDefaultStoredWorkspaceSession({
            id: sessionId,
            name: `External ${index}`,
            nowUnixMs: 8_004 + index,
            workspace: workspace({
              name: "metadata-only",
              root: largeTree(),
            }),
          }),
        ),
      );
    }
    releaseFirstCas.resolve();
    await updating;
    await vi.waitFor(() =>
      expect(store.get(sessionId)?.name).toBe("External 64"),
    );
    expect(backend.fetches).toBe(1);
  });

  it("serializes concurrent creates at the catalogue boundary", async () => {
    const backend = new FakeKvBackend();
    for (
      let index = 0;
      index < WORKSPACE_SESSION_MAX_CATALOG_ENTRIES - 1;
      index++
    ) {
      backend.setRaw(
        `${WORKSPACE_SESSION_KEY_PREFIX}invalid-${index}`,
        encoder.encode("null"),
      );
    }
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();

    const results = await Promise.allSettled([
      store.create({ id: id(8_002) }),
      store.create({ id: id(8_003) }),
    ]);
    await settle();

    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(
      1,
    );
    expect(results.filter(({ status }) => status === "rejected")).toHaveLength(
      1,
    );
    expect(
      store.getSnapshot().invalidRecords.length +
        store.getSnapshot().sessions.length,
    ).toBe(WORKSPACE_SESSION_MAX_CATALOG_ENTRIES);
    expect(
      [...backend.entries.keys()].filter((key) =>
        /^ui\/workspace-sessions\/v1\/[0-9a-f-]{36}$/.test(key),
      ),
    ).toHaveLength(1);
  });

  it("merges a concurrent rename with a semantic layout/panel/remote patch", async () => {
    const backend = new FakeKvBackend();
    let clock = 10;
    const first = new WorkspaceSessionStore(backend.client(), {
      now: () => ++clock,
      randomUUID: () => id(1),
    });
    const second = new WorkspaceSessionStore(backend.client(), {
      now: () => ++clock,
    });
    await Promise.all([first.start(), second.start()]);
    const created = await first.create({
      name: "Before",
      workspace: workspace(),
    });
    await settle();

    await Promise.all([
      first.rename(created.id, "Renamed"),
      second.update(created.id, {
        activeRemotes: ["build"],
        workspace: {
          soloedPaneId: "1",
          parkedPlacements: {
            "surface:dev:7": {
              mode: "floating",
              rect: { x: 17, y: 23, width: 43, height: 51 },
            },
          },
          layout: {
            name: "split",
            root: {
              type: "split",
              direction: "horizontal",
              children: [
                { node: { type: "leaf" }, weight: 1 },
                { node: { type: "leaf" }, weight: 1 },
              ],
            },
          },
          panels: { leftOpen: true },
        },
      }),
    ]);

    const final = backendRecord(backend, created.id)!;
    expect(backend.conflicts).toBeGreaterThan(0);
    expect(final.name).toBe("Renamed");
    expect(final.activeRemotes).toEqual(["build"]);
    expect(final.workspace.layout?.name).toBe("split");
    expect(final.workspace.soloedPaneId).toBe("1");
    expect(final.workspace.panels.leftOpen).toBe(true);
    expect(final.workspace.parkedPlacements).toEqual({
      "surface:dev:7": {
        mode: "floating",
        rect: { x: 17, y: 23, width: 43, height: 51 },
      },
    });
    expect(backend.puts.every(({ options }) => options.durable)).toBe(true);
    const reopened = await first.attach(created.id);
    expect(reopened.getSnapshot()?.workspace.soloedPaneId).toBe("1");
    await second.update(created.id, {
      workspace: { parkedPlacements: {}, soloedPaneId: null },
    });
    expect(
      backendRecord(backend, created.id)!.workspace.soloedPaneId,
    ).toBeNull();
    reopened.detach();
    expect(
      backendRecord(backend, created.id)!.workspace.parkedPlacements,
    ).toEqual({});
  });

  it.each(["absent", "older"] as const)(
    "keeps the latest layout attached when a lagging watch has an %s record",
    async (snapshot) => {
      const backend = new FakeKvBackend();
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      const [watch] = backend.watches;
      // Delivery is paused while the client creates or updates the record.
      if (snapshot === "absent") backend.watches.delete(watch);
      const created = await store.create({ id: id(1) });
      await settle();
      backend.watches.delete(watch);
      const attachment = await store.attach(created.id);
      await store.update(created.id, {
        workspace: { assignments: { "0": "terminal:dev:1" } },
      });
      const latest = await store.update(created.id, {
        workspace: { assignments: { "0": "terminal:dev:2" } },
      });
      expect(store.getPresence(created.id)).toBe("available");
      const changed = vi.fn();
      attachment.subscribe(changed);
      // A watch event for another workspace reconciles the entire mirror.
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(attachment.getSnapshot()).toEqual(latest);
      expect(store.getPresence(created.id)).toBe("available");
      expect(changed).not.toHaveBeenCalled();

      backend.watches.add(watch);
      backend.finishSnapshot();
      await settle();
      expect(changed).not.toHaveBeenCalled();
      backend.deleteRaw(`${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`);
      await settle();
      expect(attachment.getSnapshot()).toBeNull();
    },
  );

  it("keeps a successful CAS retry available when the watch predates both writes", async () => {
    const backend = new FakeKvBackend();
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const created = await store.create({ id: id(1) });
    const attachment = await store.attach(created.id);
    const [watch] = backend.watches;
    backend.watches.delete(watch);
    backend.beforeCasPut = async (key) => {
      backend.setRaw(key, document({ ...created, name: "Peer" }));
    };
    const presence: string[] = [];
    attachment.subscribe(() => presence.push(store.getPresence(created.id)));
    const updated = await store.update(created.id, {
      workspace: { assignments: { "0": "terminal:dev:1" } },
    });
    expect(backend.conflicts).toBe(1);
    expect(updated.name).toBe("Peer");
    expect(presence).toEqual(["available"]);
    expect(store.getPresence(created.id)).toBe("available");
  });

  it.each(["absent", "older"])(
    "retries a failed check when the watch has an %s record",
    async (snapshot) => {
      const backend = new FakeKvBackend();
      const kv = backend.client();
      const store = new WorkspaceSessionStore(kv);
      await store.start();
      const [watch] = backend.watches;
      if (snapshot === "absent") backend.watches.delete(watch);
      const created = await store.create({ id: id(1) });
      await settle();
      backend.watches.delete(watch);
      const attachment = await store.attach(created.id);
      // The mirror now trails both the most recent write and its predecessor.
      for (const ref of ["terminal:dev:1", "terminal:dev:2"]) {
        await store.update(created.id, {
          workspace: { assignments: { "0": ref } },
        });
      }
      const latest = attachment.getSnapshot();
      vi.spyOn(kv, "kvFetch").mockRejectedValueOnce(new Error("fetch failed"));
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(store.getSnapshot().status).toBe("ready");
      expect(store.getPresence(created.id)).toBe("quarantined");
      expect(attachment.getSnapshot()).toBe(latest);

      // An unrelated watch notification still carries the stale snapshot.
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(attachment.getSnapshot()).toBe(latest);
      expect(store.getPresence(created.id)).toBe("available");
    },
  );

  it("keeps a pending attachment when a larger replacement cannot fit before the watch catches up", async () => {
    const backend = new FakeKvBackend();
    // Leave room for a small pending document but not its replacement.
    const reportedSize =
      (WORKSPACE_SESSION_MAX_RETAINED_BYTES / 16 - 4_096) / 4 - 256;
    for (let i = 1; i <= 16; i++) {
      const session = createDefaultStoredWorkspaceSession({ id: id(i) });
      backend.setRaw(
        `${WORKSPACE_SESSION_KEY_PREFIX}${session.id}`,
        document(session),
        reportedSize,
      );
    }
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const [watch] = backend.watches;
    backend.watches.delete(watch);
    const created = await store.create({ id: id(17) });
    const attachment = await store.attach(created.id);
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;
    backend.setRaw(
      key,
      document({
        ...created,
        workspace: workspace({ name: "Large", root: largeTree() }),
      }),
    );
    watch.options.onUpdate?.(watch.mirror);
    await settle();
    expect(store.getPresence(created.id)).toBe("quarantined");
    expect(attachment.getSnapshot()).toEqual(created);

    backend.watches.add(watch);
    const repaired = { ...created, name: "Repaired" };
    backend.setRaw(key, document(repaired));
    await settle();
    expect(store.getPresence(created.id)).toBe("available");
    expect(attachment.getSnapshot()).toEqual(repaired);
  });

  it.each([
    { operation: "create", detach: "never" },
    { operation: "update", detach: "never" },
    { operation: "update", detach: "before" },
    { operation: "update", detach: "after" },
  ])(
    "verifies a pending $operation after byte-budget eviction (detach $detach)",
    async ({ operation, detach }) => {
      const backend = new FakeKvBackend();
      const size = (WORKSPACE_SESSION_MAX_RETAINED_BYTES / 16 - 4_096) / 4;
      for (let i = 1; i < 16; i++) {
        const session = createDefaultStoredWorkspaceSession({ id: id(i) });
        backend.setRaw(
          `${WORKSPACE_SESSION_KEY_PREFIX}${session.id}`,
          document(session),
          size,
        );
      }
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      const [watch] = backend.watches;
      if (operation === "create") backend.watches.delete(watch);
      const created = await store.create({ id: id(17) });
      const attachment = await store.attach(created.id);

      backend.watches.delete(watch);
      const latest =
        operation === "create"
          ? created
          : await attachment.update({
              workspace: { assignments: { "0": "terminal:dev:1" } },
            });

      if (detach === "before") attachment.detach();

      // An older catalogue fills the budget, then repeats before it catches
      // up with the write. Drop the snapshot but keep the subscription.
      const extra = createDefaultStoredWorkspaceSession({ id: id(16) });
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${extra.id}`;
      const value = document(extra);
      watch.mirror.live.set(key, {
        hash: testHash(100n),
        mtimeNs: 100n,
        size,
        value,
      });
      for (let i = 0; i < 2; i++) {
        watch.options.onUpdate?.(watch.mirror);
        await settle();
        expect(attachment.getSnapshot()).toBeNull();
        expect(attachment.detached).toBe(detach === "before");
        expect(store.getPresence(created.id)).toBe("quarantined");
      }

      if (detach === "after") attachment.detach();

      // The budget recovers while the watch still omits the create or
      // carries the old inline layout. Verify the record before readmission.
      watch.mirror.live.delete(key);
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(store.getPresence(created.id)).toBe("available");
      expect(store.get(created.id)).toEqual(latest);
      if (detach === "never") expect(attachment.getSnapshot()).toEqual(latest);

      backend.watches.add(watch);
      backend.finishSnapshot();
      await settle();
      expect(store.get(created.id)).toEqual(latest);
      if (detach === "never") expect(attachment.getSnapshot()).toEqual(latest);
    },
  );

  it.each([
    { operation: "repair", acknowledged: false },
    { operation: "repair", acknowledged: true },
    { operation: "repair", acknowledged: true, omitted: true },
    { operation: "delete", acknowledged: false },
    { operation: "delete", acknowledged: true },
  ])(
    "checks workspace presence with a full quarantine list (%j)",
    async ({ operation, acknowledged, omitted }) => {
      const backend = new FakeKvBackend();
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      const [watch] = backend.watches;
      if (!acknowledged) backend.watches.delete(watch);
      const created = await store.create({ id: id(1) });
      const attachment = await store.attach(created.id);
      backend.watches.delete(watch);
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;

      // Occupy every warning slot before this workspace's key. Its exact
      // record is still on the server, even if its create hasn't arrived.
      if (omitted) watch.mirror.live.delete(key);
      const entry = {
        hash: testHash(100n),
        mtimeNs: 100n,
        size: 0,
        value: null,
      };
      for (let i = 0; i < WORKSPACE_SESSION_MAX_CATALOG_ENTRIES; i++)
        watch.mirror.live.set(
          `${WORKSPACE_SESSION_KEY_PREFIX}!invalid-${i}`,
          entry,
        );
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(attachment.getSnapshot()).toBeNull();
      expect(attachment.detached).toBe(false);
      expect(store.getPresence(created.id)).toBe("quarantined");

      watch.mirror.live.delete(key);
      if (operation === "repair") {
        // Direct verification sees a restore ahead of its watch update,
        // but the catalogue is still too full to readmit the document.
        const restored = { ...created, name: "Restored" };
        backend.setRaw(key, document(restored));
        watch.options.onUpdate?.(watch.mirror);
        await settle();
        expect(store.getPresence(created.id)).toBe("quarantined");
        expect(attachment.detached).toBe(false);

        backend.watches.add(watch);
        backend.finishSnapshot();
        await settle();
        expect(attachment.getSnapshot()).toEqual(restored);
      } else {
        backend.deleteRaw(key);
        watch.options.onUpdate?.(watch.mirror);
        await settle();
        expect(attachment.detached).toBe(true);
        expect(store.getPresence(created.id)).toBe("absent");
      }
    },
  );

  it("keeps an attachment when a reconnect fills the entire warning list", async () => {
    const backend = new FakeKvBackend();
    const kv = backend.client();
    const store = new WorkspaceSessionStore(kv);
    await store.start();
    const created = await store.create({ id: id(1) });
    const attachment = await store.attach(created.id);

    backend.closeWatches(new Error("disconnected"));
    for (let i = 0; i < WORKSPACE_SESSION_MAX_CATALOG_ENTRIES; i++)
      backend.setRaw(
        `${WORKSPACE_SESSION_KEY_PREFIX}!invalid-${i}`,
        encoder.encode("null"),
      );
    // The complete snapshot can arrive before the watch handle itself.
    const opening = deferred();
    const watchKv = kv.watchKv;
    vi.spyOn(kv, "watchKv").mockImplementationOnce(async (...args) => {
      const watch = await watchKv(...args);
      await opening.promise;
      return watch;
    });
    const restarting = store.start();
    await settle();
    expect(store.getSnapshot().status).toBe("loading");
    expect(attachment.getSnapshot()).toEqual(created);
    opening.resolve();
    await restarting;
    expect(attachment.detached).toBe(false);
    expect(attachment.getSnapshot()).toBeNull();
    expect(store.getPresence(created.id)).toBe("quarantined");

    // A reset clears the live mirror before the replacement snapshot.
    backend.partialSnapshot([]);
    expect(store.getPresence(created.id)).toBe("quarantined");
    backend.entries.clear();
    const repaired = { ...created, name: "Repaired" };
    backend.setRaw(
      `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`,
      document(repaired),
    );
    await settle();
    expect(attachment.getSnapshot()).toEqual(repaired);
  });

  it("reuses unchanged large workspaces when other layouts change", async () => {
    const backend = new FakeKvBackend();
    const large = createDefaultStoredWorkspaceSession({
      id: id(1),
      workspace: workspace({ name: "Large", root: largeTree() }),
    });
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${large.id}`;
    backend.setRaw(key, document(large));
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const previous = store.get(large.id);
    expect(previous).toEqual(large);
    backend.fetches = 0;
    const other = createDefaultStoredWorkspaceSession({ id: id(2) });
    backend.setRaw(
      `${WORKSPACE_SESSION_KEY_PREFIX}${other.id}`,
      document(other),
    );
    await settle();
    expect(store.get(other.id)).toEqual(other);
    expect(store.get(large.id)).toBe(previous);
    expect(backend.fetches).toBe(0);

    const changed = { ...large, name: "Renamed" };
    backend.setRaw(key, document(changed));
    await settle();
    expect(store.get(large.id)).toEqual(changed);
    expect(backend.fetches).toBe(1);
  });

  it("caches a smaller workspace fetched ahead of its watch update", async () => {
    const backend = new FakeKvBackend();
    const kv = backend.client();
    const store = new WorkspaceSessionStore(kv);
    await store.start();
    const record = createDefaultStoredWorkspaceSession({
      id: id(1),
      workspace: workspace({ name: "Large", root: largeTree() }),
    });
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${record.id}`;
    const fetch = kv.kvFetch;
    // A rename shortens the value while the metadata-only watch entry is
    // being read. Both versions are still too large to arrive inline.
    vi.spyOn(kv, "kvFetch").mockImplementationOnce((key) => {
      backend.setRaw(key, document(record));
      return fetch(key);
    });
    backend.setRaw(key, document({ ...record, name: "Longer name" }));
    await vi.waitFor(() => expect(store.get(record.id)).toEqual(record));

    const other = createDefaultStoredWorkspaceSession({ id: id(2) });
    backend.setRaw(
      `${WORKSPACE_SESSION_KEY_PREFIX}${other.id}`,
      document(other),
    );
    await vi.waitFor(() => expect(store.get(other.id)).toEqual(other));
    expect(backend.fetches).toBe(1);
  });

  it("keeps an attachment when the watch catches up during another workspace fetch", async () => {
    const backend = new FakeKvBackend();
    const kv = backend.client();
    const store = new WorkspaceSessionStore(kv);
    await store.start();
    const other = await store.create({ id: id(1) });
    await settle();
    const [watch] = backend.watches;
    backend.watches.delete(watch);
    const created = await store.create({ id: id(2) });
    const attachment = await store.attach(created.id);
    const latest = await store.update(created.id, {
      workspace: { assignments: { "0": "terminal:dev:1" } },
    });

    // A metadata-only entry yields to the next watch update mid-pass.
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${other.id}`;
    backend.setRaw(key, document({ ...other, name: "Renamed" }));
    const { hash, value, mtimeNs } = backend.entries.get(key)!;
    watch.mirror.live.set(key, {
      hash,
      mtimeNs,
      size: value.length,
      value: null,
    });
    const fetchEntry = kv.kvFetch;
    vi.spyOn(kv, "kvFetch").mockImplementationOnce((key) => {
      backend.finishSnapshot();
      return fetchEntry(key);
    });
    backend.watches.add(watch);
    watch.options.onUpdate?.(watch.mirror);
    const barrier = await store.attach(other.id);
    expect(barrier.getSnapshot()?.name).toBe("Renamed");
    barrier.detach();
    expect(attachment.getSnapshot()).toEqual(latest);
  });

  it.each(["update", "reset"])(
    "keeps the subscription when a watch %s overtakes a catalogue fetch",
    async (event) => {
      const backend = new FakeKvBackend();
      const kv = backend.client();
      const store = new WorkspaceSessionStore(kv);
      await store.start();
      const created = await store.create({ id: id(1) });
      const attachment = await store.attach(created.id);
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;
      const restored = { ...created, name: "Restored" };
      const other = createDefaultStoredWorkspaceSession({
        id: id(2),
        workspace: workspace({ name: "Large", root: largeTree() }),
      });
      // A restore or the start of a recovery snapshot reaches the mirror
      // before the deletion can be published alongside the large record.
      const fetch = kv.kvFetch;
      vi.spyOn(kv, "kvFetch").mockImplementationOnce((otherKey) => {
        if (event === "reset") backend.partialSnapshot([]);
        else backend.setRaw(key, document(restored));
        return fetch(otherKey);
      });
      backend.deleteRaw(key);
      backend.setRaw(
        `${WORKSPACE_SESSION_KEY_PREFIX}${other.id}`,
        document(other),
      );
      if (event === "reset") {
        await settle();
        expect(attachment.getSnapshot()).toEqual(created);
        backend.setRaw(key, document(restored));
      }
      await vi.waitFor(() => expect(store.get(created.id)).toEqual(restored));
      expect(attachment.getSnapshot()).toEqual(restored);
    },
  );

  it.each([false, true])(
    "verifies a watched deletion after an acknowledged workspace was restored (first read fails %s)",
    async (failFirstRead) => {
      const backend = new FakeKvBackend();
      const kv = backend.client();
      const original = createDefaultStoredWorkspaceSession({ id: id(1) });
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${original.id}`;
      backend.setRaw(key, document(original));
      const store = new WorkspaceSessionStore(kv);
      await store.start();
      const attachment = await store.attach(original.id);

      // The delete reaches the mirror, but a peer restores the same ID
      // before reconciliation. Its restore notification is still in flight.
      const [watch] = backend.watches;
      backend.deleteRaw(key);
      backend.watches.delete(watch);
      const restored = { ...original, name: "Restored" };
      backend.setRaw(key, document(restored));
      if (failFirstRead) {
        vi.spyOn(kv, "kvFetch").mockRejectedValueOnce(new Error("offline"));
        await settle();
        expect(store.getPresence(original.id)).toBe("quarantined");
        expect(attachment.getSnapshot()).toEqual(original);
        watch.options.onUpdate?.(watch.mirror);
      }
      await settle();
      expect(attachment.detached).toBe(false);
      expect(attachment.getSnapshot()).toEqual(restored);
      expect(store.getPresence(original.id)).toBe("available");

      backend.watches.add(watch);
      backend.setRaw(key, document({ ...restored, name: "Renamed" }));
      await settle();
      expect(attachment.getSnapshot()?.name).toBe("Renamed");
    },
  );

  it.each(["deletion", "metadata"])(
    "keeps a corrupt record quarantined after a watch %s check",
    async (event) => {
      const backend = new FakeKvBackend();
      const kv = backend.client();
      const store = new WorkspaceSessionStore(kv);
      await store.start();
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      const original = await store.create({ id: id(1) });
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${original.id}`;
      const fetch = kv.kvFetch;
      let revision = 1n;
      vi.spyOn(kv, "kvFetch").mockImplementation(async (key) => {
        const result = await fetch(key);
        return result && { ...result, modificationRevision: revision };
      });
      const attachment = await store.attach(original.id);

      // Verification of revision 2 discovers corrupt bytes at revision 4.
      revision = 4n;
      backend.setRaw(key, encoder.encode("{"));
      watch.mirror.revision = 2n;
      if (event === "metadata")
        watch.mirror.live.set(key, {
          hash: testHash(20n),
          mtimeNs: 2000n,
          size: 40_000,
          value: null,
        });
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(store.getPresence(original.id)).toBe("quarantined");

      // An intermediate version must not replace the last good attachment.
      const value = document({ ...original, name: "Intermediate" });
      watch.mirror.revision = 3n;
      watch.mirror.live.set(key, {
        hash: testHash(30n),
        mtimeNs: 3000n,
        size: value.length,
        value,
      });
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(attachment.getSnapshot()).toEqual(original);
      expect(store.getPresence(original.id)).toBe("quarantined");

      revision = watch.mirror.revision = 5n;
      backend.watches.add(watch);
      backend.setRaw(key, document({ ...original, name: "Repaired" }));
      await settle();
      expect(attachment.getSnapshot()?.name).toBe("Repaired");
      expect(store.getPresence(original.id)).toBe("available");
    },
  );

  it("accepts an inline restore after a deletion check failed without confirming absence", async () => {
    const backend = new FakeKvBackend();
    const kv = backend.client();
    const original = createDefaultStoredWorkspaceSession({ id: id(1) });
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${original.id}`;
    backend.setRaw(key, document(original));
    const store = new WorkspaceSessionStore(kv);
    await store.start();
    const [watch] = backend.watches;
    watch.mirror.revision = 1n;
    const attachment = await store.attach(original.id);

    // A transport error supplies no evidence that the workspace is gone.
    // Later watch updates are authoritative even if GET is still unavailable.
    const fetch = vi.spyOn(kv, "kvFetch").mockRejectedValue(new Error("busy"));
    watch.mirror.revision = 2n;
    backend.deleteRaw(key);
    await settle();
    expect(store.getPresence(original.id)).toBe("quarantined");
    expect(attachment.getSnapshot()).toEqual(original);

    const restored = { ...original, name: "Restored" };
    watch.mirror.revision = 3n;
    backend.setRaw(key, document(restored));
    await settle();
    expect(attachment.getSnapshot()).toEqual(restored);
    expect(store.getPresence(original.id)).toBe("available");
    expect(store.getSnapshot().error).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(["watch", "attach", "update"])(
    "keeps the subscription when a restore overtakes a missing %s result",
    async (operation) => {
      const backend = new FakeKvBackend();
      const kv = backend.client();
      const store = new WorkspaceSessionStore(kv);
      await store.start();
      const created = await store.create({ id: id(1) });
      const attachment = await store.attach(created.id);
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;
      const original = backend.entries.get(key)!;
      await store.rename(created.id, "Pending");
      backend.deleteRaw(key);

      // The lookup observed the deletion, but a peer restores the original
      // bytes before the lookup response. The content hash matches the
      // entry at the start of this pass.
      const fetch = kv.kvFetch;
      vi.spyOn(kv, "kvFetch").mockImplementationOnce((key) => {
        const result = fetch(key);
        backend.entries.set(key, {
          ...original,
          mtimeNs: original.mtimeNs + 10_000n,
        });
        backend.watches.add(watch);
        backend.finishSnapshot();
        return result;
      });
      if (operation === "watch") watch.options.onUpdate?.(watch.mirror);
      else {
        const request =
          operation === "attach"
            ? store.attach(created.id)
            : store.rename(created.id, "Too late");
        await expect(request).rejects.toBeInstanceOf(
          WorkspaceSessionNotFoundError,
        );
      }
      await vi.waitFor(() => expect(store.get(created.id)).toEqual(created));
      expect(attachment.getSnapshot()).toEqual(created);
    },
  );

  it("keeps a subscription when a reset hides a restore during a missing point read", async () => {
    const backend = new FakeKvBackend();
    const kv = backend.client();
    const store = new WorkspaceSessionStore(kv);
    await store.start();
    const created = await store.create({ id: id(1) });
    const attachment = await store.attach(created.id);
    const [watch] = backend.watches;
    backend.watches.delete(watch);
    backend.deleteRaw(`${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`);

    // The point read saw a deletion. Its response trails both the restore
    // and a reset that clears the live mirror before the next snapshot.
    const restored = { ...created, name: "Restored" };
    const fetch = kv.kvFetch;
    vi.spyOn(kv, "kvFetch").mockImplementationOnce((key) => {
      const result = fetch(key);
      backend.watches.add(watch);
      backend.setRaw(key, document(restored));
      backend.partialSnapshot([]);
      return result;
    });
    await expect(store.rename(created.id, "Too late")).rejects.toBeInstanceOf(
      WorkspaceSessionNotFoundError,
    );
    expect(attachment.getSnapshot()).toEqual(created);
    backend.finishSnapshot();
    await vi.waitFor(() => expect(attachment.getSnapshot()).toEqual(restored));
    expect(store.getPresence(created.id)).toBe("available");
  });

  it("reports confirmed absence to the attachment even when a delayed edit arrives during verification", async () => {
    const backend = new FakeKvBackend();
    const kv = backend.client();
    const store = new WorkspaceSessionStore(kv);
    await store.start();
    const created = await store.create({ id: id(1) });
    const attachment = await store.attach(created.id);
    const [watch] = backend.watches;
    backend.watches.delete(watch);
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;
    await store.rename(created.id, "Pending");
    const { hash, value, mtimeNs } = backend.entries.get(key)!;
    backend.deleteRaw(key);

    // The attachment receives just one deletion notification. Its listener
    // must know whether to recover the selection or wait for a repair.
    const presence: string[] = [];
    attachment.subscribe(() => presence.push(store.getPresence(created.id)));
    const fetch = kv.kvFetch;
    vi.spyOn(kv, "kvFetch").mockImplementationOnce((key) => {
      watch.mirror.live.set(key, { hash, value, mtimeNs, size: value.length });
      watch.options.onUpdate?.(watch.mirror);
      return fetch(key);
    });
    watch.options.onUpdate?.(watch.mirror);
    await vi.waitFor(() => expect(presence).toEqual(["absent"]));
  });

  it("keeps a deleted workspace out of a mirror that predates its last edit", async () => {
    const backend = new FakeKvBackend();
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const created = await store.create({ id: id(1) });
    await settle();
    const [watch] = backend.watches;
    backend.watches.delete(watch);
    await store.update(created.id, {
      workspace: { assignments: { "0": "terminal:dev:1" } },
    });
    await store.delete(created.id);

    for (let i = 0; i < 2; i++) {
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(store.get(created.id)).toBeNull();
      expect(store.getPresence(created.id)).toBe("absent");
    }

    backend.watches.add(watch);
    const replacement = { ...created, name: "Recreated" };
    backend.setRaw(
      `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`,
      document(replacement),
    );
    await settle();
    expect(store.get(created.id)).toEqual(replacement);
  });

  it.each(["attach", "delete", "update"] as const)(
    "ignores delayed creates after %s confirms an unseen workspace is gone",
    async (operation) => {
      const backend = new FakeKvBackend();
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      const sessionId = id(1);
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${sessionId}`;
      const old = createDefaultStoredWorkspaceSession({ id: sessionId });
      backend.setRaw(key, document(old));
      const { hash, value, mtimeNs } = backend.entries.get(key)!;
      backend.deleteRaw(key);

      if (operation === "delete") await store.delete(sessionId);
      else {
        const request =
          operation === "attach"
            ? store.attach(sessionId)
            : store.rename(sessionId, "Too late");
        await expect(request).rejects.toBeInstanceOf(
          WorkspaceSessionNotFoundError,
        );
      }

      watch.mirror.live.set(key, { hash, value, mtimeNs, size: value.length });
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(store.get(sessionId)).toBeNull();
      expect(store.getPresence(sessionId)).toBe("absent");
    },
  );

  it.each(["local", "peer"])(
    "ignores a delayed create after a %s deletion overtakes the watch",
    async (source) => {
      const backend = new FakeKvBackend();
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      const created = await store.create({ id: id(1) });
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;
      const { hash, value, mtimeNs } = backend.entries.get(key)!;
      if (source === "local") await store.delete(created.id);
      else backend.deleteRaw(key);

      // A notification for an unrelated workspace still predates the create.
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(store.get(created.id)).toBeNull();

      watch.mirror.live.set(key, { hash, value, mtimeNs, size: value.length });
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(store.get(created.id)).toBeNull();
      expect(store.getPresence(created.id)).toBe("absent");

      // Once caught up, ordinary inline notifications need no extra reads.
      backend.watches.add(watch);
      const before = backend.fetches;
      const other = createDefaultStoredWorkspaceSession({ id: id(2) });
      backend.setRaw(
        `${WORKSPACE_SESSION_KEY_PREFIX}${other.id}`,
        document(other),
      );
      await settle();
      expect(store.get(other.id)).toEqual(other);
      expect(backend.fetches).toBe(before);
    },
  );

  it.each(["update", "delete"])(
    "accepts a byte-for-byte peer restore before the watch sees a local %s",
    async (operation) => {
      const backend = new FakeKvBackend();
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      const created = await store.create({ id: id(1) });
      await settle();
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;
      const original = backend.entries.get(key)!;

      if (operation === "delete") await store.delete(created.id);
      else await store.rename(created.id, "Changed");
      // Native KV hashes content. Restoring the original document gives the
      // same hash even though this is a later write.
      backend.entries.set(key, {
        ...original,
        mtimeNs: original.mtimeNs + 10_000n,
      });
      backend.watches.add(watch);
      backend.finishSnapshot();
      await settle();
      expect(store.get(created.id)).toEqual(created);
      expect(store.getPresence(created.id)).toBe("available");
    },
  );

  it.each(["attach", "CAS retry"])(
    "keeps a malformed record discovered by %s quarantined while the watch lags",
    async (operation) => {
      const backend = new FakeKvBackend();
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      const created = await store.create({ id: id(1) });
      const attachment = await store.attach(created.id);
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      backend.setRaw(key, document({ ...created, name: "Intermediate" }));
      const { hash, value, mtimeNs } = backend.entries.get(key)!;
      const corrupt = async () => backend.setRaw(key, encoder.encode("{"));
      if (operation === "attach") {
        await corrupt();
        (await store.attach(created.id)).detach();
      } else {
        backend.beforeCasPut = corrupt;
        await expect(
          store.rename(created.id, "Changed"),
        ).rejects.toBeInstanceOf(WorkspaceSessionValidationError);
        expect(backend.conflicts).toBe(1);
      }
      expect(store.getPresence(created.id)).toBe("quarantined");

      // The next two deltas predate the malformed record. The first
      // still has the last-good bytes and the second has an older edit.
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(store.getPresence(created.id)).toBe("quarantined");
      watch.mirror.live.set(key, { hash, value, mtimeNs, size: value.length });
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(attachment.getSnapshot()).toEqual(created);
      expect(store.getPresence(created.id)).toBe("quarantined");

      backend.watches.add(watch);
      const repaired = { ...created, name: "Repaired" };
      backend.setRaw(key, document(repaired));
      await settle();
      expect(store.getPresence(created.id)).toBe("available");
      expect(attachment.getSnapshot()).toEqual(repaired);
    },
  );

  it("uses a newer inline edit that reaches the mirror during attachment", async () => {
    const backend = new FakeKvBackend();
    const kv = backend.client();
    const store = new WorkspaceSessionStore(kv);
    await store.start();
    const [watch] = backend.watches;
    watch.mirror.revision = 1n;
    const initial = await store.create({ id: id(1) });
    await settle();
    const fetch = kv.kvFetch;
    const get = vi
      .spyOn(kv, "kvFetch")
      .mockImplementationOnce(async (key) => {
        const read = await fetch(key);
        watch.mirror.revision = 2n;
        backend.setRaw(key, document({ ...initial, name: "Peer" }));
        return { ...read!, modificationRevision: 1n };
      })
      .mockRejectedValue(new Error("unavailable"));
    const attachment = await store.attach(initial.id);
    await settle();
    expect(attachment.getSnapshot()?.name).toBe("Peer");
    expect(get).toHaveBeenCalledOnce();
    expect(store.getSnapshot().error).toBeNull();
  });

  it.each(["create", "rename", "attach", "repair"])(
    "accepts a newer inline workspace update after a local %s",
    async (operation) => {
      const backend = new FakeKvBackend();
      const kv = backend.client();
      const store = new WorkspaceSessionStore(kv);
      await store.start();
      const [watch] = backend.watches;
      watch.mirror.revision = 1n;
      backend.watches.delete(watch);
      const put = kv.kvPut;
      vi.spyOn(kv, "kvPut").mockImplementation(async (key, value, options) => {
        const result = await put(key, value, options);
        options?.onCommitted?.(
          options.create && operation !== "create" ? 1n : 2n,
        );
        return result;
      });
      const initial = await store.create({ id: id(1) });
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${initial.id}`;
      if (operation === "rename") await store.rename(initial.id, "Local");
      const fetch = kv.kvFetch;
      const get = vi.spyOn(kv, "kvFetch");
      if (operation === "attach" || operation === "repair") {
        if (operation === "repair") {
          // A direct read repairs a failed metadata-only watch lookup.
          backend.watches.add(watch);
          watch.mirror.revision = 2n;
          get.mockRejectedValueOnce(new Error("unavailable"));
          backend.setRaw(
            key,
            document({
              ...initial,
              name: "Local",
              workspace: {
                ...initial.workspace,
                layout: { name: "Large", root: largeTree() },
              },
            }),
          );
          await settle();
          expect(store.getPresence(initial.id)).toBe("quarantined");
        } else backend.setRaw(key, document({ ...initial, name: "Local" }));
        get.mockImplementationOnce(async (key) => ({
          ...(await fetch(key))!,
          modificationRevision: 2n,
        }));
        await store.attach(initial.id);
      }

      // The next delta already includes the peer's edit. A redundant
      // lookup can fail independently and strand the local version.
      get.mockClear().mockRejectedValueOnce(new Error("unavailable"));
      backend.watches.add(watch);
      watch.mirror.revision = 3n;
      backend.setRaw(key, document({ ...initial, name: "Peer" }));
      await settle();
      expect(store.get(initial.id)?.name).toBe("Peer");
      expect(get).not.toHaveBeenCalled();
      expect(store.getSnapshot().error).toBeNull();
    },
  );

  it.each([
    { read: "attach", event: "edit" },
    { read: "attach", event: "delete" },
    { read: "reset", event: "edit" },
    { read: "reset", event: "delete" },
    { read: "watch", event: "edit" },
    { read: "watch", event: "delete" },
  ])(
    "keeps a restore seen by $read when a delayed $event follows matching bytes",
    async ({ read, event }) => {
      const backend = new FakeKvBackend();
      const kv = backend.client();
      const store = new WorkspaceSessionStore(kv);
      await store.start();
      const created = await store.create({ id: id(1) });
      await settle();
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;
      const [watch] = backend.watches;
      watch.mirror.revision = 1n;

      // The watch still shows the original bytes at 3. A peer changed or
      // removed them at 4 and restored them at 5. Only the GET has caught up.
      let head = read === "watch" ? 1n : 5n;
      const fetch = kv.kvFetch;
      vi.spyOn(kv, "kvFetch").mockImplementation(async (key) => {
        const result = await fetch(key);
        if (read === "reset" && watch.mirror.revision === 1n) {
          // A native RESET clears the watch revision while the GET is in flight.
          watch.mirror.revision = undefined;
          backend.partialSnapshot([]);
        }
        return result && { ...result, modificationRevision: head };
      });
      const attachment = await store.attach(created.id);
      if (read === "watch") {
        // A metadata-only entry triggers a GET for an attached workspace.
        head = 5n;
        watch.mirror.revision = 2n;
        watch.mirror.live.set(key, {
          hash: testHash(100n),
          mtimeNs: 1000n,
          size: 40_000,
          value: null,
        });
        watch.options.onUpdate?.(watch.mirror);
        await settle();
      }
      watch.mirror.revision = 3n;
      backend.finishSnapshot();
      await settle();
      if (event === "delete") {
        attachment.detach();
        watch.mirror.live.delete(key);
      } else {
        const value = document({ ...created, name: "Intermediate" });
        watch.mirror.live.set(key, {
          value,
          size: value.length,
          hash: testHash(3n),
          mtimeNs: 3000n,
        });
      }
      watch.mirror.revision = 4n;
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(store.get(created.id)).toEqual(created);
      if (event === "edit") expect(attachment.getSnapshot()).toEqual(created);

      // Normal inline updates after catch-up should avoid a GET.
      watch.mirror.revision = 5n;
      backend.finishSnapshot();
      await settle();
      const reads = backend.fetches;
      watch.mirror.revision = 6n;
      backend.setRaw(key, document({ ...created, name: "Next" }));
      await settle();
      expect(store.get(created.id)?.name).toBe("Next");
      if (event === "edit") expect(attachment.getSnapshot()?.name).toBe("Next");
      expect(backend.fetches).toBe(reads);
    },
  );

  it("keeps a restored layout when a delayed watch edit arrives during reattachment", async () => {
    const backend = new FakeKvBackend();
    const kv = backend.client();
    const store = new WorkspaceSessionStore(kv);
    await store.start();
    const created = await store.create({ id: id(1) });
    await settle();
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;
    const original = backend.entries.get(key)!;
    const [watch] = backend.watches;
    const fetch = kv.kvFetch;
    vi.spyOn(kv, "kvFetch").mockImplementationOnce((key) => {
      // The GET observes a byte-for-byte restore. Only the intervening
      // layout has reached the mirror while the GET was in flight.
      backend.setRaw(
        key,
        document({
          ...created,
          workspace: {
            ...created.workspace,
            assignments: { "0": "terminal:dev:1" },
          },
        }),
      );
      backend.watches.delete(watch);
      backend.entries.set(key, {
        ...original,
        mtimeNs: original.mtimeNs + 10_000n,
      });
      return fetch(key);
    });

    const attachment = await store.attach(created.id);
    await settle();
    expect(attachment.getSnapshot()).toEqual(created);
    expect(store.getPresence(created.id)).toBe("available");
  });

  it.each(["attach", "update"])(
    "protects a directly verified repair from delayed watch updates after %s",
    async (operation) => {
      const backend = new FakeKvBackend();
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      const created = await store.create({ id: id(1) });
      const attachment = await store.attach(created.id);
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;
      const original = backend.entries.get(key)!;
      backend.setRaw(key, encoder.encode("{"));
      await settle();
      expect(store.getPresence(created.id)).toBe("quarantined");

      // A peer repairs the record, then restores its original bytes. The
      // direct read sees the restore before either change reaches the watch.
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      backend.setRaw(key, document({ ...created, name: "Intermediate" }));
      const { hash, value, mtimeNs } = backend.entries.get(key)!;
      backend.entries.set(key, { ...original, mtimeNs: mtimeNs + 1n });
      if (operation === "attach") (await store.attach(created.id)).detach();
      else await store.rename(created.id, created.name);
      expect(store.getPresence(created.id)).toBe("available");
      expect(store.getSnapshot().invalidKeys).toEqual([]);

      watch.mirror.live.set(key, { hash, value, mtimeNs, size: value.length });
      watch.options.onUpdate?.(watch.mirror);
      await settle();
      expect(attachment.getSnapshot()).toEqual(created);
      expect(store.getPresence(created.id)).toBe("available");
    },
  );

  it("publishes the new tree when the store rejects a stale pane edit before the watch catches up", async () => {
    const backend = new FakeKvBackend();
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const created = await store.create({ id: id(1) });
    const attachment = await store.attach(created.id);
    backend.watches.clear();
    const peer = {
      ...created,
      updatedAtUnixMs: created.updatedAtUnixMs + 1,
      workspace: workspace({
        name: "Split",
        root: {
          type: "split",
          direction: "horizontal",
          children: [
            { node: { type: "leaf" }, weight: 1 },
            { node: { type: "leaf" }, weight: 1 },
          ],
        },
      }),
    };
    backend.setRaw(
      `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`,
      document(peer),
    );

    const updated = await store.update(
      created.id,
      { workspace: { assignments: { "0": "terminal:dev:2" } } },
      { layout: created.workspace.layout },
    );
    expect(updated).toEqual(peer);
    expect(backend.puts).toHaveLength(1);
    expect(attachment.getSnapshot()).toEqual(peer);
    expect(store.get(created.id)).toEqual(peer);
  });

  it.each([
    { saved: true, command: false },
    { saved: false, command: false },
    { saved: true, command: true },
    { saved: false, command: true },
  ])(
    "keeps a peer's occupied pane when retrying launcher initialization (%j)",
    async ({ saved, command }) => {
      const backend = new FakeKvBackend();
      const local = new WorkspaceSessionStore(backend.client());
      const peer = new WorkspaceSessionStore(backend.client());
      await Promise.all([local.start(), peer.start()]);
      const layout = { name: "Single", root: { type: "leaf" as const } };
      const created = await local.create({
        id: id(1),
        workspace: workspace(saved ? layout : null),
      });
      const peerLayout = command
        ? { ...layout, root: { ...layout.root, command: "top" } }
        : layout;
      const assignments: Record<string, string> = command
        ? {}
        : { "0": "tab:dev:editor" };
      backend.beforeCasPut = async () => {
        await peer.update(created.id, {
          workspace: { layout: peerLayout, assignments },
        });
      };
      const updated = await local.update(
        created.id,
        {
          workspace: {
            ...(saved ? {} : { layout }),
            assignments: { "0": "terminal:dev:1" },
            panels: { debugOpen: true },
          },
        },
        saved
          ? { layout, assignments: {}, autoFill: "terminal:dev:1" }
          : { layout: null, assignments: {} },
      );
      expect(backend.conflicts).toBe(1);
      expect(updated.workspace.assignments).toEqual(assignments);
      expect(updated.workspace).toMatchObject({
        layout: peerLayout,
        panels: { debugOpen: true },
      });
    },
  );

  it.each([
    { which: "arriving", resize: false },
    { which: "arriving", resize: true },
    { which: "unrelated", resize: false },
  ])(
    "rebases an automatic split when a peer parks a window during CAS (%j)",
    async ({ which, resize }) => {
      const backend = new FakeKvBackend();
      const local = new WorkspaceSessionStore(backend.client());
      const peer = new WorkspaceSessionStore(backend.client());
      await Promise.all([local.start(), peer.start()]);
      const initial = workspace(split("horizontal"));
      initial.assignments = { "0": "terminal:dev:1", "1": "terminal:dev:2" };
      const ref = "surface:dev:2";
      const sameWindow = which === "arriving";
      // A previous boot can leave a frame under the new window's handle.
      const tiled = { mode: "tiled" as const };
      initial.parkedPlacements = sameWindow ? {} : { [ref]: tiled };
      const created = await local.create({ id: id(1), workspace: initial });
      const parked = { [sameWindow ? ref : "surface:dev:3"]: tiled };
      backend.beforeCasPut = async () => {
        await peer.update(created.id, {
          workspace: {
            parkedPlacements: { ...initial.parkedPlacements, ...parked },
          },
        });
      };
      const priorLayout = split("horizontal", resize ? 1.25 : 1);
      const inserted = {
        layout: structuredClone(priorLayout),
        assignments: { ...initial.assignments, "2": ref },
      };
      inserted.layout.root.children.push({ node: { type: "leaf" }, weight: 1 });
      const updated = await local.update(
        created.id,
        {
          workspace: {
            ...inserted,
            parkedPlacements: {},
            panels: { debugOpen: true },
          },
        },
        {
          autoPlace: resize ? { priorLayout } : {},
          layout: initial.layout,
          assignments: initial.assignments,
          parkedPlacements: initial.parkedPlacements,
        },
      );
      expect(backend.conflicts).toBe(1);
      expect(updated.workspace.layout).toEqual(
        sameWindow ? priorLayout : inserted.layout,
      );
      expect(updated.workspace.assignments).toEqual(
        sameWindow ? initial.assignments : inserted.assignments,
      );
      expect(updated.workspace.parkedPlacements).toEqual(parked);
      expect(updated.workspace.panels.debugOpen).toBe(true);
    },
  );

  it("does not apply a stale resize to a peer's new pane paths on CAS retry", async () => {
    const backend = new FakeKvBackend();
    const local = new WorkspaceSessionStore(backend.client());
    const peer = new WorkspaceSessionStore(backend.client());
    await Promise.all([local.start(), peer.start()]);
    const initial = workspace({
      name: "Split",
      root: {
        type: "split",
        direction: "horizontal",
        children: [
          { node: { type: "leaf" }, weight: 1 },
          { node: { type: "leaf" }, weight: 1 },
        ],
      },
    });
    initial.assignments = { "0": "terminal:dev:1", "1": "terminal:dev:2" };
    const created = await local.create({ id: id(1), workspace: initial });
    const collapsed = workspace({ name: "Single", root: { type: "leaf" } });
    collapsed.assignments = { "0": "terminal:dev:2" };
    backend.beforeCasPut = async () => {
      await peer.update(created.id, {
        workspace: {
          layout: collapsed.layout,
          assignments: collapsed.assignments,
        },
      });
    };
    const resized = structuredClone(initial.layout);
    if (resized?.root.type !== "split") throw new Error("expected split");
    resized.root.children[0].weight = 2;
    const updated = await local.update(
      created.id,
      { workspace: { layout: resized, panels: { debugOpen: true } } },
      { layout: initial.layout },
    );
    expect(backend.conflicts).toBe(1);
    expect(updated.workspace).toMatchObject({
      layout: collapsed.layout,
      assignments: collapsed.assignments,
      panels: { debugOpen: true },
    });
    expect(backendRecord(backend, created.id)).toEqual(updated);
  });

  const frames = (...positions: (number | null)[]) => ({
    name: "Floating",
    root: {
      type: "split" as const,
      direction: "workspace" as const,
      children: positions.map((x) => ({
        node: { type: "leaf" } as LayoutNode,
        weight: 1,
        ...(x === null ? {} : { rect: { x, y: 10, width: 30, height: 40 } }),
      })),
    },
  });

  it.each([
    { operation: "move", first: 10 },
    { operation: "resize", first: 10 },
    { operation: "move", first: null },
  ])(
    "merges a move and resize of the same window across a CAS retry (local $operation, first frame at $first)",
    async ({ operation, first }) => {
      const backend = new FakeKvBackend();
      const local = new WorkspaceSessionStore(backend.client());
      const peer = new WorkspaceSessionStore(backend.client());
      await Promise.all([local.start(), peer.start()]);
      const initial = workspace(frames(10, 50));
      initial.assignments = { "0": "terminal:dev:1", "1": "terminal:dev:2" };
      const created = await local.create({ id: id(1), workspace: initial });
      // Tiling the first window (null) leaves the second in its own slot.
      const resized = (left: number | null, x: number) => {
        const layout = frames(left, x);
        layout.root.children[1].rect!.width = 45;
        return layout;
      };
      const move = frames(first, 40);
      const resize = resized(10, 50);
      backend.beforeCasPut = async () => {
        await peer.update(created.id, {
          workspace: { layout: operation === "resize" ? move : resize },
        });
      };
      const updated = await local.update(
        created.id,
        { workspace: { layout: operation === "resize" ? resize : move } },
        initial,
      );
      expect(backend.conflicts).toBe(1);
      expect(updated.workspace.layout).toEqual(resized(first, 40));
      expect(backendRecord(backend, created.id)).toEqual(updated);
    },
  );

  it.each(["launcher", "vacant frame"])(
    "merges a move and resize when both clients restore a parked window into a %s",
    async (slot) => {
      const store = new WorkspaceSessionStore(new FakeKvBackend().client());
      await store.start();
      const ref = "terminal:dev:7";
      const initial = workspace(
        slot === "launcher"
          ? { name: "Floating", root: { type: "leaf" } }
          : frames(50),
      );
      initial.parkedPlacements = {
        [ref]: { mode: "floating", rect: frames(10).root.children[0].rect! },
      };
      const created = await store.create({ id: id(1), workspace: initial });
      const restore = { assignments: { "0": ref }, parkedPlacements: {} };
      await store.update(created.id, {
        workspace: { ...restore, layout: frames(20) },
      });
      const resized = frames(10);
      resized.root.children[0].rect!.width = 45;
      const updated = await store.update(
        created.id,
        { workspace: { ...restore, layout: resized } },
        initial,
      );
      expect(updated.workspace.layout?.root).toMatchObject({
        children: [{ rect: { x: 20, width: 45 } }],
      });
    },
  );

  it("keeps a peer's other floating frame when moving a window across a CAS retry", async () => {
    const backend = new FakeKvBackend();
    const local = new WorkspaceSessionStore(backend.client());
    const peer = new WorkspaceSessionStore(backend.client());
    await Promise.all([local.start(), peer.start()]);
    const initial = workspace(frames(10, 50));
    initial.assignments = { "0": "terminal:dev:1", "1": "terminal:dev:2" };
    const created = await local.create({ id: id(1), workspace: initial });
    backend.beforeCasPut = async () => {
      await peer.update(created.id, { workspace: { layout: frames(10, 60) } });
    };
    const updated = await local.update(
      created.id,
      { workspace: { layout: frames(20, 50) } },
      { layout: initial.layout },
    );
    expect(backend.conflicts).toBe(1);
    expect(updated.workspace.layout).toEqual(frames(20, 60));
    expect(backendRecord(backend, created.id)).toEqual(updated);
  });

  it.each([
    { source: "local", second: 30 },
    { source: "peer", second: 30 },
    { source: "local", second: 10 },
    { source: "peer", second: 10 },
  ])(
    "keeps an independent frame move across a $source switch to tiling (second frame at $second)",
    async ({ source, second }) => {
      const backend = new FakeKvBackend();
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      // Coincident frames can change occupants without changing geometry.
      const initial = workspace(frames(10, second, 50));
      initial.assignments = {
        "0": "terminal:dev:1",
        "1": "terminal:dev:2",
        "2": "terminal:dev:3",
      };
      const created = await store.create({ id: id(1), workspace: initial });
      // Tiling the second window moves it to the front of the workspace.
      // Only the third frame still occupies its original slot.
      const tiled = {
        layout: frames(null, 10, 50),
        assignments: {
          "0": "terminal:dev:2",
          "1": "terminal:dev:1",
          "2": "terminal:dev:3",
        },
      };
      const moved = { layout: frames(15, 35, 55) };
      await store.update(created.id, {
        workspace: source === "local" ? moved : tiled,
      });
      const updated = await store.update(
        created.id,
        { workspace: source === "local" ? tiled : moved },
        initial,
      );
      expect(updated.workspace.assignments).toEqual(tiled.assignments);
      expect(updated.workspace.layout).toEqual(frames(null, 10, 55));
    },
  );

  it.each(["local", "peer"])(
    "keeps the frames with the winning assignments when the %s client tiles the second window",
    async (source) => {
      const backend = new FakeKvBackend();
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      const initial = workspace(frames(10, 30, 50));
      const [a, b, c] = [1, 2, 3].map((n) => `terminal:dev:${n}`);
      initial.assignments = { "0": a, "1": b, "2": c };
      const created = await store.create({ id: id(1), workspace: initial });
      // Tiling A in place leaves assignments unchanged. Tiling B moves
      // A and its frame together to slot 1.
      const first = { layout: frames(null, 30, 50) };
      const second = {
        layout: frames(null, 10, 50),
        assignments: { "0": b, "1": a, "2": c },
      };
      await store.update(created.id, {
        workspace: source === "local" ? first : second,
      });
      const updated = await store.update(
        created.id,
        { workspace: source === "local" ? second : first },
        source === "local" ? initial : { layout: initial.layout },
      );
      expect(updated.workspace).toMatchObject(second);
    },
  );

  it.each(["local", "peer"])(
    "keeps a replacement frame when the %s client drags its old occupant and tiles another window",
    async (source) => {
      const backend = new FakeKvBackend();
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      const initial = workspace(frames(10, 30, 50));
      initial.assignments = {
        "0": "terminal:dev:1",
        "1": "terminal:dev:2",
        "2": "terminal:dev:3",
      };
      const created = await store.create({ id: id(1), workspace: initial });
      const tiled = { layout: frames(null, 35, 55) };
      const replacement = {
        layout: frames(10, 30, 70),
        assignments: { ...initial.assignments, "2": "terminal:dev:4" },
      };
      await store.update(created.id, {
        workspace: source === "local" ? replacement : tiled,
      });
      const updated = await store.update(
        created.id,
        { workspace: source === "local" ? tiled : replacement },
        initial,
      );
      expect(updated.workspace).toMatchObject({
        layout: frames(null, 35, 70),
        assignments: replacement.assignments,
      });
    },
  );

  it.each(["local", "peer"])(
    "keeps a font edit on the command pane shifted by a %s switch to tiling",
    async (source) => {
      const store = new WorkspaceSessionStore(new FakeKvBackend().client());
      await store.start();
      const scene = (tiled: boolean, fontSize: number) => {
        const layout = tiled ? frames(null, 10) : frames(10, 30);
        layout.root.children[tiled ? 1 : 0].node = {
          type: "leaf",
          command: "top",
          fontSize,
        };
        const assignments = tiled
          ? { "0": "b", "1": "a" }
          : { "0": "a", "1": "b" };
        return { layout, assignments };
      };
      const initial = { ...workspace(), ...scene(false, 14) };
      const created = await store.create({ id: id(1), workspace: initial });
      // Tiling B puts it first, shifting A and its command to frame 1.
      const tiled = scene(true, 14);
      const resized = { layout: scene(false, 18).layout };
      await store.update(created.id, {
        workspace: source === "local" ? resized : tiled,
      });
      const updated = await store.update(
        created.id,
        { workspace: source === "local" ? tiled : resized },
        initial,
      );
      expect(updated.workspace).toMatchObject(scene(true, 18));
    },
  );

  it.each([false, true])(
    "keeps a peer's command removal when changing a terminal font (swapped: %s)",
    async (swapped) => {
      const store = new WorkspaceSessionStore(new FakeKvBackend().client());
      await store.start();
      const scene = (swap: boolean, fontSize: number, command?: string) => {
        const layout = split("horizontal");
        layout.root.children[swap ? 1 : 0].node = {
          type: "leaf",
          fontSize,
          ...(command && { command }),
        };
        return {
          layout,
          assignments: swap ? { "0": "b", "1": "a" } : { "0": "a", "1": "b" },
        };
      };
      const initial = { ...workspace(), ...scene(false, 14, "top") };
      const created = await store.create({ id: id(1), workspace: initial });
      await store.update(created.id, { workspace: scene(false, 14) });
      const updated = await store.update(
        created.id,
        { workspace: scene(swapped, 18, "top") },
        initial,
      );
      expect(updated.workspace.layout).toEqual(scene(swapped, 18).layout);
    },
  );

  it("merges independent frame drags when both clients tile the same window", async () => {
    const backend = new FakeKvBackend();
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const initial = workspace(frames(10, 30, 50));
    const [a, b, c] = [1, 2, 3].map((n) => `terminal:dev:${n}`);
    initial.assignments = { "0": a, "1": b, "2": c };
    const created = await store.create({ id: id(1), workspace: initial });
    // Both clients tile C. Moving A and B one slot to the right is
    // implicit in that operation. Only their subsequent drags differ.
    const assignments = { "0": c, "1": a, "2": b };
    await store.update(created.id, {
      workspace: { layout: frames(null, 15, 30), assignments },
    });
    const updated = await store.update(
      created.id,
      { workspace: { layout: frames(null, 10, 35), assignments } },
      initial,
    );
    expect(updated.workspace).toMatchObject({
      layout: frames(null, 15, 35),
      assignments,
    });
  });

  function split(direction: "horizontal" | "tabs" | "vertical", weight = 1) {
    return {
      name: "Working",
      root: {
        type: "split" as const,
        direction,
        children: [weight, 2 - weight].map((weight) => ({
          node: { type: "leaf" } as LayoutNode,
          weight,
        })),
      },
    };
  }

  it.each([
    { source: "local", mode: "tile" },
    { source: "peer", mode: "tile" },
    { source: "local", mode: "float" },
    { source: "peer", mode: "float" },
  ])(
    "keeps both weights of the new container when a $source $mode races an assignment change",
    async ({ source, mode }) => {
      const scene = (floating: boolean, refs: string, weight = 1) => {
        const layout = floating
          ? { ...frames(null, 50), name: "Working" }
          : split("horizontal", weight);
        layout.root.children[refs.indexOf("a")].node = {
          type: "leaf",
          fontSize: 14,
        };
        return { layout, assignments: { "0": refs[0], "1": refs[1] } };
      };
      const store = new WorkspaceSessionStore(new FakeKvBackend().client());
      await store.start();
      const tiling = mode === "tile";
      const initial = { ...workspace(), ...scene(tiling, "ab") };
      const created = await store.create({ id: id(1), workspace: initial });
      const switched = tiling ? scene(false, "ab", 1.25) : scene(true, "ba");
      const other = tiling ? scene(true, "ba") : scene(false, "ac", 1.25);
      await store.update(created.id, {
        workspace: source === "local" ? other : switched,
      });
      const updated = await store.update(
        created.id,
        { workspace: source === "local" ? switched : other },
        initial,
      );
      const refs = tiling || source === "local" ? "ba" : "ac";
      expect(updated.workspace).toMatchObject(scene(!tiling, refs, 1.25));
    },
  );

  it("keeps a divider drag when both clients tile the last floating window", async () => {
    const backend = new FakeKvBackend();
    const local = new WorkspaceSessionStore(backend.client());
    const peer = new WorkspaceSessionStore(backend.client());
    await Promise.all([local.start(), peer.start()]);
    const initial = workspace({ ...frames(null, 50), name: "Working" });
    initial.assignments = { "0": "a", "1": "b" };
    const created = await local.create({ id: id(1), workspace: initial });
    // Tiling B puts it beside A at the same pane paths. Only the peer
    // dragged the new divider after switching to this row.
    const resized = split("horizontal", 1.5);
    backend.beforeCasPut = async () => {
      await peer.update(created.id, { workspace: { layout: resized } });
    };
    const updated = await local.update(
      created.id,
      { workspace: { layout: split("horizontal") } },
      initial,
    );
    expect(backend.conflicts).toBe(1);
    expect(updated.workspace.layout).toEqual(resized);
  });

  it.each(["local", "peer"])(
    "keeps the winning window's frame when the %s client floats the left pane and the other floats the right",
    async (source) => {
      const store = new WorkspaceSessionStore(new FakeKvBackend().client());
      await store.start();
      const initial = workspace({ ...split("horizontal"), name: "Floating" });
      initial.assignments = { "0": "A", "1": "B" };
      const created = await store.create({ id: id(1), workspace: initial });
      // Only floating the left pane changes the assignments.
      const left = {
        layout: frames(null, 10),
        assignments: { "0": "B", "1": "A" },
      };
      const right = { layout: frames(null, 70) };
      await store.update(created.id, {
        workspace: source === "local" ? right : left,
      });
      const updated = await store.update(
        created.id,
        { workspace: source === "local" ? left : right },
        initial,
      );
      expect(updated.workspace).toMatchObject(left);
    },
  );

  it.each([
    { tabs: ["C", "D"], expected: 70 },
    { tabs: ["B", "A"], expected: 20 },
    { tabs: ["C", "A"], expected: 20 },
    // The clients replaced different tabs. Both still have a tab in the group.
    { tabs: ["A", "D"], local: ["C", "B"], merged: ["C", "D"], expected: 20 },
  ])(
    "keeps a floating group's drag only when a tab survives in the frame ($tabs)",
    async ({ tabs, local, merged = tabs, expected }) => {
      const group = (x: number) => {
        const layout = frames(x);
        layout.root.children[0].node = split("tabs").root;
        return layout;
      };
      const assignments = ([first, second]: string[]) => ({
        "0.0": first,
        "0.1": second,
      });
      const store = new WorkspaceSessionStore(new FakeKvBackend().client());
      await store.start();
      const initial = workspace(group(10));
      initial.assignments = assignments(["A", "B"]);
      const created = await store.create({ id: id(1), workspace: initial });
      await store.update(created.id, {
        workspace: { layout: group(70), assignments: assignments(tabs) },
      });
      const updated = await store.update(
        created.id,
        {
          workspace: {
            layout: group(20),
            ...(local && { assignments: assignments(local) }),
          },
        },
        initial,
      );
      expect(updated.workspace).toMatchObject({
        layout: group(expected),
        assignments: assignments(merged),
      });
    },
  );

  it.each([
    { source: "local", action: "float" },
    { source: "peer", action: "float" },
    { source: "local", action: "tile" },
    { source: "peer", action: "tile" },
    { source: "local", action: "tile", replace: true },
    { source: "peer", action: "tile", replace: true },
  ])(
    "keeps a nested divider drag when switching a window between modes (%j)",
    async ({ source, action, replace }) => {
      const backend = new FakeKvBackend();
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      // Float the right leaf of a tiled row, or tile the first of two
      // floating frames. In both cases the left split stays at 0.0/0.1.
      const nested = (switched: boolean, weight: number) => {
        const layout = switched
          ? frames(null, 50)
          : action === "float"
            ? split("horizontal")
            : frames(10, 50);
        layout.root.children[0].node = split("vertical", weight).root;
        return { ...layout, name: "Working" };
      };
      const initial = workspace(nested(false, 1));
      initial.assignments = {
        "0.0": "terminal:dev:1",
        "0.1": "terminal:dev:2",
        "1": "terminal:dev:3",
      };
      const created = await store.create({ id: id(1), workspace: initial });
      // Replacing one pane in the group keeps the same divider.
      const assignments = { ...initial.assignments, "0.1": "terminal:dev:4" };
      const switched = {
        layout: nested(true, 1),
        ...(replace ? { assignments } : {}),
      };
      const resized = { layout: nested(false, 1.5) };
      await store.update(created.id, {
        workspace: source === "peer" ? switched : resized,
      });
      const updated = await store.update(
        created.id,
        { workspace: source === "local" ? switched : resized },
        initial,
      );
      expect(updated.workspace.layout).toEqual(nested(true, 1.5));
      expect(updated.workspace.assignments).toEqual(
        replace ? assignments : initial.assignments,
      );
    },
  );

  it.each(["local", "peer"])(
    "keeps a nested resize across a %s change of the parent to tabs",
    async (source) => {
      const backend = new FakeKvBackend();
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      const nested = (
        direction: "horizontal" | "tabs",
        inner: number,
        outer = 1,
      ) => {
        const layout = split(direction, outer);
        layout.root.children[0].node = split("vertical", inner).root;
        return layout;
      };
      const initial = workspace(nested("horizontal", 1));
      const created = await store.create({ id: id(1), workspace: initial });
      const tabs = nested("tabs", 1);
      // Both splits were resized. Only the inner resize should survive.
      const resized = nested("horizontal", 1.5, 1.25);
      await store.update(created.id, {
        workspace: { layout: source === "peer" ? tabs : resized },
      });
      const updated = await store.update(
        created.id,
        { workspace: { layout: source === "local" ? tabs : resized } },
        { layout: initial.layout },
      );
      expect(updated.workspace.layout).toEqual(nested("tabs", 1.5));
    },
  );

  it.each([
    { peer: [1, 1, 1, 0.75, 1.25], expected: [1.5, 0.5, 1, 0.75, 1.25] },
    // Six one-pixel moves of the first divider on a 1440px row can
    // accumulate enough roundoff to look like a drag of the next divider.
    {
      local: [1.020833333333334, 0.9791666666666667, 1, 1, 1],
      peer: [1, 1, 0.75, 1.25, 1],
      expected: [1.020833333333334, 0.9791666666666667, 0.75, 1.25, 1],
    },
    { peer: [1, 0.75, 1.25, 1, 1], expected: [1.5, 0.5, 1, 1, 1] },
    // Two adjacent dividers moving together leave the middle pane's
    // weight unchanged. A conflict at one end must not resize the other.
    { peer: [1, 0.75, 1, 1.25, 1], expected: [1.5, 0.5, 1, 1, 1] },
    {
      local: [1.5, 1, 1, 0.5, 1],
      peer: [1, 0.75, 1.25, 1, 1],
      expected: [1.5, 1, 1, 0.5, 1],
    },
    {
      local: [1, 1, 1, 0.5, 1.5],
      peer: [2, 0.1, 1, 1, 1],
      expected: [2, 0.1, 1, 0.5, 1.5],
    },
    { peer: [1, 1, 1.25, 1, 0.75], expected: [1.5, 0.5, 1.25, 1, 0.75] },
    { peer: [1, 0.5, 1.5, 0.75, 1.25], expected: [1.5, 0.5, 1, 0.75, 1.25] },
    { peer: [1.5, 0.5, 0.75, 1.25, 1], expected: [1.5, 0.5, 0.75, 1.25, 1] },
  ])(
    "merges independent divider drags without splitting an overlapping pair ($peer)",
    async ({ local = [1.5, 0.5, 1, 1, 1], peer, expected }) => {
      const row = (weights: number[]) => ({
        name: "Row",
        root: {
          type: "split" as const,
          direction: "horizontal" as const,
          children: weights.map((weight) => ({
            node: { type: "leaf" as const },
            weight,
          })),
        },
      });
      const backend = new FakeKvBackend();
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      const initial = workspace(row([1, 1, 1, 1, 1]));
      const created = await store.create({ id: id(1), workspace: initial });
      await store.update(created.id, { workspace: { layout: row(peer) } });
      const updated = await store.update(
        created.id,
        { workspace: { layout: row(local) } },
        { layout: initial.layout },
      );
      expect(updated.workspace.layout).toEqual(row(expected));
    },
  );

  it("does not revive a split resized before a peer converted it to tabs", async () => {
    const backend = new FakeKvBackend();
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const initial = workspace(split("horizontal"));
    const created = await store.create({ id: id(1), workspace: initial });
    const peer = await store.update(created.id, {
      workspace: { layout: split("tabs") },
    });
    const updated = await store.update(
      created.id,
      { workspace: { layout: split("horizontal", 1.5) } },
      { layout: initial.layout },
    );
    expect(updated).toEqual(peer);
    expect(backend.puts).toHaveLength(2);
  });

  it("merges independent pane assignments and preserves ownership on conflicting moves across CAS retries", async () => {
    const backend = new FakeKvBackend();
    const local = new WorkspaceSessionStore(backend.client());
    const peer = new WorkspaceSessionStore(backend.client());
    await Promise.all([local.start(), peer.start()]);
    const initial = workspace({
      name: "Split",
      root: {
        type: "split",
        direction: "horizontal",
        children: [1, 2, 3, 4].map(() => ({
          node: { type: "leaf" },
          weight: 1,
        })),
      },
    });
    const [a, b, c, d] = [1, 2, 3, 4].map((id) => `terminal:dev:${id}`);
    initial.assignments = { "0": a, "1": b, "2": c };
    const created = await local.create({ id: id(1), workspace: initial });
    backend.beforeCasPut = async () => {
      // The peer swaps A and B, and independently opens D in the empty pane.
      await peer.update(created.id, {
        workspace: { assignments: { "0": b, "1": a, "2": c, "3": d } },
      });
    };
    // Move A to pane 2. B stays put and D survives the conflicting swap.
    const updated = await local.update(
      created.id,
      { workspace: { assignments: { "1": b, "2": a } } },
      initial,
    );
    expect(backend.conflicts).toBe(1);
    expect(updated.workspace.assignments).toEqual({ "1": b, "2": a, "3": d });
    expect(backendRecord(backend, created.id)).toEqual(updated);
  });

  it("retains one owner when two clients repair duplicate pane assignments", async () => {
    const backend = new FakeKvBackend();
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const ref = "terminal:dev:1";
    const initial = workspace(split("horizontal"));
    initial.assignments = { "0": ref, "1": ref };
    const created = await store.create({ id: id(1), workspace: initial });
    // The local restore keeps the first pane, the peer kept the second.
    await store.update(created.id, {
      workspace: { assignments: { "1": ref } },
    });
    const updated = await store.update(
      created.id,
      { workspace: { assignments: { "0": ref } } },
      initial,
    );
    expect(updated.workspace.assignments).toEqual({ "0": ref });
  });

  it("discards a peer's park when a conflicting local move keeps the window visible", async () => {
    const backend = new FakeKvBackend();
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const initial = workspace({
      name: "Split",
      root: {
        type: "split",
        direction: "horizontal",
        children: [1, 2].map(() => ({ node: { type: "leaf" }, weight: 1 })),
      },
    });
    const ref = "surface:dev:7";
    initial.assignments = { "0": ref };
    const created = await store.create({ id: id(1), workspace: initial });
    await store.update(created.id, {
      workspace: {
        assignments: {},
        parkedPlacements: { [ref]: { mode: "tiled" } },
      },
    });
    const updated = await store.update(
      created.id,
      { workspace: { assignments: { "1": ref } } },
      initial,
    );
    expect(updated.workspace.assignments).toEqual({ "1": ref });
    expect(updated.workspace.parkedPlacements).toEqual({});
  });

  it("keeps a peer's font edit when both clients restore the same terminal", async () => {
    const backend = new FakeKvBackend();
    const local = new WorkspaceSessionStore(backend.client());
    const peer = new WorkspaceSessionStore(backend.client());
    await Promise.all([local.start(), peer.start()]);
    const ref = "terminal:dev:7";
    const initial = workspace({ name: "Single", root: { type: "leaf" } });
    initial.parkedPlacements = { [ref]: { mode: "tiled" } };
    const created = await local.create({ id: id(1), workspace: initial });
    const restore = { assignments: { "0": ref }, parkedPlacements: {} };
    const layout = {
      name: "Single",
      root: { type: "leaf" as const, fontSize: 18 },
    };
    backend.beforeCasPut = async () => {
      await peer.update(created.id, { workspace: { ...restore, layout } });
    };
    const updated = await local.update(
      created.id,
      { workspace: restore },
      initial,
    );
    expect(backend.conflicts).toBe(1);
    expect(updated.workspace).toEqual({ ...initial, ...restore, layout });
  });

  it("preserves a peer's newly parked frame when restoring another window across a CAS retry", async () => {
    const backend = new FakeKvBackend();
    const local = new WorkspaceSessionStore(backend.client());
    const peer = new WorkspaceSessionStore(backend.client());
    await Promise.all([local.start(), peer.start()]);
    const initial = workspace();
    const restored = "surface:dev:7";
    const parked = "surface:dev:8";
    initial.parkedPlacements = { [restored]: { mode: "tiled" } };
    const frame = {
      mode: "floating" as const,
      rect: { x: 10, y: 20, width: 30, height: 40 },
    };
    const created = await local.create({ id: id(1), workspace: initial });
    backend.beforeCasPut = async () => {
      await peer.update(created.id, {
        workspace: {
          parkedPlacements: { ...initial.parkedPlacements, [parked]: frame },
        },
      });
    };
    const updated = await local.update(
      created.id,
      { workspace: { assignments: { "0": restored }, parkedPlacements: {} } },
      initial,
    );
    expect(backend.conflicts).toBe(1);
    expect(updated.workspace.parkedPlacements).toEqual({ [parked]: frame });
    expect(backendRecord(backend, created.id)).toEqual(updated);
  });

  it("rebases individual remote membership changes across CAS conflicts", async () => {
    const backend = new FakeKvBackend();
    let clock = 100;
    const first = new WorkspaceSessionStore(backend.client(), {
      now: () => ++clock,
      randomUUID: () => id(11),
    });
    const second = new WorkspaceSessionStore(backend.client(), {
      now: () => ++clock,
    });
    await Promise.all([first.start(), second.start()]);
    const created = await first.create();

    const updates = await Promise.all([
      first.setRemoteActive(created.id, "build", true),
      second.setRemoteActive(created.id, "prod", true),
    ]);

    expect(backend.conflicts).toBeGreaterThan(0);
    expect(Object.isFrozen(updates[0])).toBe(true);
    expect(Object.isFrozen(updates[0].activeRemotes)).toBe(true);
    expect(Object.isFrozen(updates[0].workspace)).toBe(true);
    expect(new Set(backendRecord(backend, created.id)!.activeRemotes)).toEqual(
      new Set(["build", "prod"]),
    );

    const attachment = await first.attach(created.id);
    await Promise.all([
      attachment.setRemoteActive("build", false),
      second.setRemoteActive(created.id, "test", true),
    ]);

    expect(new Set(backendRecord(backend, created.id)!.activeRemotes)).toEqual(
      new Set(["prod", "test"]),
    );
    expect(backend.puts.every(({ options }) => options.durable)).toBe(true);
  });

  it("lets a concurrent delete win instead of recreating during update retry", async () => {
    const backend = new FakeKvBackend();
    const writerKv = backend.client();
    const deleterKv = backend.client();
    const writer = new WorkspaceSessionStore(writerKv, {
      now: () => 20,
      randomUUID: () => id(2),
    });
    await writer.start();
    const created = await writer.create({ name: "Soon gone" });
    backend.beforeCasPut = async (key) => {
      const current = await deleterKv.kvFetch(key);
      await deleterKv.kvDelete(key, {
        ifHash: current!.hash,
        durable: true,
      });
    };

    await expect(
      writer.rename(created.id, "Must not return"),
    ).rejects.toBeInstanceOf(WorkspaceSessionNotFoundError);
    expect(backendRecord(backend, created.id)).toBeNull();
    expect(backend.deletes.at(-1)?.options.durable).toBe(true);
  });

  it("discards a catalogue fetch interrupted by a complete watch reset", async () => {
    const backend = new FakeKvBackend();
    const kv = backend.client();
    const store = new WorkspaceSessionStore(kv);
    await store.start();
    const created = await store.create({ id: id(1) });
    const attachment = await store.attach(created.id);
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;
    const names: string[] = [];
    attachment.subscribe(() =>
      names.push(attachment.getSnapshot()?.name ?? "deleted"),
    );

    const fetch = kv.kvFetch;
    const release = deferred();
    vi.spyOn(kv, "kvFetch").mockImplementationOnce(async (key) => {
      const delayed = fetch(key);
      await release.promise;
      backend.partialSnapshot([]);
      backend.setRaw(key, document({ ...created, name: "Recovered" }));
      return delayed;
    });
    backend.setRaw(
      key,
      document({
        ...created,
        name: "Stale",
        workspace: workspace({ name: "large", root: largeTree() }),
      }),
    );
    // A create waiting behind this read must yield to recovery, where
    // the peer's rename makes the first numbered name available again.
    const queued = store.create({ id: id(2) });
    await settle();
    release.resolve();
    expect((await queued).name).toBe("1");
    expect(attachment.getSnapshot()?.name).toBe("Recovered");
    expect(names).toEqual(["Recovered"]);
  });

  it("discards pending records fetched before a later lookup interrupts the snapshot", async () => {
    const backend = new FakeKvBackend();
    const kv = backend.client();
    const store = new WorkspaceSessionStore(kv);
    await store.start();
    const [watch] = backend.watches;
    backend.watches.delete(watch);
    const first = await store.create({ id: id(1) });
    const attachment = await store.attach(first.id);
    await store.create({ id: id(2) });
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${first.id}`;
    backend.setRaw(key, document({ ...first, name: "Interrupted" }));

    // Both creates outran the watch. The first lookup sees a new value,
    // but the second lookup interrupts the whole pass. Verification of
    // the missing key fails in the replacement snapshot.
    const fetch = kv.kvFetch;
    vi.spyOn(kv, "kvFetch")
      .mockImplementationOnce(fetch)
      .mockImplementationOnce((key) => {
        backend.watches.add(watch);
        backend.partialSnapshot([]);
        backend.entries.clear();
        backend.finishSnapshot();
        return fetch(key);
      })
      .mockRejectedValueOnce(new Error("offline"));
    watch.options.onUpdate?.(watch.mirror);
    await vi.waitFor(() =>
      expect(store.getSnapshot().invalidKeys).toEqual([key]),
    );
    expect(attachment.getSnapshot()).toEqual(first);
    expect(store.get(first.id)).toEqual(first);
  });

  it("keeps an attachment available when a watch reset interrupts a deletion check", async () => {
    const backend = new FakeKvBackend();
    const kv = backend.client();
    const store = new WorkspaceSessionStore(kv);
    await store.start();
    const created = await store.create({ id: id(1) });
    const attachment = await store.attach(created.id);
    const fetch = kv.kvFetch;
    vi.spyOn(kv, "kvFetch").mockImplementationOnce((key) => {
      backend.partialSnapshot([]);
      return fetch(key);
    });
    backend.deleteRaw(`${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`);
    await settle();
    expect(attachment.getSnapshot()).toEqual(created);
    expect(store.getPresence(created.id)).toBe("available");
    backend.finishSnapshot();
    await vi.waitFor(() => expect(attachment.detached).toBe(true));
  });

  it("keeps the last complete catalogue through a partial recovery snapshot", async () => {
    const backend = new FakeKvBackend();
    const sessionId = id(3);
    const initial = createDefaultStoredWorkspaceSession({
      id: sessionId,
      name: "Kept",
      nowUnixMs: 30,
    });
    backend.setRaw(
      `${WORKSPACE_SESSION_KEY_PREFIX}${sessionId}`,
      document(initial),
    );
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const attachment = await store.attach(sessionId);

    backend.partialSnapshot([]);
    await settle();
    expect(store.getSnapshot().sessions.map(({ id }) => id)).toEqual([
      sessionId,
    ]);
    expect(attachment.getSnapshot()?.name).toBe("Kept");

    backend.finishSnapshot();
    await settle();
    expect(attachment.getSnapshot()?.name).toBe("Kept");
  });

  it("fetches non-inline records and quarantines bad peers without losing valid ones", async () => {
    const backend = new FakeKvBackend();
    const validId = id(4);
    const badId = id(5);
    const large = createDefaultStoredWorkspaceSession({
      id: validId,
      name: "Large",
      nowUnixMs: 40,
      workspace: workspace({ name: "large", root: largeTree() }),
    });
    backend.setRaw(
      `${WORKSPACE_SESSION_KEY_PREFIX}${validId}`,
      document(large),
    );
    backend.setRaw(
      `${WORKSPACE_SESSION_KEY_PREFIX}${badId}`,
      document({ ...large, name: "Wrong id" }),
    );
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();

    expect(backend.fetches).toBeGreaterThan(0);
    expect(store.getSnapshot().sessions.map(({ id }) => id)).toEqual([validId]);
    expect(store.getSnapshot().invalidKeys).toEqual([
      `${WORKSPACE_SESSION_KEY_PREFIX}${badId}`,
    ]);
    expect(store.getSnapshot().error).toBeInstanceOf(
      WorkspaceSessionValidationError,
    );
  });

  it("reflects external create, rename, and delete through the one prefix watch", async () => {
    const backend = new FakeKvBackend();
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const sessionId = id(6);
    const created = createDefaultStoredWorkspaceSession({
      id: sessionId,
      name: "External",
      nowUnixMs: 60,
    });
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${sessionId}`;

    backend.setRaw(key, document(created));
    await settle();
    expect(store.get(sessionId)?.name).toBe("External");
    const attachment = await store.attach(sessionId);

    backend.setRaw(
      key,
      document({ ...created, name: "Elsewhere", updatedAtUnixMs: 61 }),
    );
    await settle();
    expect(attachment.getSnapshot()?.name).toBe("Elsewhere");

    backend.deleteRaw(key);
    await settle();
    expect(store.get(sessionId)).toBeNull();
    expect(attachment.getSnapshot()).toBeNull();
  });

  it("keeps the last-good attachment while an exact record is quarantined", async () => {
    const backend = new FakeKvBackend();
    const sessionId = id(7);
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${sessionId}`;
    const initial = createDefaultStoredWorkspaceSession({
      id: sessionId,
      name: "Last good",
      nowUnixMs: 70,
    });
    backend.setRaw(key, document(initial));
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const attachment = await store.attach(sessionId);

    backend.setRaw(key, encoder.encode("{"));
    await settle();
    expect(store.getPresence(sessionId)).toBe("quarantined");
    expect(store.getSnapshot().quarantinedSessionIds).toEqual([sessionId]);
    expect(Object.isFrozen(store.getSnapshot().quarantinedSessionIds)).toBe(
      true,
    );
    expect(store.get(sessionId)?.name).toBe("Last good");
    expect(attachment.getSnapshot()?.name).toBe("Last good");
    const secondAttachment = await store.attach(sessionId);
    expect(secondAttachment.getSnapshot()?.name).toBe("Last good");
    secondAttachment.detach();

    backend.setRaw(
      key,
      document({ ...initial, name: "Repaired", updatedAtUnixMs: 71 }),
    );
    await settle();
    expect(store.getPresence(sessionId)).toBe("available");
    expect(store.getSnapshot().quarantinedSessionIds).toEqual([]);
    expect(attachment.getSnapshot()?.name).toBe("Repaired");

    backend.deleteRaw(key);
    await settle();
    expect(store.getPresence(sessionId)).toBe("absent");
    expect(attachment.getSnapshot()).toBeNull();
  });

  it.each(["repair", "deletion"])(
    "reports %s after catalogue growth leaves no room for an attached record",
    async (operation) => {
      const backend = new FakeKvBackend();
      const reportedSize =
        (WORKSPACE_SESSION_MAX_RETAINED_BYTES / 16 - 4_096) / 4;
      const addLargeRecord = (index: number) => {
        const record = createDefaultStoredWorkspaceSession({ id: id(index) });
        backend.setRaw(
          `${WORKSPACE_SESSION_KEY_PREFIX}${record.id}`,
          document(record),
          reportedSize,
        );
      };
      for (let i = 1; i < 16; i++) addLargeRecord(i);
      const selected = createDefaultStoredWorkspaceSession({ id: id(17) });
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${selected.id}`;
      backend.setRaw(key, document(selected));
      const store = new WorkspaceSessionStore(backend.client());
      await store.start();
      const attachment = await store.attach(selected.id);
      const presence: string[] = [];
      attachment.subscribe(() => presence.push(store.getPresence(selected.id)));

      addLargeRecord(16);
      await settle();
      expect(presence).toEqual(["quarantined"]);
      expect(store.get(selected.id)).toBeNull();
      expect(attachment.getSnapshot()).toBeNull();
      expect(attachment.detached).toBe(false);

      if (operation === "repair") {
        backend.deleteRaw(`${WORKSPACE_SESSION_KEY_PREFIX}${id(16)}`);
        const repaired = { ...selected, name: "Repaired" };
        backend.setRaw(key, document(repaired));
        await settle();
        expect(presence).toEqual(["quarantined", "available"]);
        expect(attachment.getSnapshot()).toEqual(repaired);
      } else {
        backend.deleteRaw(key);
        await settle();
        expect(presence).toEqual(["quarantined", "absent"]);
        expect(attachment.detached).toBe(true);
      }
    },
  );

  it("does not let direct attach bypass the catalogue entry cap", async () => {
    const backend = new FakeKvBackend();
    for (
      let index = 0;
      index < WORKSPACE_SESSION_MAX_CATALOG_ENTRIES;
      index++
    ) {
      backend.setRaw(
        `${WORKSPACE_SESSION_KEY_PREFIX}0-invalid-${String(index).padStart(4, "0")}`,
        encoder.encode("null"),
      );
    }
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const quarantinedBefore = store.getSnapshot().invalidKeys;
    const sessionId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    backend.setRaw(
      `${WORKSPACE_SESSION_KEY_PREFIX}${sessionId}`,
      document(
        createDefaultStoredWorkspaceSession({
          id: sessionId,
          nowUnixMs: 80,
        }),
      ),
    );

    await expect(store.attach(sessionId)).rejects.toThrow("catalogue limit");
    await expect(store.rename(sessionId, "Must not install")).rejects.toThrow(
      "catalogue limit",
    );
    expect(store.get(sessionId)).toBeNull();
    // Exact presence remains queryable even when the bounded warning list is
    // already saturated by hostile prefix keys.
    expect(store.getPresence(sessionId)).toBe("quarantined");
    expect(store.getSnapshot().invalidRecords).toHaveLength(
      WORKSPACE_SESSION_MAX_CATALOG_ENTRIES,
    );
    expect(store.getSnapshot().invalidKeys).toEqual(quarantinedBefore);
    expect(store.getSnapshot().sessions).toHaveLength(0);
    expect(backendRecord(backend, sessionId)?.name).toBe("1");
    expect(backend.puts).toHaveLength(0);
  });

  it("keeps a no-op update within the catalogue limit while the watch replaces an entry", async () => {
    const backend = new FakeKvBackend();
    for (let i = 0; i < WORKSPACE_SESSION_MAX_CATALOG_ENTRIES; i++) {
      const session = createDefaultStoredWorkspaceSession({ id: id(i) });
      backend.setRaw(
        `${WORKSPACE_SESSION_KEY_PREFIX}${session.id}`,
        document(session),
      );
    }
    const kv = backend.client();
    const store = new WorkspaceSessionStore(kv);
    await store.start();

    // While the point read is in flight, a peer replaces one workspace.
    // The mirror already includes the replacement, but the committed
    // catalogue cannot admit it until reconciliation drops the old ID.
    const replacement = createDefaultStoredWorkspaceSession({
      id: id(WORKSPACE_SESSION_MAX_CATALOG_ENTRIES),
    });
    const fetch = kv.kvFetch;
    vi.spyOn(kv, "kvFetch").mockImplementationOnce((key) => {
      backend.deleteRaw(`${WORKSPACE_SESSION_KEY_PREFIX}${id(0)}`);
      backend.setRaw(key, document(replacement));
      return fetch(key);
    });
    let maximum = 0;
    store.subscribe(() => {
      maximum = Math.max(maximum, store.getSnapshot().sessions.length);
    });
    await expect(
      store.rename(replacement.id, replacement.name),
    ).rejects.toThrow("catalogue limit");
    await vi.waitFor(() =>
      expect(store.get(replacement.id)).toEqual(replacement),
    );
    expect(maximum).toBe(WORKSPACE_SESSION_MAX_CATALOG_ENTRIES);
    expect(store.get(id(0))).toBeNull();
  });

  it("does not let direct attach bypass the aggregate retained-byte cap", async () => {
    const backend = new FakeKvBackend();
    const reportedSize =
      (WORKSPACE_SESSION_MAX_RETAINED_BYTES / 16 - 4_096) / 4;
    for (let index = 0; index < 16; index++) {
      const sessionId = id(1_000 + index);
      backend.setRaw(
        `${WORKSPACE_SESSION_KEY_PREFIX}${sessionId}`,
        document(
          createDefaultStoredWorkspaceSession({
            id: sessionId,
            nowUnixMs: 90 + index,
          }),
        ),
        reportedSize,
      );
    }
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    expect(store.getSnapshot().sessions).toHaveLength(16);
    const beforeIds = store.getSnapshot().sessions.map(({ id }) => id);

    const sessionId = id(2_000);
    backend.setRaw(
      `${WORKSPACE_SESSION_KEY_PREFIX}${sessionId}`,
      document(
        createDefaultStoredWorkspaceSession({
          id: sessionId,
          nowUnixMs: 110,
        }),
      ),
    );
    await expect(store.attach(sessionId)).rejects.toThrow(
      "retained-byte limit",
    );
    await expect(store.rename(sessionId, "Must not install")).rejects.toThrow(
      "retained-byte limit",
    );
    expect(store.get(sessionId)).toBeNull();
    expect(store.getPresence(sessionId)).toBe("quarantined");
    expect(store.getSnapshot().sessions.map(({ id }) => id)).toEqual(beforeIds);
    expect(backendRecord(backend, sessionId)?.name).toBe("1");
    expect(backend.puts).toHaveLength(0);
  });

  it("does not let direct attach undercount an oversized mirror record", async () => {
    const backend = new FakeKvBackend();
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const sessionId = id(3_000);
    backend.setRaw(
      `${WORKSPACE_SESSION_KEY_PREFIX}${sessionId}`,
      document(
        createDefaultStoredWorkspaceSession({
          id: sessionId,
          nowUnixMs: 120,
        }),
      ),
      WORKSPACE_SESSION_MAX_DOCUMENT_BYTES + 1,
    );

    await expect(store.attach(sessionId)).rejects.toThrow(
      "document exceeds its byte limit",
    );
    expect(store.get(sessionId)).toBeNull();
    expect(store.getPresence(sessionId)).toBe("quarantined");
    expect(store.getSnapshot().sessions).toHaveLength(0);
  });

  it("bounds aggregate retained catalogue bytes before fetching every value", async () => {
    const backend = new FakeKvBackend();
    for (let index = 1; index <= 17; index++) {
      const sessionId = id(100 + index);
      const record = createDefaultStoredWorkspaceSession({
        id: sessionId,
        name: `Session ${index}`,
        nowUnixMs: index,
      });
      backend.setRaw(
        `${WORKSPACE_SESSION_KEY_PREFIX}${sessionId}`,
        document(record),
        WORKSPACE_SESSION_MAX_DOCUMENT_BYTES,
      );
    }
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();

    expect(store.getSnapshot().sessions.length).toBeLessThan(17);
    expect(
      store
        .getSnapshot()
        .invalidRecords.some(({ message }) =>
          message.includes("retained-byte limit"),
        ),
    ).toBe(true);
    expect(backend.fetches).toBeLessThan(17);
  });

  it("counts invalid prefix keys against create capacity", async () => {
    const backend = new FakeKvBackend();
    for (
      let index = 0;
      index < WORKSPACE_SESSION_MAX_CATALOG_ENTRIES;
      index++
    ) {
      backend.setRaw(
        `${WORKSPACE_SESSION_KEY_PREFIX}invalid-${index}`,
        encoder.encode("null"),
      );
    }
    const store = new WorkspaceSessionStore(backend.client(), {
      randomUUID: () => id(9),
    });
    await store.start();
    await expect(store.create()).rejects.toThrow("catalogue limit");
  });

  it("detach is idempotent and performs no backend mutation", async () => {
    const backend = new FakeKvBackend();
    const store = new WorkspaceSessionStore(backend.client(), {
      randomUUID: () => id(10),
    });
    await store.start();
    const record = await store.create();
    const attachment = await store.attach(record.id);
    const mutations = backend.puts.length + backend.deletes.length;
    attachment.detach();
    attachment.detach();
    expect(attachment.getSnapshot()).toBeNull();
    expect(backend.puts.length + backend.deletes.length).toBe(mutations);
  });

  it.each(["read", "publication"])(
    "rejects an attachment if the store closes during its %s",
    async (when) => {
      const backend = new FakeKvBackend();
      const kv = backend.client();
      const store = new WorkspaceSessionStore(kv);
      await store.start();
      const created = await store.create({ id: id(1) });
      const attachment = await store.attach(created.id);
      // A direct attach can discover and publish a change before its watch.
      backend.watches.clear();
      const updated = { ...created, name: "Updated" };
      backend.setRaw(
        `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`,
        document(updated),
      );
      if (when === "read") {
        const fetch = kv.kvFetch;
        vi.spyOn(kv, "kvFetch").mockImplementationOnce((key) => {
          const result = fetch(key);
          store.close();
          return result;
        });
      } else {
        const unsubscribe = store.subscribe(() => {
          unsubscribe();
          store.close();
        });
      }
      await expect(store.attach(created.id)).rejects.toThrow("closed");
      expect(attachment.detached).toBe(true);
      expect(store.get(created.id)).toEqual(
        when === "read" ? created : updated,
      );
    },
  );

  it.each(["update", "delete"])(
    "stops a pending %s and a queued create when the store closes during a read",
    async (operation) => {
      const backend = new FakeKvBackend();
      const kv = backend.client();
      const store = new WorkspaceSessionStore(kv);
      await store.start();
      const created = await store.create({ id: id(1) });
      const gate = deferred();
      const fetch = kv.kvFetch;
      vi.spyOn(kv, "kvFetch").mockImplementationOnce(async (key) => {
        await gate.promise;
        return fetch(key);
      });
      const pending =
        operation === "delete"
          ? store.delete(created.id)
          : store.rename(created.id, "Too late");
      const queued = store.create({ id: id(2) });
      await settle();
      expect(kv.kvFetch).toHaveBeenCalledOnce();
      store.close();
      gate.resolve();
      await expect(pending).rejects.toThrow("closed");
      await expect(queued).rejects.toThrow("closed");
      expect(backend.deletes).toHaveLength(0);
      expect(backend.puts).toHaveLength(1);
      expect(store.getSnapshot().sessions).toEqual([created]);
    },
  );

  it.each(["attach", "update", "delete"])(
    "stops a pending %s if its connection is lost after the point read",
    async (operation) => {
      vi.useFakeTimers();
      const backend = new FakeKvBackend();
      const kv = { ...backend.client(), dispose: vi.fn() };
      const store = new WorkspaceSessionStore({} as YasConnection, {
        yasKvFactory: vi
          .fn(() => ({ ...backend.client(), dispose: vi.fn() }))
          .mockReturnValueOnce(kv),
      });
      await store.start();
      const created = await store.create({ id: id(1) });
      const attachment = await store.attach(created.id);
      const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;
      const [watch] = backend.watches;
      backend.watches.delete(watch);
      backend.setRaw(key, document({ ...created, name: "Old connection" }));
      backend.watches.add(watch);

      // GET has resolved, but its caller has not yet consumed the result.
      const fetch = kv.kvFetch;
      vi.spyOn(kv, "kvFetch").mockImplementationOnce((key) => {
        const read = fetch(key);
        queueMicrotask(() => backend.closeWatches(new Error("disconnected")));
        return read;
      });
      const request =
        operation === "attach"
          ? store.attach(created.id)
          : operation === "delete"
            ? store.delete(created.id)
            : store.rename(created.id, "Too late");
      await expect(request).rejects.toThrow("unavailable");
      expect(backend.puts).toHaveLength(1);
      expect(backend.deletes).toHaveLength(0);
      expect(attachment.getSnapshot()).toEqual(created);
      const recovered = { ...created, name: "Recovered" };
      backend.setRaw(key, document(recovered));
      await vi.advanceTimersByTimeAsync(100);
      expect(attachment.getSnapshot()).toEqual(recovered);
      store.close();
    },
  );

  it("returns a committed write without publishing it after shutdown", async () => {
    const backend = new FakeKvBackend();
    const kv = backend.client();
    const store = new WorkspaceSessionStore(kv);
    await store.start();
    const put = kv.kvPut;
    vi.spyOn(kv, "kvPut").mockImplementationOnce(async (...args) => {
      const result = await put(...args);
      store.close();
      return result;
    });
    const created = await store.create({ id: id(1) });
    expect(backendRecord(backend, created.id)).toEqual(created);
    expect(store.getSnapshot().sessions).toEqual([]);
  });

  it("stays closed when a listener disposes the store during a catalogue update", async () => {
    const backend = new FakeKvBackend();
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const unsubscribe = store.subscribe(() => {
      unsubscribe();
      store.close();
    });
    const peer = createDefaultStoredWorkspaceSession({ id: id(1) });
    backend.setRaw(`${WORKSPACE_SESSION_KEY_PREFIX}${peer.id}`, document(peer));
    await settle();
    expect(store.getSnapshot().status).toBe("closed");
    await expect(store.start()).rejects.toThrow("closed");
  });

  it("waits for the replacement snapshot before naming a workspace during a watch reset", async () => {
    const backend = new FakeKvBackend();
    const store = new WorkspaceSessionStore(backend.client());
    await store.start();
    const [watch] = backend.watches;
    backend.partialSnapshot([]);
    // A peer claimed the first name while the live mirror was empty.
    backend.watches.delete(watch);
    const peer = createDefaultStoredWorkspaceSession({ id: id(1), name: "1" });
    backend.setRaw(`${WORKSPACE_SESSION_KEY_PREFIX}${peer.id}`, document(peer));
    const creating = store.create({ id: id(2) });
    await settle();
    expect(backend.puts).toHaveLength(0);

    backend.watches.add(watch);
    backend.finishSnapshot();
    expect((await creating).name).toBe("2");
    expect(store.get(peer.id)).toEqual(peer);
  });

  it.each(["reset", "reconnect"])(
    "keeps queued creates in submission order across a watch %s",
    async (recovery) => {
      vi.useFakeTimers();
      const backend = new FakeKvBackend();
      const firstKv = backend.client();
      const put = firstKv.kvPut;
      const applied = deferred();
      const release = deferred();
      const firstPuts = vi
        .spyOn(firstKv, "kvPut")
        .mockImplementationOnce(async (...args) => {
          const result = await put(...args);
          applied.resolve();
          await release.promise;
          return result;
        });
      const store = new WorkspaceSessionStore({} as YasConnection, {
        yasKvFactory: vi
          .fn(() => ({ ...backend.client(), dispose: vi.fn() }))
          .mockReturnValueOnce({ ...firstKv, dispose: vi.fn() }),
      });
      await store.start();
      const initial = store.create({ id: id(1), name: "Initial" });
      await applied.promise;
      const queued = store.create({ id: id(2) });
      await settle();

      const [watch] = backend.watches;
      if (recovery === "reset") {
        backend.partialSnapshot([]);
        backend.watches.delete(watch);
      } else backend.closeWatches(new Error("disconnected"));
      const peer = createDefaultStoredWorkspaceSession({
        id: id(3),
        name: "1",
      });
      backend.setRaw(
        `${WORKSPACE_SESSION_KEY_PREFIX}${peer.id}`,
        document(peer),
      );
      const later = store.create({ id: id(4) });
      release.resolve();
      await initial;
      await settle();
      expect(backend.puts).toHaveLength(1);

      if (recovery === "reset") {
        backend.watches.add(watch);
        backend.finishSnapshot();
      } else await vi.advanceTimersByTimeAsync(100);
      expect((await queued).name).toBe("2");
      expect((await later).name).toBe("3");
      expect(firstPuts).toHaveBeenCalledTimes(recovery === "reset" ? 3 : 1);
      store.close();
    },
  );

  it("keeps the recovering watch when a layout save arrives during its first snapshot", async () => {
    vi.useFakeTimers();
    const backend = new FakeKvBackend();
    const kv = backend.client();
    const yasKvFactory = vi.fn(() => ({ ...kv, dispose: vi.fn() }));
    const store = new WorkspaceSessionStore({} as YasConnection, {
      yasKvFactory,
    });
    await store.start();
    const created = await store.create({ id: id(1) });
    const attachment = await store.attach(created.id);

    backend.closeWatches(new Error("disconnected"));
    // The replacement watch has opened but its large record still needs a
    // separate fetch. A new edit should wait for this read to finish.
    const key = `${WORKSPACE_SESSION_KEY_PREFIX}${created.id}`;
    const layout = { name: "Large", root: largeTree() };
    backend.setRaw(key, document({ ...created, workspace: workspace(layout) }));
    const gate = deferred();
    const fetch = kv.kvFetch;
    vi.spyOn(kv, "kvFetch").mockImplementationOnce(async (key) => {
      await gate.promise;
      return fetch(key);
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(store.getSnapshot().status).toBe("loading");

    const assignments = { "0": "terminal:dev:1" };
    const saving = attachment.update({ workspace: { assignments } });
    gate.resolve();
    await saving;
    expect(attachment.getSnapshot()?.workspace).toMatchObject({
      layout,
      assignments,
    });
    expect(yasKvFactory).toHaveBeenCalledTimes(2);
    expect(backend.watches.size).toBe(1);
    store.close();
  });

  it.each(["adapter", "watch"])(
    "rejects an unavailable initial YAS %s, then recovers with a fresh adapter",
    async (failure) => {
      vi.useFakeTimers();
      const backend = new FakeKvBackend();
      const good = backend.client();
      let factories = 0;
      const store = new WorkspaceSessionStore({} as YasConnection, {
        yasKvFactory: () => {
          factories++;
          if (factories === 1 && failure === "adapter")
            throw new Error("KV family unavailable");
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
      });

      await expect(store.start()).rejects.toThrow("KV family unavailable");
      expect(store.getSnapshot().status).toBe("loading");
      const retry = store.start();
      await vi.advanceTimersByTimeAsync(100);
      await retry;
      expect(factories).toBe(2);
      expect(store.getSnapshot().status).toBe("ready");
    },
  );
});
