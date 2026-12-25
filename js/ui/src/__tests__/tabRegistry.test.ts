import type { YasWorkspace } from "@yas-run/core";
import { YAS_KV_MAX_INLINE_BYTES } from "@yas-run/core";
import { expect, it, vi } from "vitest";
import { registerTab, unregisterTab } from "../ide/tabRegistry";

const largeTab = "web:dev:localhost/#" + "a".repeat(YAS_KV_MAX_INLINE_BYTES);

function registry() {
  let connection = {
    generation: 1,
    session: { hello: { sessionId: Uint8Array.of(1) } },
  };
  let release!: () => void;
  const staging = new Promise<void>((resolve) => (release = resolve));
  const live = new Set<string>();
  const kvPut = vi.fn<YasWorkspace["kvPut"]>(async (_, key, value, options) => {
    if (value.length > YAS_KV_MAX_INLINE_BYTES) await staging;
    live.add(key);
    options?.onCommitted?.(2n);
    return { hash: new Uint8Array(32), mtimeNs: 1n };
  });
  const kvDelete = vi.fn<YasWorkspace["kvDelete"]>(async (_, key, options) => {
    live.delete(key);
    options?.onCommitted?.(3n);
  });
  const workspace = {
    getConnection: () => connection,
    getSnapshot: () => ({ connections: [{ id: "dev", ...connection }] }),
    kvPut,
    kvDelete,
  } as unknown as YasWorkspace;
  return {
    workspace,
    kvDelete,
    kvPut,
    live,
    release,
    replace: () => (connection = { ...connection }),
    reconfigure: () => connection.generation++,
    reconnect: () => {
      connection.generation++;
      connection.session.hello = { sessionId: Uint8Array.of(2) };
    },
  };
}

it("closes a tab after its staged registration without delaying other tabs", async () => {
  const { workspace, kvDelete, live, release } = registry();
  const open = registerTab(workspace, largeTab);
  const close = unregisterTab(workspace, largeTab);
  await registerTab(workspace, "editor:dev:/file");
  expect(live.size).toBe(1);
  expect(kvDelete).not.toHaveBeenCalled();
  release();
  expect(await open).toBe(2n);
  expect(await close).toBe(3n);
  expect(live.size).toBe(1);
});

it.each(["before", "after"])(
  "preserves a close queued %s another family changes during a tab upload",
  async (order) => {
    const { workspace, kvDelete, live, release, reconfigure } = registry();
    const open = registerTab(workspace, largeTab);
    // A terminal family reset bumps generation without interrupting KV.
    if (order === "after") reconfigure();
    const close = unregisterTab(workspace, largeTab);
    if (order === "before") reconfigure();
    expect(kvDelete).not.toHaveBeenCalled();
    release();
    await Promise.all([open, close]);
    expect(live.size).toBe(0);
  },
);

it("does not send a queued close to a replacement connection", async () => {
  const { workspace, kvDelete, release, replace } = registry();
  const open = registerTab(workspace, largeTab);
  const close = unregisterTab(workspace, largeTab);
  replace();
  release();
  await Promise.all([open, close]);
  expect(kvDelete).not.toHaveBeenCalled();
});

it("starts a fresh queue after reconnecting to the same host", async () => {
  const { workspace, kvDelete, release, reconnect } = registry();
  const open = registerTab(workspace, largeTab);
  const stale = unregisterTab(workspace, largeTab);
  reconnect();
  const close = unregisterTab(workspace, largeTab);
  expect(kvDelete).toHaveBeenCalledOnce();
  release();
  expect(await close).toBe(3n);
  await Promise.all([open, stale]);
  expect(kvDelete).toHaveBeenCalledOnce();
});

it("still registers a reopened tab if the preceding delete fails", async () => {
  const { workspace, kvPut, kvDelete } = registry();
  const tab = "editor:dev:/file";
  kvDelete.mockRejectedValueOnce(new Error("delete failed"));
  const close = unregisterTab(workspace, tab);
  const reopen = registerTab(workspace, tab);
  expect(kvPut).not.toHaveBeenCalled();
  await expect(close).rejects.toThrow("delete failed");
  expect(await reopen).toBe(2n);
});
