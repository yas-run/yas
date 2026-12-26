import { createRoot, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import {
  GIT_CLOSED_CLIENT_REQUEST,
  GIT_COMMITS_MORE,
  GIT_LOG_TOPO,
  GIT_STATUS_OK,
  GIT_STATUS_STALE,
  YAS_GIT_MAX_QUERY_ENDPOINTS,
  GitStatusError,
  type YasNativeGitLogPage,
  type YasNativeGitRepoHandle,
  type YasWorkspace,
} from "@yas-run/core";
import { useIdeSession } from "../ide/session";

const oid = (id: number) => new Uint8Array(32).fill(id);
function page(id: number, next?: number): YasNativeGitLogPage {
  return {
    status: GIT_STATUS_OK,
    updateRevision: 1n,
    flags: next ? GIT_COMMITS_MORE : 0,
    frontier: next ? [oid(next)] : [],
    records: [
      {
        kind: "commit",
        oid: oid(id),
        message: `commit ${id}`,
        parents: [],
        flags: 0,
        tree: oid(10),
        authorName: "A",
        authorEmail: "",
        authorTime: 0n,
        authorTz: 0,
        committerName: "A",
        committerEmail: "",
        committerTime: 0n,
        committerTz: 0,
      },
    ],
  };
}

function tokenPage(
  id: number,
  token: bigint,
  watchSpec = "HEAD",
): YasNativeGitLogPage {
  return {
    ...page(id),
    flags: GIT_COMMITS_MORE,
    nextCursor: { kind: "log-token", token, watchSpec },
  };
}

let dispose: () => void;
afterEach(() => {
  dispose();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
});

async function openLog() {
  vi.useFakeTimers();
  const log = vi.fn<YasNativeGitRepoHandle["log"]>();
  const resolve = vi.fn<YasNativeGitRepoHandle["resolve"]>();
  const worktrees = vi.fn<YasNativeGitRepoHandle["worktrees"]>();
  const closeWatch = vi.fn();
  let update!: (page: YasNativeGitLogPage) => void;
  let generation = 0;
  const opens = { git: 0, fs: 0, lsp: 0 };
  // Bound a cleanup that accidentally subscribes to its own handle.
  function opening(kind: keyof typeof opens) {
    if (++opens[kind] > generation + 1) throw new Error("repeated open");
  }
  let workdir = "/repo";
  let openDelay: Promise<void> | undefined;
  let notify!: () => void;
  const workspace = {
    getSnapshot: () => ({
      connections: [
        {
          id: "local",
          status: "connected",
          supportsGit: true,
          supportsFsSync: true,
          supportsLsp: true,
          generation,
        },
      ],
    }),
    subscribe(callback: () => void) {
      notify = callback;
      return () => {};
    },
    syncFs: async () => {
      opening("fs");
      return { root: workdir, live: new Map(), stop() {} };
    },
    openLsp: async () => {
      opening("lsp");
      return { subscribe: () => () => {}, close() {} };
    },
    openRepo: async (
      _id: string,
      _path: string,
      options: { onClosed(reason: number): void },
    ) => {
      opening("git");
      if (!workdir) throw new Error("outside a repository");
      const checkout = workdir;
      if (openDelay) await openDelay;
      return {
        state: {
          head: null,
          refs: new Map(),
          worktreeGen: { count: 0, digest: 0n },
        },
        workdir: checkout,
        gitdir: checkout + "/.git",
        worktrees,
        oidFormat: 0,
        watchLog(_spec: string, _options: unknown, notify: typeof update) {
          update = notify;
          return { close: closeWatch };
        },
        log,
        resolve,
        close: () => options.onClosed(GIT_CLOSED_CLIENT_REQUEST),
      };
    },
  } as unknown as YasWorkspace;
  const current = createRoot((cleanup) => {
    dispose = cleanup;
    return useIdeSession(workspace, () => ({
      key: "history",
      connectionId: "local",
      path: "/repo",
    }));
  });
  flush();
  const session = current()!;
  const release = session.ensureLog();
  await vi.advanceTimersByTimeAsync(0);
  flush();
  const publish = (next: YasNativeGitLogPage) => {
    update(next);
    flush();
  };
  publish(page(1, 2));
  const reconnect = async (path: string, delay?: Promise<void>) => {
    workdir = path;
    openDelay = delay;
    generation++;
    notify();
    flush();
    await vi.advanceTimersByTimeAsync(0);
    flush();
  };
  return {
    session,
    release,
    log,
    resolve,
    publish,
    closeWatch,
    worktrees,
    reconnect,
    opens,
  };
}

it("keeps the active log when an earlier repository finishes opening late", async () => {
  const { session, reconnect, publish } = await openLog();
  let finish!: () => void;
  await reconnect("/slow", new Promise<void>((done) => (finish = done)));
  await reconnect("/current");
  publish(page(3, 4));
  const active = session.gitHandle();
  expect(active?.workdir).toBe("/current");
  finish();
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(session.gitHandle()).toBe(active);
  expect(session.gitError()).toBeNull();
  expect(session.hasMoreLog()).toBe(true);
});

it("clears the previous repository root and history when reconnecting outside Git", async () => {
  const { session, reconnect } = await openLog();
  await reconnect("");
  expect(session.repoWorkdir()).toBeNull();
  expect(session.commits()).toEqual([]);
  expect(session.hasMoreLog()).toBe(false);
  expect(session.gitError()).toBe("outside a repository");
});

it("keeps history and worktrees across reconnects only for the same repository", async () => {
  const { session, log, worktrees, reconnect, opens } = await openLog();
  log.mockResolvedValueOnce(page(2));
  await session.loadMoreLog();
  worktrees
    .mockResolvedValueOnce([
      {
        kind: "tree",
        path: "/repo",
        flags: 0,
        oid: oid(1),
        branch: "",
        lockReason: "",
      },
    ])
    .mockRejectedValue(new Error("worktrees unavailable"));
  session.ensureWorktrees();
  session.ensureLsp();
  flush();
  await vi.advanceTimersByTimeAsync(0);
  flush();
  const rows = session.commits();
  expect(rows).toHaveLength(2);
  expect(session.worktrees()[0].path).toBe("/repo");
  await reconnect("/repo");
  expect(opens).toEqual({ git: 2, fs: 2, lsp: 2 });
  expect(session.commits()).toBe(rows);
  expect(session.worktrees()[0].path).toBe("/repo");
  await reconnect("/elsewhere");
  expect(session.repoWorkdir()).toBe("/elsewhere");
  expect(session.worktrees()).toEqual([]);
  expect(session.worktreesError()).toBe("worktrees unavailable");
  expect(session.commits()).toEqual([]);
  expect(session.logLoaded()).toBe(false);
});

it("resumes opaque tokens and restores range exclusions on returning to an explicit frontier", async () => {
  const { session, log, resolve, publish } = await openLog();
  const spec = "base..topic";
  session.setLogSpec(spec);
  flush();
  const first = tokenPage(1, 9007199254740993n, spec);
  const next = tokenPage(2, 9007199254740994n, spec);
  publish(first);
  expect(session.hasMoreLog()).toBe(true);
  log
    .mockResolvedValueOnce(next)
    .mockResolvedValueOnce(page(3, 4))
    .mockResolvedValueOnce(page(4));
  await session.loadMoreLog();
  await session.loadMoreLog();
  expect(resolve).not.toHaveBeenCalled();
  for (const [i, source] of [first, next].entries()) {
    const [request, options] = log.mock.calls[i];
    expect(request).toEqual({ flags: GIT_LOG_TOPO, limit: 1000 });
    expect(options?.cursor).toBe(source.nextCursor);
    expect(options?.signal?.aborted).toBe(false);
  }
  resolve.mockResolvedValueOnce({ tips: [oid(1)], hides: [oid(5)] });
  await session.loadMoreLog();
  flush();
  expect(log.mock.calls[2][0]).toMatchObject({
    tips: [oid(4)],
    hides: [oid(5)],
  });
  expect(log.mock.calls[2][1]?.cursor).toBeUndefined();
  expect(session.hasMoreLog()).toBe(false);
  expect(session.commits().map((row) => row.subject)).toEqual([
    "commit 1",
    "commit 2",
    "commit 3",
    "commit 4",
  ]);

  // A moved range base invalidates the explicit frontier. Restart from
  // the watched token, even if the last page already arrived.
  resolve.mockResolvedValueOnce({ tips: [oid(1)], hides: [oid(3)] });
  publish(first);
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(session.commits().map((row) => row.subject)).toEqual(["commit 1"]);
  log.mockResolvedValueOnce(page(2));
  await session.loadMoreLog();
  expect(log.mock.calls[3][1]?.cursor).toBe(first.nextCursor);
});

it("replays the watched range if its exclusions exceed the LOG endpoint limit", async () => {
  const { session, log, resolve, publish } = await openLog();
  const excluded = Array.from(
    { length: YAS_GIT_MAX_QUERY_ENDPOINTS + 1 },
    (_, i) => `^ref${i}`,
  );
  const spec = ["topic", ...excluded].join(" ");
  session.setLogSpec(spec);
  flush();
  const hides = excluded.map((_, i) => {
    const value = oid(5);
    new DataView(value.buffer).setUint32(0, i);
    return value;
  });
  resolve.mockResolvedValue({ tips: [oid(1)], hides });
  const nextCursor = {
    kind: "log-frontier",
    objects: [{ algorithm: 1, bytes: oid(2).slice(0, 20) }],
    watchSpec: spec,
  } as const;
  publish({ ...page(1, 2), nextCursor });
  log.mockResolvedValueOnce(page(2));
  await session.loadMoreLog();
  flush();
  expect(log.mock.calls[0][0]?.hides).toBeUndefined();
  expect(log.mock.calls[0][1]?.cursor).toEqual(nextCursor);
  expect(session.commits().map((row) => row.subject)).toEqual([
    "commit 1",
    "commit 2",
  ]);
});

it("keeps a token walk on identical refreshes and cancels it when only the token changes", async () => {
  const { session, log, publish } = await openLog();
  publish(tokenPage(1, 7n));
  log.mockResolvedValueOnce(tokenPage(2, 8n));
  await session.loadMoreLog();
  flush();
  const rows = session.commits();
  let complete!: (page: YasNativeGitLogPage) => void;
  log.mockImplementationOnce(() => new Promise((done) => (complete = done)));
  const pending = session.loadMoreLog();
  const signal = log.mock.calls[1][1]?.signal;
  publish(tokenPage(1, 7n));
  expect(session.commits()).toBe(rows);
  expect(signal?.aborted).toBe(false);
  publish(tokenPage(1, 9n));
  expect(signal?.aborted).toBe(true);
  complete(page(3));
  await pending;
  flush();
  expect(session.commits().map((row) => row.subject)).toEqual(["commit 1"]);
  log.mockResolvedValueOnce(page(4));
  await session.loadMoreLog();
  expect(log.mock.calls[2][1]?.cursor).toEqual(tokenPage(1, 9n).nextCursor);
  expect(session.hasMoreLog()).toBe(false);
});

it("keeps a failed continuation visible and retries its cursor after a watch refresh", async () => {
  const { session, log, publish, closeWatch } = await openLog();
  const first = tokenPage(1, 7n);
  publish(first);
  const failure = new Error("log failed: budget exhausted");
  log.mockRejectedValueOnce(failure).mockResolvedValueOnce(page(2));
  await session.loadMoreLog();
  flush();
  expect(session.hasMoreLog()).toBe(true);
  expect(session.logPageError()).toBe(failure.message);
  publish(first);
  expect(session.logPageError()).toBe(failure.message);
  expect(session.commits().map((row) => row.subject)).toEqual(["commit 1"]);
  await session.loadMoreLog();
  flush();
  expect(closeWatch).not.toHaveBeenCalled();
  expect(log.mock.calls[1][1]?.cursor).toBe(first.nextCursor);
  expect(session.hasMoreLog()).toBe(false);
  expect(session.logPageError()).toBeNull();
  expect(session.commits().map((row) => row.subject)).toEqual([
    "commit 1",
    "commit 2",
  ]);
});

it("reopens the watch after an expired token and keeps loaded history until the new page arrives", async () => {
  const { session, log, publish, closeWatch } = await openLog();
  log
    .mockResolvedValueOnce(tokenPage(2, 7n))
    .mockRejectedValueOnce(new GitStatusError("log", GIT_STATUS_STALE));
  await session.loadMoreLog();
  flush();
  const rows = session.commits();
  expect(session.hasMoreLog()).toBe(true);
  await session.loadMoreLog();
  flush();
  expect(closeWatch).toHaveBeenCalledOnce();
  expect(session.commits()).toBe(rows);
  expect(session.hasMoreLog()).toBe(false);
  publish(page(1, 2));
  expect(session.hasMoreLog()).toBe(true);
  expect(session.commits().map((row) => row.subject)).toEqual(["commit 1"]);
  log.mockResolvedValueOnce(page(2));
  await session.loadMoreLog();
  flush();
  expect(session.commits().map((row) => row.subject)).toEqual([
    "commit 1",
    "commit 2",
  ]);
});

it("ignores an older page that finishes after the log spec changes", async () => {
  const { session, log, resolve, publish } = await openLog();
  let complete!: (page: YasNativeGitLogPage) => void;
  log.mockImplementationOnce(() => new Promise((done) => (complete = done)));
  const stale = session.loadMoreLog();
  resolve.mockResolvedValue({ tips: [oid(3)], hides: [oid(5)] });
  session.setLogSpec("base..topic");
  flush();
  publish(page(3, 4));
  complete(page(2));
  await stale;
  flush();
  expect(session.commits().map((row) => row.subject)).toEqual(["commit 3"]);
  expect(session.hasMoreLog()).toBe(true);
  log.mockResolvedValue(page(4));
  await session.loadMoreLog();
  flush();
  expect(log.mock.calls[1][0]).toMatchObject({
    tips: [oid(4)],
    hides: [oid(5)],
  });
  expect(session.commits().map((row) => row.subject)).toEqual([
    "commit 3",
    "commit 4",
  ]);
});

it("cancels the old page on a changed frontier and keeps the replacement in flight", async () => {
  const { session, log, publish, release } = await openLog();
  let fail!: (error: Error) => void;
  log.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
  let complete!: (page: YasNativeGitLogPage) => void;
  log.mockImplementationOnce(() => new Promise((done) => (complete = done)));
  const stale = session.loadMoreLog();
  publish(page(1, 2));
  expect(log.mock.calls[0][1]?.signal?.aborted).toBe(false);
  publish(page(1, 3));
  expect(log.mock.calls[0][1]?.signal?.aborted).toBe(true);
  const active = session.loadMoreLog();
  fail(new Error("superseded"));
  await stale;
  flush();
  expect(session.hasMoreLog()).toBe(true);
  session.loadMoreLog();
  expect(log).toHaveBeenCalledTimes(2);
  expect(log.mock.calls[1][0]?.tips).toEqual([oid(3)]);
  release();
  flush();
  expect(log.mock.calls[1][1]?.signal?.aborted).toBe(true);
  complete(page(3));
  await active;
  flush();
  expect(session.commits().map((row) => row.subject)).toEqual(["commit 1"]);
});

it("does not reuse exclusions that resolve after switching back to HEAD", async () => {
  const { session, log, resolve, publish } = await openLog();
  let complete!: (range: { tips: Uint8Array[]; hides: Uint8Array[] }) => void;
  resolve.mockImplementationOnce(
    () => new Promise((done) => (complete = done)),
  );
  session.setLogSpec("base..topic");
  flush();
  publish(page(3, 4));
  const stale = session.loadMoreLog();
  expect(log).not.toHaveBeenCalled();

  session.setLogSpec("");
  flush();
  publish(page(1, 2));
  expect(resolve.mock.calls[0][1]?.signal?.aborted).toBe(true);
  complete({ tips: [oid(3)], hides: [oid(5)] });
  await stale;
  expect(log).not.toHaveBeenCalled();
  log.mockResolvedValue(page(2));
  await session.loadMoreLog();
  expect(log.mock.calls[0][0]).toMatchObject({ tips: [oid(2)], hides: [] });
});

it("rechecks a moving base below an identical watched page, even after the last page", async () => {
  const { session, log, resolve, publish } = await openLog();
  session.setLogSpec("base..topic");
  flush();
  resolve.mockResolvedValue({ tips: [oid(1)], hides: [oid(5)] });
  publish(page(1, 2));
  log.mockResolvedValueOnce(page(2, 3)).mockResolvedValueOnce(page(3));
  await session.loadMoreLog();
  await session.loadMoreLog();
  flush();
  expect(resolve).toHaveBeenCalledOnce();
  expect(log.mock.calls[1][0]).toMatchObject({
    tips: [oid(3)],
    hides: [oid(5)],
  });
  expect(session.hasMoreLog()).toBe(false);
  const original = session.commits();

  publish(page(1, 2));
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(session.commits()).toBe(original);
  expect(session.hasMoreLog()).toBe(false);

  resolve.mockResolvedValue({ tips: [oid(1)], hides: [oid(3)] });
  publish(page(1, 2));
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(session.commits().map((row) => row.subject)).toEqual(["commit 1"]);
  expect(session.hasMoreLog()).toBe(true);
  log.mockResolvedValueOnce(page(2));
  await session.loadMoreLog();
  flush();
  expect(log.mock.calls[2][0]).toMatchObject({
    tips: [oid(2)],
    hides: [oid(3)],
  });
  expect(session.commits().map((row) => row.subject)).toEqual([
    "commit 1",
    "commit 2",
  ]);
});

it("holds an older page until the latest watch refresh verifies its exclusions", async () => {
  const { session, log, resolve, publish } = await openLog();
  session.setLogSpec("topic ^base");
  flush();
  resolve.mockResolvedValueOnce({ tips: [oid(1)], hides: [oid(5)] });
  publish(page(1, 2));
  let complete!: (page: YasNativeGitLogPage) => void;
  log.mockImplementationOnce(() => new Promise((done) => (complete = done)));
  const pending = session.loadMoreLog();
  await vi.advanceTimersByTimeAsync(0);
  let check!: (range: { tips: Uint8Array[]; hides: Uint8Array[] }) => void;
  resolve.mockImplementationOnce(() => new Promise((done) => (check = done)));
  publish(page(1, 2));
  complete(page(2));
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(session.commits().map((row) => row.subject)).toEqual(["commit 1"]);

  resolve.mockResolvedValueOnce({ tips: [oid(1)], hides: [oid(5)] });
  publish(page(1, 2));
  expect(resolve.mock.calls[1][1]?.signal?.aborted).toBe(true);
  check({ tips: [oid(1)], hides: [oid(3)] });
  await pending;
  flush();
  expect(session.commits().map((row) => row.subject)).toEqual([
    "commit 1",
    "commit 2",
  ]);
});

it("pages plain refs without resolving exclusions", async () => {
  const { session, log, resolve, publish } = await openLog();
  session.setLogSpec("topic another");
  flush();
  publish(page(1, 2));
  log.mockResolvedValueOnce(page(2));
  await session.loadMoreLog();
  publish(page(1, 2));
  expect(resolve).not.toHaveBeenCalled();
  expect(session.hasMoreLog()).toBe(false);
});

it("retries from the watched frontier when refreshing exclusions fails", async () => {
  const { session, log, resolve, publish } = await openLog();
  session.setLogSpec("base..topic");
  flush();
  publish(page(1, 2));
  resolve.mockResolvedValueOnce({ tips: [oid(1)], hides: [oid(5)] });
  log.mockResolvedValueOnce(page(2, 3));
  await session.loadMoreLog();
  resolve.mockRejectedValueOnce(new Error("unavailable"));
  publish(page(1, 2));
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(session.commits().map((row) => row.subject)).toEqual(["commit 1"]);
  expect(session.hasMoreLog()).toBe(true);
  expect(session.logPageError()).toBe("unavailable");

  resolve.mockResolvedValueOnce({ tips: [oid(1)], hides: [oid(3)] });
  log.mockResolvedValueOnce(page(2));
  await session.loadMoreLog();
  expect(log.mock.calls[1][0]).toMatchObject({
    tips: [oid(2)],
    hides: [oid(3)],
  });
});
