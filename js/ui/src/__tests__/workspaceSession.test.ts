import { flush, createRoot } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKSPACE_SESSION_STORAGE_KEY } from "../workspaceSessionUrl";
import type {
  StoredWorkspaceSession,
  StoredWorkspaceSessionDevice,
  WorkspaceSessionPatch,
} from "@yas-run/core";
import {
  nextWorkspaceName,
  WORKSPACE_SESSION_MAX_CATALOG_ENTRIES,
} from "@yas-run/core";
import {
  createWorkspaceSessionController,
  type WorkspaceSessionAttachmentLike,
  type WorkspaceSessionDeviceStoreLike,
  type WorkspaceSessionStoreLike,
} from "../workspaceSession";

const A = "123e4567-e89b-42d3-a456-426614174000";
const B = "123e4567-e89b-42d3-a456-426614174001";
const C = "123e4567-e89b-42d3-a456-426614174002";
const D = "123e4567-e89b-42d3-a456-426614174003";
const E = "123e4567-e89b-42d3-a456-426614174004";

function record(
  id: string,
  name: string,
  updatedAtUnixMs: number,
  activeRemotes: string[] = [],
): StoredWorkspaceSession {
  return {
    version: 1,
    id,
    name,
    createdAtUnixMs: updatedAtUnixMs - 1,
    updatedAtUnixMs,
    activeRemotes,
    workspace: {
      layout: null,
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
    },
  };
}

function device(
  attachedSessionIds: readonly string[],
  updatedAtUnixMs = 10,
): StoredWorkspaceSessionDevice {
  return {
    version: 1,
    deviceId: D,
    attachedSessionIds: [...attachedSessionIds],
    createdAtUnixMs: 1,
    updatedAtUnixMs,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

class FakeStore implements WorkspaceSessionStoreLike {
  sessions: StoredWorkspaceSession[];
  readonly created: Array<Record<string, unknown>> = [];
  readonly attached: string[] = [];
  readonly remoteMutations: Array<{
    id: string;
    name: string;
    active: boolean;
  }> = [];
  readonly remoteMutationDelays: Promise<void>[] = [];
  readonly attachDelays = new Map<string, Promise<void>[]>();
  invalidRecords: Array<{ key: string; message: string }> = [];
  quarantinedSessionIds: string[] = [];
  attachmentMissing = new Set<string>();
  updateFailure: Error | null = null;
  storeError: Error | null = null;
  storeStatus = "ready";
  startFailure: Error | null = null;
  startDelay: Promise<void> | null = null;
  startStarted = 0;
  readonly createDelays: Promise<void>[] = [];
  deleteFailures = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly attachmentListeners = new Map<string, Set<() => void>>();

  constructor(sessions: StoredWorkspaceSession[] = []) {
    this.sessions = sessions;
  }

  async start() {
    this.startStarted++;
    if (this.startDelay) await this.startDelay;
    if (this.startFailure) {
      const error = this.startFailure;
      this.startFailure = null;
      throw error;
    }
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getSnapshot() {
    return {
      status: this.storeStatus,
      sessions: this.sessions,
      error: this.storeError,
      invalidRecords: this.invalidRecords,
      quarantinedSessionIds: this.quarantinedSessionIds,
    };
  }

  getPresence(id: string): "available" | "quarantined" | "absent" {
    if (this.quarantinedSessionIds.includes(id)) return "quarantined";
    return this.sessions.some((session) => session.id === id)
      ? "available"
      : "absent";
  }

  async create(input: Record<string, unknown> = {}) {
    const delay = this.createDelays.shift();
    if (delay) await delay;
    this.created.push(input);
    const id = [C, E, B, A].find(
      (candidate) => !this.sessions.some((session) => session.id === candidate),
    );
    if (!id) throw new Error("test session IDs exhausted");
    let next = record(
      id,
      String(input.name ?? nextWorkspaceName(this.sessions)),
      100 + this.sessions.length,
      [...((input.activeRemotes as readonly string[] | undefined) ?? [])],
    );
    if (input.workspace) {
      next = { ...next, workspace: input.workspace as never };
    }
    this.sessions = [...this.sessions, next];
    this.emit();
    return next;
  }

  async rename(id: string, name: string) {
    return this.update(id, { name });
  }

  async delete(id: string) {
    if (this.deleteFailures.delete(id)) throw new Error("delete unavailable");
    this.sessions = this.sessions.filter((session) => session.id !== id);
    this.emit();
    this.emitAttachment(id);
  }

  async attach(id: string): Promise<WorkspaceSessionAttachmentLike> {
    this.attached.push(id);
    const delays = this.attachDelays.get(id);
    const delay = delays?.shift();
    if (delay) await delay;
    if (!this.find(id)) throw new Error("Workspace not found");
    let detached = false;
    return {
      id,
      getSnapshot: () =>
        detached || this.attachmentMissing.has(id)
          ? null
          : (this.find(id) ?? null),
      subscribe: (listener) => {
        let listeners = this.attachmentListeners.get(id);
        if (!listeners) {
          listeners = new Set();
          this.attachmentListeners.set(id, listeners);
        }
        listeners.add(listener);
        return () => {
          listeners?.delete(listener);
        };
      },
      update: (patch) => this.update(id, patch),
      setRemoteActive: (name, active) => this.setRemoteActive(id, name, active),
      rename: (name) => this.update(id, { name }),
      delete: () => this.delete(id),
      detach: () => {
        detached = true;
      },
    };
  }

  publish() {
    this.emit();
  }

  publishAttachment(id: string) {
    this.emitAttachment(id);
  }

  private find(id: string) {
    return this.sessions.find((session) => session.id === id);
  }

  async setRemoteActive(id: string, name: string, active: boolean) {
    this.remoteMutations.push({ id, name, active });
    const delay = this.remoteMutationDelays.shift();
    if (delay) await delay;
    const previous = this.find(id);
    if (!previous) throw new Error("Workspace not found");
    const names = new Set(previous.activeRemotes);
    if (active) names.add(name);
    else names.delete(name);
    return this.update(id, { activeRemotes: [...names] });
  }

  async update(id: string, patch: WorkspaceSessionPatch) {
    if (this.updateFailure) {
      const error = this.updateFailure;
      this.updateFailure = null;
      throw error;
    }
    const previous = this.find(id);
    if (!previous) throw new Error("Workspace not found");
    const next = {
      ...previous,
      ...patch,
      workspace: patch.workspace
        ? { ...previous.workspace, ...patch.workspace }
        : previous.workspace,
      updatedAtUnixMs: previous.updatedAtUnixMs + 1,
    } as StoredWorkspaceSession;
    this.sessions = this.sessions.map((session) =>
      session.id === id ? next : session,
    );
    this.emit();
    this.emitAttachment(id);
    return next;
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }

  private emitAttachment(id: string) {
    for (const listener of this.attachmentListeners.get(id) ?? []) listener();
  }
}

class FakeDeviceBackend {
  readonly listeners = new Set<() => void>();
  value: StoredWorkspaceSessionDevice | null;

  constructor(initial: StoredWorkspaceSessionDevice | null) {
    this.value = initial;
  }

  emit() {
    for (const listener of this.listeners) listener();
  }
}

class FakeDeviceStore implements WorkspaceSessionDeviceStoreLike {
  status = "ready";
  error: Error | null = null;
  readonly attached: string[] = [];
  readonly attachDelays = new Map<string, Promise<void>[]>();
  readonly attachFailures = new Set<string>();
  readonly detached: string[] = [];
  readonly detachDelays = new Map<string, Promise<void>[]>();
  readonly pruneCalls: string[][] = [];
  pruneNoops = 0;
  claimOverride:
    | ((sessionId: string) => {
        device: StoredWorkspaceSessionDevice;
        claimed: boolean;
      })
    | null = null;

  constructor(readonly backend: FakeDeviceBackend) {}

  async start() {}

  subscribe(listener: () => void) {
    this.backend.listeners.add(listener);
    return () => this.backend.listeners.delete(listener);
  }

  getSnapshot() {
    return {
      status: this.status,
      device: this.backend.value,
      error: this.error,
    };
  }

  async attach(sessionId: string) {
    this.attached.push(sessionId);
    const delay = this.attachDelays.get(sessionId)?.shift();
    if (delay) await delay;
    if (this.attachFailures.delete(sessionId)) {
      throw new Error("device attach unavailable");
    }
    const previous = this.backend.value;
    const ids = previous?.attachedSessionIds ?? [];
    if (!ids.includes(sessionId)) {
      this.backend.value = device(
        [...ids, sessionId],
        (previous?.updatedAtUnixMs ?? 0) + 1,
      );
      this.backend.emit();
    }
    return this.backend.value!;
  }

  async claimInitialSession(sessionId: string) {
    if (this.claimOverride) {
      const result = this.claimOverride(sessionId);
      this.backend.value = result.device;
      this.backend.emit();
      return result;
    }
    if (this.backend.value) {
      return { device: this.backend.value, claimed: false };
    }
    this.backend.value = device([sessionId]);
    this.backend.emit();
    return { device: this.backend.value, claimed: true };
  }

  async detach(sessionId: string) {
    this.detached.push(sessionId);
    const delay = this.detachDelays.get(sessionId)?.shift();
    if (delay) await delay;
    const previous = this.backend.value;
    if (!previous) return null;
    this.backend.value = device(
      previous.attachedSessionIds.filter((id) => id !== sessionId),
      previous.updatedAtUnixMs + 1,
    );
    this.backend.emit();
    return this.backend.value;
  }

  async reorder(sessionIds: readonly string[]) {
    if (!this.backend.value) return null;
    this.backend.value = device(
      sessionIds,
      this.backend.value.updatedAtUnixMs + 1,
    );
    this.backend.emit();
    return this.backend.value;
  }

  async pruneDeleted(validSessionIds: ReadonlySet<string> | readonly string[]) {
    const valid = new Set(validSessionIds);
    this.pruneCalls.push([...valid]);
    if (!this.backend.value) return null;
    if (this.pruneNoops > 0) {
      this.pruneNoops--;
      return this.backend.value;
    }
    this.backend.value = device(
      this.backend.value.attachedSessionIds.filter((id) => valid.has(id)),
      this.backend.value.updatedAtUnixMs + 1,
    );
    this.backend.emit();
    return this.backend.value;
  }
}

function setup(
  store: FakeStore,
  initialHash: string,
  deviceStore = new FakeDeviceStore(new FakeDeviceBackend(null)),
) {
  history.replaceState(null, "", `/app${initialHash}`);
  let dispose = () => {};
  const controller = createRoot((rootDispose) => {
    dispose = rootDispose;
    return createWorkspaceSessionController({
      store,
      deviceStore,
      initialHash,
    });
  });
  return { controller, deviceStore, dispose };
}

afterEach(() => {
  vi.restoreAllMocks();
  // The attachment is device state now, not URL state, so it outlives a test
  // unless it is cleared: without this, one test's selection is the next
  // test's boot.
  localStorage.removeItem(WORKSPACE_SESSION_STORAGE_KEY);
});

describe("workspace controller", () => {
  it("retains backend startup failure without opening the manager", async () => {
    const store = new FakeStore([record(A, "Backend", 10)]);
    store.startFailure = new Error("home KV unavailable");
    const deviceStore = new FakeDeviceStore(new FakeDeviceBackend(device([A])));
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);

    await controller.start();
    expect(controller.binding()).toBeNull();
    expect(controller.managerOpen()).toBe(false);
    expect(controller.error()).toBe("home KV unavailable");
    controller.openManager();
    flush();
    expect(controller.managerOpen()).toBe(true);
    controller.closeManager();
    flush();
    expect(controller.managerOpen()).toBe(false);

    await controller.retry();
    expect(controller.current()?.id).toBe(A);
    dispose();
  });

  it("keeps the manager visible instead of returning to first-boot loading while retrying startup", async () => {
    const store = new FakeStore([record(A, "Backend", 10)]);
    store.startFailure = new Error("home KV unavailable");
    const deviceStore = new FakeDeviceStore(new FakeDeviceBackend(device([A])));
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);

    await controller.start();
    controller.openManager();
    const retryDelay = deferred();
    store.startDelay = retryDelay.promise;
    const retrying = controller.retry();
    await vi.waitFor(() => expect(store.startStarted).toBe(2));

    expect(controller.loading()).toBe(false);
    expect(controller.managerOpen()).toBe(true);

    retryDelay.resolve();
    await retrying;
    expect(controller.current()?.id).toBe(A);
    dispose();
  });

  it("retains and retries a failed durable patch without opening the manager", async () => {
    const store = new FakeStore([record(A, "Backend", 10)]);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A]))),
    );
    await controller.start();
    controller.binding()?.finishRestoring();

    store.updateFailure = new Error("durable commit failed");
    await expect(
      controller.binding()!.patch({ name: "Retried" }),
    ).rejects.toThrow("durable commit failed");
    expect(controller.managerOpen()).toBe(false);
    expect(controller.error()).toBe("durable commit failed");

    await controller.retry();
    expect(controller.current()?.name).toBe("Retried");
    expect(controller.error()).toBeNull();
    dispose();
  });

  it("retries the live workspace queue instead of replaying a superseded patch", async () => {
    const store = new FakeStore([record(A, "Backend", 10)]);
    const { controller, dispose } = setup(store, `#session=${A}`);
    await controller.start();
    const binding = controller.binding()!;
    const retry = vi.fn(async () => {});
    store.updateFailure = new Error("offline");
    await expect(
      binding.patch(
        { workspace: { assignments: { "0": "surface:dev:7" } } },
        undefined,
        retry,
      ),
    ).rejects.toThrow("offline");

    // A peer occupied the pane and the failed automatic placement is gone.
    await store.update(A, {
      workspace: { assignments: { "0": "surface:dev:9" } },
    });
    await controller.retry();
    expect(controller.current()?.workspace.assignments).toEqual({
      "0": "surface:dev:9",
    });
    expect(retry).toHaveBeenCalledOnce();
    expect(controller.error()).toBeNull();
    dispose();
  });

  it.each(["remote", "rename", "reselect"])(
    "keeps the failed layout retry after an unrelated %s succeeds",
    async (operation) => {
      const store = new FakeStore([record(A, "One", 20)]);
      const { controller, dispose } = setup(store, `#session=${A}`);
      await controller.start();
      const retry = vi.fn(async () => {});
      store.updateFailure = new Error("layout unavailable");
      await expect(
        controller
          .binding()!
          .patch({ workspace: { assignments: {} } }, undefined, retry),
      ).rejects.toThrow("layout unavailable");

      if (operation === "remote") await controller.setRemoteActive("lab", true);
      else if (operation === "rename") await controller.rename(A, "Renamed");
      else await controller.select(A);
      expect(controller.error()).toBe("layout unavailable");
      await controller.retry();
      expect(retry).toHaveBeenCalledOnce();
      expect(controller.error()).toBeNull();
      controller.dispose();
      dispose();
    },
  );

  it("keeps independent remote and layout retries when a live retry fails", async () => {
    const store = new FakeStore([record(A, "One", 20)]);
    const { controller, dispose } = setup(store, `#session=${A}`);
    await controller.start();
    store.updateFailure = new Error("remote unavailable");
    await expect(controller.setRemoteActive("lab", true)).rejects.toThrow(
      "remote unavailable",
    );
    const retry = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new Error("still offline"));
    store.updateFailure = new Error("layout unavailable");
    await expect(
      controller
        .binding()!
        .patch({ workspace: { assignments: {} } }, undefined, retry),
    ).rejects.toThrow("layout unavailable");
    expect(controller.error()).toBe("layout unavailable");
    await expect(controller.retry()).rejects.toThrow("still offline");
    expect(controller.error()).toBe("still offline");
    await controller.retry();
    expect(retry).toHaveBeenCalledTimes(2);
    expect(controller.error()).toBe("remote unavailable");
    await controller.retry();
    expect(controller.current()?.activeRemotes).toEqual(["lab"]);
    expect(controller.error()).toBeNull();
    controller.dispose();
    dispose();
  });

  it("clears a save failure that arrives during a successful switch", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const { controller, deviceStore, dispose } = setup(store, `#session=${A}`);
    await controller.start();
    const delayed = deferred();
    deviceStore.attachDelays.set(B, [delayed.promise]);
    const switching = controller.select(B);
    await vi.waitFor(() => expect(deviceStore.attached).toContain(B));
    store.updateFailure = new Error("old save failed");
    await expect(controller.binding()!.patch({ name: "Old" })).rejects.toThrow(
      "old save failed",
    );
    delayed.resolve();
    await switching;
    expect(controller.current()?.id).toBe(B);
    expect(controller.error()).toBeNull();
    controller.dispose();
    dispose();
  });

  it.each(["saved", "deleted", "reattached", "cleanup", "remote"])(
    "keeps the active retry when an old attachment drains (%s)",
    async (outcome) => {
      const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
      const { controller, dispose } = setup(
        store,
        `#session=${A}`,
        new FakeDeviceStore(new FakeDeviceBackend(device([A, B]))),
      );
      await controller.start();
      const old = controller.binding()!;
      const delayed = deferred();
      let pending: Promise<unknown> | undefined;
      if (outcome === "remote") {
        store.remoteMutationDelays.push(delayed.promise);
        pending = old.setRemoteActive("lab", true);
      } else if (outcome === "saved" || outcome === "reattached") {
        const update = store.update.bind(store);
        vi.spyOn(store, "update").mockImplementationOnce(async (id, patch) => {
          await delayed.promise;
          return update(id, patch);
        });
        pending = old.patch({ name: "Old" });
      }

      if (outcome === "deleted") await controller.delete(A);
      else await controller.select(B);
      if (outcome === "reattached") await controller.select(A);

      const retry = vi.fn(async () => {});
      store.updateFailure = new Error("active save failed");
      await expect(
        controller.binding()!.patch({ name: "Current" }, undefined, retry),
      ).rejects.toThrow("active save failed");

      delayed.resolve();
      // Cleanup can submit one last edit after the binding was detached.
      pending ??= old.patch({ name: "Cleanup" });
      if (outcome === "deleted")
        await expect(pending).rejects.toThrow("Workspace not found");
      else await pending;
      expect(controller.error()).toBe("active save failed");
      await controller.retry();
      expect(retry).toHaveBeenCalledOnce();
      controller.dispose();
      dispose();
    },
  );

  it("offers to retry the last save of a workspace the user has left", async () => {
    const store = new FakeStore([
      record(A, "One", 20),
      record(B, "Two", 10),
      record(C, "Three", 5),
    ]);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A, B, C]))),
    );
    await controller.start();
    const old = controller.binding()!;
    await controller.select(B);
    const edit = { workspace: { panels: { debugOpen: true } } };
    const resample = vi.fn(async () => {});
    store.updateFailure = new Error("offline");
    await expect(old.patch(edit, undefined, resample)).rejects.toThrow(
      "offline",
    );
    expect(controller.error()).toBe("One: offline");

    // The workspace on screen reports first, and keeps its own Retry.
    store.updateFailure = new Error("active save failed");
    await expect(
      controller.binding()!.patch({ name: "Current" }),
    ).rejects.toThrow("active save failed");
    expect(controller.error()).toBe("active save failed");
    await controller.retry();
    expect(controller.error()).toBe("One: offline");

    // A failed switch leaves the message up.
    store.attachmentMissing.add(C);
    await expect(controller.select(C)).rejects.toThrow();
    store.attachmentMissing.delete(C);
    // Reselecting the tab dismisses the switch error above it.
    await controller.select(B);
    expect(controller.error()).toBe("One: offline");
    store.updateFailure = new Error("still offline");
    await expect(controller.retry()).rejects.toThrow("still offline");
    expect(controller.error()).toBe("One: still offline");
    await controller.retry();
    expect(controller.error()).toBeNull();
    // The disposed UI cannot be sampled again, so the edit itself is resent.
    expect(resample).not.toHaveBeenCalled();
    expect(
      store.sessions.find(({ id }) => id === A)?.workspace.panels.debugOpen,
    ).toBe(true);
    expect(controller.current()?.id).toBe(B);
    controller.dispose();
    dispose();
  });

  it.each(["switch", "delete", "return"])(
    "settles a failed final save on %s",
    async (action) => {
      const store = new FakeStore([
        record(A, "One", 20),
        record(B, "Two", 10),
        record(C, "Three", 5),
      ]);
      const { controller, dispose } = setup(
        store,
        `#session=${A}`,
        new FakeDeviceStore(new FakeDeviceBackend(device([A, B, C]))),
      );
      await controller.start();
      const old = controller.binding()!;
      await controller.select(B);
      const fail = async () => {
        store.updateFailure = new Error("offline");
        await expect(old.patch({ name: "One" })).rejects.toThrow("offline");
        expect(controller.error()).toBe("One: offline");
      };
      if (action === "return") {
        // The new attachment for the same workspace never saw this edit.
        await controller.select(A);
        await fail();
        await controller.binding()!.patch({ name: "One" });
        expect(controller.error()).toBe("One: offline");
        await controller.retry();
      } else {
        await fail();
        if (action === "switch") await controller.select(C);
        else await controller.delete(A);
      }
      expect(controller.error()).toBeNull();
      controller.dispose();
      dispose();
    },
  );

  it.each(["patch", "rename", "remote"])(
    "keeps a newer watched layout when a %s response arrives late",
    async (operation) => {
      const store = new FakeStore([record(A, "Backend", 10)]);
      const { controller, dispose } = setup(store, `#session=${A}`);
      await controller.start();
      const binding = controller.binding()!;
      binding.finishRestoring();

      const update = store.update.bind(store);
      const peer = { "0": "terminal:dev:2" };
      vi.spyOn(store, "update").mockImplementationOnce(async (id, patch) => {
        const saved = await update(id, patch);
        await update(id, { workspace: { assignments: peer } });
        return saved;
      });
      if (operation === "patch") {
        await binding.patch({
          workspace: { assignments: { "0": "terminal:dev:1" } },
        });
      } else if (operation === "rename") {
        await controller.rename(A, "Renamed");
      } else {
        await controller.setRemoteActive("lab", true);
      }

      expect(binding.current().workspace.assignments).toEqual(peer);
      dispose();
    },
  );

  it.each(["fresh", "cached", "quarantined"])(
    "keeps a %s watched restore with an older timestamp than the delayed response",
    async (snapshot) => {
      const original = record(A, "Original", 10);
      const store = new FakeStore([original]);
      const { controller, dispose } = setup(store, `#session=${A}`);
      await controller.start();
      const quarantine = () => {
        if (snapshot !== "quarantined") return;
        store.quarantinedSessionIds = [A];
        store.attachmentMissing.add(A);
        store.publishAttachment(A);
      };
      // The attachment can return to the same snapshot, including null,
      // after publishing both the local save and a peer's restore.
      quarantine();
      const update = store.update.bind(store);
      vi.spyOn(store, "update").mockImplementationOnce(async (id, patch) => {
        store.quarantinedSessionIds = [];
        store.attachmentMissing.delete(A);
        const saved = await update(id, patch);
        store.sessions = [
          snapshot === "cached" ? original : structuredClone(original),
        ];
        store.publish();
        store.publishAttachment(id);
        quarantine();
        return saved;
      });

      await controller.binding()!.patch({
        workspace: { assignments: { "0": "terminal:dev:1" } },
      });
      expect(controller.current()).toEqual(original);
      dispose();
    },
  );

  it("accepts a newer no-op patch result before the watch catches up", async () => {
    const store = new FakeStore([record(A, "Backend", 10)]);
    const { controller, dispose } = setup(store, `#session=${A}`);
    await controller.start();
    const binding = controller.binding()!;
    const fetched = record(A, "Backend", 11);
    fetched.workspace.assignments = { "0": "terminal:dev:2" };
    vi.spyOn(store, "update").mockResolvedValueOnce(fetched);

    await binding.patch({
      workspace: { assignments: fetched.workspace.assignments },
    });
    expect(binding.current()).toEqual(fetched);
    dispose();
  });

  it("retains and retries a failed current-tab device reattach", async () => {
    const store = new FakeStore([record(A, "Backend", 10)]);
    const backend = new FakeDeviceBackend(device([A]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();
    backend.value = device([]);
    deviceStore.attachFailures.add(A);

    await expect(controller.select(A)).rejects.toThrow(
      "device attach unavailable",
    );
    // Let the device reconciliation scheduled by the failed write run
    // before the user opens the manager to retry it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(controller.current()?.id).toBe(A);
    expect(controller.managerOpen()).toBe(false);
    expect(controller.error()).toBe("device attach unavailable");

    await controller.retry();
    expect(backend.value?.attachedSessionIds).toEqual([A]);
    expect(controller.error()).toBeNull();
    expect(controller.managerOpen()).toBe(false);
    dispose();
  });

  it.each(["local", "external"])(
    "honors a later %s detach after a failed device reattach",
    async (source) => {
      const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
      const backend = new FakeDeviceBackend(device([A, B]));
      const { controller, deviceStore, dispose } = setup(
        store,
        `#session=${A}`,
        new FakeDeviceStore(backend),
      );
      await controller.start();
      backend.value = device([B]);
      deviceStore.attachFailures.add(A);
      await expect(controller.select(A)).rejects.toThrow(
        "device attach unavailable",
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(controller.current()?.id).toBe(A);
      if (source === "local") {
        await controller.detach(A);
      } else {
        const peer = new FakeDeviceStore(backend);
        await peer.attach(A);
        expect(controller.error()).toBeNull();
        await peer.detach(A);
      }
      await vi.waitFor(() => expect(controller.current()?.id).toBe(B));
      expect(controller.error()).toBeNull();
      expect(controller.attachedSessionIds()).toEqual([B]);
      controller.dispose();
      dispose();
    },
  );

  it("warns about invalid records without hiding a valid selected session", async () => {
    const store = new FakeStore([record(A, "Valid", 10)]);
    store.invalidRecords = [
      {
        key: "ui/workspace-sessions/v1/broken",
        message: "invalid JSON",
      },
    ];
    store.storeError = new Error("1 workspace record quarantined");
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A]))),
    );
    await controller.start();

    expect(controller.current()?.name).toBe("Valid");
    expect(controller.binding()).not.toBeNull();
    expect(controller.managerOpen()).toBe(false);
    expect(controller.warnings()).toEqual([
      "ui/workspace-sessions/v1/broken: invalid JSON",
    ]);
    expect(controller.error()).toBeNull();

    store.storeStatus = "loading";
    store.storeError = new Error("watch disconnected");
    store.publish();
    flush();
    expect(controller.error()).toBe("watch disconnected");
    store.storeStatus = "ready";
    store.storeError = new Error("1 workspace record quarantined");
    store.publish();
    flush();
    expect(controller.error()).toBeNull();
    dispose();
  });

  it("preserves a quarantined session ID in device membership", async () => {
    const store = new FakeStore([record(A, "Valid", 10)]);
    store.invalidRecords = [
      {
        key: `ui/workspace-sessions/v1/${B}`,
        message: "invalid JSON",
      },
    ];
    store.storeError = new Error("1 workspace record quarantined");
    const deviceStore = new FakeDeviceStore(
      new FakeDeviceBackend(device([A, B])),
    );
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();
    await Promise.resolve();

    expect(controller.attachedSessionIds()).toEqual([A, B]);
    expect(deviceStore.pruneCalls.every((call) => call.includes(B))).toBe(true);
    dispose();
  });

  it("prunes deleted tabs when quarantine fills the warning list and omits a valid device tab", async () => {
    const store = new FakeStore([record(A, "One", 10)]);
    const hidden = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    store.quarantinedSessionIds = Array.from(
      { length: WORKSPACE_SESSION_MAX_CATALOG_ENTRIES },
      (_, i) => `22222222-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    // The last key remains in the watch beyond both bounded lists. C was deleted.
    vi.spyOn(store, "getPresence").mockImplementation((id) =>
      id === hidden ? "quarantined" : id === A ? "available" : "absent",
    );
    const backend = new FakeDeviceBackend(device([A, hidden, C]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();
    await vi.waitFor(() => expect(deviceStore.pruneCalls).toHaveLength(1));
    expect(deviceStore.pruneCalls[0].length).toBeLessThanOrEqual(
      WORKSPACE_SESSION_MAX_CATALOG_ENTRIES,
    );
    expect(backend.value?.attachedSessionIds).toEqual([A, hidden]);
    expect(controller.error()).toBeNull();
    controller.dispose();
    dispose();
  });

  it("keeps a selected last-good binding when its replacement is quarantined", async () => {
    const store = new FakeStore([
      record(A, "Last good", 10),
      record(B, "Other tab", 9),
    ]);
    const deviceStore = new FakeDeviceStore(
      new FakeDeviceBackend(device([A, B])),
    );
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();

    store.quarantinedSessionIds = [A];
    store.invalidRecords = [
      {
        key: `ui/workspace-sessions/v1/${A}`,
        message: "invalid replacement",
      },
    ];
    store.storeError = new Error("1 workspace record quarantined");
    store.attachmentMissing.add(A);
    store.publish();
    store.publishAttachment(A);
    await Promise.resolve();

    expect(controller.current()?.name).toBe("Last good");
    expect(controller.binding()?.id).toBe(A);
    expect(controller.attachedSessionIds()).toEqual([A, B]);
    expect(deviceStore.detached).not.toContain(A);
    expect(controller.warnings()[0]).toContain("invalid replacement");
    dispose();
  });

  it("selects only from this device's tab list, not the newest server session", async () => {
    const store = new FakeStore([
      record(A, "Device tab", 10),
      record(B, "New but unattached", 20),
    ]);
    const { controller, dispose } = setup(
      store,
      "",
      new FakeDeviceStore(new FakeDeviceBackend(device([A]))),
    );
    await controller.start();

    expect(controller.current()?.id).toBe(A);
    expect(controller.attachedSessionIds()).toEqual([A]);
    expect(location.pathname + location.search + location.hash).toBe("/app");
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(A);
    dispose();
  });

  it("atomically creates and attaches workspace 1 for an absent device", async () => {
    const store = new FakeStore([record(A, "Unattached", 20, ["hound"])]);
    const { controller, deviceStore, dispose } = setup(store, "");
    await controller.start();

    expect(store.created[0]).toMatchObject({
      activeRemotes: [],
    });
    expect(store.created[0]).not.toHaveProperty("name");
    expect(controller.current()?.name).toBe("1");
    expect(controller.current()?.activeRemotes).toEqual([]);
    expect(deviceStore.backend.value?.attachedSessionIds).toEqual([C]);
    dispose();
  });

  it("preserves the winning workspace if navigation repeats a pending initial claim", async () => {
    const store = new FakeStore();
    const { controller, deviceStore, dispose } = setup(store, "");
    const entered = deferred();
    const delay = deferred();
    const claim = deviceStore.claimInitialSession.bind(deviceStore);
    vi.spyOn(deviceStore, "claimInitialSession").mockImplementationOnce(
      async (id) => {
        entered.resolve();
        await delay.promise;
        return claim(id);
      },
    );
    const starting = controller.start();
    await entered.promise;
    window.dispatchEvent(new PopStateEvent("popstate"));
    delay.resolve();
    await starting;
    await vi.waitFor(() => expect(controller.current()?.id).toBe(C));
    expect(store.sessions.map((session) => session.id)).toEqual([C]);
    expect(controller.attachedSessionIds()).toEqual([C]);
    controller.dispose();
    dispose();
  });

  it("keeps a later selection when orphan cleanup finishes after an empty initial claim", async () => {
    const store = new FakeStore([record(B, "Saved", 20)]);
    const { controller, deviceStore, dispose } = setup(store, "");
    deviceStore.claimOverride = () => ({ device: device([]), claimed: false });
    const entered = deferred();
    const delay = deferred();
    const remove = store.delete.bind(store);
    vi.spyOn(store, "delete").mockImplementationOnce(async (id) => {
      entered.resolve();
      await delay.promise;
      await remove(id);
    });
    const starting = controller.start();
    await entered.promise;
    await controller.select(B);
    delay.resolve();
    await starting;
    expect(controller.current()?.id).toBe(B);
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(B);
    controller.dispose();
    dispose();
  });

  it("does not create a workspace for an intentionally empty device", async () => {
    const store = new FakeStore([record(A, "Saved", 20)]);
    const { controller, dispose } = setup(
      store,
      "",
      new FakeDeviceStore(new FakeDeviceBackend(device([]))),
    );
    await controller.start();

    expect(store.created).toHaveLength(0);
    expect(controller.current()).toBeNull();
    expect(controller.managerOpen()).toBe(false);
    expect(location.hash).toBe("");
    dispose();
  });

  it("retains an error for a malformed explicit session ID", async () => {
    const store = new FakeStore([record(A, "Device tab", 20)]);
    const { controller, dispose } = setup(
      store,
      "#workspace=malformed",
      new FakeDeviceStore(new FakeDeviceBackend(device([A]))),
    );
    await controller.start();

    expect(controller.current()).toBeNull();
    expect(controller.managerOpen()).toBe(false);
    expect(controller.error()).toBe("The URL contains an invalid workspace ID");
    expect(store.created).toHaveLength(0);
    dispose();
  });

  it("loses an initial claim race without blocking on orphan cleanup", async () => {
    const store = new FakeStore([record(B, "Winner", 20)]);
    const deviceStore = new FakeDeviceStore(new FakeDeviceBackend(null));
    deviceStore.claimOverride = () => ({
      device: device([B]),
      claimed: false,
    });
    const { controller, dispose } = setup(store, "", deviceStore);
    // The candidate is C with this catalogue; make best-effort cleanup fail.
    store.deleteFailures.add(C);
    await controller.start();

    expect(controller.current()?.id).toBe(B);
    expect(controller.error()).toContain("unused workspace");
    dispose();
  });

  it("auto-attaches a URL workspace to this device without pushing history", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const push = vi.spyOn(history, "pushState");
    const deviceStore = new FakeDeviceStore(new FakeDeviceBackend(device([A])));
    const { controller, dispose } = setup(store, `#session=${B}`, deviceStore);
    push.mockClear();
    await controller.start();

    expect(controller.current()?.id).toBe(B);
    expect(controller.attachedSessionIds()).toEqual([A, B]);
    expect(push).not.toHaveBeenCalled();
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(B);
    expect(location.hash).toBe("");
    dispose();
  });

  it("creates, renames, switches, detaches adjacent, and deletes tabs", async () => {
    const store = new FakeStore([record(A, "1", 20), record(B, "2", 10)]);
    const deviceStore = new FakeDeviceStore(
      new FakeDeviceBackend(device([A, B])),
    );
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();

    await controller.create();
    expect(controller.attachedSessionIds()).toEqual([A, B, C]);
    expect(controller.current()?.id).toBe(C);
    expect(controller.current()?.name).toBe("3");
    expect(controller.current()?.activeRemotes).toEqual([]);

    await controller.rename(C, "Renamed");
    expect(
      controller.attachedSessions().map((session) => session.name),
    ).toEqual(["1", "2", "Renamed"]);

    await controller.select(B);
    await controller.detach(B);
    expect(controller.attachedSessionIds()).toEqual([A, C]);
    expect(controller.current()?.id).toBe(C);

    await controller.delete(C);
    expect(controller.attachedSessionIds()).toEqual([A]);
    expect(controller.current()?.id).toBe(A);
    expect(store.sessions.some((session) => session.id === C)).toBe(false);
    dispose();
  });

  it("takes the session out of the address and never puts one back", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A, B]))),
    );
    await controller.start();
    const push = vi.spyOn(history, "pushState");
    const replace = vi.spyOn(history, "replaceState");

    // The one address rewrite there is: cleaning the share link this test
    // booted with. After that the attachment is device state, so selecting and
    // closing tabs touch storage and leave history alone entirely.
    // Boot already cleaned the share link this test arrived with, so from
    // here the address is finished: selecting and closing tabs are device
    // state and touch history not at all.
    expect(location.hash).toBe("");
    await controller.select(B);
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(B);
    await controller.detach(B);
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(A);
    expect(location.hash).toBe("");
    expect(controller.attachedSessionIds()).toEqual([A]);
    dispose();
  });

  it("reflects same-device tab, rename, detach, and selection changes live", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A]));
    const first = setup(store, "", new FakeDeviceStore(backend));
    await first.controller.start();
    const second = setup(store, "", new FakeDeviceStore(backend));
    await second.controller.start();

    await first.controller.attach(B);
    expect(second.controller.attachedSessionIds()).toEqual([A, B]);
    await first.controller.rename(B, "Two renamed");
    expect(
      second.controller.attachedSessions().find((session) => session.id === B)
        ?.name,
    ).toBe("Two renamed");

    await second.controller.select(B);
    await first.controller.select(A);
    await first.controller.detach(B);
    await vi.waitFor(() => expect(second.controller.current()?.id).toBe(A));
    expect(second.controller.attachedSessionIds()).toEqual([A]);

    first.dispose();
    second.dispose();
  });

  it("uses semantic remote membership mutations and preserves missing names", async () => {
    const store = new FakeStore([
      record(A, "One", 20, ["temporarily-missing", "hound"]),
    ]);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A]))),
    );
    await controller.start();
    await controller.setRemoteActive("lab", true);
    await controller.setRemoteActive("hound", false);

    expect(store.remoteMutations).toEqual([
      { id: A, name: "lab", active: true },
      { id: A, name: "hound", active: false },
    ]);
    expect(controller.current()?.activeRemotes).toEqual([
      "temporarily-missing",
      "lab",
    ]);
    dispose();
  });

  it("serializes rapid remote toggles so the latest intent lands last", async () => {
    const store = new FakeStore([record(A, "One", 20)]);
    const firstMutation = deferred();
    store.remoteMutationDelays.push(firstMutation.promise);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A]))),
    );
    await controller.start();

    const activate = controller.setRemoteActive("lab", true);
    const deactivate = controller.setRemoteActive("lab", false);
    await vi.waitFor(() =>
      expect(store.remoteMutations).toEqual([
        { id: A, name: "lab", active: true },
      ]),
    );

    firstMutation.resolve();
    await Promise.all([activate, deactivate]);
    expect(store.remoteMutations).toEqual([
      { id: A, name: "lab", active: true },
      { id: A, name: "lab", active: false },
    ]);
    expect(controller.current()?.activeRemotes).toEqual([]);
    dispose();
  });

  it.each(["before", "after"])(
    "never retries a remote toggle that failed %s its replacement was queued",
    async (timing) => {
      const store = new FakeStore([record(A, "One", 20)]);
      const { controller, dispose } = setup(store, `#session=${A}`);
      await controller.start();
      const save = vi.fn(async () => {});
      store.updateFailure = new Error("layout unavailable");
      await expect(
        controller
          .binding()!
          .patch({ workspace: { assignments: {} } }, undefined, save),
      ).rejects.toThrow("layout unavailable");

      const delay = deferred();
      store.remoteMutationDelays.push(Promise.resolve(), delay.promise);
      store.updateFailure = new Error("activation failed");
      const activation = expect(
        controller.setRemoteActive("lab", true),
      ).rejects.toThrow("activation failed");
      if (timing === "before") await activation;
      // Another remote holds the queue while the user changes their mind.
      const other = controller.setRemoteActive("build", true);
      const deactivate = controller.setRemoteActive("lab", false);
      if (timing === "after") await activation;
      await vi.waitFor(() => expect(store.remoteMutations).toHaveLength(2));
      const retry = controller.retry();
      delay.resolve();
      await Promise.all([other, deactivate, retry]);
      expect(controller.current()?.activeRemotes).toEqual(["build"]);
      expect(save).toHaveBeenCalledOnce();
      expect(controller.error()).toBeNull();
      controller.dispose();
      dispose();
    },
  );

  it("cancels a delayed tab selection when the current tab is reselected", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A, B]))),
    );
    await controller.start();
    controller.binding()?.finishRestoring();
    const delayed = deferred();
    store.attachDelays.set(B, [delayed.promise]);

    const selectB = controller.select(B);
    await Promise.resolve();
    await controller.select(A);
    delayed.resolve();
    await selectB;

    expect(controller.current()?.id).toBe(A);
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(A);
    expect(location.hash).toBe("");
    dispose();
  });

  it("cancels delayed history attachment when navigation returns to the current tab", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A, B]))),
    );
    await controller.start();
    const delayed = deferred();
    store.attachDelays.set(B, [delayed.promise]);

    history.pushState(null, "", `/app#session=${B}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() =>
      expect(store.attached.filter((id) => id === B)).toHaveLength(1),
    );
    history.pushState(null, "", `/app#session=${A}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await Promise.resolve();
    delayed.resolve();
    await vi.waitFor(() => expect(controller.current()?.id).toBe(A));

    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(A);
    // The address keeps whatever this synthetic navigation set. Cleaning
    // happens where an id actually reaches a person — at boot, and when a
    // tab is selected — and a navigation that lands back on the tab already
    // open selects nothing, so nothing cleans it.
    dispose();
  });

  it("treats a repeated history target as new after an intervening tab selection", async () => {
    const store = new FakeStore([
      record(A, "One", 30),
      record(B, "Two", 20),
      record(C, "Three", 10),
    ]);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A, B, C]))),
    );
    await controller.start();
    const delayed = deferred();
    store.attachDelays.set(B, [delayed.promise]);

    history.pushState(null, "", `/app#session=${B}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() =>
      expect(store.attached.filter((id) => id === B)).toHaveLength(1),
    );

    await controller.select(C);
    history.replaceState(null, "", `/app#session=${B}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() => expect(controller.current()?.id).toBe(B));
    expect(store.attached.filter((id) => id === B)).toHaveLength(2);

    delayed.resolve();
    await Promise.resolve();
    expect(controller.current()?.id).toBe(B);
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(B);
    expect(location.hash).toBe("");
    dispose();
  });

  it("reattaches a tab detached on this device while its selection was pending", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A, B]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();
    const delayed = deferred();
    store.attachDelays.set(B, [delayed.promise]);

    const selecting = controller.select(B);
    await vi.waitFor(() =>
      expect(store.attached.filter((id) => id === B)).toHaveLength(1),
    );
    await new FakeDeviceStore(backend).detach(B);
    delayed.resolve();
    await selecting;

    expect(controller.current()?.id).toBe(B);
    expect(backend.value?.attachedSessionIds).toEqual([A, B]);
    expect(deviceStore.attached).toContain(B);
    dispose();
  });

  it("reattaches an adjacent target detached while selected-tab detach is pending", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A, B]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();
    const delayed = deferred();
    store.attachDelays.set(B, [delayed.promise]);

    const detaching = controller.detach(A);
    await vi.waitFor(() =>
      expect(store.attached.filter((id) => id === B)).toHaveLength(1),
    );
    await new FakeDeviceStore(backend).detach(B);
    delayed.resolve();
    await detaching;

    expect(controller.current()?.id).toBe(B);
    expect(backend.value?.attachedSessionIds).toEqual([B]);
    expect(deviceStore.attached).toContain(B);
    dispose();
  });

  it("lets a newer detach cancel a pending selection of that tab", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A, B]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();
    const delayed = deferred();
    store.attachDelays.set(B, [delayed.promise]);

    const selecting = controller.select(B);
    await vi.waitFor(() =>
      expect(store.attached.filter((id) => id === B)).toHaveLength(1),
    );
    await controller.detach(B);
    delayed.resolve();
    await selecting;

    expect(controller.current()?.id).toBe(A);
    expect(backend.value?.attachedSessionIds).toEqual([A]);
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(A);
    expect(location.hash).toBe("");
    dispose();
  });

  it("lets a newer delete cancel a pending selection of that session", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A, B]));
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(backend),
    );
    await controller.start();
    const delayed = deferred();
    store.attachDelays.set(B, [delayed.promise]);

    const selecting = controller.select(B);
    await vi.waitFor(() =>
      expect(store.attached.filter((id) => id === B)).toHaveLength(1),
    );
    await controller.delete(B);
    delayed.resolve();
    await selecting;

    expect(controller.current()?.id).toBe(A);
    expect(store.sessions.some((session) => session.id === B)).toBe(false);
    expect(backend.value?.attachedSessionIds).toEqual([A]);
    dispose();
  });

  it("does not attach a canceled slow selection after a newer tab wins", async () => {
    const store = new FakeStore([
      record(A, "One", 30),
      record(B, "Two", 20),
      record(C, "Three", 10),
    ]);
    const backend = new FakeDeviceBackend(device([A]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();
    const delayed = deferred();
    store.attachDelays.set(B, [delayed.promise]);

    const selectB = controller.select(B);
    await vi.waitFor(() =>
      expect(store.attached.filter((id) => id === B)).toHaveLength(1),
    );
    await controller.select(C);
    delayed.resolve();
    await selectB;

    expect(controller.current()?.id).toBe(C);
    expect(backend.value?.attachedSessionIds).toEqual([A, C]);
    expect(deviceStore.attached).not.toContain(B);
    dispose();
  });

  it("does not commit a session deleted while device attachment is pending", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();
    const delayed = deferred();
    deviceStore.attachDelays.set(B, [delayed.promise]);

    const selecting = controller.select(B);
    await vi.waitFor(() => expect(deviceStore.attached).toContain(B));
    await store.delete(B);
    delayed.resolve();
    await expect(selecting).rejects.toThrow("Workspace not found");

    expect(controller.current()?.id).toBe(A);
    expect(backend.value?.attachedSessionIds).toEqual([A]);
    expect(deviceStore.detached).toContain(B);
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(A);
    expect(location.hash).toBe("");
    dispose();
  });

  it("keeps lifecycle listeners after a missing initial URL is recovered in the manager", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${C}`, deviceStore);
    await controller.start();

    expect(controller.current()).toBeNull();
    expect(controller.error()).toContain("not found");
    await controller.attach(A);

    history.pushState(null, "", `/app#session=${B}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() => expect(controller.current()?.id).toBe(B));
    await new FakeDeviceStore(backend).detach(B);
    await vi.waitFor(() => expect(controller.current()?.id).toBe(A));

    expect(controller.attachedSessionIds()).toEqual([A]);
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(A);
    expect(location.hash).toBe("");
    dispose();
  });

  it("malformed navigation cancels a delayed valid selection", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A, B]))),
    );
    await controller.start();
    controller.binding()?.finishRestoring();
    const delayed = deferred();
    store.attachDelays.set(B, [delayed.promise]);

    history.pushState(null, "", `/app#session=${B}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() =>
      expect(store.attached.filter((id) => id === B)).toHaveLength(1),
    );
    history.pushState(null, "", "/app#session=malformed");
    window.dispatchEvent(new PopStateEvent("popstate"));
    delayed.resolve();
    await vi.waitFor(() => expect(controller.restoring()).toBe(false));

    expect(controller.current()?.id).toBe(A);
    expect(controller.managerOpen()).toBe(false);
    expect(controller.error()).toContain("invalid workspace ID");
    // A malformed request is reported, and left in the address rather than
    // silently rewritten out from under the person who typed it.
    expect(location.hash).toBe("#session=malformed");
    dispose();
  });

  it("preserves durable membership when selection is canceled after attach", async () => {
    const store = new FakeStore([
      record(A, "One", 30),
      record(B, "Two", 20),
      record(C, "Three", 10),
    ]);
    const backend = new FakeDeviceBackend(device([A]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();
    const firstAttach = deferred();
    deviceStore.attachDelays.set(B, [firstAttach.promise]);

    const firstB = controller.select(B);
    await vi.waitFor(() => expect(deviceStore.attached).toContain(B));
    const selectC = controller.select(C);
    firstAttach.resolve();
    await Promise.all([firstB, selectC]);

    expect(backend.value?.attachedSessionIds).toEqual([A, B, C]);
    expect(controller.current()?.id).toBe(C);
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(C);
    expect(location.hash).toBe("");
    dispose();
  });

  it("uses the latest URL after slow backend startup", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const delayed = deferred();
    store.startDelay = delayed.promise;
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A]))),
    );

    const starting = controller.start();
    await vi.waitFor(() => expect(store.startStarted).toBe(1));
    history.replaceState(null, "", `/app#session=${B}`);
    delayed.resolve();
    await starting;

    expect(controller.current()?.id).toBe(B);
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(B);
    expect(location.hash).toBe("");
    dispose();
  });

  it("reconciles an external selected-tab detach after a local device mutation", async () => {
    const store = new FakeStore([
      record(A, "One", 30),
      record(B, "Two", 20),
      record(C, "Three", 10),
    ]);
    const backend = new FakeDeviceBackend(device([A, B, C]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();
    const delayed = deferred();
    deviceStore.detachDelays.set(C, [delayed.promise]);

    const localDetach = controller.detach(C);
    await vi.waitFor(() => expect(deviceStore.detached).toContain(C));
    await new FakeDeviceStore(backend).detach(A);
    delayed.resolve();
    await localDetach;
    await vi.waitFor(() => expect(controller.current()?.id).toBe(B));

    expect(controller.attachedSessionIds()).toEqual([B]);
    dispose();
  });

  it("does not let an older selected detach cancel a newer selection", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A, B]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();
    const detachDelay = deferred();
    const selectDelay = deferred();
    deviceStore.detachDelays.set(A, [detachDelay.promise]);
    store.attachDelays.set(B, [selectDelay.promise]);

    const detaching = controller.detach(A);
    await vi.waitFor(() => expect(deviceStore.detached).toContain(A));
    const selecting = controller.select(B);
    detachDelay.resolve();
    await detaching;
    selectDelay.resolve();
    await selecting;

    expect(controller.current()?.id).toBe(B);
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(B);
    expect(location.hash).toBe("");
    dispose();
  });

  it("does not let delayed deletion recovery replace a newer selection", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A, B]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();
    const recoveryDelay = deferred();
    deviceStore.detachDelays.set(A, [recoveryDelay.promise]);

    await store.delete(A);
    await vi.waitFor(() => expect(deviceStore.detached).toContain(A));
    const selecting = controller.select(B);
    recoveryDelay.resolve();
    await selecting;

    expect(controller.current()?.id).toBe(B);
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(B);
    expect(location.hash).toBe("");
    dispose();
  });

  it("retries a stale-membership prune after a device CAS conflict", async () => {
    const store = new FakeStore([record(A, "One", 20)]);
    const backend = new FakeDeviceBackend(device([A, C]));
    const deviceStore = new FakeDeviceStore(backend);
    deviceStore.pruneNoops = 1;
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);

    await controller.start();
    await vi.waitFor(() =>
      expect(deviceStore.pruneCalls.length).toBeGreaterThanOrEqual(2),
    );
    await vi.waitFor(() =>
      expect(backend.value?.attachedSessionIds).toEqual([A]),
    );
    dispose();
  });

  it("scopes restoration to the newly committed attachment", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A, B]))),
    );
    await controller.start();
    const oldBinding = controller.binding()!;
    oldBinding.finishRestoring();
    const delayed = deferred();
    store.attachDelays.set(B, [delayed.promise]);

    const selecting = controller.select(B);
    await vi.waitFor(() =>
      expect(store.attached.filter((id) => id === B)).toHaveLength(1),
    );
    expect(controller.restoring()).toBe(false);
    delayed.resolve();
    await selecting;
    expect(controller.restoring()).toBe(true);
    expect(oldBinding.restoring()).toBe(false);
    oldBinding.finishRestoring();
    expect(controller.restoring()).toBe(true);
    controller.binding()!.finishRestoring();
    flush();
    expect(controller.restoring()).toBe(false);
    dispose();
  });

  it("allows an old binding to durably flush after switching sessions", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A, B]))),
    );
    await controller.start();
    const oldBinding = controller.binding()!;
    await controller.select(B);
    await oldBinding.patch({ workspace: { panels: { debugOpen: true } } });

    expect(
      store.sessions.find((session) => session.id === A)?.workspace.panels
        .debugOpen,
    ).toBe(true);
    expect(controller.current()?.id).toBe(B);
    dispose();
  });

  it("drains remote membership intent after switching away", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A, B]))),
    );
    await controller.start();
    const oldBinding = controller.binding()!;
    const delayed = deferred();
    store.remoteMutationDelays.push(delayed.promise);

    const activate = oldBinding.setRemoteActive("lab", true);
    const deactivate = oldBinding.setRemoteActive("lab", false);
    await vi.waitFor(() => expect(store.remoteMutations).toHaveLength(1));
    await controller.select(B);
    delayed.resolve();
    await Promise.all([activate, deactivate]);

    expect(
      store.sessions.find((session) => session.id === A)?.activeRemotes,
    ).toEqual([]);
    expect(controller.current()?.id).toBe(B);
    dispose();
  });

  it("replace-canonicalizes valid noncanonical history navigation", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A, B]))),
    );
    await controller.start();

    history.pushState(null, "", `/app?ignored=1#debug&session=${B}&psk=secret`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() => expect(controller.current()?.id).toBe(B));

    // The session and the passphrase are taken out; `debug` is somebody
    // else's fragment state and survives.
    expect(location.pathname + location.search + location.hash).toBe(
      "/app#debug",
    );
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(B);
    dispose();
  });

  it("does not let a slow create override newer history navigation", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A, B]))),
    );
    await controller.start();
    const delayed = deferred();
    store.createDelays.push(delayed.promise);

    const creating = controller.create();
    await Promise.resolve();
    history.pushState(null, "", `/app#session=${B}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() => expect(controller.current()?.id).toBe(B));
    delayed.resolve();
    await creating;

    expect(controller.current()?.id).toBe(B);
    expect(controller.attachedSessionIds()).toEqual([A, B, C]);
    expect(store.sessions.find((session) => session.id === C)?.name).toBe("1");
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(B);
    expect(location.hash).toBe("");
    dispose();
  });
});
