import { flush, createRoot } from "solid-js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WORKSPACE_SESSION_STORAGE_KEY } from "../workspaceSessionUrl";
import type {
  StoredWorkspaceSession,
  StoredWorkspaceSessionDevice,
  WorkspaceSessionPatch,
} from "@yas-run/core";
import {
  nextWorkspaceName,
  WorkspaceSessionNotFoundError,
  WorkspaceSessionValidationError,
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
    if (!this.find(id)) throw new WorkspaceSessionNotFoundError(id);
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
  // A root disposal alone leaves window navigation listeners installed.
  onTestFinished(controller.dispose);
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
        pending = old.patch({
          name: "Old",
          workspace: { panels: { debugOpen: true } },
        });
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
      else if (outcome === "saved" || outcome === "reattached")
        await expect(pending).resolves.toMatchObject({
          panels: { debugOpen: true },
        });
      else await pending;
      expect(controller.error()).toBe("active save failed");
      await controller.retry();
      expect(retry).toHaveBeenCalledOnce();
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

  it("keeps a failed reattach retry when a concurrent switch also fails", async () => {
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

    const delay = deferred();
    deviceStore.attachDelays.set(A, [delay.promise]);
    deviceStore.attachFailures.add(A);
    deviceStore.attachFailures.add(B);
    const retry = controller.retry();
    await vi.waitFor(() => expect(deviceStore.attached).toEqual([A, A, A]));
    const switching = controller.select(B);
    delay.resolve();
    await retry;
    await expect(switching).rejects.toThrow("device attach unavailable");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(controller.current()?.id).toBe(A);
    expect(controller.attachedSessionIds()).toEqual([B]);
    // Dismiss the failed switch. The original reattach is still retryable.
    await controller.retry();
    expect(controller.error()).toBe("device attach unavailable");
    await controller.retry();
    expect(controller.attachedSessionIds()).toEqual([B, A]);
    expect(controller.error()).toBeNull();
    controller.dispose();
    dispose();
  });

  it("drops a failed reattach if a peer deletes the workspace during a failed switch", async () => {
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

    // Selection of B defers recovery of A until the switch settles.
    vi.spyOn(deviceStore, "attach").mockImplementationOnce(async () => {
      await store.delete(A);
      throw new Error("switch failed");
    });
    await expect(controller.select(B)).rejects.toThrow("switch failed");
    await vi.waitFor(() => expect(controller.current()?.id).toBe(B));
    expect(controller.error()).toBeNull();
    expect(deviceStore.attached).toEqual([A, A, B]);
    expect(controller.attachedSessionIds()).toEqual([B]);
    controller.dispose();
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

  it.each([
    { state: "attached", ids: [A, B], expected: B },
    { state: "detached", ids: [A], expected: A },
    { state: "deleted", ids: [A, B], expected: A },
    { state: "quarantined", ids: [A, B], expected: A },
    { state: "warning list full", ids: [A, B], expected: A },
    { state: "empty", ids: [], expected: null },
  ])(
    "restores a saved selection only from valid device tabs ($state)",
    async ({ state, ids, expected }) => {
      const sessions = [record(A, "One", 10)];
      const lookupFails = state === "deleted" || state === "warning list full";
      if (!lookupFails && state !== "quarantined")
        sessions.push(record(B, "Two", 20));
      const store = new FakeStore(sessions);
      const lookup = vi.spyOn(store, "attach");
      if (state === "quarantined") store.quarantinedSessionIds = [B];
      if (state === "warning list full") {
        vi.spyOn(store, "getPresence").mockImplementation((id) =>
          id === B ? "quarantined" : "available",
        );
        lookup.mockRejectedValueOnce(
          new WorkspaceSessionValidationError("invalid document"),
        );
      }
      const backend = new FakeDeviceBackend(device(ids));
      localStorage.setItem(WORKSPACE_SESSION_STORAGE_KEY, B);
      const { controller, deviceStore, dispose } = setup(
        store,
        "",
        new FakeDeviceStore(backend),
      );
      await controller.start();
      expect(controller.current()?.id ?? null).toBe(expected);
      expect(controller.error()).toBeNull();
      const opened = expected ? [expected] : [];
      expect(lookup.mock.calls.map(([id]) => id)).toEqual(
        lookupFails ? [B, A] : opened,
      );
      if (expected !== B) expect(deviceStore.attached).not.toContain(B);
      expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(
        expected,
      );
      controller.dispose();
      dispose();
    },
  );

  it.each(["before lookup", "during lookup", "fallback", "only tab"])(
    "skips a quarantined tab even if the catalogue retains its last good copy (%s)",
    async (scenario) => {
      const store = new FakeStore([record(A, "One", 10), record(B, "Two", 20)]);
      const ids = scenario === "only tab" ? [A] : [A, B];
      const backend = new FakeDeviceBackend(device(ids));
      const { controller, dispose } = setup(
        store,
        "",
        new FakeDeviceStore(backend),
      );
      if (scenario !== "fallback")
        localStorage.setItem(WORKSPACE_SESSION_STORAGE_KEY, A);
      if (scenario === "before lookup") store.quarantinedSessionIds = [A];
      else {
        const attach = store.attach.bind(store);
        vi.spyOn(store, "attach").mockImplementationOnce(async (id) => {
          store.quarantinedSessionIds = [id];
          store.publish();
          return attach(id);
        });
      }

      await controller.start();
      const expected = scenario === "only tab" ? null : B;
      expect(controller.current()?.id ?? null).toBe(expected);
      expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(
        expected,
      );
      expect(controller.attachedSessionIds()).toEqual(ids);
      expect(controller.error()).toBeNull();
      controller.dispose();
      dispose();
    },
  );

  it("respects a peer closing the fallback tab during startup", async () => {
    const store = new FakeStore([record(A, "One", 10), record(B, "Two", 20)]);
    const backend = new FakeDeviceBackend(device([A, B]));
    const { controller, dispose } = setup(
      store,
      "",
      new FakeDeviceStore(backend),
    );
    const attach = store.attach.bind(store);
    vi.spyOn(store, "attach").mockImplementationOnce(async (id) => {
      await new FakeDeviceStore(backend).detach(id);
      return attach(id);
    });
    await controller.start();
    expect(controller.current()?.id).toBe(B);
    expect(controller.attachedSessionIds()).toEqual([B]);
    expect(controller.error()).toBeNull();
    controller.dispose();
    dispose();
  });

  it.each(["listed", "unlisted", "during lookup", "retry"])(
    "restores a saved tab while its watch entry awaits verification (%s)",
    async (scenario) => {
      const store = new FakeStore([record(A, "One", 10)]);
      if (scenario !== "unlisted") store.sessions.push(record(B, "Two", 20));
      const backend = new FakeDeviceBackend(device([A, B]));
      localStorage.setItem(WORKSPACE_SESSION_STORAGE_KEY, B);
      const { controller, deviceStore, dispose } = setup(
        store,
        "",
        new FakeDeviceStore(backend),
      );
      // The mirror already has the new hash, but the catalogue is still
      // fetching the document. No validation warning has been published.
      let pending = scenario === "listed" || scenario === "unlisted";
      const presence = store.getPresence.bind(store);
      vi.spyOn(store, "getPresence").mockImplementation((id) =>
        id === B && pending ? "quarantined" : presence(id),
      );
      const attach = store.attach.bind(store);
      vi.spyOn(store, "attach").mockImplementationOnce(async (id) => {
        pending = scenario === "during lookup" || scenario === "retry";
        if (scenario === "retry") throw new Error("temporarily unavailable");
        if (scenario === "unlisted") {
          store.sessions.push(record(B, "Two", 20));
          store.publish();
        }
        return attach(id);
      });
      await controller.start();
      if (scenario === "retry") {
        expect(controller.error()).toBe("temporarily unavailable");
        pending = false;
        await controller.retry();
      }
      expect(controller.current()?.id).toBe(B);
      expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(B);
      expect(deviceStore.attached).toEqual([]);
      expect(controller.error()).toBeNull();
      controller.dispose();
      dispose();
    },
  );

  it.each(["only tab", "preferred", "peer close", "new selection", "retry"])(
    "restores a saved device tab ahead of the catalogue (%s)",
    async (scenario) => {
      const ids = scenario === "only tab" ? [B] : [A, B];
      const backend = new FakeDeviceBackend(device(ids));
      const store = new FakeStore([record(A, "One", 10)]);
      localStorage.setItem(WORKSPACE_SESSION_STORAGE_KEY, B);
      const { controller, deviceStore, dispose } = setup(
        store,
        "",
        new FakeDeviceStore(backend),
      );
      const attach = store.attach.bind(store);
      const lookup = vi.spyOn(store, "attach");
      if (scenario === "retry")
        lookup.mockRejectedValueOnce(new Error("temporarily unavailable"));
      lookup.mockImplementationOnce(async (id) => {
        // A direct lookup sees B before the catalogue watch catches up.
        store.sessions = [...store.sessions, record(B, "Two", 20)];
        store.publish();
        const handle = await attach(id);
        if (scenario === "peer close")
          await new FakeDeviceStore(backend).detach(B);
        if (scenario === "new selection") await controller.select(A);
        return handle;
      });

      await controller.start();
      if (scenario === "retry") {
        expect(controller.error()).toBe("temporarily unavailable");
        await controller.retry();
      }
      const expected =
        scenario === "peer close" || scenario === "new selection" ? A : B;
      expect(controller.current()?.id).toBe(expected);
      expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(
        expected,
      );
      expect(controller.error()).toBeNull();
      expect(deviceStore.attached).not.toContain(B);
      if (scenario === "peer close")
        expect(controller.attachedSessionIds()).toEqual([A]);
      controller.dispose();
      dispose();
    },
  );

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
    expect(controller.current()?.workspace.layout).toBeNull();
    expect(deviceStore.backend.value?.attachedSessionIds).toEqual([C]);
    dispose();
  });

  it("retries a failed first device claim without creating a second workspace", async () => {
    const store = new FakeStore();
    const { controller, deviceStore, dispose } = setup(store, "");
    const failure = new Error("device temporarily unavailable");
    vi.spyOn(deviceStore, "claimInitialSession")
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure);
    await controller.start();
    expect(controller.error()).toBe("device temporarily unavailable");
    expect(controller.current()).toBeNull();
    await controller.retry();
    expect(controller.error()).toBe("device temporarily unavailable");
    expect(controller.current()).toBeNull();
    await controller.retry();
    expect(controller.current()?.id).toBe(C);
    expect(controller.attachedSessionIds()).toEqual([C]);
    expect(store.created).toHaveLength(1);
    expect(controller.error()).toBeNull();
    controller.dispose();
    dispose();
  });

  it("replaces a deleted workspace before retrying the first device claim", async () => {
    const store = new FakeStore();
    const { controller, deviceStore, dispose } = setup(store, "");
    const claim = vi
      .spyOn(deviceStore, "claimInitialSession")
      .mockRejectedValueOnce(new Error("device temporarily unavailable"));
    await controller.start();
    expect(store.sessions[0].id).toBe(C);
    await store.delete(C);
    // The test store normally recycles C. Give the replacement a fresh ID.
    const replacement = record(E, "1", 110);
    vi.spyOn(store, "create").mockImplementationOnce(async () => {
      store.sessions = [replacement];
      store.publish();
      return replacement;
    });
    await controller.retry();
    expect(claim).toHaveBeenLastCalledWith(E);
    expect(controller.current()?.id).toBe(E);
    expect(controller.attachedSessionIds()).toEqual([E]);
    expect(controller.error()).toBeNull();
    controller.dispose();
    dispose();
  });

  it("retries a share link after the initial device attachment fails", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const deviceStore = new FakeDeviceStore(new FakeDeviceBackend(device([A])));
    deviceStore.attachFailures.add(B);
    const { controller, dispose } = setup(
      store,
      `#workspace=${B}`,
      deviceStore,
    );
    await controller.start();
    expect(controller.error()).toBe("device attach unavailable");
    expect(controller.current()).toBeNull();
    await controller.retry();
    expect(controller.current()?.id).toBe(B);
    expect(controller.attachedSessionIds()).toEqual([A, B]);
    expect(location.hash).toBe("");
    expect(controller.error()).toBeNull();
    controller.dispose();
    dispose();
  });

  it("keeps a newer selection when a share link retry finishes", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const deviceStore = new FakeDeviceStore(new FakeDeviceBackend(device([A])));
    deviceStore.attachFailures.add(B);
    const { controller, dispose } = setup(
      store,
      `#workspace=${B}`,
      deviceStore,
    );
    await controller.start();
    expect(controller.error()).toBe("device attach unavailable");
    const delay = deferred();
    store.startDelay = delay.promise;
    const retry = controller.retry();
    await controller.select(A);
    delay.resolve();
    await retry;
    expect(controller.current()?.id).toBe(A);
    expect(store.attached).toEqual([B, A]);
    expect(controller.error()).toBeNull();
    controller.dispose();
    dispose();
  });

  it("retries a failed first claim when navigation repeats during setup", async () => {
    const store = new FakeStore();
    const { controller, deviceStore, dispose } = setup(store, "");
    const entered = deferred();
    const delay = deferred();
    const claim = vi
      .spyOn(deviceStore, "claimInitialSession")
      .mockImplementationOnce(async () => {
        entered.resolve();
        await delay.promise;
        throw new Error("interrupted");
      })
      .mockRejectedValueOnce(new Error("claim unavailable"));
    const starting = controller.start();
    await entered.promise;
    window.dispatchEvent(new PopStateEvent("popstate"));
    delay.resolve();
    await starting;
    await vi.waitFor(() =>
      expect(controller.error()).toBe("claim unavailable"),
    );
    expect(claim).toHaveBeenCalledTimes(2);
    await controller.retry();
    expect(controller.current()?.id).toBe(C);
    expect(store.created).toHaveLength(1);
    expect(controller.error()).toBeNull();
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

  it("shares the first creation across repeated navigation before its reply", async () => {
    const store = new FakeStore();
    const { controller, dispose } = setup(store, "");
    const delay = deferred();
    store.createDelays.push(delay.promise);
    const create = vi.spyOn(store, "create");
    const starting = controller.start();
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    window.dispatchEvent(new PopStateEvent("popstate"));
    delay.resolve();
    await starting;
    await vi.waitFor(() => expect(controller.current()?.id).toBe(C));
    expect(store.created).toHaveLength(1);
    expect(controller.attachedSessionIds()).toEqual([C]);
    expect(controller.error()).toBeNull();
    dispose();
  });

  it.each(["stay", "switch"])(
    "keeps a candidate selected before the initial create reply arrives (%s)",
    async (action) => {
      const store = new FakeStore([record(B, "Other", 20)]);
      const { controller, dispose } = setup(store, "");
      const published = deferred();
      const reply = deferred();
      const create = store.create.bind(store);
      vi.spyOn(store, "create").mockImplementationOnce(async (input) => {
        const candidate = await create(input);
        published.resolve();
        await reply.promise;
        return candidate;
      });
      const starting = controller.start();
      await published.promise;
      // The catalogue can expose C before the device claim even starts.
      const lookup = deferred();
      store.attachDelays.set(C, [lookup.promise]);
      history.pushState(null, "", `/app#workspace=${C}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
      expect(store.attached).toContain(C);
      if (action === "switch") await controller.select(B);
      reply.resolve();
      await starting;
      lookup.resolve();
      expect(store.sessions.map(({ id }) => id)).toContain(C);
      const selected = action === "switch" ? B : C;
      await vi.waitFor(() => expect(controller.current()?.id).toBe(selected));
      expect(controller.attachedSessionIds()).toEqual([selected]);
      expect(controller.error()).toBeNull();
      dispose();
    },
  );

  it.each(["stay", "switch", "back"])(
    "retains an explicitly selected candidate after losing the first claim (%s)",
    async (action) => {
      const store = new FakeStore([record(B, "Winner", 20)]);
      const { controller, deviceStore, dispose } = setup(store, "");
      const entered = deferred();
      const delay = deferred();
      vi.spyOn(deviceStore, "claimInitialSession").mockImplementationOnce(
        async () => {
          entered.resolve();
          await delay.promise;
          const winner = device([B]);
          deviceStore.backend.value = winner;
          deviceStore.backend.emit();
          return { claimed: false, device: winner };
        },
      );
      const starting = controller.start();
      await entered.promise;
      // The new workspace is already in the catalogue. It can be opened
      // before another browser wins the device claim.
      expect(controller.sessions().map(({ id }) => id)).toContain(C);
      history.pushState(null, "", `/app#workspace=${C}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
      expect(store.attached).toContain(C);
      const newer = action === "switch" ? controller.select(B) : undefined;
      if (action === "back") {
        history.replaceState(null, "", "/app");
        window.dispatchEvent(new PopStateEvent("popstate"));
      }
      delay.resolve();
      await Promise.all([starting, newer]);
      expect(store.created).toHaveLength(1);
      expect(store.sessions.map(({ id }) => id)).toContain(C);
      await vi.waitFor(() =>
        expect(controller.current()?.id).toBe(action === "stay" ? C : B),
      );
      expect(controller.error()).toBeNull();
      dispose();
    },
  );

  it.each(["acknowledged", "watch only", "neither"])(
    "does not delete a claimed workspace closed before repeat navigation settles (%s)",
    async (outcome) => {
      const store = new FakeStore();
      const { controller, deviceStore, dispose } = setup(store, "");
      const entered = deferred();
      const delay = deferred();
      const claim = deviceStore.claimInitialSession.bind(deviceStore);
      vi.spyOn(deviceStore, "claimInitialSession").mockImplementationOnce(
        async (id) => {
          entered.resolve();
          await delay.promise;
          // A reconnect can lose the write response, skip the watch
          // entry before the peer's close, or miss both confirmations.
          if (outcome === "watch only") await claim(id);
          deviceStore.backend.value = device([]);
          deviceStore.backend.emit();
          if (outcome === "acknowledged")
            return { claimed: true, device: device([id]) };
          throw new Error("claim acknowledgement lost");
        },
      );
      const starting = controller.start();
      await entered.promise;
      window.dispatchEvent(new PopStateEvent("popstate"));
      delay.resolve();
      await starting;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(controller.current()).toBeNull();
      expect(controller.attachedSessionIds()).toEqual([]);
      expect(store.sessions.map((session) => session.id)).toEqual([C]);
      dispose();
    },
  );

  it("waits for the reconnected device before creating a first workspace", async () => {
    const store = new FakeStore([record(B, "Saved", 10)]);
    const { controller, deviceStore, dispose } = setup(store, "");
    vi.spyOn(deviceStore, "start")
      .mockImplementationOnce(async () => {
        // The device watch disconnects while the catalogue is starting.
        deviceStore.status = "loading";
      })
      .mockImplementationOnce(async () => {
        deviceStore.status = "ready";
        deviceStore.backend.value = device([B]);
        deviceStore.backend.emit();
      });
    await controller.start();
    expect(controller.current()?.id).toBe(B);
    expect(store.created).toHaveLength(0);
    dispose();
  });

  it.each(["ready", "loading"])(
    "opens a peer's replacement tab ahead of the %s catalogue",
    async (status) => {
      const store = new FakeStore([record(A, "One", 10)]);
      const backend = new FakeDeviceBackend(device([A]));
      localStorage.setItem(WORKSPACE_SESSION_STORAGE_KEY, A);
      const { controller, deviceStore, dispose } = setup(
        store,
        "",
        new FakeDeviceStore(backend),
      );
      const attach = store.attach.bind(store);
      vi.spyOn(store, "attach").mockImplementation(async (id) => {
        if (id === A) {
          store.storeStatus = status;
          store.publish();
          backend.value = device([B]);
          backend.emit();
        } else {
          // A direct read can find B before the catalogue publishes it.
          store.storeStatus = "ready";
          store.sessions.push(record(B, "Two", 20));
          store.publish();
        }
        return attach(id);
      });

      await controller.start();
      expect(controller.current()?.id).toBe(B);
      expect(controller.attachedSessionIds()).toEqual([B]);
      expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(B);
      expect(deviceStore.attached).toEqual([]);
      expect(controller.error()).toBeNull();
      controller.dispose();
      dispose();
    },
  );

  it.each(["claimed", "closed", "switched", "fallback lookup"])(
    "waits for the device watch if startup races a reconnect (%s)",
    async (outcome) => {
      const store = new FakeStore([record(A, "One", 10), record(B, "Two", 20)]);
      const fallback = outcome === "fallback lookup";
      const backend = new FakeDeviceBackend(fallback ? device([A, B]) : null);
      const { controller, deviceStore, dispose } = setup(
        store,
        "",
        new FakeDeviceStore(backend),
      );
      const disconnect = () => {
        deviceStore.status = "loading";
        backend.emit();
      };
      if (fallback) {
        const attach = store.attach.bind(store);
        vi.spyOn(store, "attach").mockImplementationOnce(async (id) => {
          disconnect();
          return attach(id);
        });
      } else {
        // The claim committed before the watch disconnected. The replacement
        // watch must supply the device record, which may have changed again.
        vi.spyOn(deviceStore, "claimInitialSession").mockImplementationOnce(
          async (id) => {
            disconnect();
            return { device: device([id]), claimed: true };
          },
        );
      }
      vi.spyOn(deviceStore, "start").mockImplementation(async () => {
        if (deviceStore.status !== "loading") return;
        deviceStore.status = "ready";
        backend.value = device(
          fallback ? [B] : outcome === "closed" ? [] : [C],
        );
        backend.emit();
        if (outcome === "switched") await controller.select(B);
      });

      await controller.start();
      const expected =
        outcome === "closed" ? null : outcome === "claimed" ? C : B;
      expect(deviceStore.status).toBe("ready");
      expect(controller.current()?.id ?? null).toBe(expected);
      expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(
        expected,
      );
      expect(controller.error()).toBeNull();
      expect(store.created).toHaveLength(fallback ? 0 : 1);
      controller.dispose();
      dispose();
    },
  );

  it("keeps the winning tab closed when a peer closes it during orphan cleanup", async () => {
    const store = new FakeStore([record(B, "Winner", 20)]);
    const { controller, deviceStore, dispose } = setup(store, "");
    deviceStore.claimOverride = () => ({ device: device([B]), claimed: false });
    const remove = store.delete.bind(store);
    vi.spyOn(store, "delete").mockImplementationOnce(async (id) => {
      await new FakeDeviceStore(deviceStore.backend).detach(B);
      await remove(id);
    });
    await controller.start();
    expect(store.sessions.map((session) => session.id)).toEqual([B]);
    expect(controller.current()).toBeNull();
    expect(controller.attachedSessionIds()).toEqual([]);
    expect(controller.error()).toBeNull();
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

  it.each(["detach", "delete", "external", "cached"] as const)(
    "selects the next visible tab past a quarantined neighbor (%s)",
    async (removal) => {
      const store = new FakeStore([
        record(A, "One", 30),
        record(B, "Two", 20),
        record(E, "Four", 10),
      ]);
      store.quarantinedSessionIds = [C];
      if (removal === "cached") store.sessions.push(record(C, "Last good", 15));
      const backend = new FakeDeviceBackend(device([A, B, C, E]));
      const { controller, dispose } = setup(
        store,
        `#session=${B}`,
        new FakeDeviceStore(backend),
      );
      await controller.start();
      if (removal === "external" || removal === "cached") {
        await new FakeDeviceStore(backend).detach(B);
        await vi.waitFor(() => expect(controller.current()?.id).toBe(E));
      } else await controller[removal](B);
      expect(controller.current()?.id).toBe(E);
      expect(controller.attachedSessionIds()).toEqual([A, C, E]);
      expect(store.attached).toEqual([B, E]);
      controller.dispose();
      dispose();
    },
  );

  it.each([
    { state: "deleted", stage: "lookup" },
    { state: "quarantined", stage: "lookup" },
    { state: "deleted", stage: "device attach" },
    { state: "quarantined", stage: "device attach" },
  ])(
    "skips a visible neighbor found to be $state during $stage on close",
    async ({ state, stage }) => {
      const store = new FakeStore([
        record(A, "Left", 10),
        record(B, "Selected", 20),
        record(C, "Last good", 30),
        record(E, "Right", 40),
      ]);
      const backend = new FakeDeviceBackend(device([A, B, C, E]));
      const { controller, deviceStore, dispose } = setup(
        store,
        `#session=${B}`,
        new FakeDeviceStore(backend),
      );
      await controller.start();
      const invalidate = async () => {
        if (state === "deleted") await store.delete(C);
        else {
          // A quarantined workspace can still return a last-good handle.
          store.quarantinedSessionIds = [C];
          store.publish();
        }
      };
      if (stage === "lookup") {
        const attach = store.attach.bind(store);
        vi.spyOn(store, "attach").mockImplementationOnce(async (id) => {
          await invalidate();
          return attach(id);
        });
      } else {
        const attach = deviceStore.attach.bind(deviceStore);
        vi.spyOn(deviceStore, "attach").mockImplementationOnce(async (id) => {
          await invalidate();
          return attach(id);
        });
      }
      await controller.detach(B);
      expect(controller.current()?.id).toBe(E);
      expect(store.attached).toEqual([B, C, E]);
      expect(deviceStore.attached).toEqual(
        stage === "lookup" ? [B, E] : [B, C, E],
      );
      expect(controller.error()).toBeNull();
      controller.dispose();
      dispose();
    },
  );

  it.each(["pending", "warning list full"])(
    "checks an unlisted neighbor before skipping it on close (%s)",
    async (state) => {
      const store = new FakeStore([record(A, "One", 20)]);
      const backend = new FakeDeviceBackend(device([A]));
      const { controller, dispose } = setup(
        store,
        `#session=${A}`,
        new FakeDeviceStore(backend),
      );
      await controller.start();
      // The device replaces A before the catalogue publishes B. Pending
      // verification and an omitted warning have the same presence.
      vi.spyOn(store, "getPresence").mockReturnValue("quarantined");
      const attach = store.attach.bind(store);
      vi.spyOn(store, "attach").mockImplementation(async (id) => {
        if (state === "warning list full" && id === B)
          throw new WorkspaceSessionValidationError("invalid document");
        store.sessions.push(record(id, "New", 30));
        store.publish();
        return attach(id);
      });
      backend.value = device(state === "pending" ? [B] : [B, C]);
      backend.emit();
      const expected = state === "pending" ? B : C;
      await vi.waitFor(() => expect(controller.current()?.id).toBe(expected));
      expect(controller.error()).toBeNull();
      controller.dispose();
      dispose();
    },
  );

  it("can open the only remaining tab when the device watch leads the catalogue", async () => {
    const store = new FakeStore([record(A, "One", 20)]);
    const backend = new FakeDeviceBackend(device([A]));
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(backend),
    );
    await controller.start();
    // The new tab is readable by ID, but the catalogue hasn't published it.
    store.sessions = [...store.sessions, record(B, "Two", 30)];
    backend.value = device([B]);
    backend.emit();
    await vi.waitFor(() => expect(controller.current()?.id).toBe(B));
    controller.dispose();
    dispose();
  });

  it.each(["detach", "delete", "external"] as const)(
    "does not restore a removed tab on reload when the adjacent tab failed to open (%s)",
    async (removal) => {
      const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
      const backend = new FakeDeviceBackend(device([A, B]));
      const deviceStore = new FakeDeviceStore(backend);
      const first = setup(store, `#session=${A}`, deviceStore);
      await first.controller.start();
      deviceStore.attachFailures.add(B);
      if (removal === "external") {
        await new FakeDeviceStore(backend).detach(A);
        await vi.waitFor(() =>
          expect(first.controller.error()).toBe("device attach unavailable"),
        );
      } else {
        await expect(first.controller[removal](A)).rejects.toThrow(
          "device attach unavailable",
        );
      }
      expect(first.controller.current()).toBeNull();
      expect(backend.value?.attachedSessionIds).toEqual([B]);
      first.controller.dispose();
      first.dispose();

      const second = setup(store, "", deviceStore);
      await second.controller.start();
      expect(second.controller.current()?.id).toBe(B);
      expect(backend.value?.attachedSessionIds).toEqual([B]);
      second.controller.dispose();
      second.dispose();
    },
  );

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

  it("retries a failed share link opened through browser history", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const { controller, deviceStore, dispose } = setup(store, `#session=${A}`);
    await controller.start();
    deviceStore.attachFailures.add(B);
    history.pushState(null, "", `/app#workspace=${B}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() =>
      expect(controller.error()).toBe("device attach unavailable"),
    );
    expect(controller.current()?.id).toBe(A);
    await controller.retry();
    expect(controller.current()?.id).toBe(B);
    expect(controller.error()).toBeNull();
    expect(location.hash).toBe("");
    dispose();
  });

  it.each(["during", "after"])(
    "recovers a peer close %s a failed history retry reconnect",
    async (timing) => {
      const store = new FakeStore([
        record(A, "One", 20),
        record(B, "Two", 10),
        record(C, "Three", 30),
      ]);
      const backend = new FakeDeviceBackend(device([A, C]));
      const { controller, deviceStore, dispose } = setup(
        store,
        "",
        new FakeDeviceStore(backend),
      );
      await controller.start();
      deviceStore.attachFailures.add(B);
      history.pushState(null, "", `/app#workspace=${B}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
      await vi.waitFor(() =>
        expect(controller.error()).toBe("device attach unavailable"),
      );
      const peer = new FakeDeviceStore(backend);
      vi.spyOn(store, "start").mockImplementationOnce(async () => {
        if (timing === "during") await peer.detach(A);
        throw new Error("reconnect unavailable");
      });
      await controller.retry();
      expect(controller.error()).toBe("reconnect unavailable");
      if (timing === "after") await peer.detach(A);
      await vi.waitFor(() => expect(controller.current()?.id).toBe(C));
      expect(controller.attachedSessionIds()).toEqual([C]);
      expect(controller.error()).toBeNull();
      dispose();
    },
  );

  it("keeps the active tab when browser history has no workspace field", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const { controller, dispose } = setup(
      store,
      `#workspace=${B}`,
      new FakeDeviceStore(new FakeDeviceBackend(device([A, B]))),
    );
    await controller.start();
    history.pushState(null, "", "/app#debug");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(controller.current()?.id).toBe(B);
    expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(B);
    expect(location.hash).toBe("#debug");
    dispose();
  });

  it.each([
    { source: "local", create: false },
    { source: "local", create: true },
    { source: "peer", create: false },
    { source: "peer", create: true },
  ])(
    "a $source close of a failed history target cancels only its retry (created another workspace: $create)",
    async ({ source, create }) => {
      const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
      const { controller, deviceStore, dispose } = setup(
        store,
        "",
        new FakeDeviceStore(new FakeDeviceBackend(device([A, B]))),
      );
      await controller.start();
      deviceStore.attachFailures.add(B);
      history.pushState(null, "", `/app#workspace=${B}&debug`);
      window.dispatchEvent(new PopStateEvent("popstate"));
      await vi.waitFor(() =>
        expect(controller.error()).toBe("device attach unavailable"),
      );
      if (create) {
        deviceStore.attachFailures.add(C);
        await expect(controller.create()).rejects.toThrow(
          "device attach unavailable",
        );
      }
      if (source === "peer")
        await new FakeDeviceStore(deviceStore.backend).detach(B);
      else await controller.detach(B);
      expect(location.hash).toBe("#debug");
      expect(controller.error()).toBe(
        create ? "device attach unavailable" : null,
      );
      await controller.retry();
      expect(controller.current()?.id).toBe(create ? C : A);
      expect(controller.attachedSessionIds()).toEqual(create ? [A, C] : [A]);
      dispose();
    },
  );

  it.each(["during Retry", "during failed Retry", "after failed reselection"])(
    "keeps a failed share link closed when a peer closes it %s",
    async (timing) => {
      const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
      const backend = new FakeDeviceBackend(device([A, B]));
      const { controller, deviceStore, dispose } = setup(
        store,
        "",
        new FakeDeviceStore(backend),
      );
      await controller.start();
      deviceStore.attachFailures.add(B);
      history.pushState(null, "", `/app#workspace=${B}&debug`);
      window.dispatchEvent(new PopStateEvent("popstate"));
      await vi.waitFor(() =>
        expect(controller.error()).toBe("device attach unavailable"),
      );

      const peer = new FakeDeviceStore(backend);
      if (timing !== "after failed reselection") {
        const lookup = deferred();
        store.attachDelays.set(B, [lookup.promise]);
        const retry = controller.retry();
        await vi.waitFor(() =>
          expect(store.attached.filter((id) => id === B)).toHaveLength(2),
        );
        await peer.detach(B);
        if (timing === "during failed Retry") await store.delete(B);
        lookup.resolve();
        await retry;
        expect(controller.error()).toBeNull();
      } else {
        deviceStore.attachFailures.add(B);
        await expect(controller.select(B)).rejects.toThrow(
          "device attach unavailable",
        );
        await peer.detach(B);
      }
      expect(controller.current()?.id).toBe(A);
      expect(controller.attachedSessionIds()).toEqual([A]);
      expect(location.hash).toBe("#debug");
      controller.dispose();
      dispose();

      const reload = setup(store, location.hash, new FakeDeviceStore(backend));
      await reload.controller.start();
      expect(reload.controller.current()?.id).toBe(A);
      expect(reload.controller.attachedSessionIds()).toEqual([A]);
      reload.dispose();
    },
  );

  it("clears a pending share link when a failed create supersedes a local close", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const { controller, deviceStore, dispose } = setup(
      store,
      "",
      new FakeDeviceStore(new FakeDeviceBackend(device([A, B]))),
    );
    await controller.start();
    const lookup = deferred();
    const detach = deferred();
    store.attachDelays.set(B, [lookup.promise]);
    deviceStore.detachDelays.set(B, [detach.promise]);
    history.pushState(null, "", `/app#workspace=${B}&debug`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(store.attached).toContain(B);
    const closing = controller.detach(B);
    await vi.waitFor(() => expect(deviceStore.detached).toContain(B));
    deviceStore.attachFailures.add(C);
    const creating = controller.create();
    detach.resolve();
    lookup.resolve();
    await closing;
    await expect(creating).rejects.toThrow("device attach unavailable");
    expect(controller.attachedSessionIds()).toEqual([A]);
    expect(location.hash).toBe("#debug");
    await controller.retry();
    expect(controller.current()?.id).toBe(C);
    expect(controller.attachedSessionIds()).toEqual([A, C]);
    dispose();
  });

  it("strips a canceled history request so reload cannot reopen the closed tab", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A, B]));
    const { controller, dispose } = setup(
      store,
      "",
      new FakeDeviceStore(backend),
    );
    await controller.start();
    const delay = deferred();
    store.attachDelays.set(B, [delay.promise]);
    history.pushState(null, "", `/app#workspace=${B}&debug`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() => expect(store.attached).toContain(B));
    await controller.detach(B);
    delay.resolve();
    expect(location.hash).toBe("#debug");
    controller.dispose();
    dispose();

    const reload = setup(store, location.hash, new FakeDeviceStore(backend));
    await reload.controller.start();
    expect(reload.controller.current()?.id).toBe(A);
    expect(reload.controller.attachedSessionIds()).toEqual([A]);
    reload.dispose();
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

  it.each([
    { timing: "device write", secondAction: "detach" },
    { timing: "neighbor lookup", secondAction: "detach" },
    { timing: "neighbor attach", secondAction: "detach" },
    { timing: "device write", secondAction: "delete" },
    { timing: "neighbor lookup", secondAction: "delete" },
    { timing: "neighbor attach", secondAction: "delete" },
  ] as const)(
    "keeps both tabs closed and selects the survivor after $secondAction during $timing",
    async ({ timing, secondAction }) => {
      const store = new FakeStore([
        record(A, "One", 30),
        record(B, "Two", 20),
        record(C, "Three", 10),
      ]);
      const backend = new FakeDeviceBackend(device([A, B, C]));
      const deviceStore = new FakeDeviceStore(backend);
      const { controller, dispose } = setup(
        store,
        `#session=${A}`,
        deviceStore,
      );
      await controller.start();
      const delay = deferred();
      if (timing === "device write")
        deviceStore.detachDelays.set(A, [delay.promise]);
      else if (timing === "neighbor lookup")
        store.attachDelays.set(B, [delay.promise]);
      else deviceStore.attachDelays.set(B, [delay.promise]);
      const first = controller.detach(A);
      await vi.waitFor(() => {
        if (timing === "device write")
          expect(deviceStore.detached).toContain(A);
        else if (timing === "neighbor lookup")
          expect(store.attached).toContain(B);
        else expect(deviceStore.attached).toContain(B);
      });
      const second = controller[secondAction](B);
      delay.resolve();
      await Promise.all([first, second]);
      expect(controller.attachedSessionIds()).toEqual([C]);
      expect(controller.current()?.id).toBe(C);
      expect(store.sessions.some((record) => record.id === B)).toBe(
        secondAction === "detach",
      );
      expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(C);
      expect(controller.error()).toBeNull();
      controller.dispose();
      dispose();
    },
  );

  it.each(["device write", "neighbor lookup", "peer close", "new selection"])(
    "recovers from a failed second close during %s",
    async (timing) => {
      const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
      const backend = new FakeDeviceBackend(device([A, B]));
      const { controller, deviceStore, dispose } = setup(
        store,
        `#session=${A}`,
        new FakeDeviceStore(backend),
      );
      await controller.start();
      const delay = deferred();
      const detach = deviceStore.detach.bind(deviceStore);
      let newer: Promise<void> | undefined;
      vi.spyOn(deviceStore, "detach").mockImplementation(async (id) => {
        if (id !== B) return detach(id);
        if (timing === "peer close")
          await new FakeDeviceStore(backend).detach(B);
        if (timing === "new selection") newer = controller.select(A);
        throw new Error("close unavailable");
      });
      if (timing === "neighbor lookup")
        store.attachDelays.set(B, [delay.promise]);
      else deviceStore.detachDelays.set(A, [delay.promise]);

      const first = controller.detach(A);
      await vi.waitFor(() => {
        if (timing === "neighbor lookup") expect(store.attached).toContain(B);
        else expect(deviceStore.detached).toContain(A);
      });
      const second = expect(controller.detach(B)).rejects.toThrow(
        "close unavailable",
      );
      delay.resolve();
      await Promise.all([first, second]);
      await newer;
      const expected = timing === "peer close" ? null : newer ? A : B;
      expect(controller.current()?.id ?? null).toBe(expected);
      expect(controller.attachedSessionIds()).toEqual(
        !expected ? [] : newer ? [B, A] : [B],
      );
      expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(
        expected,
      );
      expect(controller.error()).toBe("close unavailable");
      await controller.retry();
      expect(controller.current()?.id ?? null).toBe(expected);
      expect(controller.error()).toBeNull();
      controller.dispose();
      dispose();
    },
  );

  it.each(["success", "failure", "new selection"])(
    "keeps the latest selection after a failed close and a repeat close (%s)",
    async (outcome) => {
      const store = new FakeStore([
        record(A, "One", 30),
        record(B, "Two", 20),
        record(C, "Three", 10),
      ]);
      const { controller, deviceStore, dispose } = setup(
        store,
        `#session=${A}`,
        new FakeDeviceStore(new FakeDeviceBackend(device([A, B, C]))),
      );
      await controller.start();
      const delay = deferred();
      store.attachDelays.set(B, [delay.promise]);
      const first = controller.detach(A);
      await vi.waitFor(() => expect(store.attached).toContain(B));

      // The tab close button stays enabled while the device write is pending.
      const error = new Error("close unavailable");
      const detach = vi
        .spyOn(deviceStore, "detach")
        .mockRejectedValueOnce(error);
      const bothFail = outcome !== "success";
      if (bothFail) detach.mockRejectedValueOnce(error);
      const close = expect(controller.detach(B)).rejects.toThrow(error);
      const newer =
        outcome === "new selection" ? controller.select(C) : undefined;
      const repeat = controller.detach(B);
      delay.resolve();
      await Promise.all([
        first,
        close,
        newer,
        bothFail ? expect(repeat).rejects.toThrow(error) : repeat,
      ]);

      expect(controller.attachedSessionIds()).toEqual(bothFail ? [B, C] : [C]);
      const expected = outcome === "failure" ? B : C;
      expect(controller.current()?.id).toBe(expected);
      expect(localStorage.getItem(WORKSPACE_SESSION_STORAGE_KEY)).toBe(
        expected,
      );
      controller.dispose();
      dispose();
    },
  );

  it.each([false, true])(
    "retries the next visible tab after a failed switch on close (neighbor since closed %s)",
    async (closeNeighbor) => {
      const store = new FakeStore([
        record(A, "One", 30),
        record(B, "Two", 20),
        record(C, "Three", 10),
        record(E, "Four", 5),
      ]);
      const backend = new FakeDeviceBackend(device([A, B, C, E]));
      const deviceStore = new FakeDeviceStore(backend);
      const { controller, dispose } = setup(
        store,
        `#session=${B}`,
        deviceStore,
      );
      await controller.start();
      deviceStore.attachFailures.add(C);
      await expect(controller.detach(B)).rejects.toThrow(
        "device attach unavailable",
      );
      expect(controller.current()).toBeNull();
      expect(controller.error()).toBe("device attach unavailable");
      if (closeNeighbor) await new FakeDeviceStore(backend).detach(C);
      await controller.retry();
      expect(controller.current()?.id).toBe(closeNeighbor ? E : C);
      expect(controller.attachedSessionIds()).toEqual(
        closeNeighbor ? [A, E] : [A, C, E],
      );
      expect(controller.error()).toBeNull();
      controller.dispose();
      dispose();
    },
  );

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

  it("honors a local detach when a pending device attach outlives a peer detach", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A, B]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${A}`, deviceStore);
    await controller.start();
    const delayed = deferred();
    deviceStore.attachDelays.set(B, [delayed.promise]);
    const selecting = controller.select(B);
    await vi.waitFor(() => expect(deviceStore.attached).toContain(B));
    await new FakeDeviceStore(backend).detach(B);
    const closing = controller.detach(B);
    delayed.resolve();
    await Promise.all([selecting, closing]);
    expect(controller.current()?.id).toBe(A);
    expect(backend.value?.attachedSessionIds).toEqual([A]);
    controller.dispose();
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

  it("keeps the active tab's position when a device mutation delays an external detach", async () => {
    const store = new FakeStore([
      record(A, "One", 30),
      record(B, "Two", 20),
      record(C, "Three", 10),
      record(E, "Four", 5),
    ]);
    const backend = new FakeDeviceBackend(device([A, B, C, E]));
    const deviceStore = new FakeDeviceStore(backend);
    const { controller, dispose } = setup(store, `#session=${B}`, deviceStore);
    await controller.start();
    const delayed = deferred();
    deviceStore.detachDelays.set(E, [delayed.promise]);
    const localDetach = controller.detach(E);
    await vi.waitFor(() => expect(deviceStore.detached).toContain(E));
    await new FakeDeviceStore(backend).detach(B);
    delayed.resolve();
    await localDetach;
    await vi.waitFor(() => expect(controller.current()?.id).toBe(C));
    expect(controller.attachedSessionIds()).toEqual([A, C]);
    controller.dispose();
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
    const saved = await oldBinding.patch({
      workspace: { panels: { debugOpen: true } },
    });
    expect(saved).toEqual(
      store.sessions.find((session) => session.id === A)?.workspace,
    );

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

  it.each(["device", "workspace"])(
    "retries a new workspace after its %s attachment fails without creating a duplicate",
    async (stage) => {
      const store = new FakeStore([record(A, "One", 20)]);
      const backend = new FakeDeviceBackend(device([A]));
      const deviceStore = new FakeDeviceStore(backend);
      const { controller, dispose } = setup(
        store,
        `#session=${A}`,
        deviceStore,
      );
      await controller.start();
      const lookup = vi.spyOn(store, "attach");
      for (const action of ["create", "retry"] as const) {
        if (stage === "device") deviceStore.attachFailures.add(C);
        else
          lookup.mockRejectedValueOnce(
            new Error("workspace attach unavailable"),
          );
        await expect(controller[action]()).rejects.toThrow(
          `${stage} attach unavailable`,
        );
        expect(controller.current()?.id).toBe(A);
        expect(controller.error()).toBe(`${stage} attach unavailable`);
      }
      await controller.retry();
      expect(controller.current()?.id).toBe(C);
      expect(controller.attachedSessionIds()).toEqual([A, C]);
      expect(deviceStore.attached.filter((id) => id === C)).toHaveLength(
        stage === "device" ? 3 : 1,
      );
      expect(store.created).toHaveLength(1);
      expect(controller.error()).toBeNull();
      controller.dispose();
      dispose();
    },
  );

  it("selects the workspace being created when a peer closes the old tab", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A, B]));
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(backend),
    );
    await controller.start();
    const delay = deferred();
    store.createDelays.push(delay.promise);
    const creating = controller.create();
    await new FakeDeviceStore(backend).detach(A);
    delay.resolve();
    await creating;
    expect(controller.current()?.id).toBe(C);
    expect(controller.attachedSessionIds()).toEqual([B, C]);
    expect(store.attached).toEqual([A, C]);
    controller.dispose();
    dispose();
  });

  it.each(["close", "delete", "peer delete", "switch"])(
    "drops a failed workspace creation retry after a later %s",
    async (action) => {
      const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
      const backend = new FakeDeviceBackend(device([A, B]));
      const deviceStore = new FakeDeviceStore(backend);
      const { controller, dispose } = setup(
        store,
        `#session=${A}`,
        deviceStore,
      );
      await controller.start();
      if (action === "close") {
        vi.spyOn(store, "attach").mockRejectedValueOnce(
          new Error("workspace attach unavailable"),
        );
      } else deviceStore.attachFailures.add(C);
      await expect(controller.create()).rejects.toThrow("attach unavailable");
      if (action === "close") await new FakeDeviceStore(backend).detach(C);
      else if (action === "delete") await controller.delete(C);
      else if (action === "peer delete") await store.delete(C);
      else await controller.select(B);
      expect(controller.error()).toBeNull();
      await controller.retry();
      expect(controller.current()?.id).toBe(action === "switch" ? B : A);
      expect(controller.attachedSessionIds()).toEqual([A, B]);
      expect(store.created).toHaveLength(1);
      controller.dispose();
      dispose();
    },
  );

  it.each([
    { stage: "create", attached: true },
    { stage: "retry", attached: true },
    { stage: "retry", attached: false },
  ] as const)(
    "does not retry a tab closed while its $stage was failing (attached initially $attached)",
    async ({ stage, attached }) => {
      const store = new FakeStore([record(A, "One", 20)]);
      const backend = new FakeDeviceBackend(device([A]));
      const { controller, deviceStore, dispose } = setup(
        store,
        `#session=${A}`,
        new FakeDeviceStore(backend),
      );
      await controller.start();
      const attach = vi.spyOn(store, "attach");
      if (stage === "retry") {
        if (attached)
          attach.mockRejectedValueOnce(new Error("attach unavailable"));
        else deviceStore.attachFailures.add(C);
        await expect(controller.create()).rejects.toThrow("attach unavailable");
      }
      attach.mockImplementationOnce(async (id) => {
        const peer = new FakeDeviceStore(backend);
        if (!attached) await peer.attach(id);
        await peer.detach(id);
        throw new Error("workspace attach unavailable");
      });
      await expect(controller[stage]()).rejects.toThrow("attach unavailable");
      await controller.retry();
      expect(controller.attachedSessionIds()).toEqual([A]);
      expect(controller.current()?.id).toBe(A);
      expect(controller.error()).toBeNull();
      controller.dispose();
      dispose();
    },
  );

  it.each(["create", "retry"] as const)(
    "respects a peer closing the created tab during a successful %s lookup",
    async (stage) => {
      const store = new FakeStore([record(A, "One", 20)]);
      const backend = new FakeDeviceBackend(device([A]));
      const { controller, dispose } = setup(
        store,
        "",
        new FakeDeviceStore(backend),
      );
      await controller.start();
      const originalAttach = store.attach.bind(store);
      const attach = vi.spyOn(store, "attach");
      if (stage === "retry") {
        attach.mockRejectedValueOnce(new Error("workspace attach unavailable"));
        await expect(controller.create()).rejects.toThrow("attach unavailable");
      }
      attach.mockImplementationOnce(async (id) => {
        await new FakeDeviceStore(backend).detach(id);
        return originalAttach(id);
      });
      await controller[stage]();
      expect(controller.attachedSessionIds()).toEqual([A]);
      expect(controller.current()?.id).toBe(A);
      expect(controller.error()).toBeNull();
      dispose();
    },
  );

  it("does not reattach an open tab during Retry and undo a later peer close", async () => {
    const store = new FakeStore([record(A, "One", 20)]);
    const backend = new FakeDeviceBackend(device([A]));
    const { controller, deviceStore, dispose } = setup(
      store,
      "",
      new FakeDeviceStore(backend),
    );
    await controller.start();
    vi.spyOn(store, "attach").mockRejectedValueOnce(new Error("lookup failed"));
    await expect(controller.create()).rejects.toThrow("lookup failed");
    expect(controller.attachedSessionIds()).toEqual([A, C]);

    // A second device attach would race the close and add C back.
    const delay = deferred();
    deviceStore.attachDelays.set(C, [delay.promise]);
    const retry = controller.retry();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new FakeDeviceStore(backend).detach(C);
    delay.resolve();
    await retry;
    await vi.waitFor(() => expect(controller.current()?.id).toBe(A));
    expect(controller.attachedSessionIds()).toEqual([A]);
    expect(deviceStore.attached.filter((id) => id === C)).toHaveLength(1);
    expect(controller.error()).toBeNull();
    dispose();
  });

  it("does not reopen a created tab closed while Retry queues behind a device write", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A, B]));
    const { controller, deviceStore, dispose } = setup(
      store,
      "",
      new FakeDeviceStore(backend),
    );
    await controller.start();
    vi.spyOn(store, "attach").mockRejectedValueOnce(new Error("lookup failed"));
    await expect(controller.create()).rejects.toThrow("lookup failed");
    const delay = deferred();
    deviceStore.detachDelays.set(B, [delay.promise]);
    const closing = controller.detach(B);
    await vi.waitFor(() => expect(deviceStore.detached).toContain(B));
    const retry = controller.retry();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new FakeDeviceStore(backend).detach(C);
    delay.resolve();
    await Promise.all([closing, retry]);
    expect(controller.current()?.id).toBe(A);
    expect(controller.attachedSessionIds()).toEqual([A]);
    expect(controller.error()).toBeNull();
    dispose();
  });

  it("keeps Retry for a created workspace when a peer closes the only previous tab", async () => {
    const store = new FakeStore([record(A, "One", 20)]);
    const backend = new FakeDeviceBackend(device([A]));
    const { controller, deviceStore, dispose } = setup(
      store,
      "",
      new FakeDeviceStore(backend),
    );
    await controller.start();
    const delay = deferred();
    store.createDelays.push(delay.promise);
    deviceStore.attachFailures.add(C);
    const creating = controller.create();
    await new FakeDeviceStore(backend).detach(A);
    delay.resolve();
    await expect(creating).rejects.toThrow("device attach unavailable");
    await vi.waitFor(() => expect(controller.current()).toBeNull());
    expect(controller.error()).toBe("device attach unavailable");
    await controller.retry();
    expect(controller.current()?.id).toBe(C);
    expect(store.created).toHaveLength(1);
    expect(controller.error()).toBeNull();
    dispose();
  });

  it("creates an empty tiling workspace and attaches it only once", async () => {
    const store = new FakeStore([record(A, "One", 20)]);
    const backend = new FakeDeviceBackend(device([A]));
    const { controller, deviceStore, dispose } = setup(
      store,
      "",
      new FakeDeviceStore(backend),
    );
    await controller.start();
    await controller.create();
    expect(controller.current()?.id).toBe(C);
    expect(store.created[0].workspace).toMatchObject({
      layout: { root: { type: "leaf" } },
      main: null,
      panels: { previewOpen: false },
    });
    expect(controller.current()?.workspace.assignments).toEqual({});
    expect(deviceStore.attached).toEqual([C]);
    dispose();
  });

  it("falls back to the remaining tab when a peer closes the old tab and creation fails", async () => {
    const store = new FakeStore([record(A, "One", 20), record(B, "Two", 10)]);
    const backend = new FakeDeviceBackend(device([A, B]));
    const { controller, dispose } = setup(
      store,
      `#session=${A}`,
      new FakeDeviceStore(backend),
    );
    await controller.start();
    const delay = deferred();
    vi.spyOn(store, "create").mockImplementationOnce(async () => {
      await delay.promise;
      throw new Error("create unavailable");
    });
    const creating = controller.create();
    await new FakeDeviceStore(backend).detach(A);
    delay.resolve();
    await expect(creating).rejects.toThrow("create unavailable");
    await vi.waitFor(() => expect(controller.current()?.id).toBe(B));
    expect(controller.attachedSessionIds()).toEqual([B]);
    controller.dispose();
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
