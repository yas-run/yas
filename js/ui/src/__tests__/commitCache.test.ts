import { describe, expect, it, vi, afterEach } from "vitest";
import type { GitPatchRecord } from "@yas-run/core";
import {
  cachedCommitBytes,
  cachedCommitCount,
  cachedCommitRows,
  COMMIT_CACHE_BYTE_BUDGET,
  COMMIT_CACHE_ITEM_BUDGET,
  COMMIT_CACHE_ROW_BUDGET,
  commitCacheKey,
  dropCachedCommits,
  getCachedCommit,
  putCachedCommit,
  type CachedCommit,
} from "../ide/commitCache";
import { acquireRepo } from "../ide/repoRegistry";

const info = {
  short: "abc1234",
  message: "subject\n\nbody",
  author: "A",
  email: "a@example.com",
  time: 0n,
  committer: "A",
  committerEmail: "a@example.com",
  committerTime: 0n,
  parents: [],
};

/** A commit of `rows` patch rows across one file. */
const entry = (rows: number): CachedCommit => ({
  commit: info,
  files: [
    {
      newPath: "a.rs",
      oldPath: "a.rs",
      rows: Array.from({ length: rows }, () => ({}) as GitPatchRecord),
    },
  ],
});

describe("commit cache", () => {
  afterEach(() => {
    dropCachedCommits("c1");
    dropCachedCommits("c2");
  });

  it("returns a commit a remounted tile already loaded", () => {
    // The bug: moving a commit tile to the dock and back unmounts and remounts
    // it, and the load effect refetched a log page and the whole patch.
    const key = commitCacheKey("c1", "/w", "deadbeef");
    expect(getCachedCommit(key)).toBeUndefined();
    putCachedCommit(key, entry(3));
    expect(getCachedCommit(key)?.files[0].rows).toHaveLength(3);
  });

  it("keys by connection and repo, not by oid alone", () => {
    // The same oid can exist in two checkouts on two boxes, and the patch is
    // only the same by coincidence of content.
    putCachedCommit(commitCacheKey("c1", "/w", "beef"), entry(1));
    expect(getCachedCommit(commitCacheKey("c2", "/w", "beef"))).toBeUndefined();
    expect(getCachedCommit(commitCacheKey("c1", "/o", "beef"))).toBeUndefined();
  });

  it("evicts least-recently-used once over the row budget", () => {
    // 200k rows is the budget; three 90k-row commits do not fit.
    const a = commitCacheKey("c1", "/w", "a");
    const b = commitCacheKey("c1", "/w", "b");
    const c = commitCacheKey("c1", "/w", "c");
    putCachedCommit(a, entry(90_000));
    putCachedCommit(b, entry(90_000));
    // Touch `a` so `b` is the least recently used…
    expect(getCachedCommit(a)).toBeDefined();
    putCachedCommit(c, entry(90_000));
    expect(getCachedCommit(b)).toBeUndefined();
    expect(getCachedCommit(a)).toBeDefined();
    expect(getCachedCommit(c)).toBeDefined();
    expect(cachedCommitRows()).toBe(180_000);
  });

  it("renders but does not retain a commit larger than the row budget", () => {
    const big = commitCacheKey("c1", "/w", "big");
    putCachedCommit(big, entry(COMMIT_CACHE_ROW_BUDGET + 1));
    expect(getCachedCommit(big)).toBeUndefined();
    expect(cachedCommitRows()).toBe(0);
  });

  it("does not retain a single peer-supplied text entry over the byte budget", () => {
    const big = commitCacheKey("c1", "/w", "huge-message");
    putCachedCommit(big, {
      commit: {
        ...info,
        message: "x".repeat(COMMIT_CACHE_BYTE_BUDGET / 2 + 1),
      },
      files: [],
    });
    expect(getCachedCommit(big)).toBeUndefined();
    expect(cachedCommitBytes()).toBe(0);
  });

  it("bounds hostile oid rotation even when every patch is empty", () => {
    for (let i = 0; i <= COMMIT_CACHE_ITEM_BUDGET; i++) {
      putCachedCommit(commitCacheKey("c1", "/w", `rotated-${i}`), entry(0));
    }
    expect(cachedCommitCount()).toBe(COMMIT_CACHE_ITEM_BUDGET);
    expect(
      getCachedCommit(commitCacheKey("c1", "/w", "rotated-0")),
    ).toBeUndefined();
    expect(cachedCommitBytes()).toBeLessThanOrEqual(COMMIT_CACHE_BYTE_BUDGET);
  });

  it("drops a connection's commits when it goes away", () => {
    putCachedCommit(commitCacheKey("c1", "/w", "x"), entry(5));
    putCachedCommit(commitCacheKey("c2", "/w", "x"), entry(5));
    dropCachedCommits("c1");
    expect(getCachedCommit(commitCacheKey("c1", "/w", "x"))).toBeUndefined();
    expect(getCachedCommit(commitCacheKey("c2", "/w", "x"))).toBeDefined();
    expect(cachedCommitRows()).toBe(5);
  });
});

describe("shared repo registry lingers briefly", () => {
  const workspace = (opened: { n: number }) =>
    ({
      openRepo: async () => {
        opened.n++;
        return {
          workdir: "/w",
          close: () => {},
        };
      },
    }) as never;

  it("hands a released repo back without reopening it", async () => {
    vi.useFakeTimers();
    const opened = { n: 0 };
    const ws = workspace(opened);
    const first = await acquireRepo(ws, "c1", "/w/src");
    first.close();
    // The move: the old tile released, the new one acquires a moment later.
    vi.advanceTimersByTime(50);
    const second = await acquireRepo(ws, "c1", "/w/src");
    expect(opened.n).toBe(1);
    second.close();
    vi.useRealTimers();
  });

  it("only shares a watch with tiles requesting the same status selection", async () => {
    vi.useFakeTimers();
    const openRepo = vi.fn(async () => ({ workdir: "/w", close: vi.fn() }));
    const ws = { openRepo } as never;
    const first = await acquireRepo(ws, "c1", "/w/tracked");
    const other = await acquireRepo(ws, "c1", "/w/new", { untracked: true });
    const another = await acquireRepo(ws, "c1", "/w/second", {
      untracked: true,
    });
    const last = await acquireRepo(ws, "c1", "/w/tracked");
    expect(openRepo).toHaveBeenCalledTimes(2);
    expect(openRepo).toHaveBeenNthCalledWith(
      2,
      "c1",
      "/w/new",
      expect.objectContaining({ untracked: true }),
    );
    for (const handle of [first, other, another, last]) handle.close();
    vi.advanceTimersByTime(30_000);
    for (const result of openRepo.mock.results)
      expect((await result.value).close).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("closes it once the linger elapses with no consumer", async () => {
    vi.useFakeTimers();
    const opened = { n: 0 };
    const ws = workspace(opened);
    const first = await acquireRepo(ws, "c1", "/w/src");
    first.close();
    vi.advanceTimersByTime(30_000);
    await acquireRepo(ws, "c1", "/w/src");
    expect(opened.n).toBe(2);
    vi.useRealTimers();
  });
});
