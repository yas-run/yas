import { describe, expect, it, vi } from "vitest";

import {
  GIT_DIFF_RENAMES,
  GIT_DIFF_UNTRACKED,
  GIT_ENDPOINT_COMMIT,
  GIT_ENDPOINT_INDEX,
  GIT_ENDPOINT_MERGE_BASE,
  GIT_ENDPOINT_WORKTREE,
  GIT_LOG_FOLLOW,
  GIT_LOG_FULL_MESSAGE,
  GIT_OID_NONE,
  GIT_PATCH_STRUCTURED,
  GIT_PATCH_TRUNCATED,
  GIT_STATUS_BUDGET,
  GIT_STATUS_CONFLICT,
  GIT_STATUS_OK,
} from "../gitModel";
import {
  isTransientGitWatchStartError,
  encodeFsPath,
  encodeGitQueryCursor,
  decodeGitQueryRecord,
  encodeGitQueryRecord,
  YasCursor,
  YasProtocolError,
  YasNativeWorkspaceGit,
  YasResultError,
  YAS_GIT_DIFF_ADDED,
  YAS_GIT_DIFF_MODIFIED,
  YAS_GIT_DIFF_RENAMED,
  YAS_GIT_ENTITY_STATUS,
  YAS_GIT_MAX_QUERY_BYTES,
  YAS_GIT_MAX_QUERY_RECORDS,
  YAS_GIT_QUERY_PAGE_MORE,
  YAS_GIT_WATCH_STATUS_UNTRACKED,
  YAS_GIT_WORKTREE_STATUS_IGNORED,
  YAS_STATUS_INVALID,
  YAS_STATUS_OK,
  YAS_STATUS_RESOURCE_EXHAUSTED,
  YAS_STATUS_UNAVAILABLE,
  type YasConnection,
  type YasGitEntityRecord,
  type YasGitPatchRowRecord,
  type YasGitPatchRowFragmentRecord,
  type YasGitQueryCursor,
  type YasGitQueryPage,
  type YasGitQueryRecord,
  type YasGitRepository,
  type YasGitWatchedQuery,
  type YasNativeGitLogPage,
} from "../yas";

function connection(): YasConnection {
  return {
    onInvalidation: vi.fn(() => () => undefined),
  } as unknown as YasConnection;
}

function nativeRepository(): YasGitRepository {
  return {
    handle: 0xf000_0000_0000_0001n,
    opened: {
      repositoryHandle: 0xf000_0000_0000_0001n,
      repositoryRevision: 1n,
      objectAlgorithm: 1,
      repositoryFlags: 0,
      canonicalWorktreePath: new TextEncoder().encode("/repo"),
      canonicalGitDir: new TextEncoder().encode("/repo/.git"),
      extensions: [],
    },
    onClosed: vi.fn(() => () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as YasGitRepository;
}

function ignoredStatusEntity(path: string): YasGitEntityRecord {
  return {
    entityKind: YAS_GIT_ENTITY_STATUS,
    key: encodeFsPath({
      components: [new TextEncoder().encode(path)],
    }),
    revision: 1n,
    body: {
      kind: "status",
      indexStatus: YAS_GIT_WORKTREE_STATUS_IGNORED,
      worktreeStatus: YAS_GIT_WORKTREE_STATUS_IGNORED,
      flags: 0,
    },
    extensions: [],
  };
}

describe("YasNativeWorkspaceGit lifecycle", () => {
  it("drains a discovery result that won the race with cancellation", async () => {
    const records = vi.fn(async () => []);
    const discover = vi.fn(async () => ({
      flags: 0,
      nextCursor: { kind: "start" as const },
      totalHint: 0n,
      records,
    }));
    const workspace = new YasNativeWorkspaceGit(connection(), {
      terminalHandle: () => undefined,
      client: { open: vi.fn(), discover },
    });
    const controller = new AbortController();
    const onPage = vi.fn();
    const pending = workspace.discoverRepos("/repo", {
      signal: controller.signal,
      onPage,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ cancelled: true });
    expect(records).toHaveBeenCalledOnce();
    expect(discover).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ signal: controller.signal }),
    );
    expect(onPage).not.toHaveBeenCalled();
  });

  it("retries only transient watched-query admission failures", () => {
    const result = (status: number) =>
      new YasResultError(status, new Uint8Array());

    expect(
      isTransientGitWatchStartError(result(YAS_STATUS_RESOURCE_EXHAUSTED)),
    ).toBe(true);
    expect(isTransientGitWatchStartError(result(YAS_STATUS_UNAVAILABLE))).toBe(
      true,
    );
    expect(isTransientGitWatchStartError(result(YAS_STATUS_INVALID))).toBe(
      false,
    );
  });

  it.each([0, YAS_GIT_QUERY_PAGE_MORE])(
    "rejects discovery when a page callback disposes the workspace (flags %i)",
    async (flags) => {
      const discover = vi.fn(async () => ({
        flags,
        nextCursor: flags
          ? { kind: "platform-path" as const, path: Uint8Array.of(97) }
          : { kind: "start" as const },
        totalHint: 0n,
        records: async () => [],
      }));
      const workspace = new YasNativeWorkspaceGit(connection(), {
        terminalHandle: () => undefined,
        client: { open: vi.fn(), discover },
      });
      await expect(
        workspace.discoverRepos("/repo", { onPage: () => workspace.dispose() }),
      ).rejects.toThrow(/changed while discovery was pending/);
      expect(discover).toHaveBeenCalledOnce();
    },
  );

  it("honors cancellation from the last discovery page callback", async () => {
    const controller = new AbortController();
    const workspace = new YasNativeWorkspaceGit(connection(), {
      terminalHandle: () => undefined,
      client: {
        open: vi.fn(),
        discover: async () => ({
          flags: 0,
          nextCursor: { kind: "start" },
          totalHint: 0n,
          records: async () => [],
        }),
      },
    });
    await expect(
      workspace.discoverRepos("/repo", {
        signal: controller.signal,
        onPage: () => controller.abort(),
      }),
    ).rejects.toMatchObject({ cancelled: true });
  });

  it("does not return a closed repository when the initial snapshot disposes the workspace", async () => {
    const native = Object.assign(nativeRepository(), {
      list: vi.fn(async () => ({ revision: 1n, entities: [] })),
      catalog: { subscribe: vi.fn(() => () => undefined) },
    });
    const workspace = new YasNativeWorkspaceGit(connection(), {
      terminalHandle: () => undefined,
      client: { open: async () => native, discover: vi.fn() },
    });
    await expect(
      workspace.openRepo("/repo", {
        watch: true,
        onState: () => workspace.dispose(),
      }),
    ).rejects.toThrow(/OPEN was pending/);
    expect(native.catalog.subscribe).not.toHaveBeenCalled();
    expect(native.close).toHaveBeenCalledOnce();
  });

  it("selects status on the server and filters unrequested classes client-side", async () => {
    const list = vi.fn(async () => ({
      revision: 1n,
      entities: [ignoredStatusEntity("ignored")],
    }));
    const native = Object.assign(nativeRepository(), {
      list,
      catalog: {
        subscribe: vi.fn(() => () => undefined),
      },
    });
    const workspace = new YasNativeWorkspaceGit(connection(), {
      terminalHandle: () => undefined,
      client: {
        open: vi.fn(async () => native),
        discover: vi.fn(),
      },
    });

    const handle = await workspace.openRepo("/repo", {
      status: true,
      untracked: true,
    });

    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({
        statusSelection: YAS_GIT_WATCH_STATUS_UNTRACKED,
      }),
    );
    // An old server that ignored the selection extension can still send
    // ignored records; the client drops them rather than surfacing them.
    expect(handle.state.status.map(({ path }) => path)).toEqual([]);
  });

  it("includes ignored status when requested", async () => {
    const list = vi.fn(async () => ({
      revision: 1n,
      entities: [ignoredStatusEntity("ignored")],
    }));
    const native = Object.assign(nativeRepository(), {
      list,
      catalog: {
        subscribe: vi.fn(() => () => undefined),
      },
    });
    const workspace = new YasNativeWorkspaceGit(connection(), {
      terminalHandle: () => undefined,
      client: {
        open: vi.fn(async () => native),
        discover: vi.fn(),
      },
    });

    const handle = await workspace.openRepo("/repo", {
      status: true,
      untracked: true,
      ignored: true,
    });

    expect(handle.state.status.map(({ path }) => path)).toEqual(["ignored"]);
  });

  it("closes active repositories on facade disposal", async () => {
    vi.stubGlobal("reportError", vi.fn());
    const native = nativeRepository();
    const workspace = new YasNativeWorkspaceGit(connection(), {
      terminalHandle: () => undefined,
      client: {
        open: vi.fn(async () => native),
        discover: vi.fn(),
      },
    });
    await workspace.openRepo("/repo", {
      onClosed: () => {
        throw new Error("close callback failed");
      },
    });

    workspace.dispose();
    await Promise.resolve();

    expect(native.close).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("self-closes a repository returned after permanent disposal", async () => {
    let resolveOpen!: (repository: YasGitRepository) => void;
    const pendingOpen = new Promise<YasGitRepository>((resolve) => {
      resolveOpen = resolve;
    });
    const native = nativeRepository();
    const workspace = new YasNativeWorkspaceGit(connection(), {
      terminalHandle: () => undefined,
      client: {
        open: vi.fn(() => pendingOpen),
        discover: vi.fn(),
      },
    });

    const pending = workspace.openRepo("/repo");
    workspace.dispose();
    resolveOpen(native);

    await expect(pending).rejects.toThrow(/OPEN was pending/);
    expect(native.close).toHaveBeenCalledOnce();
  });

  it("does not notify state subscribers again after onState disposes reentrantly", async () => {
    let deliver!: (snapshot: {
      revision: bigint;
      entities: readonly never[];
    }) => void;
    const native = nativeRepository();
    Object.assign(native, {
      list: vi.fn(async () => ({ revision: 1n, entities: [] })),
      catalog: {
        subscribe: vi.fn((listener) => {
          deliver = listener;
          return () => undefined;
        }),
      },
    });
    const workspace = new YasNativeWorkspaceGit(connection(), {
      terminalHandle: () => undefined,
      client: {
        open: vi.fn(async () => native),
        discover: vi.fn(),
      },
    });
    let handle: Awaited<ReturnType<typeof workspace.openRepo>> | undefined;
    handle = await workspace.openRepo("/repo", {
      watch: true,
      onState: () => {
        if (handle) workspace.dispose();
      },
    });
    const subscriber = vi.fn();
    handle.subscribe(subscriber);

    deliver({ revision: 2n, entities: [] });

    // One notification belongs to close(); applySnapshot must not emit again.
    expect(subscriber).toHaveBeenCalledOnce();
    expect(native.close).toHaveBeenCalledOnce();
  });
});

describe("YasNativeWorkspaceGit log pagination", () => {
  async function logHarness(cursor: YasGitQueryCursor) {
    const page: YasGitQueryPage = {
      nextCursor: cursor,
      flags: YAS_GIT_QUERY_PAGE_MORE,
      totalHint: 0n,
      records: async () => [],
    };
    const query = vi.fn<YasGitRepository["query"]>().mockResolvedValue(page);
    const watchQuery = vi
      .fn<YasGitRepository["watchQuery"]>()
      .mockImplementation(async (_, deliver) => {
        deliver({ page, status: YAS_STATUS_OK, detail: "" });
        return { close: async () => {} } as YasGitWatchedQuery;
      });
    const native = Object.assign(nativeRepository(), { query, watchQuery });
    const workspace = new YasNativeWorkspaceGit(connection(), {
      terminalHandle: () => undefined,
      client: { open: async () => native, discover: vi.fn() },
    });
    const repo = await workspace.openRepo("/repo");
    return { workspace, repo, query, watchQuery };
  }

  it("retries a large subject with the full LOG window only once", async () => {
    const cursor = { kind: "log-token", token: 4n } as const;
    const { workspace, repo, query } = await logHarness(cursor);
    const exhausted = new YasResultError(
      YAS_STATUS_RESOURCE_EXHAUSTED,
      new Uint8Array(),
    );
    query.mockRejectedValueOnce(exhausted);
    const page = await repo.log({ limit: 1 });
    expect(page.nextCursor).toMatchObject(cursor);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][1]?.initialReceiveCredit).toBeLessThan(
      BigInt(YAS_GIT_MAX_QUERY_BYTES),
    );
    expect(query.mock.calls[1][1]?.initialReceiveCredit).toBe(
      BigInt(YAS_GIT_MAX_QUERY_BYTES),
    );
    query.mockRejectedValue(exhausted);
    await expect(
      repo.log({ limit: 1 }, { cursor: page.nextCursor }),
    ).rejects.toMatchObject({ status: GIT_STATUS_BUDGET });
    expect(query).toHaveBeenCalledTimes(4);
    expect(query.mock.calls[2][1]?.cursor).toEqual(
      query.mock.calls[3][1]?.cursor,
    );
    workspace.dispose();
  });

  it("loads an oversized watched page over QUERY and keeps the watch active", async () => {
    const cursor = { kind: "log-token", token: 4n } as const;
    const { workspace, repo, query, watchQuery } = await logHarness(cursor);
    const oversized = {
      status: YAS_STATUS_RESOURCE_EXHAUSTED,
      detail: "too large",
    };
    watchQuery.mockImplementationOnce(async (_, deliver) => {
      deliver(oversized);
      return { close: async () => {} } as YasGitWatchedQuery;
    });
    const update = vi.fn<(page: YasNativeGitLogPage) => void>();
    const subscription = repo.watchLog(
      "base..topic",
      { flags: GIT_LOG_FOLLOW, path: "new.rs", limit: 1 },
      update,
    );
    await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0][0]).toMatchObject({
      status: GIT_STATUS_OK,
      nextCursor: { ...cursor, watchSpec: "base..topic" },
    });
    expect(query.mock.calls[0][0]).toEqual(watchQuery.mock.calls[0][0]);
    expect(query.mock.calls[0][1]).toMatchObject({
      initialReceiveCredit: BigInt(YAS_GIT_MAX_QUERY_BYTES),
      maxRecords: 1,
    });
    const deliver = watchQuery.mock.calls[0][1];
    query.mockRejectedValueOnce(
      new YasResultError(YAS_STATUS_RESOURCE_EXHAUSTED, new Uint8Array()),
    );
    deliver(oversized);
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1][0].status).toBe(GIT_STATUS_BUDGET);
    expect(query).toHaveBeenCalledTimes(2);
    query.mockImplementationOnce(() => new Promise(() => {}));
    deliver(oversized);
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(3));
    deliver({ status: YAS_STATUS_INVALID, detail: "new update" });
    expect(query.mock.calls[2][1]?.signal?.aborted).toBe(true);
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(3));
    expect(update.mock.calls[2][0].updateRevision).toBe(3n);
    query.mockImplementationOnce(() => new Promise(() => {}));
    deliver(oversized);
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(4));
    subscription.close();
    expect(query.mock.calls[3][1]?.signal?.aborted).toBe(true);
    expect(watchQuery).toHaveBeenCalledOnce();
    workspace.dispose();
  });

  it("preserves the original LOG body across consecutive tokens", async () => {
    const cursor = { kind: "log-token", token: 4n } as const;
    const { workspace, repo, query, watchQuery } = await logHarness(cursor);
    const request = { flags: GIT_LOG_FOLLOW, path: "new.rs" };
    for (const spec of ["HEAD", "base..topic"]) {
      const watched = await new Promise<YasNativeGitLogPage>((resolve) =>
        repo.watchLog(spec, request, resolve),
      );
      expect(watched.frontier).toEqual([]);
      expect(watched.nextCursor).toMatchObject({ ...cursor, watchSpec: spec });
      query.mockClear();
      const older = await repo.log(request, { cursor: watched.nextCursor });
      await repo.log(request, { cursor: older.nextCursor });
      for (const [body, options] of query.mock.calls) {
        expect(body).toEqual(watchQuery.mock.calls.at(-1)![0]);
        expect(encodeGitQueryCursor(options!.cursor!)).toEqual(
          encodeGitQueryCursor(cursor),
        );
      }
    }

    // A stateless continuation can widen into a token. The next request
    // needs those earlier endpoints even though the new frontier is empty.
    const tips = [new Uint8Array(32).fill(1)];
    const hides = [new Uint8Array(32).fill(2)];
    const page = await repo.log({ ...request, tips, hides });
    const original = query.mock.calls.at(-1)![0];
    await repo.log(request, { cursor: page.nextCursor });
    expect(query.mock.calls.at(-1)![0]).toEqual(original);
    workspace.dispose();
  });

  it("replays the raw historical name and exclusions from watched log pages", async () => {
    const oid = new Uint8Array(32).fill(1);
    const cursor = {
      kind: "log-frontier",
      objects: [{ algorithm: 1, bytes: oid }],
      followPath: { components: [Uint8Array.of(0xff)] },
    } as const;
    const { workspace, repo, query, watchQuery } = await logHarness(cursor);
    const request = { flags: GIT_LOG_FOLLOW, path: "new.rs" };
    const head = await new Promise<YasNativeGitLogPage>((resolve) =>
      repo.watchLog("HEAD", request, resolve),
    );
    expect(head.nextCursor).toEqual(cursor);
    const next = await repo.log(request, { cursor: head.nextCursor });
    expect(query.mock.calls[0][1]?.cursor).toEqual(cursor);
    for (const body of [watchQuery.mock.calls[0][0], query.mock.calls[0][0]])
      expect(body).toMatchObject({
        kind: "log",
        flags: GIT_LOG_FOLLOW,
        path: { components: [new TextEncoder().encode(request.path)] },
      });
    expect(next.nextCursor).toEqual(cursor);
    expect(next.frontier).toEqual([oid]);

    for (const spec of ["base..topic", "base...topic", "topic ^base"]) {
      const watched = await new Promise<YasNativeGitLogPage>((resolve) =>
        repo.watchLog(spec, request, resolve),
      );
      query.mockClear();
      const older = await repo.log(request, { cursor: watched.nextCursor });
      await repo.log(request, { cursor: older.nextCursor });
      for (const [body, options] of query.mock.calls) {
        expect(body).toEqual(watchQuery.mock.calls.at(-1)![0]);
        expect(encodeGitQueryCursor(options!.cursor!)).toEqual(
          encodeGitQueryCursor(cursor),
        );
      }
      const base = new Uint8Array(32).fill(2);
      const resolved = await repo.log(
        { ...request, tips: watched.frontier, hides: [base] },
        { cursor: watched.nextCursor },
      );
      expect(query.mock.calls.at(-1)![0]).toMatchObject({
        spec: new TextEncoder().encode(""),
        tips: [{ algorithm: 1, bytes: oid }],
        hides: [{ algorithm: 1, bytes: base }],
      });
      expect(resolved.nextCursor).toEqual(cursor);
    }
    workspace.dispose();
  });
});

describe("YasNativeWorkspaceGit structured patch pagination", () => {
  const left = {
    kind: GIT_ENDPOINT_MERGE_BASE,
    oid: new Uint8Array(32).fill(1),
  };
  const right = { kind: GIT_ENDPOINT_COMMIT, oid: new Uint8Array(32).fill(2) };
  const base = {
    kind: "patch-base",
    object: { algorithm: 1, bytes: new Uint8Array(32).fill(3) },
  } as const;
  const file = {
    kind: "patch-file",
    status: YAS_GIT_DIFF_ADDED,
    flags: 0,
    similarityPercent: 0,
    newPath: { components: [Uint8Array.of(0x61, 0xff)] },
  } as const;
  const row = (newLine: number): YasGitPatchRowRecord => ({
    kind: "patch-row",
    oldLine: 0,
    newLine,
    oldText: new Uint8Array(),
    newText: new TextEncoder().encode(`line ${newLine}\n`),
    oldSpans: [],
    newSpans: [],
  });

  function page(
    records: YasGitQueryRecord[],
    nextCursor: YasGitQueryCursor = { kind: "start" },
  ): YasGitQueryPage {
    return {
      records: async () => records,
      totalHint: 0n,
      nextCursor,
      flags: nextCursor.kind === "start" ? 0 : YAS_GIT_QUERY_PAGE_MORE,
    };
  }

  const cursor = { kind: "patch", path: file.newPath } as const;
  const secondFile = {
    ...file,
    newPath: { components: [Uint8Array.of(0x62)] },
  };
  const samplePages = [
    page([base, file, row(1)], { ...cursor, position: 1n }),
    page([base, file, row(2)], { ...cursor, position: 0n }),
    page([base, secondFile, row(1)]),
  ];

  async function openPatchRepo(pages = samplePages) {
    const query = vi.fn<YasGitRepository["query"]>();
    for (const response of pages) query.mockResolvedValueOnce(response);
    const native = Object.assign(nativeRepository(), { query });
    const workspace = new YasNativeWorkspaceGit(connection(), {
      terminalHandle: () => undefined,
      client: { open: async () => native, discover: vi.fn() },
    });
    return { handle: await workspace.openRepo("/repo"), query };
  }

  it("allows a full commit message to use a whole MESSAGE window even with limit 1", async () => {
    const { handle, query } = await openPatchRepo([page([]), page([])]);
    await handle.log({ limit: 1, flags: GIT_LOG_FULL_MESSAGE });
    await handle.log({ limit: 1 });
    expect(query.mock.calls[0][1]?.initialReceiveCredit).toBe(
      BigInt(YAS_GIT_MAX_QUERY_BYTES),
    );
    expect(query.mock.calls[1][1]?.initialReceiveCredit).toBeLessThan(
      BigInt(YAS_GIT_MAX_QUERY_BYTES),
    );
  });

  it("only reserves the requested page size for small structured patches", async () => {
    const { handle, query } = await openPatchRepo([page([file, row(1)])]);
    await handle.patch(left, right, { maxLen: 4096 });
    expect(query.mock.calls[0][1]?.initialReceiveCredit).toBe(4096n);
  });

  it("resumes with raw path bytes and merges only repeated headers", async () => {
    const { handle, query } = await openPatchRepo();
    const patch = await handle.patch(left, right);

    // The display path loses the invalid UTF-8 byte. Both resume requests
    // must use the original bytes, including the end-of-file cursor.
    expect(query.mock.calls.map(([, options]) => options?.cursor)).toEqual([
      undefined,
      { kind: "patch", path: file.newPath, position: 1n },
      { kind: "patch", path: file.newPath, position: 0n },
    ]);
    expect(query.mock.calls[0][1]).toMatchObject({
      maxRecords: YAS_GIT_MAX_QUERY_RECORDS,
    });
    // Small diffs must leave room in the budget for terminals.
    expect(
      query.mock.calls.map(([, options]) => options?.initialReceiveCredit),
    ).toEqual([128n * 1024n, 256n * 1024n, 512n * 1024n]);
    expect(patch.flags).toBe(GIT_PATCH_STRUCTURED);
    expect(patch.records).toMatchObject([
      { kind: "base", oid: base.object.bytes },
      { kind: "file", newPath: "a\ufffd" },
      { kind: "row", newLine: 1 },
      { kind: "row", newLine: 2 },
      { kind: "file", newPath: "b" },
      { kind: "row", newLine: 1 },
    ]);
  });

  const renamed = (source: number) => ({
    ...file,
    status: YAS_GIT_DIFF_RENAMED,
    oldPath: { components: [Uint8Array.of(source)] },
    similarityPercent: 80,
  });

  it.each([
    ["an overlapping row", 1n, page([base, file, row(1)])],
    ["a skipped row", 1n, page([base, file, row(3)])],
    ["a changed header", 1n, page([base, renamed(0xff), row(2)])],
    [
      "a changed merge base between files",
      0n,
      page([
        {
          ...base,
          object: { ...base.object, bytes: new Uint8Array(32).fill(4) },
        },
        secondFile,
        row(1),
      ]),
    ],
  ] as const)(
    "detects %s when resuming a returned maxPages cursor",
    async (_, position, nextPage) => {
      const { handle } = await openPatchRepo([
        page([base, file, row(1)], { ...cursor, position }),
        nextPage,
      ]);
      const worktree = { kind: GIT_ENDPOINT_WORKTREE, oid: GIT_OID_NONE };
      const first = await handle.patch(left, worktree, { maxPages: 1 });
      await expect(
        handle.patch(left, worktree, { cursor: first.nextCursor }),
      ).rejects.toMatchObject({ status: GIT_STATUS_CONFLICT });
    },
  );

  it("can retry a returned cursor and keeps the resumed page self-contained", async () => {
    const tail = page([base, file, row(2)]);
    const { handle } = await openPatchRepo([samplePages[0]!, tail, tail]);
    const first = await handle.patch(left, right, { maxPages: 1 });
    const resume = () =>
      handle.patch(left, right, { cursor: first.nextCursor });
    const next = await resume();
    expect(next.records.map((r) => r.kind)).toEqual(["base", "file", "row"]);
    expect(await resume()).toEqual(next);
  });

  it.each([
    ["within a file", 1n, file, row(2)],
    ["between files", 0n, secondFile, row(1)],
  ] as const)(
    "rejects a changed merge base %s even if the rows line up",
    async (_, position, nextFile, nextRow) => {
      const changed = {
        ...base,
        object: { ...base.object, bytes: new Uint8Array(32).fill(4) },
      };
      const { handle } = await openPatchRepo([
        page([base, file, row(1)], { ...cursor, position }),
        page([changed, nextFile, nextRow]),
      ]);
      await expect(
        handle.patch(left, { kind: GIT_ENDPOINT_WORKTREE, oid: GIT_OID_NONE }),
      ).rejects.toMatchObject({ status: GIT_STATUS_CONFLICT });
    },
  );

  it.each([
    [
      "an addition becomes a modification",
      file,
      { ...file, status: YAS_GIT_DIFF_MODIFIED, oldPath: file.newPath },
    ],
    ["a rename source changes raw path bytes", renamed(0xff), renamed(0xfe)],
  ] as const)("reports a conflict if %s mid-file", async (_, before, after) => {
    const { handle } = await openPatchRepo([
      page([before, row(1)], { ...cursor, position: 1n }),
      page([after, row(2)]),
    ]);
    await expect(
      handle.patch(
        { kind: GIT_ENDPOINT_INDEX, oid: GIT_OID_NONE },
        { kind: GIT_ENDPOINT_WORKTREE, oid: GIT_OID_NONE },
        { flags: GIT_DIFF_RENAMES | GIT_DIFF_UNTRACKED, rename: 50 },
      ),
    ).rejects.toMatchObject({ status: GIT_STATUS_CONFLICT });
  });

  it.each([
    ["an overlapping old", 20, 32],
    ["an overlapping new", 21, 12],
    ["a skipped old", 22, 32],
    ["a skipped new", 21, 33],
  ] as const)(
    "rejects %s line after a worktree refresh",
    async (_, oldLine, newLine) => {
      const modified = {
        ...file,
        status: YAS_GIT_DIFF_MODIFIED,
        oldPath: file.newPath,
      };
      const { handle } = await openPatchRepo([
        page([modified, { ...row(31), oldLine: 20 }], {
          ...cursor,
          position: 1n,
        }),
        // If an earlier hunk appears or disappears after eviction, the
        // same row count can repeat or skip lines in the current hunk.
        page([modified, { ...row(newLine), oldLine }]),
      ]);
      await expect(
        handle.patch(
          { kind: GIT_ENDPOINT_INDEX, oid: GIT_OID_NONE },
          { kind: GIT_ENDPOINT_WORKTREE, oid: GIT_OID_NONE },
        ),
      ).rejects.toMatchObject({ status: GIT_STATUS_CONFLICT });
    },
  );

  it.each([
    ["old", row(32), { ...row(33), oldLine: 20 }],
    [
      "new",
      { ...row(0), oldLine: 21, newText: new Uint8Array() },
      { ...row(31), oldLine: 22 },
    ],
  ] as const)(
    "detects overlapping %s lines across a one-sided run at a page boundary",
    async (_, oneSided, overlap) => {
      const modified = {
        ...file,
        status: YAS_GIT_DIFF_MODIFIED,
        oldPath: file.newPath,
      };
      for (const cut of [1, 2]) {
        const rows = [{ ...row(31), oldLine: 20 }, oneSided, overlap];
        const { handle } = await openPatchRepo([
          page([modified, ...rows.slice(0, cut)], {
            ...cursor,
            position: BigInt(cut),
          }),
          page([modified, ...rows.slice(cut)]),
        ]);
        await expect(
          handle.patch(
            { kind: GIT_ENDPOINT_INDEX, oid: GIT_OID_NONE },
            { kind: GIT_ENDPOINT_WORKTREE, oid: GIT_OID_NONE },
          ),
        ).rejects.toMatchObject({ status: GIT_STATUS_CONFLICT });
      }
    },
  );

  it("allows explicit hunk gaps at either end of a page", async () => {
    const rows = [
      row(3),
      { kind: "patch-gap" as const, oldLine: 0, newLine: 4 },
      row(20),
    ];
    for (const cut of [1, 2]) {
      const { handle } = await openPatchRepo([
        page([file, ...rows.slice(0, cut)], {
          ...cursor,
          position: BigInt(cut),
        }),
        page([file, ...rows.slice(cut)]),
      ]);
      const patch = await handle.patch(left, right);
      expect(patch.records.map((r) => r.kind)).toEqual([
        "file",
        "row",
        "gap",
        "row",
      ]);
    }
  });

  it("follows every structured page by default without copying row bytes", async () => {
    const rows = Array.from({ length: 30 }, (_, index) => row(index + 1));
    const { handle, query } = await openPatchRepo(
      rows.map((item, index) =>
        page(
          [base, file, item],
          index < rows.length - 1
            ? { ...cursor, position: BigInt(index + 1) }
            : undefined,
        ),
      ),
    );
    const patch = await handle.patch(left, right);
    expect(query).toHaveBeenCalledTimes(rows.length);
    expect(patch.flags).toBe(GIT_PATCH_STRUCTURED);
    expect(patch.records).toHaveLength(rows.length + 2);
    expect(patch.records[0]?.kind).toBe("base");
    expect(patch.records[1]?.kind).toBe("file");
    for (const [index, item] of rows.entries()) {
      const record = patch.records[index + 2];
      if (record?.kind !== "row") throw new Error("Missing patch row");
      expect(record.newLine).toBe(item.newLine);
      expect(record.oldText).toBe(item.oldText);
      expect(record.newText).toBe(item.newText);
    }
  });

  const fragmentCursor = {
    kind: "patch-fragment",
    path: file.newPath,
    position: 0n,
    offset: 1n,
    snapshot: 123n,
  } as const;
  const first: YasGitPatchRowFragmentRecord = {
    kind: "patch-row-fragment",
    offset: 0n,
    more: true,
    row: {
      ...row(8),
      oldLine: 7,
      oldText: Uint8Array.of(1),
      newText: new Uint8Array(),
    },
  };
  const last: YasGitPatchRowFragmentRecord = {
    ...first,
    offset: 1n,
    more: false,
    row: { ...first.row, oldText: new Uint8Array(), newText: Uint8Array.of(2) },
  };

  it("stops at the first fragment of an overlapping row", async () => {
    const { handle, query } = await openPatchRepo([
      page([file, row(8)], { ...cursor, position: 1n }),
      page([file, first], { ...fragmentCursor, position: 1n }),
      page([file, last]),
    ]);
    await expect(handle.patch(left, right)).rejects.toMatchObject({
      status: GIT_STATUS_CONFLICT,
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("finishes a row larger than 4 MiB before applying the caller's page limit", async () => {
    const mib = 1024 * 1024;
    function wire(fragment: YasGitPatchRowFragmentRecord) {
      const encoded = encodeGitQueryRecord(fragment);
      expect(encoded.length).toBeLessThan(YAS_GIT_MAX_QUERY_BYTES);
      return decodeGitQueryRecord(new YasCursor(encoded))!;
    }
    const a = wire({
      ...first,
      row: {
        ...first.row,
        oldText: new Uint8Array(3 * mib).fill(1),
        oldSpans: [{ start: 3 * mib - 2, length: 2 }],
      },
    });
    const b = wire({
      ...first,
      offset: BigInt(3 * mib),
      row: {
        ...first.row,
        oldText: new Uint8Array(2 * mib).fill(2),
        newText: Uint8Array.of(3, 4),
        oldSpans: [
          { start: 0, length: 3 },
          { start: 6, length: 1 },
        ],
        newSpans: [{ start: 1, length: 1 }],
      },
    });
    const c = wire({
      ...last,
      offset: BigInt(5 * mib + 2),
      row: {
        ...last.row,
        newText: Uint8Array.of(5, 6),
        newSpans: [{ start: 0, length: 1 }],
      },
    });
    const { handle, query } = await openPatchRepo([
      page([base, file, a], { ...fragmentCursor, offset: BigInt(3 * mib) }),
      page([base, file, b], { ...fragmentCursor, offset: BigInt(5 * mib + 2) }),
      page([base, file, c], { ...cursor, position: 1n }),
      page([base, file, row(9)]),
    ]);
    const result = await handle.patch(left, right, { maxPages: 1 });
    expect(query).toHaveBeenCalledTimes(3);
    expect(result.flags).toBe(GIT_PATCH_STRUCTURED | GIT_PATCH_TRUNCATED);
    expect(result.records.map((record) => record.kind)).toEqual([
      "base",
      "file",
      "row",
      "cursor",
    ]);
    expect(result.records[3]).toMatchObject({ pos: 1n });
    const merged = result.records[2];
    if (merged?.kind !== "row") throw new Error("Missing merged row");
    expect([merged.oldLine, merged.newLine]).toEqual([7, 8]);
    expect(merged.oldText.length).toBe(5 * mib);
    expect(merged.oldText.subarray(3 * mib - 1, 3 * mib + 1)).toEqual(
      Uint8Array.of(1, 2),
    );
    expect(merged.newText).toEqual(Uint8Array.of(3, 4, 5, 6));
    expect(merged.oldSpans).toEqual([
      [3 * mib - 2, 5],
      [3 * mib + 6, 1],
    ]);
    expect(merged.newSpans).toEqual([[1, 2]]);
  });

  it("counts completed rows and gaps when resuming a fragmented row", async () => {
    const resume = { ...fragmentCursor, position: 2n };
    const after = { ...cursor, position: 3n };
    const { handle, query } = await openPatchRepo([
      page(
        [file, row(1), { kind: "patch-gap", oldLine: 2, newLine: 2 }, first],
        resume,
      ),
      page([file, last], after),
      page([file, row(9)]),
    ]);
    const result = await handle.patch(left, right);
    expect(query.mock.calls.map(([, options]) => options?.cursor)).toEqual([
      undefined,
      resume,
      after,
    ]);
    expect(result.flags).toBe(GIT_PATCH_STRUCTURED);
    expect(result.records.map((record) => record.kind)).toEqual([
      "file",
      "row",
      "gap",
      "row",
      "row",
    ]);
    expect(result.records[3]).toMatchObject({
      oldText: Uint8Array.of(1),
      newText: Uint8Array.of(2),
    });
  });

  const start = page([file, first], fragmentCursor);
  it.each([
    ["missing resumed file header", [samplePages[0]!, page([base, row(2)])]],
    ["missing resumed row", [samplePages[0]!, page([base, file])]],
    ["truncated fragment", [page([file, first])]],
    ["missing fragment", [page([file], fragmentCursor)]],
    [
      "wrong cursor path",
      [page([file, first], { ...fragmentCursor, path: secondFile.newPath })],
    ],
    [
      "wrong cursor position",
      [page([file, first], { ...fragmentCursor, position: 1n })],
    ],
    [
      "wrong cursor offset",
      [page([file, first], { ...fragmentCursor, offset: 2n })],
    ],
    [
      "repeated fragment cursor",
      [start, page([file, { ...first, offset: 1n }], fragmentCursor)],
    ],
    ["missing first fragment", [page([file, last])]],
    ["missing final fragment", [start, page([file])]],
    ["changed file", [start, page([secondFile, last])]],
    [
      "changed fragment snapshot",
      [
        start,
        page([file, { ...first, offset: 1n }], {
          ...fragmentCursor,
          offset: 2n,
          snapshot: 124n,
        }),
        page([file, { ...last, offset: 2n }]),
      ],
    ],
    [
      "changed line",
      [start, page([file, { ...last, row: { ...last.row, oldLine: 9 } }])],
    ],
    ["skipped bytes", [start, page([file, { ...last, offset: 2n }])]],
    ["extra row after fragment", [start, page([file, last, row(9)])]],
    [
      "old text after new text",
      [
        page([file, { ...first, row: last.row }], fragmentCursor),
        page([file, { ...last, row: first.row }]),
      ],
    ],
  ] as const)("rejects %s without returning partial rows", async (_, pages) => {
    const { handle } = await openPatchRepo([...pages]);
    await expect(handle.patch(left, right)).rejects.toThrow(YasProtocolError);
  });

  const otherRawPath = { components: [Uint8Array.of(0x61, 0xfe)] };
  it.each([
    ["a missing file header", [row(2)]],
    ["a duplicate file", [file, row(1)]],
    ["an earlier file", [{ ...file, newPath: otherRawPath }, row(1)]],
  ] as const)(
    "rejects %s after a completed file even across maxPages calls",
    async (_, tail) => {
      for (const maxPages of [undefined, 1]) {
        const { handle } = await openPatchRepo([
          page([file, row(1)], { ...cursor, position: 0n }),
          page([...tail]),
        ]);
        const read = async () => {
          const first = await handle.patch(left, right, { maxPages });
          if (first.nextCursor)
            await handle.patch(left, right, { cursor: first.nextCursor });
        };
        await expect(read()).rejects.toThrow(YasProtocolError);
      }
    },
  );

  it("orders files by the full raw path including separators", async () => {
    const path = (...parts: string[]) => ({
      components: parts.map((part) => new TextEncoder().encode(part)),
    });
    const first = { ...file, newPath: path("a.txt") };
    const second = { ...file, newPath: path("a", "child") };
    const { handle } = await openPatchRepo([
      page([first], { ...cursor, path: first.newPath, position: 0n }),
      page([second]),
    ]);
    expect((await handle.patch(left, right)).records).toMatchObject([
      { newPath: "a.txt" },
      { newPath: "a/child" },
    ]);
  });

  it.each([
    ["skips a row", { ...cursor, position: 2n }],
    ["names another file", { ...cursor, path: otherRawPath, position: 1n }],
    [
      "skips the next file",
      { ...cursor, path: secondFile.newPath, position: 0n },
    ],
  ] as const)(
    "rejects a cursor that %s before returning it",
    async (_, next) => {
      const { handle } = await openPatchRepo([page([file, row(1)], next)]);
      await expect(handle.patch(left, right, { maxPages: 1 })).rejects.toThrow(
        YasProtocolError,
      );
    },
  );

  it("checks a caller-supplied mid-file cursor on the first page", async () => {
    const resume = { ...cursor, position: 1n };
    const { handle } = await openPatchRepo([
      page([secondFile, row(2)]),
      page([file]),
      page([file, row(2)], { ...cursor, position: 2n }),
    ]);
    const read = () =>
      handle.patch(left, right, { cursor: resume, maxPages: 1 });
    await expect(read()).rejects.toThrow(YasProtocolError);
    await expect(read()).rejects.toThrow(YasProtocolError);
    const patch = await read();
    expect(patch.records.map((record) => record.kind)).toEqual([
      "file",
      "row",
      "cursor",
    ]);
    expect(patch.nextCursor?.position).toBe(2n);
  });

  it("rejects a cursor cycle without conflating non-UTF-8 paths", async () => {
    const other = { ...file, newPath: otherRawPath };
    const afterOther = { ...cursor, path: otherRawPath, position: 0n };
    const { handle, query } = await openPatchRepo([
      page([other], afterOther),
      page([file], { ...cursor, position: 0n }),
      page([other], afterOther),
    ]);
    await expect(handle.patch(left, right)).rejects.toThrow(
      "file order did not advance",
    );
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("drains an in-flight page on abort without requesting another", async () => {
    const controller = new AbortController();
    const records = vi.fn(async () => [file, row(1)]);
    const { handle, query } = await openPatchRepo([
      { ...page([], { ...cursor, position: 1n }), records },
    ]);
    const result = handle.patch(left, right, { signal: controller.signal });
    controller.abort();
    await expect(result).rejects.toMatchObject({ cancelled: true });
    expect(records).toHaveBeenCalledOnce();
    await expect(
      handle.patch(left, right, { signal: controller.signal }),
    ).rejects.toMatchObject({ cancelled: true });
    expect(query).toHaveBeenCalledOnce();
  });

  it("rejects a nonpositive client page limit before querying", async () => {
    const { handle, query } = await openPatchRepo();
    await expect(handle.patch(left, right, { maxPages: 0 })).rejects.toThrow(
      "page limit is invalid",
    );
    expect(query).not.toHaveBeenCalled();
  });

  it("rejects mixed raw and display cursors before querying", async () => {
    const { handle, query } = await openPatchRepo();
    for (const legacy of [{ after: "a" }, { afterPos: 0 }]) {
      await expect(
        handle.patch(left, right, {
          ...legacy,
          cursor: { ...cursor, position: 1n },
        }),
      ).rejects.toThrow("cursor conflicts");
    }
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    [1, 1n],
    [2, 0n],
  ] as const)(
    "returns the remaining cursor with maxPages %s",
    async (maxPages, pos) => {
      const { handle, query } = await openPatchRepo();
      const patch = await handle.patch(left, right, { maxPages });
      expect(query).toHaveBeenCalledTimes(maxPages);
      expect(patch.flags).toBe(GIT_PATCH_STRUCTURED | GIT_PATCH_TRUNCATED);
      expect(patch.records.at(-1)).toEqual({
        kind: "cursor",
        after: "a\ufffd",
        pos,
      });
      expect(patch.nextCursor).toEqual({ ...cursor, position: pos });
      const tail = await handle.patch(left, right, {
        cursor: patch.nextCursor,
      });
      expect(query.mock.calls[maxPages][1]?.cursor).toEqual({
        ...cursor,
        position: pos,
      });
      expect(tail.nextCursor).toBeUndefined();
      expect(
        tail.records.filter((record) => record.kind === "row"),
      ).toHaveLength(3 - maxPages);
    },
  );
});
