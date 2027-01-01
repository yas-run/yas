import { type Accessor, createMemo, createSignal } from "solid-js";
import type {
  StoredWorkspaceSession,
  StoredWorkspaceSessionDevice,
  WorkspaceSessionLayout,
  WorkspaceSessionPatch,
  WorkspaceSessionPatchBase,
  WorkspaceSessionWorkspace,
} from "@yas-run/core";
import {
  WORKSPACE_SESSION_KEY_PREFIX,
  WorkspaceSessionNotFoundError,
  WorkspaceSessionValidationError,
} from "@yas-run/core";
import {
  type WorkspaceSessionHistoryMode,
  normalizeWorkspaceSessionId,
  workspaceSessionRequestFromHash,
  storedWorkspaceSessionId,
  stripWorkspaceSessionFromUrl,
  writeWorkspaceSessionUrl,
} from "./workspaceSessionUrl";
import { t, tp } from "./i18n";

export function freshTilingLayout(): WorkspaceSessionLayout {
  return { name: t("layout.defaultName"), root: { type: "leaf" } };
}

// Unlike first-device setup, an explicit Create must leave every existing
// terminal and window parked. Commit the empty layout before any client can
// attach. A null layout would invite each client to populate it on mount.
export function emptyWorkspace(): WorkspaceSessionWorkspace {
  return {
    layout: freshTilingLayout(),
    assignments: {},
    focusedPaneId: null,
    main: null,
    panels: {
      leftOpen: false,
      previewOpen: false,
      expandedSections: ["branches", "log"],
      project: { kind: "focused" },
      musterExpanded: false,
      debugOpen: false,
    },
  };
}

export interface WorkspaceSessionBinding {
  readonly id: string;
  readonly current: Accessor<StoredWorkspaceSession>;
  readonly restoring: Accessor<boolean>;
  patch(
    patch: WorkspaceSessionPatch,
    base?: WorkspaceSessionPatchBase,
    retry?: () => Promise<unknown>,
    // A detached queue still needs its own save result to drain later edits.
  ): Promise<WorkspaceSessionWorkspace | void>;
  setRemoteActive(name: string, active: boolean): Promise<void>;
  /** Workspace calls after its first stable-reference resolution pass. */
  finishRestoring(): void;
}

export interface WorkspaceSessionAttachmentLike {
  readonly id: string;
  getSnapshot(): StoredWorkspaceSession | null;
  subscribe(listener: () => void): () => void;
  update(patch: WorkspaceSessionPatch): Promise<StoredWorkspaceSession>;
  setRemoteActive(
    remoteName: string,
    active: boolean,
  ): Promise<StoredWorkspaceSession>;
  rename(name: string): Promise<StoredWorkspaceSession>;
  delete(): Promise<void>;
  detach(): void;
}

export interface WorkspaceSessionStoreSnapshotLike {
  readonly status: string;
  readonly sessions: readonly StoredWorkspaceSession[];
  readonly error: Error | null;
  readonly invalidRecords?: readonly { key: string; message: string }[];
  readonly quarantinedSessionIds?: readonly string[];
}

/** Structural seam keeps controller tests independent of the KV transport. */
export interface WorkspaceSessionStoreLike {
  start(): Promise<void>;
  subscribe(listener: () => void): () => void;
  getSnapshot(): WorkspaceSessionStoreSnapshotLike;
  getPresence?(id: string): "available" | "quarantined" | "absent";
  create(input?: {
    name?: string;
    activeRemotes?: readonly string[];
    workspace?: WorkspaceSessionWorkspace;
  }): Promise<StoredWorkspaceSession>;
  update(
    id: string,
    patch: WorkspaceSessionPatch,
    base?: WorkspaceSessionPatchBase,
  ): Promise<StoredWorkspaceSession>;
  setRemoteActive(
    id: string,
    remoteName: string,
    active: boolean,
  ): Promise<StoredWorkspaceSession>;
  rename(id: string, name: string): Promise<StoredWorkspaceSession>;
  delete(id: string): Promise<void>;
  attach(id: string): Promise<WorkspaceSessionAttachmentLike>;
}

export interface WorkspaceSessionDeviceStoreSnapshotLike {
  readonly status: string;
  readonly device: StoredWorkspaceSessionDevice | null;
  readonly error: Error | null;
}

/** Structural seam for the one durable, same-device tab-membership record. */
export interface WorkspaceSessionDeviceStoreLike {
  start(): Promise<void>;
  subscribe(listener: () => void): () => void;
  getSnapshot(): WorkspaceSessionDeviceStoreSnapshotLike;
  attach(
    sessionId: string,
    options?: { beforeSessionId?: string },
  ): Promise<StoredWorkspaceSessionDevice>;
  claimInitialSession(sessionId: string): Promise<{
    device: StoredWorkspaceSessionDevice;
    claimed: boolean;
  }>;
  detach(sessionId: string): Promise<StoredWorkspaceSessionDevice | null>;
  reorder(
    sessionIds: readonly string[],
  ): Promise<StoredWorkspaceSessionDevice | null>;
  pruneDeleted(
    validSessionIds: ReadonlySet<string> | readonly string[],
  ): Promise<StoredWorkspaceSessionDevice | null>;
}

export interface WorkspaceSessionControllerOptions {
  store: WorkspaceSessionStoreLike;
  deviceStore: WorkspaceSessionDeviceStoreLike;
  /** Snapshot after credential removal, before canonical workspace replacement. */
  initialHash: string;
}

export interface WorkspaceSessionController {
  /** Every valid backend record, for the manager. */
  readonly sessions: Accessor<readonly StoredWorkspaceSession[]>;
  /** Device-attached records in durable tab order. */
  readonly attachedSessions: Accessor<readonly StoredWorkspaceSession[]>;
  readonly attachedSessionIds: Accessor<readonly string[]>;
  readonly current: Accessor<StoredWorkspaceSession | null>;
  readonly binding: Accessor<WorkspaceSessionBinding | null>;
  readonly loading: Accessor<boolean>;
  readonly restoring: Accessor<boolean>;
  readonly error: Accessor<string | null>;
  readonly warnings: Accessor<readonly string[]>;
  readonly managerOpen: Accessor<boolean>;
  start(): Promise<void>;
  retry(): Promise<void>;
  /** Attach to this device if needed, then select it in this browser tab. */
  attach(id: string, mode?: WorkspaceSessionHistoryMode): Promise<void>;
  /** Select an already attached tab. Falls back to attach if necessary. */
  select(id: string, mode?: WorkspaceSessionHistoryMode): Promise<void>;
  /** Remove one tab from this device without deleting its backend record. */
  detach(id?: string, mode?: WorkspaceSessionHistoryMode): Promise<void>;
  /** Create the next numerically named workspace, attach it, and select it. */
  create(): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  delete(id: string, mode?: WorkspaceSessionHistoryMode): Promise<void>;
  setRemoteActive(name: string, active: boolean): Promise<void>;
  openManager(): void;
  closeManager(): void;
  dispose(): void;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function adjacentSessionId(
  before: readonly string[],
  after: readonly string[],
  removedId: string,
): string | null {
  const remaining = new Set(after);
  const index = before.indexOf(removedId);
  if (index >= 0) {
    for (let i = index + 1; i < before.length; i++)
      if (remaining.has(before[i])) return before[i];
    for (let i = index - 1; i >= 0; i--)
      if (remaining.has(before[i])) return before[i];
  }
  return after[0] ?? null;
}

export function createWorkspaceSessionController(
  options: WorkspaceSessionControllerOptions,
): WorkspaceSessionController {
  const [catalogue, setCatalogue] = createSignal<
    readonly StoredWorkspaceSession[]
  >([]);
  const [attachedIds, setAttachedIds] = createSignal<readonly string[]>([]);
  const [current, setCurrent] = createSignal<StoredWorkspaceSession | null>(
    null,
  );
  const [binding, setBinding] = createSignal<WorkspaceSessionBinding | null>(
    null,
  );
  const [loading, setLoading] = createSignal(true);
  const [restoring, setRestoring] = createSignal(false);
  const [actionError, setActionError] = createSignal<string | null>(null);
  const [sessionStoreError, setSessionStoreError] = createSignal<string | null>(
    null,
  );
  const [deviceStoreError, setDeviceStoreError] = createSignal<string | null>(
    null,
  );
  const [warnings, setWarnings] = createSignal<readonly string[]>([]);
  const [managerOpen, setManagerOpen] = createSignal(false);

  const sessions = createMemo(() =>
    [...catalogue()].sort(
      (left, right) =>
        right.updatedAtUnixMs - left.updatedAtUnixMs ||
        left.id.localeCompare(right.id),
    ),
  );
  const attachedSessions = createMemo(() => {
    const byId = new Map(catalogue().map((session) => [session.id, session]));
    return attachedIds()
      .map((id) => byId.get(id))
      .filter((session): session is StoredWorkspaceSession => !!session);
  });
  // Layout saves, device reattachment and each remote have independent
  // retries. Show the latest failure first and retire only superseded work.
  interface FailedAction {
    key: string;
    error: string;
    retry: () => Promise<unknown>;
    createdId?: string;
  }
  const [failedActions, setFailedActions] = createSignal<FailedAction[]>([]);
  const failedCreationId = () =>
    failedActions().find((action) => action.createdId)?.createdId;
  const confirmedAbsent = (id: string) =>
    options.store.getSnapshot().status === "ready" &&
    options.store.getPresence?.(id) === "absent";
  const clearFailure = (key: string) =>
    setFailedActions((actions) =>
      actions.length ? actions.filter((action) => action.key !== key) : actions,
    );
  const rememberFailure = (
    key: string,
    cause: unknown,
    retry: () => Promise<unknown>,
    createdId?: string,
  ) =>
    setFailedActions((actions) => [
      { key, error: message(cause), retry, createdId },
      ...actions.filter((action) => action.key !== key),
    ]);
  const error = createMemo(
    () =>
      actionError() ??
      failedActions()[0]?.error ??
      sessionStoreError() ??
      deviceStoreError(),
  );

  let attachment: WorkspaceSessionAttachmentLike | null = null;
  let attachmentRevision = 0;
  let unsubscribeAttachment: (() => void) | null = null;
  let unsubscribeStore: (() => void) | null = null;
  let unsubscribeDeviceStore: (() => void) | null = null;
  let startPromise: Promise<void> | null = null;
  let started = false;
  let operation = 0;
  let disposed = false;
  let listening = false;
  let navigationTarget:
    | { readonly id: string | null; readonly ticket: number }
    | undefined;
  let failedNavigationId: string | null = null;
  let lastNavigationTicket = 0;
  let localDeviceMutations = 0;
  let deviceMutationTail: Promise<void> = Promise.resolve();
  let deviceReconcileTimer: ReturnType<typeof setTimeout> | undefined;
  let orderBeforeDetach: readonly string[] | undefined;
  let deviceRecoveryId: string | null = null;
  const removals = new Map<
    string,
    { restoreTicket?: number; mode: WorkspaceSessionHistoryMode }
  >();
  let pruneScheduled = false;
  let pruneTimer: ReturnType<typeof setTimeout> | undefined;
  let pruneAttemptKey = "";
  let pruneAttempts = 0;
  let initialWorkspaceCandidate: { id: string; selected: boolean } | null =
    null;
  // The catalogue can expose the new workspace before create returns its
  // ID. Remember selections only while that first write is in flight.
  let initialCreation:
    | {
        result: Promise<StoredWorkspaceSession>;
        selected: Set<string>;
        ticket: number;
      }
    | undefined;
  let latestSelectionIntentId: string | null = null;
  let closedSelectionTicket = 0;
  const remoteMutationTails = new Map<string, Promise<void>>();
  const latestMutation = new Map<
    string,
    () => Promise<StoredWorkspaceSession>
  >();

  const cancelClosedRequest = (
    id: string,
    mode: WorkspaceSessionHistoryMode,
  ) => {
    if (failedNavigationId === id) failedNavigationId = null;
    if (workspaceSessionRequestFromHash(location.hash).id !== id) return;
    stripWorkspaceSessionFromUrl(mode);
    clearFailure("navigation");
  };

  const updateDeviceSnapshot = () => {
    if (disposed) return;
    const snapshot = options.deviceStore.getSnapshot();
    const previous = attachedIds();
    const next = snapshot.device?.attachedSessionIds ?? [];
    setAttachedIds(next);
    // A watch can confirm the first claim even if its acknowledgement
    // is lost. No later claim may delete a workspace seen on this device.
    if (
      initialWorkspaceCandidate &&
      next.includes(initialWorkspaceCandidate.id)
    )
      initialWorkspaceCandidate = null;
    // A created tab can be closed from another browser page before the
    // user retries opening it. Do not let Retry undo that close.
    const createdId = failedCreationId();
    if (createdId && previous.includes(createdId) && !next.includes(createdId))
      clearFailure("selection");
    // A newer failed creation can supersede Retry while leaving the old
    // share link in the address. A peer close must also cancel that link.
    if (
      failedNavigationId &&
      previous.includes(failedNavigationId) &&
      !next.includes(failedNavigationId)
    )
      cancelClosedRequest(
        failedNavigationId,
        removals.get(failedNavigationId)?.mode ?? "replace",
      );
    // A peer can open and close a tab entirely within a pending Retry.
    // Remember the close before the failed attachment registers its error.
    if (
      latestSelectionIntentId &&
      previous.includes(latestSelectionIntentId) &&
      !next.includes(latestSelectionIntentId)
    )
      closedSelectionTicket = operation;
    setDeviceStoreError(snapshot.error ? snapshot.error.message : null);
    schedulePruneDeleted();

    const selectedId = current()?.id;
    // Local writes can postpone reconciliation until several snapshots
    // after the selected tab disappeared. Keep its original neighbors.
    if (!selectedId || next.includes(selectedId)) orderBeforeDetach = undefined;
    else if (previous.includes(selectedId)) orderBeforeDetach = previous;
    if (
      selectedId &&
      !previous.includes(selectedId) &&
      failedActions().some((action) => action.key === "attach")
    ) {
      // Reconciliation after a failed reattach sees the same missing tab.
      // Keep Retry until membership returns or the user moves on.
      if (!next.includes(selectedId)) return;
      clearFailure("attach");
    }
    if (
      started &&
      selectedId &&
      !next.includes(selectedId) &&
      localDeviceMutations === 0 &&
      !removals.has(selectedId) &&
      deviceRecoveryId !== selectedId &&
      // A pending create can have a selection ticket before it has an ID.
      // Let that selection finish instead of opening the old tab's neighbor.
      latestSelectionIntentId === selectedId
    ) {
      deviceRecoveryId = selectedId;
      void followExternalDeviceDetach(selectedId, previous, next).finally(
        () => {
          if (deviceRecoveryId === selectedId) deviceRecoveryId = null;
        },
      );
    }
  };

  const syncStore = () => {
    const snapshot = options.store.getSnapshot();
    setCatalogue(snapshot.sessions);
    // A failed device attach may have left no tab to signal a later delete.
    const createdId = failedCreationId();
    if (createdId && confirmedAbsent(createdId)) clearFailure("selection");
    const invalidWarnings = (snapshot.invalidRecords ?? []).map(
      (record) => `${record.key}: ${record.message}`,
    );
    setWarnings(invalidWarnings);
    // A ready catalogue reports quarantined documents through both `error`
    // and `invalidRecords`; those are warnings, not a transport failure.
    const operationalError =
      snapshot.status === "ready" && invalidWarnings.length > 0
        ? null
        : snapshot.error;
    setSessionStoreError(operationalError?.message ?? null);
    schedulePruneDeleted();
  };

  const schedulePostMutationReconcile = () => {
    if (deviceReconcileTimer !== undefined || disposed) return;
    deviceReconcileTimer = setTimeout(() => {
      deviceReconcileTimer = undefined;
      if (disposed) return;
      if (localDeviceMutations > 0) {
        schedulePostMutationReconcile();
        return;
      }
      updateDeviceSnapshot();
    }, 0);
  };

  const withLocalDeviceMutation = <T>(action: () => Promise<T>): Promise<T> => {
    const mutation = deviceMutationTail
      .catch(() => {})
      .then(async () => {
        localDeviceMutations++;
        try {
          return await action();
        } finally {
          // Device writes are serialized in user-intent order. Reconcile while
          // suppressed, then once more after the awaiting caller has committed
          // its corresponding selection/detach state.
          updateDeviceSnapshot();
          localDeviceMutations--;
          if (localDeviceMutations === 0) schedulePostMutationReconcile();
        }
      });
    deviceMutationTail = mutation.then(
      () => undefined,
      () => undefined,
    );
    return mutation;
  };

  function schedulePruneDeleted(): void {
    if (pruneScheduled || !started || disposed) return;
    const sessionSnapshot = options.store.getSnapshot();
    const deviceSnapshot = options.deviceStore.getSnapshot();
    if (
      sessionSnapshot.status !== "ready" ||
      deviceSnapshot.status !== "ready"
    ) {
      return;
    }
    const valid = new Set(
      sessionSnapshot.sessions.map((session) => session.id),
    );
    for (const id of sessionSnapshot.quarantinedSessionIds ?? []) valid.add(id);
    // Invalid documents are quarantined out of `sessions`, but their keys are
    // still present. Keep their device memberships so a repaired document
    // returns to the same tab instead of being mistaken for a deletion.
    for (const record of sessionSnapshot.invalidRecords ?? []) {
      if (!record.key.startsWith(WORKSPACE_SESSION_KEY_PREFIX)) continue;
      const id = normalizeWorkspaceSessionId(
        record.key.slice(WORKSPACE_SESSION_KEY_PREFIX.length),
      );
      if (id) valid.add(id);
    }
    // Sessions and warnings have separate limits. Their union can exceed
    // the device store's input bound and still omit a quarantined tab.
    const attached = deviceSnapshot.device?.attachedSessionIds ?? [];
    const retained = new Set(
      attached.filter(
        (id) =>
          valid.has(id) || options.store.getPresence?.(id) === "quarantined",
      ),
    );
    const invalidIds = attached.filter((id) => !retained.has(id));
    if (invalidIds.length === 0) {
      pruneAttemptKey = "";
      pruneAttempts = 0;
      return;
    }
    const attemptKey = `${deviceSnapshot.device?.updatedAtUnixMs ?? 0}:${invalidIds.join(",")}`;
    if (attemptKey !== pruneAttemptKey) {
      pruneAttemptKey = attemptKey;
      pruneAttempts = 0;
    }
    if (pruneAttempts >= 3) return;
    pruneAttempts++;
    pruneScheduled = true;
    const retryDelay = pruneAttempts === 1 ? 0 : 20 * 2 ** (pruneAttempts - 2);
    pruneTimer = setTimeout(() => {
      pruneTimer = undefined;
      if (disposed) {
        pruneScheduled = false;
        return;
      }
      void withLocalDeviceMutation(() =>
        options.deviceStore.pruneDeleted(retained),
      )
        .catch((cause) => {
          setActionError(message(cause));
        })
        .finally(() => {
          pruneScheduled = false;
          schedulePruneDeleted();
        });
    }, retryDelay);
  }

  const clearSelected = (invalidate = true) => {
    if (invalidate) {
      operation++;
      latestSelectionIntentId = null;
    }
    unsubscribeAttachment?.();
    unsubscribeAttachment = null;
    attachment?.detach();
    attachment = null;
    if (!disposed) {
      setCurrent(null);
      setBinding(null);
      setRestoring(false);
      // A peer closing the old binding cannot retire Retry for a newly
      // created workspace. A new selection or a close of that tab can.
      setFailedActions((actions) =>
        actions.filter((action) => action.createdId),
      );
    }
  };

  // getPresence also reports quarantine while the watch is fetching a
  // changed document. That protects membership but must not block a saved
  // selection that a direct lookup can still resolve.
  const hasQuarantineWarning = (id: string) =>
    options.store.getSnapshot().quarantinedSessionIds?.includes(id);
  // Startup can still be batching the first signal updates.
  const deviceTabIds = () =>
    options.deviceStore.getSnapshot().device?.attachedSessionIds ?? [];
  const waitingForDevice = (ticket: number) =>
    !disposed &&
    ticket === operation &&
    options.deviceStore.getSnapshot().status !== "ready";
  const isQuarantined = (id: string) =>
    options.store.getPresence?.(id) === "quarantined" ||
    hasQuarantineWarning(id);

  const syncAttachment = (expected: WorkspaceSessionAttachmentLike) => {
    if (attachment !== expected) return;
    attachmentRevision++;
    const value = expected.getSnapshot();
    if (value) {
      setCurrent(value);
      return;
    }
    // A malformed replacement is present, not deleted. Keep the selected
    // last-good binding and device tab until the document is repaired.
    if (isQuarantined(expected.id)) return;
    // A pending switch can postpone recovery. Never retry attaching a
    // deleted workspace to this device if the switch also fails.
    clearFailure("attach");
    if (removals.has(expected.id) || deviceRecoveryId === expected.id) {
      return;
    }
    deviceRecoveryId = expected.id;
    void recoverDeletedSelection(expected.id).finally(() => {
      if (deviceRecoveryId === expected.id) deviceRecoveryId = null;
    });
  };

  // The attachment publishes writes before their promises settle. A peer can
  // even restore an older document in that interval, so its timestamp alone
  // cannot order the responses. Count notifications because the attachment
  // can return to the same snapshot, including null during quarantine.
  const runMutation = async (mutate: () => Promise<StoredWorkspaceSession>) => {
    const selected = attachment;
    const before = attachmentRevision;
    const updated = await mutate();
    syncStore();
    if (attachment !== selected || selected?.id !== updated.id)
      return updated.workspace;
    // A null snapshot means the record is quarantined.
    if (attachmentRevision !== before) return selected.getSnapshot()?.workspace;
    setCurrent((previous) =>
      previous && previous.updatedAtUnixMs < updated.updatedAtUnixMs
        ? updated
        : previous,
    );
    return updated.workspace;
  };

  // Cleanup can drain writes after a switch, even after reattaching the
  // same ID. Only the binding that owns Retry can replace or clear it.
  const runRetriableMutation = async (
    owner: WorkspaceSessionAttachmentLike,
    key: string,
    mutate: () => Promise<StoredWorkspaceSession>,
    retry: () => Promise<unknown>,
    previous?: Promise<void>,
  ) => {
    // Supersede Retry as soon as the user requests a change. The write
    // itself may wait behind a different remote for this workspace.
    if (owner === attachment) {
      latestMutation.set(key, mutate);
      setActionError(null);
      clearFailure(key);
    }
    try {
      if (previous) await previous;
      return await runMutation(mutate);
    } catch (cause) {
      if (owner === attachment && latestMutation.get(key) === mutate)
        rememberFailure(key, cause, retry);
      throw cause;
    } finally {
      if (latestMutation.get(key) === mutate) latestMutation.delete(key);
    }
  };

  const patchSession = (
    owner: WorkspaceSessionAttachmentLike,
    value: WorkspaceSessionPatch,
    base?: WorkspaceSessionPatchBase,
    retry?: () => Promise<unknown>,
  ): Promise<WorkspaceSessionWorkspace | void> =>
    runRetriableMutation(
      owner,
      "patch",
      () => options.store.update(owner.id, value, base),
      // The live queue may undo or rebase a failed edit before Retry.
      retry ?? (() => patchSession(owner, value, base)),
    );

  const enqueueRemoteActiveFor = (
    owner: WorkspaceSessionAttachmentLike,
    name: string,
    active: boolean,
  ): Promise<void> => {
    if (name === "local") return Promise.resolve();
    const id = owner.id;
    const mutation = runRetriableMutation(
      owner,
      `remote:${name}`,
      () => options.store.setRemoteActive(id, name, active),
      () => enqueueRemoteActiveFor(owner, name, active),
      remoteMutationTails.get(id),
    ).then(() => undefined);
    // Keep the per-workspace queue usable after a failed durable mutation. The
    // returned promise still rejects so the caller and manager see the error.
    remoteMutationTails.set(
      id,
      mutation.catch(() => {}),
    );
    return mutation;
  };

  const reserveSelectionIntent = (id: string | null): number => {
    const ticket = ++operation;
    latestSelectionIntentId = id;
    clearFailure("selection");
    clearFailure("navigation");
    return ticket;
  };

  const selectSession = async (
    id: string,
    mode: WorkspaceSessionHistoryMode,
    reservedTicket?: number,
    source?:
      | { created: true; reattach: boolean }
      | { next: () => Promise<void>; reattach: boolean },
  ): Promise<void> => {
    if (disposed) return;
    // Every selection intent supersedes earlier async attachment work, even
    // when it re-selects the tab that is still currently visible.
    const ticket = reservedTicket ?? reserveSelectionIntent(id);
    if (ticket !== operation) return;
    latestSelectionIntentId = id;
    // The catalogue exposes the candidate before its device claim settles.
    // Once selected it is no longer unused, even if the user moves on.
    initialCreation?.selected.add(id);
    if (initialWorkspaceCandidate?.id === id)
      initialWorkspaceCandidate.selected = true;
    const fallback = source && "next" in source ? source : undefined;
    // A retry resumes an earlier request. A fresh visit to the same link
    // can still open the workspace explicitly after a close.
    const respectClose = source
      ? "created" in source
      : reservedTicket !== undefined && failedNavigationId === id;
    const reattach = source?.reattach ?? true;
    if (attachment?.id === id) {
      setActionError(null);
      try {
        if (reattach)
          await withLocalDeviceMutation(() => options.deviceStore.attach(id));
        if (disposed || ticket !== operation) return;
        clearFailure("attach");
        writeWorkspaceSessionUrl(id, mode);
        setManagerOpen(false);
        return;
      } catch (cause) {
        if (disposed || ticket !== operation) return;
        latestSelectionIntentId = attachment.id;
        rememberFailure("attach", cause, () => selectSession(id, "replace"));
        schedulePostMutationReconcile();
        throw cause;
      }
    }

    setActionError(null);
    let next: WorkspaceSessionAttachmentLike | null = null;
    try {
      next = await options.store.attach(id);
      // The device watch can reconnect independently during this lookup.
      // Check membership on the replacement snapshot before selecting.
      while (!reattach && waitingForDevice(ticket))
        await options.deviceStore.start();
      if (disposed || ticket !== operation) {
        next.detach();
        return;
      }
      let value = next.getSnapshot();
      // A lookup can discover a bad replacement and return the last good
      // copy. Skip that neighbor before trying to attach it to the device.
      if (
        fallback &&
        (!value ||
          (!reattach && !deviceTabIds().includes(id)) ||
          hasQuarantineWarning(id))
      ) {
        next.detach();
        return fallback.next();
      }
      if (!value) throw new Error(t("sessions.notFound"));
      if (reattach)
        await withLocalDeviceMutation(async () => {
          if (respectClose) {
            // Retry may only need the workspace lookup. Recheck membership
            // after queued writes so a redundant attach cannot undo a close.
            while (waitingForDevice(ticket)) await options.deviceStore.start();
            if (
              ticket !== operation ||
              ticket === closedSelectionTicket ||
              deviceTabIds().includes(id)
            )
              return;
          }
          await options.deviceStore.attach(id);
        });
      if (disposed || ticket !== operation) {
        next.detach();
        return;
      }
      if (
        respectClose &&
        (ticket === closedSelectionTicket ||
          (!reattach && !deviceTabIds().includes(id)))
      ) {
        next.detach();
        latestSelectionIntentId = attachment?.id ?? null;
        schedulePostMutationReconcile();
        return;
      }

      // The record may have been deleted while its device attachment CAS was
      // pending, before this handle was subscribed. Never install the stale
      // pre-CAS snapshot or leave a deleted UUID in the device tab record.
      value = next.getSnapshot();
      if (!value || (fallback && hasQuarantineWarning(id))) {
        const quarantined = isQuarantined(id);
        if (!quarantined) {
          await withLocalDeviceMutation(() =>
            options.deviceStore.detach(id),
          ).catch(() => {});
        }
        if (fallback) {
          next.detach();
          return fallback.next();
        }
        throw new Error(
          quarantined ? t("sessions.quarantined") : t("sessions.notFound"),
        );
      }

      unsubscribeAttachment?.();
      attachment?.detach();
      const owner = next;
      attachment = owner;
      unsubscribeAttachment = owner.subscribe(() => syncAttachment(owner));
      // Assert the new binding's hydration barrier only after swapping the
      // attachment identity. The old binding can no longer clear this gate.
      setRestoring(true);
      setCurrent(value);
      let lastValue = value;
      setBinding({
        id: value.id,
        current: () => {
          const record = current();
          if (record?.id === value.id) lastValue = record;
          // A keyed Workspace cleanup may sample its old binding once after a
          // new workspace was selected. Never let it read or patch the new one.
          return lastValue;
        },
        restoring: () => attachment === owner && restoring(),
        patch: (patchValue, base, retry) =>
          patchSession(owner, patchValue, base, retry),
        setRemoteActive: (name, active) =>
          enqueueRemoteActiveFor(owner, name, active),
        finishRestoring: () => {
          if (attachment === owner) setRestoring(false);
        },
      });
      setFailedActions([]);
      writeWorkspaceSessionUrl(value.id, mode);
      setManagerOpen(false);
    } catch (cause) {
      next?.detach();
      // A superseded selection is cancellation, even if its delayed backend
      // attach eventually reports that the record was deleted.
      if (disposed || ticket !== operation) return;
      latestSelectionIntentId = attachment?.id ?? null;
      if (!source && respectClose && ticket === closedSelectionTicket) {
        schedulePostMutationReconcile();
        return;
      }
      if (
        fallback &&
        (cause instanceof WorkspaceSessionNotFoundError ||
          (!next && cause instanceof WorkspaceSessionValidationError) ||
          hasQuarantineWarning(id) ||
          (!reattach && !deviceTabIds().includes(id)))
      )
        return fallback.next();
      setActionError(message(cause));
      schedulePostMutationReconcile();
      throw cause;
    }
  };

  async function selectAfterClose(
    id: string,
    before: readonly string[],
    result: { after: readonly string[] } | { error: string },
    mode: WorkspaceSessionHistoryMode,
  ): Promise<void> {
    const order = orderBeforeDetach ?? before;
    clearSelected();
    // A reload during a stalled or failed lookup must not reattach the
    // removed workspace. Another browser tab may have saved its own ID.
    if ("after" in result && storedWorkspaceSessionId() === id)
      writeWorkspaceSessionUrl(null, mode);
    const ticket = operation;
    try {
      if ("after" in result)
        await restoreDeviceTab(mode, null, ticket, {
          id,
          order,
          after: result.after,
        });
      else {
        // A failed close can leave the pending tab as the only survivor.
        // Restore it only if the device still lists it.
        await restoreDeviceTab(mode, id, ticket);
        if (ticket === operation) setActionError(result.error);
      }
    } catch (cause) {
      if (disposed || ticket !== operation) return;
      // Retry only the switch, using the current device membership.
      setActionError(null);
      rememberFailure("selection", cause, () =>
        selectAfterClose(
          id,
          order,
          "after" in result ? { after: attachedIds() } : result,
          mode,
        ),
      );
      throw cause;
    }
  }

  async function removeSession(
    id: string,
    mode: WorkspaceSessionHistoryMode,
    deleteRecord: boolean,
  ): Promise<void> {
    const before = attachedIds();
    const selected = current()?.id === id;
    // A repeat close can replace a pending removal after it has already
    // canceled the lookup. Carry its selection forward until the user moves on.
    const pending =
      latestSelectionIntentId === id ||
      removals.get(id)?.restoreTicket === operation;
    // A pending selection may still have an attach ahead of us in the queue.
    if (!deleteRecord && !selected && !pending && !before.includes(id)) return;
    // While opening a neighbor the old binding is already gone. Closing the
    // pending tab must carry on to the next neighbor in that case.
    const chooseNeighbor = selected || (pending && !attachment);
    const ticket =
      selected || pending
        ? reserveSelectionIntent(selected ? null : (attachment?.id ?? null))
        : operation;
    const removal = {
      mode,
      restoreTicket: pending && !attachment ? ticket : undefined,
    };
    removals.set(id, removal);
    setActionError(null);
    let after: readonly string[];
    try {
      if (deleteRecord) {
        if (attachment?.id === id) await attachment.delete();
        else await options.store.delete(id);
        syncStore();
      }
      try {
        const device = await withLocalDeviceMutation(() =>
          options.deviceStore.detach(id),
        );
        after = device?.attachedSessionIds ?? [];
      } catch (cause) {
        if (!deleteRecord) throw cause;
        // The catalogue pruner can retry removing stale membership after
        // a committed delete. Never display the deleted workspace again.
        after = before.filter((candidate) => candidate !== id);
        setActionError(message(cause));
      }
    } catch (cause) {
      if (selected && ticket === operation) {
        latestSelectionIntentId = attachment?.id ?? null;
        schedulePostMutationReconcile();
      }
      if (removal.restoreTicket === operation && removals.get(id) === removal) {
        removals.delete(id);
        await selectAfterClose(
          id,
          before,
          { error: message(cause) },
          mode,
        ).catch(() => {});
      } else setActionError(message(cause));
      throw cause;
    } finally {
      if (removals.get(id) === removal) removals.delete(id);
    }
    if (deleteRecord && failedCreationId() === id) clearFailure("selection");
    // A subsequent create can supersede the switch without changing the
    // address. Only a newer navigation can renew the same share link.
    if (!disposed && lastNavigationTicket <= ticket)
      cancelClosedRequest(id, mode);
    if (chooseNeighbor && ticket === operation)
      await selectAfterClose(id, before, { after }, mode);
  }

  async function followExternalDeviceDetach(
    id: string,
    before: readonly string[],
    after: readonly string[],
  ): Promise<void> {
    if (current()?.id !== id) return;
    try {
      await selectAfterClose(id, before, { after }, "replace");
    } catch {
      // selectSession retains the backend error for the tab-bar badge and
      // the manager's next explicit opening.
    }
  }

  async function recoverDeletedSelection(id: string): Promise<void> {
    const ticket = operation;
    if (current()?.id !== id || latestSelectionIntentId !== id) {
      return;
    }
    const before = attachedIds();
    setActionError(t("sessions.selectedMissing"));
    let after = before.filter((candidate) => candidate !== id);
    try {
      const device = await withLocalDeviceMutation(() =>
        options.deviceStore.detach(id),
      );
      after = device?.attachedSessionIds ?? [];
    } catch (cause) {
      if (ticket === operation) setActionError(message(cause));
    }
    if (disposed || ticket !== operation) return;
    await followExternalDeviceDetach(id, before, after);
  }

  // Once creation commits, Retry can open that exact record. A failed
  // attachment must never cause a second create.
  const createAndSelect = async (existingId?: string): Promise<void> => {
    const ticket = reserveSelectionIntent(existingId ?? null);
    setActionError(null);
    let id = existingId;
    try {
      if (!id) {
        const created = await options.store.create({
          activeRemotes: [],
          workspace: emptyWorkspace(),
        });
        id = created.id;
        if (ticket === operation) latestSelectionIntentId = id;
        syncStore();
        // Keep the new tab even when a newer navigation wins selection.
        await withLocalDeviceMutation(() =>
          options.deviceStore.attach(created.id),
        );
      }
      await selectSession(id, "push", ticket, {
        created: true,
        reattach: !!existingId,
      });
    } catch (cause) {
      if (disposed || ticket !== operation) return;
      latestSelectionIntentId = attachment?.id ?? null;
      if (id && ticket !== closedSelectionTicket && !confirmedAbsent(id)) {
        setActionError(null);
        rememberFailure("selection", cause, () => createAndSelect(id), id);
      } else setActionError(message(cause));
      schedulePostMutationReconcile();
      throw cause;
    }
  };

  const restoreDeviceTab = (
    mode: WorkspaceSessionHistoryMode,
    preferred: string | null,
    reservedTicket: number,
    removal?: {
      id: string;
      order: readonly string[];
      after: readonly string[];
    },
  ) => {
    // A failed lookup can leave the last good copy in the catalogue.
    // Try each candidate only once, retaining the original neighbor order.
    const tried = new Set(removal ? [removal.id] : []);
    const restoreNext = async (after?: readonly string[]): Promise<void> => {
      // A claim may commit on a previous connection without updating this
      // watch. An empty loading snapshot cannot confirm that the tab closed.
      while (waitingForDevice(reservedTicket)) {
        after = undefined;
        await options.deviceStore.start();
      }
      if (disposed || reservedTicket !== operation) return;
      // A second close may still be queued behind the first device write.
      const remaining = (after ?? deviceTabIds()).filter(
        (id) =>
          !tried.has(id) && !removals.has(id) && !hasQuarantineWarning(id),
      );
      const known = new Set(
        options.store.getSnapshot().sessions.map((session) => session.id),
      );
      // The device can lead the catalogue. Read the preferred ID directly,
      // and try unlisted tabs if no visible fallback remains.
      const visible = remaining.filter((id) => known.has(id));
      const candidates = visible.length ? visible : remaining;
      const target = removal
        ? adjacentSessionId(removal.order, candidates, removal.id)
        : preferred && remaining.includes(preferred)
          ? preferred
          : candidates[0];
      if (target) {
        tried.add(target);
        return selectSession(target, mode, reservedTicket, {
          next: restoreNext,
          // Closing a tab selects its visible neighbor explicitly. Startup
          // and unlisted lookups must not reopen a tab closed by a peer.
          reattach: !!removal && known.has(target),
        });
      }
      // All remaining tabs can be queued for closure. If one survives
      // a failed write, let it resume this selection unless the user moved on.
      for (const id of after ?? deviceTabIds()) {
        const pending = removals.get(id);
        if (pending && !tried.has(id)) pending.restoreTicket = reservedTicket;
      }
      latestSelectionIntentId = null;
      clearSelected(false);
      writeWorkspaceSessionUrl(null, mode);
    };
    return restoreNext(removal?.after);
  };

  const selectBase = async (
    mode: WorkspaceSessionHistoryMode,
    preferred: string | null,
    reservedTicket: number,
  ) => {
    // The device watch can reset while the catalogue is still starting.
    // Wait for a complete snapshot before deciding this is a new device.
    while (waitingForDevice(reservedTicket)) await options.deviceStore.start();
    if (disposed || reservedTicket !== operation) return;
    if (options.deviceStore.getSnapshot().device)
      return restoreDeviceTab(mode, preferred, reservedTicket);

    // Only an absent device record gets an automatic workspace. Two browser
    // tabs can race first boot, so each creates a candidate and the device
    // store atomically claims exactly one of them. A failed claim keeps
    // its candidate unless the catalogue has since confirmed its deletion.
    if (
      initialWorkspaceCandidate &&
      confirmedAbsent(initialWorkspaceCandidate.id)
    )
      initialWorkspaceCandidate = null;
    const firstAttempt = !initialWorkspaceCandidate;
    let candidate = initialWorkspaceCandidate;
    if (!candidate) {
      // Repeated navigation shares the same creation. Only the last
      // request waiting for it may claim or discard the result.
      const creation = (initialCreation ??= {
        result: options.store.create({ activeRemotes: [] }),
        selected: new Set<string>(),
        ticket: reservedTicket,
      });
      creation.ticket = reservedTicket;
      try {
        const { id } = await creation.result;
        if (creation.ticket !== reservedTicket) return;
        candidate = { id, selected: creation.selected.has(id) };
      } finally {
        if (creation.ticket === reservedTicket) initialCreation = undefined;
      }
    }
    syncStore();
    if (disposed || reservedTicket !== operation) {
      if (
        firstAttempt &&
        !candidate.selected &&
        !deviceTabIds().includes(candidate.id)
      )
        void options.store.delete(candidate.id).catch(() => {});
      return;
    }
    initialWorkspaceCandidate = candidate;
    const claim = await withLocalDeviceMutation(() =>
      options.deviceStore.claimInitialSession(candidate.id),
    );
    // Only a definitive loss on the first attempt proves the candidate
    // went unused. A retry can see an empty list after a successful claim
    // whose acknowledgement was lost and a peer closed the tab.
    const pending = initialWorkspaceCandidate === candidate;
    if (pending) initialWorkspaceCandidate = null;
    const orphan =
      firstAttempt &&
      pending &&
      !candidate.selected &&
      !claim.claimed &&
      !claim.device.attachedSessionIds.includes(candidate.id);
    if (disposed || reservedTicket !== operation) {
      if (orphan) void options.store.delete(candidate.id).catch(() => {});
      return;
    }

    let cleanupError: string | null = null;
    if (orphan) {
      try {
        await options.store.delete(candidate.id);
        syncStore();
      } catch (cause) {
        // Cleanup is best-effort: a transient delete failure must not strand
        // this tab instead of selecting the candidate another tab claimed.
        cleanupError = tp("sessions.cleanupUnusedFailed", {
          error: message(cause),
        });
      }
      if (disposed || reservedTicket !== operation) return;
    }
    await restoreDeviceTab(
      mode,
      claim.device.attachedSessionIds[0] ?? null,
      reservedTicket,
    );
    if (cleanupError && reservedTicket === operation)
      setActionError(cleanupError);
  };

  const rememberNavigationFailure = (ticket: number, cause: unknown) => {
    if (disposed || ticket !== operation) return;
    // A retry can fail before selectSession runs. Resume tracking the
    // current workspace, including a peer close during the reconnect.
    latestSelectionIntentId = attachment?.id ?? null;
    if (attachment) schedulePostMutationReconcile();
    if (!started) setActionError(message(cause));
    else {
      // Navigation can supersede initial setup before its first claim
      // finishes. In either case Retry must resume the current URL.
      setActionError(null);
      failedNavigationId = workspaceSessionRequestFromHash(location.hash).id;
      rememberFailure("navigation", cause, () => bootstrap(false));
    }
  };

  const bootstrap = async (showLoading: boolean) => {
    if (disposed) return;
    const ticket = reserveSelectionIntent(null);
    if (showLoading) setLoading(true);
    setActionError(null);
    try {
      await Promise.all([options.store.start(), options.deviceStore.start()]);
      if (disposed) return;
      unsubscribeStore ??= options.store.subscribe(syncStore);
      unsubscribeDeviceStore ??=
        options.deviceStore.subscribe(updateDeviceSnapshot);
      syncStore();
      updateDeviceSnapshot();

      // Store readiness, subscriptions, and navigation form the controller
      // lifecycle. Keep them active even when the initially requested workspace
      // is missing or quarantined so the manager can recover without a remount.
      if (!listening) {
        window.addEventListener("popstate", navigate);
        window.addEventListener("hashchange", navigate);
        listening = true;
      }
      started = true;
      schedulePruneDeleted();
      if (ticket !== operation) return;

      const bootstrapHash =
        typeof location === "undefined" ? options.initialHash : location.hash;
      const request = workspaceSessionRequestFromHash(bootstrapHash);
      if (request.present && !request.id) {
        setActionError(t("sessions.invalidUrlId"));
      } else if (request.id) {
        // A share link explicitly requests attachment, even on a new device.
        await selectSession(request.id, "replace", ticket);
      } else {
        await selectBase("replace", storedWorkspaceSessionId(), ticket);
      }
    } catch (cause) {
      rememberNavigationFailure(ticket, cause);
    } finally {
      if (!disposed && showLoading) setLoading(false);
    }
  };

  const startBootstrap = (showLoading: boolean) => {
    if (started) return Promise.resolve();
    startPromise ??= bootstrap(showLoading).finally(() => {
      startPromise = null;
    });
    return startPromise;
  };

  const start = () => startBootstrap(true);

  const retry = async () => {
    if (disposed) return;
    const action = actionError() ? undefined : failedActions()[0];
    setActionError(null);
    if (action) {
      // A live retry can fail before sending a mutation, or finish after
      // another edit or workspace switch has replaced this action.
      try {
        await action.retry();
        // A superseded selection resolves as cancellation. Only confirmed
        // membership or a committed switch can clear a reattach failure.
        if (action.key === "attach") return;
        setFailedActions((actions) =>
          actions.filter((item) => item !== action),
        );
      } catch (cause) {
        setFailedActions((actions) =>
          actions.map((item) =>
            item === action ? { ...item, error: message(cause) } : item,
          ),
        );
        throw cause;
      }
      return;
    }
    if (!started) {
      // An explicit retry happens inside the workspace manager. Keep that
      // context on screen while the stores reconnect instead of replacing the
      // entire UI with the first-boot loading treatment.
      await startBootstrap(false);
      return;
    }
    await Promise.all([options.store.start(), options.deviceStore.start()]);
    syncStore();
    updateDeviceSnapshot();
  };

  const navigate = () => {
    if (disposed) return;
    const request = workspaceSessionRequestFromHash(location.hash);
    if (request.present && !request.id) {
      reserveSelectionIntent(attachment?.id ?? null);
      setActionError(t("sessions.invalidUrlId"));
      navigationTarget = undefined;
      return;
    }
    const id = request.id;
    // Browsers can deliver both popstate and hashchange for one address
    // transition. Only deduplicate while that exact selection generation is
    // still current: a user tab selection between two visits to the same URL
    // must make the second visit a fresh, authoritative intent.
    if (navigationTarget?.id === id && navigationTarget.ticket === operation) {
      return;
    }
    const ticket = reserveSelectionIntent(id);
    lastNavigationTicket = ticket;
    failedNavigationId = null;
    const target = { id, ticket };
    navigationTarget = target;
    setActionError(null);
    const action = id
      ? selectSession(id, "replace", ticket)
      : selectBase(
          "replace",
          attachment?.id ?? storedWorkspaceSessionId(),
          ticket,
        );
    void action
      .catch((cause) => {
        // A current-tab reattach already has its own independent retry.
        if (id !== attachment?.id) rememberNavigationFailure(ticket, cause);
      })
      .finally(() => {
        if (navigationTarget === target) navigationTarget = undefined;
      });
  };

  const controller: WorkspaceSessionController = {
    sessions,
    attachedSessions,
    attachedSessionIds: attachedIds,
    current,
    binding,
    loading,
    restoring,
    error,
    warnings,
    managerOpen,
    start,
    retry,
    attach(id, mode = "push") {
      return selectSession(id, mode);
    },
    select(id, mode = "push") {
      return selectSession(id, mode);
    },
    async detach(id = current()?.id, mode = "replace") {
      if (id) await removeSession(id, mode, false);
    },
    create: () => createAndSelect(),
    async rename(id, name) {
      const trimmed = name.trim();
      if (!trimmed) return;
      setActionError(null);
      try {
        await runMutation(() =>
          attachment?.id === id
            ? attachment.rename(trimmed)
            : options.store.rename(id, trimmed),
        );
      } catch (cause) {
        setActionError(message(cause));
        throw cause;
      }
    },
    delete(id, mode = "replace") {
      return removeSession(id, mode, true);
    },
    async setRemoteActive(name, active) {
      const expected = attachment;
      if (!expected) return;
      await enqueueRemoteActiveFor(expected, name, active);
    },
    openManager() {
      setManagerOpen(true);
    },
    closeManager() {
      setManagerOpen(false);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(deviceReconcileTimer);
      deviceReconcileTimer = undefined;
      clearTimeout(pruneTimer);
      pruneTimer = undefined;
      clearSelected();
      unsubscribeStore?.();
      unsubscribeStore = null;
      unsubscribeDeviceStore?.();
      unsubscribeDeviceStore = null;
      if (listening) {
        window.removeEventListener("popstate", navigate);
        window.removeEventListener("hashchange", navigate);
        listening = false;
      }
    },
  };

  return controller;
}
