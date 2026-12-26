import { afterEach, describe, expect, it, vi } from "vitest";

import {
  YAS_FAMILY_FS,
  YAS_FS_CLOSE,
  YAS_FS_LIMIT_MAX_CATALOG_ENTRIES,
  YAS_FS_LIMIT_MAX_ROOTS_PER_SESSION,
  YAS_FAMILY_GIT,
  YAS_FAMILY_LSP,
  YAS_KV_MAX_INLINE_BYTES,
  YasFsClient,
  YasFsCatalog,
  YasGitCatalog,
  YasGitRepository,
  YasGitWatchedQuery,
  YasGitClient,
  YasKvClient,
  YasKvNamespace,
  YasLspCatalog,
  YasLspClient,
  YasLspWorkspace,
  YAS_STATE_SNAPSHOT_BEGIN,
  YAS_STATE_SNAPSHOT_END,
  YasStateSubscription,
  type YasConnection,
  type YasFsOpenResult,
  type YasInvalidation,
  type YasStateBatch,
  type YasTransfer,
  transfersFor,
} from "../yas";

interface TestConnection {
  readonly connection: YasConnection;
  readonly invalidations: Set<(event: YasInvalidation) => void>;
  eventCount(family: number): number;
}

function testConnection(): TestConnection {
  const invalidations = new Set<(event: YasInvalidation) => void>();
  const events = new Map<string, Set<(event: never) => void>>();
  const connection = {
    options: { receiveMaxBuffered: 16n * 1024n * 1024n },
    family: vi.fn(() => ({ version: 1 })),
    onInvalidation: vi.fn((listener: (event: YasInvalidation) => void) => {
      invalidations.add(listener);
      return () => invalidations.delete(listener);
    }),
    onEvent: vi.fn(
      (family: number, kind: number, listener: (event: never) => void) => {
        const key = `${family}/${kind}`;
        const listeners = events.get(key) ?? new Set();
        listeners.add(listener);
        events.set(key, listeners);
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0) events.delete(key);
        };
      },
    ),
    request: vi.fn(async () => new Uint8Array()),
    transport: {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  } as unknown as YasConnection;
  return {
    connection,
    invalidations,
    eventCount: (family) =>
      [...events]
        .filter(([key]) => key.startsWith(`${family}/`))
        .reduce((count, [, listeners]) => count + listeners.size, 0),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("typed YAS family resource lifecycle", () => {
  const openDirectory = {
    flags: 0,
    source: { kind: "platform-path" as const, path: Uint8Array.of(47) },
  };
  const directory: YasFsOpenResult = {
    rootHandle: 9n,
    rootRevision: 1n,
    pathModel: 1,
    caseBehavior: 1,
    canonicalPath: Uint8Array.of(47),
    extensions: [],
  };

  it("keeps a shared FS root open until its last catalogue closes", async () => {
    const { connection } = testConnection();
    Object.assign(connection, {
      requestDecoded: vi.fn().mockResolvedValue(directory),
    });
    const sync = new YasFsClient(connection);
    const search = new YasFsClient(connection);
    const live = await sync.open(openDirectory);
    const temporary = await search.open(openDirectory);
    expect(temporary.catalog).not.toBe(live.catalog);
    await temporary.close();
    await temporary.close();
    expect(connection.request).not.toHaveBeenCalled();
    await live.close();
    expect(connection.request).toHaveBeenCalledExactlyOnceWith(
      YAS_FAMILY_FS,
      YAS_FS_CLOSE,
      expect.any(Uint8Array),
    );
    sync.dispose();
    search.dispose();
  });

  it.each(["same", "other", "failed"])(
    "defers the last FS CLOSE while a second OPEN is pending (%s root)",
    async (result) => {
      const { connection } = testConnection();
      const later = deferred<YasFsOpenResult>();
      Object.assign(connection, {
        requestDecoded: vi
          .fn()
          .mockResolvedValueOnce(directory)
          .mockReturnValueOnce(later.promise),
      });
      const client = new YasFsClient(connection);
      const first = await client.open(openDirectory);
      const second = client.open(openDirectory);
      await first.close();
      expect(connection.request).not.toHaveBeenCalled();
      if (result === "failed") {
        later.reject(new Error("open failed"));
        await expect(second).rejects.toThrow("open failed");
      } else {
        later.resolve(
          result === "same" ? directory : { ...directory, rootHandle: 10n },
        );
        const next = await second;
        expect(connection.request).toHaveBeenCalledTimes(
          result === "same" ? 0 : 1,
        );
        await next.close();
      }
      expect(connection.request).toHaveBeenCalledTimes(
        result === "other" ? 2 : 1,
      );
      client.dispose();
    },
  );

  function rootsWithLimit(limit: number) {
    const { connection, invalidations } = testConnection();
    const slow = deferred<YasFsOpenResult>();
    const send = vi
      .fn()
      .mockResolvedValueOnce(directory)
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValue({ ...directory, rootHandle: 11n });
    Object.assign(connection, {
      hello: {},
      family: () => ({
        version: 1,
        limits: [
          {
            tag: YAS_FS_LIMIT_MAX_ROOTS_PER_SESSION,
            value: Uint8Array.of(limit, 0, 0, 0),
          },
        ],
      }),
      requestDecoded: send,
    });
    const client = new YasFsClient(connection);
    const other = new YasFsClient(connection);
    return { connection, invalidations, client, other, slow, send };
  }

  async function overlappingOpens() {
    const harness = rootsWithLimit(2);
    const first = await harness.client.open(openDirectory);
    const pending = harness.client.open(openDirectory);
    await first.close();
    const queued = harness.other.open(openDirectory);
    return { ...harness, pending, queued };
  }

  it("drains deferred FS closes before overlapping opens exhaust the root limit", async () => {
    const { connection, client, other, slow, send, pending, queued } =
      await overlappingOpens();
    expect(send).toHaveBeenCalledTimes(2);
    expect(connection.request).not.toHaveBeenCalled();
    slow.resolve({ ...directory, rootHandle: 10n });
    const second = await pending;
    const third = await queued;
    expect(send).toHaveBeenCalledTimes(3);
    expect(
      vi.mocked(connection.request).mock.invocationCallOrder[0],
    ).toBeLessThan(send.mock.invocationCallOrder[2]!);
    await second.close();
    await third.close();
    expect(connection.request).toHaveBeenCalledTimes(3);
    client.dispose();
    other.dispose();
  });

  it("prevents later OPENs from bypassing queued callers when a deferred root is reclaimed", async () => {
    const { client, other, slow, send } = rootsWithLimit(3);
    const reclaim = deferred<YasFsOpenResult>();
    send.mockReturnValueOnce(reclaim.promise);
    const first = await client.open(openDirectory);
    const pending = client.open(openDirectory);
    const reopened = client.open(openDirectory);
    await first.close();
    const queued = other.open(openDirectory);
    reclaim.resolve(directory);
    const shared = await reopened;
    const later = client.open(openDirectory);
    expect(send).toHaveBeenCalledTimes(3);
    slow.resolve({ ...directory, rootHandle: 10n });
    const roots = await Promise.all([pending, queued, later]);
    await Promise.all([shared, ...roots].map((root) => root.close()));
    client.dispose();
    other.dispose();
  });

  it.each(["dispose", "reconnect"])(
    "drops an FS OPEN waiting for deferred closes on %s",
    async (reason) => {
      const {
        connection,
        invalidations,
        client,
        other,
        slow,
        send,
        pending,
        queued,
      } = await overlappingOpens();
      if (reason === "dispose") other.dispose();
      else {
        Object.assign(connection, { hello: {} });
        for (const invalidate of [...invalidations])
          invalidate({ error: new Error("lost session") });
      }
      await expect(queued).rejects.toThrow(/OPEN was queued/);
      expect(send).toHaveBeenCalledTimes(2);
      slow.resolve({ ...directory, rootHandle: 10n });
      if (reason === "dispose") await (await pending).close();
      else {
        await expect(pending).rejects.toThrow(/OPEN was pending/);
        expect(connection.request).not.toHaveBeenCalled();
        await (await other.open(openDirectory)).close();
        expect(connection.request).toHaveBeenCalledOnce();
      }
      client.dispose();
      other.dispose();
    },
  );

  it("self-closes a late FS OPEN and removes every FS-owned invalidation listener", async () => {
    const harness = testConnection();
    const opened = deferred<unknown>();
    Object.assign(harness.connection, {
      requestDecoded: vi.fn(async () => opened.promise),
    });
    const client = new YasFsClient(harness.connection);
    const pending = client.open(openDirectory);

    client.dispose();
    opened.resolve(directory);

    await expect(pending).rejects.toThrow(/OPEN was pending/);
    expect(harness.connection.request).toHaveBeenCalledOnce();
    // The shared Transfer manager retains one connection listener; the FS
    // client and the late root catalogue both removed theirs.
    expect(harness.invalidations).toHaveLength(1);
  });

  it("removes Git and LSP family event/invalidation callbacks on dispose", () => {
    const gitHarness = testConnection();
    const git = new YasGitClient(gitHarness.connection);
    expect(gitHarness.eventCount(YAS_FAMILY_GIT)).toBe(2);
    expect(gitHarness.invalidations.size).toBe(2);
    git.dispose();
    expect(gitHarness.eventCount(YAS_FAMILY_GIT)).toBe(0);
    expect(gitHarness.invalidations.size).toBe(1);

    const lspHarness = testConnection();
    const lsp = new YasLspClient(lspHarness.connection);
    expect(lspHarness.eventCount(YAS_FAMILY_LSP)).toBe(1);
    expect(lspHarness.invalidations.size).toBe(2);
    lsp.dispose();
    expect(lspHarness.eventCount(YAS_FAMILY_LSP)).toBe(0);
    expect(lspHarness.invalidations.size).toBe(1);
  });

  it.each([
    ["Git", YasGitCatalog],
    ["FS", YasFsCatalog],
    ["LSP", YasLspCatalog],
  ] as const)(
    "shares one %s WATCH when a listener calls watch during startup",
    async (_, Catalog) => {
      const { connection } = testConnection();
      const catalog = new Catalog(connection, 11n);
      const unwatch = vi.fn(async () => undefined);
      const watch = vi.spyOn(YasStateSubscription, "watch").mockResolvedValue({
        active: true,
        unwatch,
      } as unknown as YasStateSubscription);
      let nested: Promise<void> | undefined;
      let notifications = 0;
      catalog.subscribe(() => {
        // The first notification is from subscribe, the next from watch.
        if (++notifications === 2) nested = catalog.watch();
      });
      await catalog.watch();
      expect(nested).toBeDefined();
      await nested;
      await catalog.dispose();
      expect(watch).toHaveBeenCalledOnce();
      expect(unwatch).toHaveBeenCalledOnce();
    },
  );

  it("promptly cancels every catalogue WATCH and later self-unwatches its Result", async () => {
    const factories = [
      (connection: YasConnection) => new YasFsCatalog(connection, 5n),
      (connection: YasConnection) => new YasGitCatalog(connection, 6n),
      (connection: YasConnection) => new YasLspCatalog(connection, 7n),
    ];
    for (const makeCatalog of factories) {
      const harness = testConnection();
      const watched = deferred<YasStateSubscription>();
      const unwatch = vi.fn(async () => undefined);
      const spy = vi
        .spyOn(YasStateSubscription, "watch")
        .mockReturnValue(watched.promise);
      const catalog = makeCatalog(harness.connection);
      const pending = catalog.watch();
      const settlement = pending.then(
        () => "resolved" as const,
        () => "rejected" as const,
      );

      await catalog.dispose();
      const prompt = await Promise.race([
        settlement,
        new Promise<"tick">((resolve) => setTimeout(() => resolve("tick"), 0)),
      ]);
      expect(prompt).toBe("rejected");
      expect(harness.invalidations.size).toBe(0);

      watched.resolve({
        active: true,
        unwatch,
      } as unknown as YasStateSubscription);
      await vi.waitFor(() => expect(unwatch).toHaveBeenCalledOnce());
      spy.mockRestore();
    }
  });

  it.each([
    ["Git", YasGitCatalog],
    ["FS", YasFsCatalog],
    ["LSP", YasLspCatalog],
  ] as const)(
    "ignores a cancelled %s snapshot interleaved with its replacement",
    async (family, Catalog) => {
      const { connection } = testConnection();
      Object.assign(connection, {
        family: () => ({
          version: 1,
          limits: [
            {
              tag: YAS_FS_LIMIT_MAX_CATALOG_ENTRIES,
              value: Uint8Array.of(10, 0, 0, 0),
            },
          ],
        }),
      });
      const catalog = new Catalog(connection, 11n);
      const late = deferred<YasStateSubscription>();
      const released = deferred<void>();
      const unwatch = vi.fn(() => released.promise);
      const spy = vi
        .spyOn(YasStateSubscription, "watch")
        .mockReturnValueOnce(late.promise)
        .mockResolvedValueOnce({
          active: true,
          unwatch,
        } as unknown as YasStateSubscription);
      const old = catalog.watch();
      const closing = catalog.unwatch();
      const next = catalog.firstSnapshot();
      await closing;
      await expect(old).rejects.toThrow(/cancelled/);
      if (family === "LSP") {
        expect(spy).toHaveBeenCalledOnce();
      } else {
        expect(spy).toHaveBeenCalledTimes(2);
        expect(spy.mock.calls[0]![6].startupSignal?.aborted).toBe(true);
        expect(spy.mock.calls[1]![6].startupSignal?.aborted).toBe(false);
      }
      const push = (index: number, phase: number) => {
        const revision = BigInt(index + 1);
        spy.mock.calls[index]![7]({
          phase,
          flags: 0,
          fromRevision: phase === YAS_STATE_SNAPSHOT_BEGIN ? 0n : revision,
          toRevision: revision,
          records: [],
        });
      };

      // The old Result can beat CANCEL, followed by a snapshot in the
      // same stream read before the client can send UNWATCH.
      if (family !== "LSP") push(1, YAS_STATE_SNAPSHOT_BEGIN);
      late.resolve({
        active: true,
        unwatch,
      } as unknown as YasStateSubscription);
      push(0, YAS_STATE_SNAPSHOT_BEGIN);
      push(0, YAS_STATE_SNAPSHOT_END);
      expect(catalog.snapshot.revision).toBe(0n);
      if (family === "LSP") {
        // A second LSP WATCH receives BUSY until the first is released.
        await vi.waitFor(() => expect(unwatch).toHaveBeenCalledOnce());
        expect(spy).toHaveBeenCalledOnce();
      }
      released.resolve();
      if (family === "LSP") {
        await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
        push(1, YAS_STATE_SNAPSHOT_BEGIN);
      }
      push(1, YAS_STATE_SNAPSHOT_END);
      expect((await next).revision).toBe(2n);
      expect(unwatch).toHaveBeenCalledOnce();
      await catalog.dispose();
      expect(unwatch).toHaveBeenCalledTimes(2);
    },
  );

  it("skips a cancelled LSP replacement queued behind UNWATCH", async () => {
    const { connection } = testConnection();
    const catalog = new YasLspCatalog(connection, 11n);
    const released = deferred<void>();
    const spy = vi.spyOn(YasStateSubscription, "watch").mockResolvedValue({
      active: true,
      unwatch: () => released.promise,
    } as unknown as YasStateSubscription);
    await catalog.watch();
    const closing = catalog.unwatch();
    const queued = catalog.watch();
    await catalog.unwatch();
    await expect(queued).rejects.toThrow(/cancelled/);
    const next = catalog.watch();
    expect(spy).toHaveBeenCalledOnce();
    released.resolve();
    await closing;
    await next;
    expect(spy).toHaveBeenCalledTimes(2);
    await catalog.dispose();
  });

  it("promptly rejects every first-snapshot wait after WATCH is active", async () => {
    const factories = [
      (connection: YasConnection) => new YasFsCatalog(connection, 15n),
      (connection: YasConnection) => new YasGitCatalog(connection, 16n),
      (connection: YasConnection) => new YasLspCatalog(connection, 17n),
    ];
    for (const makeCatalog of factories) {
      const harness = testConnection();
      const unwatch = vi.fn(async () => undefined);
      const spy = vi.spyOn(YasStateSubscription, "watch").mockResolvedValue({
        active: true,
        unwatch,
      } as unknown as YasStateSubscription);
      const catalog = makeCatalog(harness.connection);
      const pending = catalog.firstSnapshot();
      const settlement = pending.then(
        () => "resolved" as const,
        () => "rejected" as const,
      );
      await vi.waitFor(() => expect(spy).toHaveBeenCalledOnce());
      await Promise.resolve();

      await catalog.dispose();
      const prompt = await Promise.race([
        settlement,
        new Promise<"tick">((resolve) => setTimeout(() => resolve("tick"), 0)),
      ]);

      expect(prompt).toBe("rejected");
      expect(unwatch).toHaveBeenCalledOnce();
      spy.mockRestore();
    }
  });

  it("isolates throwing catalogue subscribers and still sends UNWATCH", async () => {
    vi.stubGlobal("reportError", vi.fn());
    const factories = [
      (connection: YasConnection) => new YasFsCatalog(connection, 25n),
      (connection: YasConnection) => new YasGitCatalog(connection, 26n),
      (connection: YasConnection) => new YasLspCatalog(connection, 27n),
    ];
    for (const makeCatalog of factories) {
      const harness = testConnection();
      const unwatch = vi.fn(async () => undefined);
      const spy = vi.spyOn(YasStateSubscription, "watch").mockResolvedValue({
        active: true,
        unwatch,
      } as unknown as YasStateSubscription);
      const catalog = makeCatalog(harness.connection);
      await catalog.watch();
      const sibling = vi.fn();
      catalog.subscribe(() => {
        throw new Error("subscriber failed");
      });
      catalog.subscribe(sibling);
      sibling.mockClear();

      await catalog.unwatch();

      expect(sibling).toHaveBeenCalledOnce();
      expect(unwatch).toHaveBeenCalledOnce();
      await catalog.dispose();
      spy.mockRestore();
    }
  });

  it("sends Git and LSP CLOSE despite throwing close listeners", async () => {
    vi.stubGlobal("reportError", vi.fn());
    const gitHarness = testConnection();
    const gitClient = {
      connection: gitHarness.connection,
      release: vi.fn(),
    } as unknown as YasGitClient;
    const repository = new YasGitRepository(gitClient, {
      repositoryHandle: 51n,
      repositoryRevision: 1n,
      objectAlgorithm: 1,
      repositoryFlags: 0,
      canonicalWorktreePath: new Uint8Array([47]),
      canonicalGitDir: new Uint8Array([47]),
      extensions: [],
    });
    repository.onClosed(() => {
      throw new Error("Git close listener failed");
    });

    await repository.close();
    expect(gitHarness.connection.request).toHaveBeenCalledOnce();

    const lspHarness = testConnection();
    const lspClient = {
      connection: lspHarness.connection,
      releaseWorkspace: vi.fn(),
    } as unknown as YasLspClient;
    const workspace = new YasLspWorkspace(lspClient, {
      workspaceHandle: 52n,
      workspaceRevision: 1n,
      positionEncoding: 1,
      backendCount: 1,
      capabilities: 0n,
      canonicalRoot: new Uint8Array([47]),
      extensions: [],
    });
    workspace.onClosed(() => {
      throw new Error("LSP close listener failed");
    });

    await workspace.close();
    expect(lspHarness.connection.request).toHaveBeenCalledOnce();
  });

  it("promptly rejects a pending Git WATCH QUERY and self-closes its late Result", async () => {
    const harness = testConnection();
    const late = deferred<YasGitWatchedQuery>();
    const close = vi.fn(async () => undefined);
    vi.spyOn(YasGitWatchedQuery, "open").mockReturnValue(late.promise);
    const client = {
      connection: harness.connection,
      release: vi.fn(),
    } as unknown as YasGitClient;
    const repository = new YasGitRepository(client, {
      repositoryHandle: 31n,
      repositoryRevision: 1n,
      objectAlgorithm: 1,
      repositoryFlags: 0,
      canonicalWorktreePath: new Uint8Array([47]),
      canonicalGitDir: new Uint8Array([47]),
      extensions: [],
    });
    const pending = repository.watchQuery(
      { kind: "resolve", spec: new Uint8Array() },
      () => undefined,
    );
    const settlement = pending.then(
      () => "resolved" as const,
      () => "rejected" as const,
    );

    repository.invalidate();
    const prompt = await Promise.race([
      settlement,
      new Promise<"tick">((resolve) => setTimeout(() => resolve("tick"), 0)),
    ]);
    expect(prompt).toBe("rejected");

    late.resolve({ close } as unknown as YasGitWatchedQuery);
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  });

  it.each(["hash", "stage", "write", "completion"])(
    "stops a staged KV PUT on invalidation during %s",
    async (phase) => {
      const { connection, invalidations } = testConnection();
      const invalidate = (when: string) => {
        if (phase !== when) return;
        for (const listener of invalidations)
          listener({ error: new Error("disconnected") });
      };
      const bytes = new Uint8Array(YAS_KV_MAX_INLINE_BYTES + 1);
      const hash = new Uint8Array(32);
      const client = new YasKvClient(connection, async () => {
        invalidate("hash");
        return hash;
      });
      const requestDecoded = vi
        .fn()
        .mockResolvedValueOnce({
          namespaceHandle: 41n,
          storeRevision: 1n,
          extensions: [],
        })
        .mockImplementationOnce(async () => {
          invalidate("stage");
          return {
            byteLength: BigInt(bytes.length),
            contentHash: hash,
            stagingHandle: 8n,
            descriptor: {},
          };
        })
        .mockResolvedValue({ status: 0, modificationRevision: 2n });
      Object.assign(connection, { requestDecoded });
      const namespace = await client.open();
      const closeWrite = vi.fn(() => invalidate("completion"));
      const accept = vi
        .spyOn(transfersFor(connection), "acceptServerUploadDescriptor")
        .mockReturnValue({
          write: async () => invalidate("write"),
          closeWrite,
          closed: Promise.resolve(),
          reset: vi.fn(),
        } as unknown as YasTransfer);

      await expect(
        namespace.put(new TextEncoder().encode("tabs/1"), bytes),
      ).rejects.toThrow("KV namespace is closed");
      expect(requestDecoded).toHaveBeenCalledTimes(phase === "hash" ? 1 : 2);
      expect(accept).toHaveBeenCalledTimes(
        phase === "write" || phase === "completion" ? 1 : 0,
      );
      expect(closeWrite).toHaveBeenCalledTimes(phase === "completion" ? 1 : 0);
      client.dispose();
    },
  );

  it("promptly rejects a pending KV WATCH and self-unwatches its late Result", async () => {
    const harness = testConnection();
    const late = deferred<YasStateSubscription>();
    const unwatch = vi.fn(async () => undefined);
    vi.spyOn(YasStateSubscription, "watch").mockReturnValue(late.promise);
    const client = {
      connection: harness.connection,
      hashBytes: vi.fn(async () => new Uint8Array(32)),
      release: vi.fn(),
    } as unknown as YasKvClient;
    const namespace = new YasKvNamespace(client, new Uint8Array(), {
      namespaceHandle: 41n,
      storeRevision: 1n,
      extensions: [],
    });
    const pending = namespace.watch(() => undefined);
    const settlement = pending.then(
      () => "resolved" as const,
      () => "rejected" as const,
    );

    await namespace.close();
    const prompt = await Promise.race([
      settlement,
      new Promise<"tick">((resolve) => setTimeout(() => resolve("tick"), 0)),
    ]);
    expect(prompt).toBe("rejected");

    late.resolve({ active: true, unwatch } as unknown as YasStateSubscription);
    await vi.waitFor(() => expect(unwatch).toHaveBeenCalledOnce());
  });

  it("suppresses KV State delivery after namespace close", async () => {
    const harness = testConnection();
    let deliver!: (batch: YasStateBatch) => void;
    const unwatch = vi.fn(async () => undefined);
    vi.spyOn(YasStateSubscription, "watch").mockImplementation(
      async (...args) => {
        deliver = args[7];
        return {
          active: true,
          unwatch,
        } as unknown as YasStateSubscription;
      },
    );
    const client = {
      connection: harness.connection,
      hashBytes: vi.fn(async () => new Uint8Array(32)),
      release: vi.fn(),
    } as unknown as YasKvClient;
    const namespace = new YasKvNamespace(client, new Uint8Array(), {
      namespaceHandle: 5n,
      storeRevision: 1n,
      extensions: [],
    });
    const onUpdate = vi.fn();

    await namespace.watch(onUpdate);
    await namespace.close();
    deliver({
      phase: 4,
      flags: 0,
      fromRevision: 1n,
      toRevision: 2n,
      records: [],
    });

    expect(onUpdate).not.toHaveBeenCalled();
    expect(namespace.storeRevision).toBe(1n);
    expect(unwatch).toHaveBeenCalledOnce();
  });
});
