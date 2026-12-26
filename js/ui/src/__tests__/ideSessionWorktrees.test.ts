import { createRoot, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import {
  GitStateMirror,
  type GitWorktreeRecord,
  type YasNativeGitRepoHandle,
  type YasWorkspace,
} from "@yas-run/core";
import { useIdeSession } from "../ide/session";

const tree = (path: string): GitWorktreeRecord => ({
  kind: "tree",
  path,
  flags: 0,
  oid: new Uint8Array(32),
  branch: "",
  lockReason: "",
});
const cursor = (pos: bigint): GitWorktreeRecord => ({
  kind: "cursor",
  after: "",
  pos,
});

let dispose: () => void;
afterEach(() => {
  dispose();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
});

function openWorktrees() {
  vi.useFakeTimers();
  const worktrees = vi.fn<YasNativeGitRepoHandle["worktrees"]>();
  const state = new GitStateMirror();
  let publish!: () => void;
  const workspace = {
    getSnapshot: () => ({
      connections: [{ id: "local", status: "connected", supportsGit: true }],
    }),
    subscribe: () => () => {},
    openRepo: async (
      _id: string,
      _path: string,
      options: { onState(): void },
    ) => {
      publish = options.onState;
      return { state, worktrees, workdir: "/repo", close() {} };
    },
  } as unknown as YasWorkspace;
  const current = createRoot((cleanup) => {
    dispose = cleanup;
    return useIdeSession(workspace, () => ({
      key: "worktrees",
      connectionId: "local",
      path: "/repo",
    }));
  });
  flush();
  const session = current()!;
  session.ensureWorktrees();
  const settle = async () => {
    flush();
    await vi.advanceTimersByTimeAsync(0);
    flush();
  };
  const refresh = () => {
    state.worktreeGen.digest++;
    publish();
    return settle();
  };
  return { session, worktrees, settle, refresh };
}

it("publishes complete worktree lists and discards a superseded page", async () => {
  const { session, worktrees, settle, refresh } = openWorktrees();
  let finish!: (page: GitWorktreeRecord[]) => void;
  worktrees
    .mockResolvedValueOnce([tree("/main"), cursor(1n)])
    .mockImplementationOnce(() => new Promise((done) => (finish = done)))
    .mockResolvedValueOnce([tree("/main"), tree("/a"), cursor(2n)])
    .mockResolvedValueOnce([tree("/b")]);
  await settle();
  expect(worktrees).toHaveBeenCalledTimes(2);
  expect(worktrees.mock.calls[1][0]?.afterPos).toBe(1);
  const signal = worktrees.mock.calls[0][0]?.signal;
  expect(worktrees.mock.calls[1][0]?.signal).toBe(signal);
  expect(session.worktrees()).toEqual([]);
  await refresh();
  expect(signal?.aborted).toBe(true);
  expect(worktrees.mock.calls[3][0]?.afterPos).toBe(2);
  finish([tree("/old"), cursor(2n)]);
  await settle();
  expect(worktrees).toHaveBeenCalledTimes(4);
  expect(session.worktrees().map((row) => row.path)).toEqual([
    "/main",
    "/a",
    "/b",
  ]);
  expect(session.worktreesError()).toBeNull();
});

it("retains the last complete list when a later page fails or stalls", async () => {
  const { session, worktrees, settle, refresh } = openWorktrees();
  worktrees
    .mockResolvedValueOnce([tree("/old")])
    .mockResolvedValueOnce([tree("/main"), cursor(1n)])
    .mockRejectedValueOnce(new Error("page unavailable"))
    .mockResolvedValueOnce([tree("/main"), cursor(1n)])
    .mockResolvedValueOnce([tree("/a"), cursor(1n)])
    .mockResolvedValueOnce([tree("/main")]);
  await settle();
  await refresh();
  expect(session.worktreesError()).toBe("page unavailable");
  expect(session.worktrees()[0].path).toBe("/old");
  await refresh();
  expect(session.worktreesError()).toMatch(/cursor/);
  expect(session.worktrees()[0].path).toBe("/old");
  await refresh();
  expect(session.worktreesError()).toBeNull();
  expect(session.worktrees()[0].path).toBe("/main");
});

it("rejects a worktree position that would lose precision on resume", async () => {
  const { session, worktrees, settle } = openWorktrees();
  worktrees.mockResolvedValueOnce([tree("/main"), cursor(9007199254740993n)]);
  await settle();
  expect(worktrees).toHaveBeenCalledOnce();
  expect(session.worktrees()).toEqual([]);
  expect(session.worktreesError()).toMatch(/cursor/);
});
