import { describe, expect, it, vi } from "vitest";
import { createRoot, createSignal } from "solid-js";
import { createOpenTabs } from "../ide/openTabs";

const encoder = new TextEncoder();

type Live = Map<string, { value: Uint8Array | null; mtimeNs: bigint }>;

const entry = (bare: string, mtimeNs: bigint) => ({
  value: encoder.encode(bare),
  mtimeNs,
});

interface FakeWatch {
  prefix: string;
  live: Live;
  closed: boolean;
  push: (snapshotDone?: boolean) => void;
}

/** A workspace whose watchKv hands back a mirror the test can mutate. */
function fakeWorkspace() {
  const watches = new Map<string, FakeWatch>();
  const workspace = {
    getConnection: (): object => workspace,
    watchKv(
      connectionId: string,
      prefix: string,
      options: {
        onUpdate?: (m: { live: Live; snapshotDone: boolean }) => void;
      },
    ) {
      const live: Live = new Map();
      const mirror = { live, snapshotDone: false };
      const watch: FakeWatch = {
        prefix,
        live,
        closed: false,
        push: (snapshotDone = true) => {
          mirror.snapshotDone = snapshotDone;
          options.onUpdate?.(mirror);
        },
      };
      watches.set(connectionId, watch);
      return Promise.resolve({
        kvId: 1,
        mirror,
        close: () => {
          watch.closed = true;
        },
      });
    },
  };
  return { workspace, watches };
}

/** Let the watchKv promise settle and Solid flush the resulting updates. */
const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const conn = (
  id: string,
  over: { ready?: boolean; supportsKv?: boolean } = {},
) => ({
  id,
  ready: over.ready ?? true,
  supportsKv: over.supportsKv ?? true,
});

describe("createOpenTabs", () => {
  it("merges both hosts' registries, tagging each tab with its connection", async () => {
    const { workspace, watches } = fakeWorkspace();
    const { tabs, dispose } = createRoot((dispose) => ({
      tabs: createOpenTabs(workspace as never, () => [
        conn("box"),
        conn("hub"),
      ]),
      dispose,
    }));
    await settle();

    watches
      .get("box")!
      .live.set("tabs/aaaa1111", entry("editor:/src/a.rs", 20n));
    watches
      .get("hub")!
      .live.set("tabs/bbbb2222", entry("editor:/src/b.rs", 30n));
    watches.get("box")!.push();
    watches.get("hub")!.push();
    await settle();

    // Sorted newest-registered first, and each bare value re-tagged with the
    // connection whose store it came from.
    expect(tabs().map((t) => t.assignment)).toEqual([
      "editor:hub:/src/b.rs",
      "editor:box:/src/a.rs",
    ]);
    expect(watches.get("box")!.prefix).toBe("tabs/");
    dispose();
  });

  it.each([false, true])(
    "keeps only the recovering host's last complete tabs (deletion before reset: %s)",
    async (deleteFirst) => {
      const { workspace, watches } = fakeWorkspace();
      const { tabs, dispose } = createRoot((dispose) => ({
        tabs: createOpenTabs(workspace as never, () => [
          conn("box"),
          conn("hub"),
        ]),
        dispose,
      }));
      await settle();
      const a = watches.get("box")!;
      const b = watches.get("hub")!;
      const key = "tabs/aaaa1111";
      for (const watch of [a, b]) {
        watch.live.set(key, entry("editor:/src/a.rs", 10n));
        watch.push();
      }
      await settle();
      expect(tabs.forDock()).toHaveLength(2);
      // The registry can publish a final delta and reset in one turn.
      a.live.delete(key);
      if (deleteFirst) a.push();
      a.push(false);
      if (!deleteFirst) {
        await settle();
        expect(tabs.forDock().map((t) => t.assignment)).toEqual([
          "editor:box:/src/a.rs",
          "editor:hub:/src/a.rs",
        ]);
      }
      b.live.delete(key);
      b.push();
      await settle();
      expect(tabs.lastKnownRegistration("box", key)).toBe(!deleteFirst);
      expect(tabs.lastKnownRegistration("hub", key)).toBe(false);
      expect(tabs()).toEqual([]);
      expect(tabs.forDock().map((t) => t.assignment)).toEqual(
        deleteFirst ? [] : ["editor:box:/src/a.rs"],
      );
      a.push();
      await settle();
      expect(tabs.forDock()).toEqual([]);
      dispose();
    },
  );

  it("keeps retrying a failed watch slowly until the server recovers", async () => {
    vi.useFakeTimers();
    try {
      const { workspace, watches } = fakeWorkspace();
      const open = workspace.watchKv.bind(workspace);
      let failing = true;
      const watchKv = vi.fn<typeof open>((...args) =>
        failing ? Promise.reject(new Error("limit")) : open(...args),
      );
      workspace.watchKv = watchKv;
      const { tabs, dispose } = createRoot((dispose) => ({
        tabs: createOpenTabs(workspace as never, () => [conn("box")]),
        dispose,
      }));
      await vi.advanceTimersByTimeAsync(4_000);
      expect(watchKv).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(watchKv).toHaveBeenCalledTimes(6);
      failing = false;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(watchKv).toHaveBeenCalledTimes(7);
      const watch = watches.get("box")!;
      watch.live.set("tabs/aaaa1111", entry("web:localhost:8080", 1n));
      watch.push();
      await vi.advanceTimersByTimeAsync(0);
      expect(tabs()).toHaveLength(1);
      dispose();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(watchKv).toHaveBeenCalledTimes(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores connections that are not ready or lack kv", async () => {
    const { workspace, watches } = fakeWorkspace();
    const { tabs, dispose } = createRoot((dispose) => ({
      tabs: createOpenTabs(workspace as never, () => [
        conn("cold", { ready: false }),
        conn("old", { supportsKv: false }),
      ]),
      dispose,
    }));
    await settle();

    expect(watches.size).toBe(0);
    expect(tabs()).toEqual([]);
    dispose();
  });

  it("drops a tab when the registry record is deleted", async () => {
    const { workspace, watches } = fakeWorkspace();
    const { tabs, dispose } = createRoot((dispose) => ({
      tabs: createOpenTabs(workspace as never, () => [conn("box")]),
      dispose,
    }));
    await settle();

    const watch = watches.get("box")!;
    watch.live.set("tabs/aaaa1111", entry("editor:/src/a.rs", 10n));
    watch.push();
    await settle();
    expect(tabs()).toHaveLength(1);

    watch.live.delete("tabs/aaaa1111");
    watch.push();
    await settle();
    expect(tabs()).toEqual([]);
    dispose();
  });

  it("skips malformed and metadata-only records", async () => {
    const { workspace, watches } = fakeWorkspace();
    const { tabs, dispose } = createRoot((dispose) => ({
      tabs: createOpenTabs(workspace as never, () => [conn("box")]),
      dispose,
    }));
    await settle();

    const watch = watches.get("box")!;
    // Not an assignment we know how to re-tag.
    watch.live.set("tabs/aaaa1111", entry("nonsense", 10n));
    // Value too large to have arrived inline — nothing to decode.
    watch.live.set("tabs/bbbb2222", { value: null, mtimeNs: 11n });
    watch.live.set("tabs/cccc3333", entry("editor:/src/a.rs", 12n));
    watch.push();
    await settle();

    expect(tabs().map((t) => t.assignment)).toEqual(["editor:box:/src/a.rs"]);
    dispose();
  });

  it.each([false, true])(
    "keeps dock entries across generations until the new snapshot (disconnect: %s)",
    async (disconnect) => {
      const { workspace, watches } = fakeWorkspace();
      const [conns, setConns] = createSignal([
        { ...conn("box"), generation: 1 },
      ]);
      const { tabs, dispose } = createRoot((dispose) => ({
        tabs: createOpenTabs(workspace as never, conns),
        dispose,
      }));
      await settle();
      const first = watches.get("box")!;
      const key = "tabs/aaaa1111";
      first.live.set(key, entry("web:localhost:8080", 10n));
      first.push();
      await settle();
      expect(tabs()).toHaveLength(1);
      const original = tabs.forDock()[0];
      if (disconnect) {
        setConns([
          {
            ...conn("box", { ready: false, supportsKv: false }),
            generation: 2,
          },
        ]);
        await settle();
        expect(first.closed).toBe(true);
        expect(tabs()).toEqual([]);
        expect(tabs.forDock()).toEqual([original]);
      }
      setConns([{ ...conn("box"), generation: 2 }]);
      await settle();
      expect(first.closed).toBe(true);
      const second = watches.get("box")!;
      expect(second).not.toBe(first);
      first.live.clear();
      first.push();
      second.push(false);
      await settle();
      expect(tabs()).toEqual([]);
      expect(tabs.forDock()).toEqual([original]);
      expect(tabs.lastKnownRegistration("box", key)).toBe(true);
      second.push();
      await settle();
      expect(tabs.forDock()).toEqual([]);
      expect(tabs.lastKnownRegistration("box", key)).toBe(false);
      dispose();
    },
  );

  it("reopens a watch when a connection is replaced under the same name and generation", async () => {
    const { workspace, watches } = fakeWorkspace();
    const [conns, setConns] = createSignal([conn("box")]);
    const { tabs, dispose } = createRoot((dispose) => ({
      tabs: createOpenTabs(workspace as never, conns),
      dispose,
    }));
    await settle();
    const first = watches.get("box")!;
    first.live.set("tabs/aaaa1111", entry("editor:/src/a.rs", 10n));
    first.push();
    await settle();
    expect(tabs()).toHaveLength(1);
    const replacement = {};
    workspace.getConnection = () => replacement;
    setConns([conn("box")]);
    await settle();
    expect(first.closed).toBe(true);
    expect(tabs()).toEqual([]);
    const second = watches.get("box")!;
    second.push();
    await settle();
    expect(tabs.forDock()).toEqual([]);
    dispose();
  });

  it("closes the watch when its connection goes away", async () => {
    const { workspace, watches } = fakeWorkspace();
    const [conns, setConns] = createSignal([conn("box")]);
    const { tabs, dispose } = createRoot((dispose) => ({
      tabs: createOpenTabs(workspace as never, conns),
      dispose,
    }));
    await settle();

    watches
      .get("box")!
      .live.set("tabs/aaaa1111", entry("editor:/src/a.rs", 10n));
    watches.get("box")!.push();
    await settle();
    expect(tabs()).toHaveLength(1);

    setConns([]);
    await settle();
    expect(watches.get("box")!.closed).toBe(true);
    expect(tabs()).toEqual([]);
    expect(tabs.forDock()).toEqual([]);
    dispose();
  });

  it("closes every watch on dispose", async () => {
    const { workspace, watches } = fakeWorkspace();
    const dispose = createRoot((d) => {
      createOpenTabs(workspace as never, () => [conn("box"), conn("hub")]);
      return d;
    });
    await settle();
    expect(watches.size).toBe(2);

    dispose();
    expect([...watches.values()].every((w) => w.closed)).toBe(true);
  });
});
