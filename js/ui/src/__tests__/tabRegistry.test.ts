import type { YasWorkspace } from "@yas-run/core";
import { YAS_FAMILY_TERMINAL, YAS_KV_MAX_INLINE_BYTES } from "@yas-run/core";
import { expect, it, vi } from "vitest";
import { registerTab, unregisterTab } from "../ide/tabRegistry";

const largeTab = "web:dev:localhost/#" + "a".repeat(YAS_KV_MAX_INLINE_BYTES);

function registry(connecting = false) {
  type Listener = (event: { family?: number }) => void;
  const listeners = new Set<Listener>();
  const subscribers = new Set<() => void>();
  let ready = true;
  let connection = {
    generation: connecting ? 0 : 1,
    session: {
      hello: connecting ? null : { sessionId: Uint8Array.of(1) },
      onInvalidation(listener: Listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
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
    if (!ready) throw new Error("not connected");
    live.delete(key);
    options?.onCommitted?.(3n);
  });
  const workspace = {
    getConnection: () => connection,
    getSnapshot: () => ({
      connections: [{ id: "dev", ready, ...connection }],
    }),
    subscribe: (listener: () => void) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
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
    finishHandshake: () => {
      connection.generation++;
      connection.session.hello = { sessionId: Uint8Array.of(1) };
    },
    reconfigure: () => {
      for (const listener of listeners)
        listener({ family: YAS_FAMILY_TERMINAL });
      connection.generation++;
    },
    subscribers,
    setReady: (value: boolean) => {
      ready = value;
      for (const listener of [...subscribers]) listener();
    },
    reconnect: () => {
      for (const listener of listeners) listener({});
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
  "orders a close %s HELLO behind the registration waiting for that handshake",
  async (order) => {
    const { workspace, kvDelete, live, release, finishHandshake } =
      registry(true);
    const open = registerTab(workspace, largeTab);
    if (order === "after") finishHandshake();
    const close = unregisterTab(workspace, largeTab);
    if (order === "before") finishHandshake();
    expect(kvDelete).not.toHaveBeenCalled();
    release();
    await Promise.all([open, close]);
    expect(live.size).toBe(0);
  },
);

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

it.each(["queued", "queued before reset", "sent"])(
  "delivers a %s close after its connection resets",
  async (when) => {
    const { workspace, kvDelete, live, subscribers, ...host } = registry();
    const reset = when !== "queued before reset";
    const open = registerTab(workspace, largeTab);
    let lose!: (error: Error) => void;
    if (when === "sent") {
      host.release();
      await open;
      kvDelete.mockImplementationOnce(
        () => new Promise((_, reject) => (lose = reject)),
      );
    }
    const close = unregisterTab(workspace, largeTab);
    host.setReady(false);
    if (when === "sent") lose(new Error("connection lost"));
    else host.release();
    // The new session can start before or after the close reaches its turn.
    if (!reset) host.reconnect();
    await new Promise((resolve) => setTimeout(resolve));
    expect(live.size).toBe(1);

    if (reset) host.reconnect();
    host.setReady(true);
    expect(await close).toBe(3n);
    expect(live.size).toBe(0);
    expect(subscribers.size).toBe(0);
  },
);

it.each(["reopened", "replaced"])(
  "drops a close waiting for a reset connection once the tab is %s",
  async (event) => {
    const { workspace, live, subscribers, ...host } = registry();
    const open = registerTab(workspace, largeTab);
    const close = unregisterTab(workspace, largeTab);
    host.setReady(false);
    host.release();
    await open;
    if (event === "replaced") host.replace();
    host.reconnect();
    const reopen = event === "reopened" && registerTab(workspace, largeTab);
    host.setReady(true);
    await Promise.allSettled([close, reopen]);
    expect(live.size).toBe(1);
    expect(subscribers.size).toBe(0);
  },
);

it("reports a close the server refused without repeating it", async () => {
  const { workspace, kvDelete } = registry();
  kvDelete.mockRejectedValue(new Error("refused"));
  await expect(unregisterTab(workspace, largeTab)).rejects.toThrow("refused");
  expect(kvDelete).toHaveBeenCalledOnce();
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
