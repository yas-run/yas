/** Durable per-browser-device workspace attachment ordering. */

import {
  WORKSPACE_SESSION_MAX_CATALOG_ENTRIES,
  WorkspaceSessionValidationError,
  type WorkspaceSessionInvalidRecord,
  type WorkspaceSessionKv,
  type WorkspaceSessionOwnedKv,
  type WorkspaceSessionStoreStatus,
  isWorkspaceSessionId,
  workspaceSessionKey,
} from "./workspaceSessions.js";
import {
  WorkspaceSessionKvConflictError,
  copyWorkspaceSessionHash,
  workspaceSessionHashesEqual,
  type WorkspaceSessionHash,
  type WorkspaceSessionKvEntry,
  type WorkspaceSessionKvMirror,
  type WorkspaceSessionKvWatch,
} from "./workspaceSessionKv.js";
import { WorkspaceSessionQueue } from "./workspaceSessionQueue.js";
import { YasNativeWorkspaceKv } from "./yas/nativeWorkspaceKv.js";
import type { YasConnection } from "./yas/session.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export const WORKSPACE_SESSION_DEVICE_VERSION = 1 as const;
export const WORKSPACE_SESSION_DEVICE_KEY_PREFIX =
  "ui/workspace-session-devices/v1/";
export const WORKSPACE_SESSION_DEVICE_ID_STORAGE_KEY =
  "yas.workspaceSessionDeviceId";
export const WORKSPACE_SESSION_DEVICE_MAX_ATTACHED_SESSIONS = 256;
export const WORKSPACE_SESSION_DEVICE_MAX_DOCUMENT_BYTES = 64 * 1024;
export const WORKSPACE_SESSION_DEVICE_MAX_QUARANTINED_KEYS = 32;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WATCH_INLINE_MAX = 32 * 1024;
const DEFAULT_CAS_RETRIES = 3;

export interface StoredWorkspaceSessionDevice {
  version: 1;
  deviceId: string;
  /** Ordered, unique durable workspace IDs attached on this device. */
  attachedSessionIds: string[];
  createdAtUnixMs: number;
  updatedAtUnixMs: number;
}

export interface CreateStoredWorkspaceSessionDeviceOptions {
  deviceId: string;
  nowUnixMs?: number;
  attachedSessionIds?: readonly string[];
}

export interface WorkspaceSessionDeviceStoreSnapshot {
  status: WorkspaceSessionStoreStatus;
  device: StoredWorkspaceSessionDevice | null;
  error: Error | null;
  invalidRecords: readonly WorkspaceSessionInvalidRecord[];
}

export interface WorkspaceSessionDeviceStoreOptions {
  now?: () => number;
  casRetries?: number;
  onInvalidRecord?: (record: WorkspaceSessionInvalidRecord) => void;
  /** @internal Deterministic seam for YAS reconnect tests. */
  yasKvFactory?: (connection: YasConnection) => WorkspaceSessionOwnedKv;
}

export interface WorkspaceSessionDeviceAttachOptions {
  /** Insert/move immediately before this attached ID; append if it is absent. */
  beforeSessionId?: string;
}

export interface WorkspaceSessionDeviceClaimResult {
  device: StoredWorkspaceSessionDevice;
  claimed: boolean;
}

export function isWorkspaceSessionDeviceId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function parseWorkspaceSessionDeviceId(value: unknown): string {
  if (!isWorkspaceSessionDeviceId(value))
    throw new WorkspaceSessionValidationError(
      "workspace device id is not a canonical lowercase UUID",
    );
  return value;
}

export function createWorkspaceSessionDeviceId(
  randomUUID: () => string = defaultRandomUUID,
): string {
  return parseWorkspaceSessionDeviceId(randomUUID());
}

export function workspaceSessionDeviceKey(deviceId: string): string {
  return `${WORKSPACE_SESSION_DEVICE_KEY_PREFIX}${parseWorkspaceSessionDeviceId(deviceId)}`;
}

export function createDefaultStoredWorkspaceSessionDevice(
  options: CreateStoredWorkspaceSessionDeviceOptions,
): StoredWorkspaceSessionDevice {
  const now = timestamp(options.nowUnixMs ?? Date.now(), "current time");
  return parseStoredWorkspaceSessionDevice({
    version: WORKSPACE_SESSION_DEVICE_VERSION,
    deviceId: options.deviceId,
    attachedSessionIds: options.attachedSessionIds ?? [],
    createdAtUnixMs: now,
    updatedAtUnixMs: now,
  });
}

/** Parse, bound, copy, and freeze an untrusted device attachment record. */
export function parseStoredWorkspaceSessionDevice(
  value: unknown,
): StoredWorkspaceSessionDevice {
  const input = strictObject(
    value,
    [
      "version",
      "deviceId",
      "attachedSessionIds",
      "createdAtUnixMs",
      "updatedAtUnixMs",
    ],
    "workspace device",
  );
  if (input.version !== WORKSPACE_SESSION_DEVICE_VERSION)
    invalid("workspace device version is unsupported");
  const deviceId = parseWorkspaceSessionDeviceId(input.deviceId);
  const createdAtUnixMs = timestamp(input.createdAtUnixMs, "createdAtUnixMs");
  const updatedAtUnixMs = timestamp(input.updatedAtUnixMs, "updatedAtUnixMs");
  if (updatedAtUnixMs < createdAtUnixMs)
    invalid("updatedAtUnixMs predates createdAtUnixMs");
  return deepFreeze({
    version: WORKSPACE_SESSION_DEVICE_VERSION,
    deviceId,
    attachedSessionIds: sessionIds(input.attachedSessionIds),
    createdAtUnixMs,
    updatedAtUnixMs,
  });
}

export function isStoredWorkspaceSessionDevice(
  value: unknown,
): value is StoredWorkspaceSessionDevice {
  try {
    parseStoredWorkspaceSessionDevice(value);
    return true;
  } catch {
    return false;
  }
}

function sessionIds(value: unknown): string[] {
  if (!Array.isArray(value)) invalid("attachedSessionIds is not an array");
  if (value.length > WORKSPACE_SESSION_DEVICE_MAX_ATTACHED_SESSIONS)
    invalid("attached workspace count exceeds its limit");
  const result = value.map((id) => {
    if (!isWorkspaceSessionId(id))
      invalid("attached workspace id is not a canonical UUID");
    return id;
  });
  if (new Set(result).size !== result.length)
    invalid("attachedSessionIds contains a duplicate");
  return result;
}

function timestamp(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    invalid(`${name} is not a non-negative safe integer`);
  return value as number;
}

function strictObject(
  value: unknown,
  keys: readonly string[],
  name: string,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    invalid(`${name} is not an object`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    invalid(`${name} does not have a plain object prototype`);
  const object = value as Record<string, unknown>;
  const allowed = new Set(keys);
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) invalid(`${name} has unknown field ${key}`);
  }
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(object, key))
      invalid(`${name} is missing field ${key}`);
  }
  return object;
}

function invalid(message: string): never {
  throw new WorkspaceSessionValidationError(message);
}

interface IndexedDevice {
  record: StoredWorkspaceSessionDevice;
  hash: WorkspaceSessionHash;
  mtimeNs: bigint;
  byteLength: number;
}

interface DeviceReconcileRequest {
  generation: number;
  kv: WorkspaceSessionKv;
  mirror: WorkspaceSessionKvMirror;
}

/**
 * Exact-watched durable attachment order for one browser device. Each browser
 * tab keeps its own selection while open. The record holds membership and
 * ordering shared by tabs carrying the same device UUID. Raw YasConnection
 * sources recreate their native KV facades; fixed structural KV sources
 * require owner replacement after permanent transport invalidation.
 */
export class WorkspaceSessionDeviceStore {
  private kv: WorkspaceSessionKv | null;
  private readonly yasConnection: YasConnection | null;
  private ownedKv: WorkspaceSessionOwnedKv | null = null;
  private readonly yasKvFactory: (
    connection: YasConnection,
  ) => WorkspaceSessionOwnedKv;
  private readonly now: () => number;
  private readonly casRetries: number;
  private readonly onInvalidRecord?: (
    record: WorkspaceSessionInvalidRecord,
  ) => void;
  private readonly key: string;
  private readonly listeners = new Set<() => void>();
  private indexed: IndexedDevice | null = null;
  /** A lookup may finish ahead of both the published device and a
   * replacement snapshot queued while the lookup was running. */
  private observed?: {
    generation: number;
    revision: bigint;
    value: IndexedDevice | WorkspaceSessionValidationError;
  };
  private awaitingEcho = false;
  private watch: WorkspaceSessionKvWatch | null = null;
  private started = false;
  private startPromise: Promise<void> | null = null;
  private resolveStart: (() => void) | null = null;
  private rejectStart: ((error: Error) => void) | null = null;
  private openGeneration = 0;
  private openInFlight = false;
  private retryAttempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly queue = new WorkspaceSessionQueue(this, () => this.kv);
  private pendingReconcile: DeviceReconcileRequest | null = null;
  private reconcileQueued = false;
  private revisionValue = 0;
  private snapshot: WorkspaceSessionDeviceStoreSnapshot = freezeSnapshot({
    status: "idle",
    device: null,
    error: null,
    invalidRecords: [],
  });

  readonly deviceId: string;

  constructor(
    source: WorkspaceSessionKv | YasConnection,
    deviceId: string,
    options: WorkspaceSessionDeviceStoreOptions = {},
  ) {
    this.deviceId = parseWorkspaceSessionDeviceId(deviceId);
    this.key = workspaceSessionDeviceKey(this.deviceId);
    if (isKv(source)) {
      this.kv = source;
      this.yasConnection = null;
    } else {
      this.kv = null;
      this.yasConnection = source;
    }
    this.now = options.now ?? Date.now;
    const retries = options.casRetries ?? DEFAULT_CAS_RETRIES;
    if (!Number.isInteger(retries) || retries < 0 || retries > 10)
      invalid("workspace device CAS retry count is invalid");
    this.casRetries = retries;
    this.onInvalidRecord = options.onInvalidRecord;
    this.yasKvFactory =
      options.yasKvFactory ??
      ((connection) => new YasNativeWorkspaceKv(connection));
  }

  get revision(): number {
    return this.revisionValue;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): WorkspaceSessionDeviceStoreSnapshot => this.snapshot;

  start(): Promise<void> {
    if (this.snapshot.status === "closed")
      return Promise.reject(new Error("Workspace device store is closed"));
    if (this.snapshot.status === "ready") return Promise.resolve();
    if (this.startPromise) return this.startPromise;
    const ready = new Promise<void>((resolve, reject) => {
      this.resolveStart = resolve;
      this.rejectStart = reject;
    });
    this.startPromise = ready;
    if (!this.started) {
      this.started = true;
      this.setStatus("loading", null);
      this.openWatch();
    }
    return ready;
  }

  close(): void {
    if (this.snapshot.status === "closed") return;
    this.started = false;
    this.openGeneration++;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.watch?.close();
    this.watch = null;
    this.ownedKv?.dispose();
    this.ownedKv = null;
    const error = new Error("Workspace device store is closed");
    this.rejectStart?.(error);
    this.resolveStart = null;
    this.rejectStart = null;
    this.startPromise = null;
    this.setStatus("closed", null);
  }

  dispose(): void {
    this.close();
  }

  async attach(
    sessionId: string,
    options: WorkspaceSessionDeviceAttachOptions = {},
  ): Promise<StoredWorkspaceSessionDevice> {
    assertSessionId(sessionId);
    const before = options.beforeSessionId;
    if (before !== undefined) assertSessionId(before);
    const result = await this.mutate((current) => {
      const ids = current ? [...current.attachedSessionIds] : [];
      const existing = ids.indexOf(sessionId);
      if (existing >= 0 && before === undefined) return current;
      if (existing >= 0 && before === sessionId) return current;
      if (existing >= 0) ids.splice(existing, 1);
      if (
        existing < 0 &&
        ids.length >= WORKSPACE_SESSION_DEVICE_MAX_ATTACHED_SESSIONS
      )
        invalid("attached workspace count exceeds its limit");
      const beforeIndex = before === undefined ? -1 : ids.indexOf(before);
      ids.splice(beforeIndex < 0 ? ids.length : beforeIndex, 0, sessionId);
      return this.nextRecord(current, ids);
    });
    if (!result) throw new Error("Workspace device attach failed");
    return result;
  }

  /**
   * Atomically initialize an absent device record with one workspace. Existing
   * records, including an intentionally empty one, are never auto-populated.
   */
  async claimInitialSession(
    sessionId: string,
  ): Promise<WorkspaceSessionDeviceClaimResult> {
    assertSessionId(sessionId);
    return this.queue.request(async (kv) => {
      let lastConflict: WorkspaceSessionKvConflictError | null = null;
      for (let attempt = 0; attempt <= this.casRetries; attempt++) {
        const current = await this.fetchIndexed(kv);
        if (current) {
          this.cacheFetched(current);
          return { device: current.record, claimed: false };
        }
        const candidate = createDefaultStoredWorkspaceSessionDevice({
          deviceId: this.deviceId,
          attachedSessionIds: [sessionId],
          nowUnixMs: timestamp(this.now(), "current time"),
        });
        try {
          await this.writeDevice(kv, candidate);
          return { device: candidate, claimed: true };
        } catch (error) {
          if (!(error instanceof WorkspaceSessionKvConflictError)) throw error;
          lastConflict = error;
        }
      }
      const latest = await this.fetchIndexed(kv);
      if (latest) {
        this.cacheFetched(latest);
        return { device: latest.record, claimed: false };
      }
      throw lastConflict ?? new Error("Workspace device claim conflicted");
    });
  }

  detach(sessionId: string): Promise<StoredWorkspaceSessionDevice | null> {
    assertSessionId(sessionId);
    return this.mutate((current) => {
      if (!current || !current.attachedSessionIds.includes(sessionId))
        return current;
      return this.nextRecord(
        current,
        current.attachedSessionIds.filter((id) => id !== sessionId),
      );
    });
  }

  /**
   * Reorder currently attached IDs. Unknown IDs are ignored and concurrently
   * attached IDs absent from `sessionIds` retain their relative order at end.
   */
  reorder(
    orderedSessionIds: readonly string[],
  ): Promise<StoredWorkspaceSessionDevice | null> {
    const requested = validateRequestedIds(orderedSessionIds);
    return this.mutate((current) => {
      if (!current) return null;
      const currentSet = new Set(current.attachedSessionIds);
      const requestedSet = new Set(requested);
      const reordered = [
        ...requested.filter((id) => currentSet.has(id)),
        ...current.attachedSessionIds.filter((id) => !requestedSet.has(id)),
      ];
      return arraysEqual(reordered, current.attachedSessionIds)
        ? current
        : this.nextRecord(current, reordered);
    });
  }

  /**
   * Remove IDs absent from a complete authoritative workspace catalogue.
   * A CAS race aborts this prune and returns the newer record unchanged; that
   * conservatively preserves a concurrent detach/reattach or new attachment.
   */
  async pruneDeleted(
    validSessionIds: ReadonlySet<string> | readonly string[],
  ): Promise<StoredWorkspaceSessionDevice | null> {
    const valid = validateValidIds(validSessionIds);
    return this.queue.request(async (kv) => {
      const current = await this.fetchIndexed(kv);
      if (!current) return this.cacheMissing();
      const candidates = current.record.attachedSessionIds.filter(
        (id) => !valid.has(id),
      );
      const deleted = await confirmedMissingSessionIds(candidates, (key) =>
        this.readValue(kv, key),
      );
      const remaining = current.record.attachedSessionIds.filter(
        (id) => !deleted.has(id),
      );
      if (arraysEqual(remaining, current.record.attachedSessionIds))
        return this.cacheFetched(current).record;
      const next = this.nextRecord(current.record, remaining);
      try {
        await this.writeDevice(kv, next, current.hash);
        return next;
      } catch (error) {
        if (!(error instanceof WorkspaceSessionKvConflictError)) throw error;
        const latest = await this.fetchIndexed(kv);
        return latest ? this.cacheFetched(latest).record : this.cacheMissing();
      }
    });
  }

  private nextRecord(
    current: StoredWorkspaceSessionDevice | null,
    attachedSessionIds: readonly string[],
  ): StoredWorkspaceSessionDevice {
    if (!current)
      return createDefaultStoredWorkspaceSessionDevice({
        deviceId: this.deviceId,
        attachedSessionIds,
        nowUnixMs: timestamp(this.now(), "current time"),
      });
    const updatedAtUnixMs = Math.max(
      timestamp(this.now(), "current time"),
      current.updatedAtUnixMs + 1,
    );
    if (!Number.isSafeInteger(updatedAtUnixMs))
      invalid("workspace device timestamp overflowed");
    return parseStoredWorkspaceSessionDevice({
      ...current,
      attachedSessionIds,
      updatedAtUnixMs,
    });
  }

  private async mutate(
    apply: (
      current: StoredWorkspaceSessionDevice | null,
    ) => StoredWorkspaceSessionDevice | null,
  ): Promise<StoredWorkspaceSessionDevice | null> {
    return this.queue.request(async (kv) => {
      let lastConflict: WorkspaceSessionKvConflictError | null = null;
      for (let attempt = 0; attempt <= this.casRetries; attempt++) {
        const current = await this.fetchIndexed(kv);
        const next = apply(current?.record ?? null);
        if (!next) return this.cacheMissing();
        if (current && sameRecord(current.record, next))
          return this.cacheFetched(current).record;
        try {
          await this.writeDevice(kv, next, current?.hash);
          return next;
        } catch (error) {
          if (!(error instanceof WorkspaceSessionKvConflictError)) throw error;
          lastConflict = error;
        }
      }
      throw lastConflict ?? new Error("Workspace device update conflicted");
    });
  }

  private async writeDevice(
    kv: WorkspaceSessionKv,
    record: StoredWorkspaceSessionDevice,
    ifHash?: WorkspaceSessionHash,
  ): Promise<void> {
    this.assertActive(kv);
    const generation = this.openGeneration;
    const bytes = encodeDocument(record);
    let revision: bigint | undefined;
    const result = await kv.kvPut(this.key, bytes, {
      ...(ifHash ? { ifHash } : { create: true }),
      durable: true,
      onCommitted: (value) => {
        revision = value;
      },
    });
    // A write already sent can commit after shutdown or reconnection.
    if (generation !== this.openGeneration) return;
    const next = indexed(record, result.hash, result.mtimeNs, bytes.length);
    this.observed =
      revision === undefined
        ? undefined
        : { generation, revision, value: next };
    this.installLocal(next);
  }

  private assertActive(kv: WorkspaceSessionKv) {
    if (this.snapshot.status === "closed")
      throw new Error("Workspace device store is closed");
    if (!this.started || kv !== this.kv)
      throw new Error("Workspace device KV is unavailable");
  }

  private async readValue(kv: WorkspaceSessionKv, key: string) {
    this.assertActive(kv);
    const value = await kv.kvFetch(key);
    this.assertActive(kv);
    return value;
  }

  private openWatch(): void {
    if (!this.started || this.openInFlight || this.retryTimer !== null) return;
    this.openInFlight = true;
    const generation = ++this.openGeneration;
    let kv: WorkspaceSessionKv;
    try {
      if (this.yasConnection) {
        this.ownedKv?.dispose();
        this.ownedKv = this.yasKvFactory(this.yasConnection);
        this.kv = this.ownedKv;
      }
      if (!this.kv) throw new Error("Workspace device KV is unavailable");
      kv = this.kv;
    } catch (error) {
      this.openInFlight = false;
      this.watchFailed(generation, asError(error));
      return;
    }
    void kv
      .watchKv(this.key, {
        inlineMax: WATCH_INLINE_MAX,
        onUpdate: (mirror) => this.enqueueReconcile(generation, kv, mirror),
        onClosed: (error) => this.watchFailed(generation, error),
      })
      .then((watch) => {
        if (!this.started || generation !== this.openGeneration) {
          watch.close();
          return;
        }
        this.openInFlight = false;
        this.watch = watch;
        this.enqueueReconcile(generation, kv, watch.mirror);
      })
      .catch((error: unknown) => this.watchFailed(generation, asError(error)));
  }

  private watchFailed(generation: number, error: Error): void {
    if (!this.started || generation !== this.openGeneration) return;
    this.openGeneration++;
    this.openInFlight = false;
    this.watch?.close();
    this.watch = null;
    this.rejectPendingStart(error);
    if (!this.yasConnection) {
      this.started = false;
      this.setStatus("error", error);
      return;
    }
    this.ownedKv?.dispose();
    this.ownedKv = null;
    this.kv = null;
    this.setStatus("loading", error);
    const delay = Math.min(5_000, 100 * 2 ** Math.min(this.retryAttempt++, 6));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.openWatch();
    }, delay);
  }

  private enqueueReconcile(
    generation: number,
    kv: WorkspaceSessionKv,
    mirror: WorkspaceSessionKvMirror,
  ): void {
    // The initial snapshot may arrive before watchKv returns. openWatch
    // queues that mirror once the subscription is installed.
    if (!this.started || generation !== this.openGeneration || !this.watch)
      return;
    if (!mirror.snapshotDone && this.snapshot.status === "ready")
      this.setStatus("loading", null);
    this.pendingReconcile = { generation, kv, mirror };
    this.scheduleReconcile();
  }

  private scheduleReconcile(): void {
    if (this.reconcileQueued || !this.pendingReconcile) return;
    this.reconcileQueued = true;
    void this.queue
      .update(async () => {
        const request = this.pendingReconcile;
        this.pendingReconcile = null;
        if (!request) return;
        try {
          await this.reconcile(request.generation, request.kv, request.mirror);
        } catch (error) {
          this.watchFailed(request.generation, asError(error));
        }
      })
      .finally(() => {
        this.reconcileQueued = false;
        if (this.pendingReconcile) this.scheduleReconcile();
      });
  }

  private async reconcile(
    generation: number,
    kv: WorkspaceSessionKv,
    mirror: WorkspaceSessionKvMirror,
  ): Promise<void> {
    if (!this.started || generation !== this.openGeneration) return;
    // Fresh snapshots replace atomically; never publish a partial recovery.
    if (!mirror.snapshotDone) return;
    const invalidRecords: WorkspaceSessionInvalidRecord[] = [];
    for (const key of mirror.live.keys()) {
      if (key === this.key) continue;
      if (invalidRecords.length < WORKSPACE_SESSION_DEVICE_MAX_QUARANTINED_KEYS)
        invalidRecords.push({
          key,
          message: "device watch returned a non-exact suffix key",
        });
    }

    const entry = mirror.live.get(this.key);
    let next: IndexedDevice | null = null;
    let awaitingEcho = this.awaitingEcho;
    try {
      // Matching bytes can predate an intervening removal. A revision
      // from this watch's lifetime orders even byte-for-byte restores.
      const observed = this.observed;
      const revision = mirror.revision;
      const comparable =
        observed?.generation === generation && revision !== undefined;
      // A newer inline update can supersede our write without a separate
      // echo. A point read adds no evidence and can fail independently.
      const newerInline =
        comparable && revision > observed.revision && entry?.value != null;
      // The completed read may not have been published if a newer
      // snapshot interrupted reconciliation. Its exact echo needs no GET.
      if (comparable && revision <= observed.revision) {
        if (observed.value instanceof WorkspaceSessionValidationError)
          throw observed.value;
        next = observed.value;
      } else if (awaitingEcho && !newerInline) {
        // Several writes can outrun the watch. Even the preceding hash
        // could be a genuine restore, so verify mismatches before dropping
        // a tab that another browser may still have selected.
        next = workspaceSessionHashesEqual(entry?.hash, this.indexed?.hash)
          ? this.indexed
          : await this.fetchIndexed(kv);
      } else if (entry) {
        next = await this.loadEntry(kv, entry);
      }
      awaitingEcho = !workspaceSessionHashesEqual(entry?.hash, next?.hash);
    } catch (error) {
      // A failed check for a superseded deletion must not close the watch.
      if (this.pendingReconcile) return;
      if (!entry && !(error instanceof WorkspaceSessionValidationError))
        throw error;
      invalidRecords.unshift({
        key: this.key,
        message: asError(error).message,
      });
      invalidRecords.splice(WORKSPACE_SESSION_DEVICE_MAX_QUARANTINED_KEYS);
      // Quarantine a bad replacement without discarding the last good state.
      next = this.indexed;
    }
    // A reset or newer delta can arrive during the lookup. Even a brief
    // stale removal makes the controller switch away from the selected tab.
    if (
      !this.started ||
      generation !== this.openGeneration ||
      this.pendingReconcile
    )
      return;
    this.awaitingEcho = awaitingEcho;
    this.commit(next, invalidRecords);
    if (generation !== this.openGeneration) return;
    this.retryAttempt = 0;
    this.setReady();
    this.resolveStart?.();
    this.resolveStart = null;
    this.rejectStart = null;
    this.startPromise = null;
  }

  private async loadEntry(
    kv: WorkspaceSessionKv,
    entry: WorkspaceSessionKvEntry,
  ): Promise<IndexedDevice | null> {
    if (entry.size > WORKSPACE_SESSION_DEVICE_MAX_DOCUMENT_BYTES)
      invalid("workspace device document exceeds its byte limit");
    if (entry.value === null) return this.fetchIndexed(kv);
    return indexed(
      decodeDocument(entry.value, this.deviceId),
      entry.hash,
      entry.mtimeNs,
      entry.value.length,
    );
  }

  private async fetchIndexed(
    kv: WorkspaceSessionKv,
  ): Promise<IndexedDevice | null> {
    const generation = this.openGeneration;
    const fetched = await this.readValue(kv, this.key);
    this.observed = undefined;
    if (!fetched) return null;
    const revision = fetched.modificationRevision;
    const bytes = new Uint8Array(fetched.value);
    let record: StoredWorkspaceSessionDevice;
    try {
      record = decodeDocument(bytes, this.deviceId);
    } catch (error) {
      if (
        revision !== undefined &&
        error instanceof WorkspaceSessionValidationError
      )
        this.observed = { generation, revision, value: error };
      throw error;
    }
    const mirrorEntry = this.watch?.mirror.live.get(this.key);
    const next = indexed(
      record,
      fetched.hash,
      mirrorEntry && workspaceSessionHashesEqual(mirrorEntry.hash, fetched.hash)
        ? mirrorEntry.mtimeNs
        : (this.indexed?.mtimeNs ?? 0n),
      bytes.length,
    );
    if (revision !== undefined)
      this.observed = { generation, revision, value: next };
    return next;
  }

  private setReady(): void {
    const count = this.snapshot.invalidRecords.length;
    this.setStatus(
      "ready",
      count === 0
        ? null
        : new WorkspaceSessionValidationError(
            `${count} workspace device record(s) quarantined`,
          ),
    );
  }

  private installLocal(indexedValue: IndexedDevice | null): void {
    this.awaitingEcho = true;
    // A successful point lookup can clear an earlier verification failure
    // without producing a watch echo. It says nothing about suffix keys.
    const previous = this.snapshot.invalidRecords;
    const remaining = previous.filter(({ key }) => key !== this.key);
    this.commit(indexedValue, remaining);
    if (
      this.snapshot.status === "ready" &&
      remaining.length !== previous.length
    )
      this.setReady();
  }

  private cacheMissing(): null {
    // A restore or reset may have overtaken the missing read. Let the
    // queued watch decide before switching away from the selected tab.
    if (!this.pendingReconcile && this.watch?.mirror.snapshotDone)
      this.installLocal(null);
    return null;
  }

  private cacheFetched(value: IndexedDevice): IndexedDevice {
    if (!this.started) return value;
    if (
      !workspaceSessionHashesEqual(this.indexed?.hash, value.hash) ||
      this.snapshot.invalidRecords.some(({ key }) => key === this.key)
    )
      this.installLocal(value);
    return value;
  }

  private commit(
    next: IndexedDevice | null,
    invalidRecordsValue: readonly WorkspaceSessionInvalidRecord[],
  ): void {
    const recordChanged = !workspaceSessionHashesEqual(
      this.indexed?.hash,
      next?.hash,
    );
    const invalidChanged = !invalidRecordsEqual(
      this.snapshot.invalidRecords,
      invalidRecordsValue,
    );
    this.indexed = next;
    if (!recordChanged && !invalidChanged) return;
    const previousInvalid = new Map(
      this.snapshot.invalidRecords.map((record) => [
        record.key,
        record.message,
      ]),
    );
    this.snapshot = freezeSnapshot({
      ...this.snapshot,
      device: next?.record ?? null,
      invalidRecords: [...invalidRecordsValue],
    });
    this.emit();
    for (const record of invalidRecordsValue) {
      if (previousInvalid.get(record.key) !== record.message)
        this.onInvalidRecord?.(record);
    }
  }

  private setStatus(
    status: WorkspaceSessionStoreStatus,
    error: Error | null,
  ): void {
    if (this.snapshot.status === status && this.snapshot.error === error)
      return;
    this.snapshot = freezeSnapshot({ ...this.snapshot, status, error });
    this.emit();
  }

  private rejectPendingStart(error: Error): void {
    this.rejectStart?.(error);
    this.resolveStart = null;
    this.rejectStart = null;
    this.startPromise = null;
  }

  private emit(): void {
    this.revisionValue++;
    for (const listener of [...this.listeners]) listener();
  }
}

function validateRequestedIds(value: readonly string[]): string[] {
  return sessionIds(value);
}

function validateValidIds(
  value: ReadonlySet<string> | readonly string[],
): ReadonlySet<string> {
  const ids = Array.isArray(value) ? [...value] : [...value];
  if (ids.length > WORKSPACE_SESSION_MAX_CATALOG_ENTRIES)
    invalid("valid workspace catalogue exceeds its limit");
  for (const id of ids) assertSessionId(id);
  if (new Set(ids).size !== ids.length)
    invalid("valid workspace catalogue contains a duplicate");
  return new Set(ids);
}

async function confirmedMissingSessionIds(
  candidates: readonly string[],
  fetchValue: WorkspaceSessionKv["kvFetch"],
): Promise<ReadonlySet<string>> {
  const missing = new Set<string>();
  // Bound in-flight GETs independently of the device attachment bound.
  for (let offset = 0; offset < candidates.length; offset += 16) {
    const chunk = candidates.slice(offset, offset + 16);
    const results = await Promise.all(
      chunk.map(async (id) => ({
        id,
        value: await fetchValue(workspaceSessionKey(id)),
      })),
    );
    for (const { id, value } of results) {
      if (value === null) missing.add(id);
    }
  }
  return missing;
}

function assertSessionId(value: unknown): asserts value is string {
  if (!isWorkspaceSessionId(value))
    invalid("workspace id is not a canonical lowercase UUID");
}

function arraysEqual(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function sameRecord(
  left: StoredWorkspaceSessionDevice,
  right: StoredWorkspaceSessionDevice,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function encodeDocument(record: StoredWorkspaceSessionDevice): Uint8Array {
  const canonical = parseStoredWorkspaceSessionDevice(record);
  const bytes = encoder.encode(JSON.stringify(canonical));
  if (bytes.length > WORKSPACE_SESSION_DEVICE_MAX_DOCUMENT_BYTES)
    invalid("workspace device document exceeds its byte limit");
  return bytes;
}

function decodeDocument(
  bytesValue: Uint8Array,
  expectedDeviceId: string,
): StoredWorkspaceSessionDevice {
  const bytes = new Uint8Array(bytesValue);
  if (bytes.length > WORKSPACE_SESSION_DEVICE_MAX_DOCUMENT_BYTES)
    invalid("workspace device document exceeds its byte limit");
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch (error) {
    throw new WorkspaceSessionValidationError(
      `workspace device JSON is invalid: ${asError(error).message}`,
    );
  }
  const record = parseStoredWorkspaceSessionDevice(value);
  if (record.deviceId !== expectedDeviceId)
    invalid("workspace device key and document id do not match");
  return record;
}

function indexed(
  record: StoredWorkspaceSessionDevice,
  hash: WorkspaceSessionHash,
  mtimeNs: bigint,
  byteLength: number,
): IndexedDevice {
  if (
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0 ||
    byteLength > WORKSPACE_SESSION_DEVICE_MAX_DOCUMENT_BYTES
  )
    invalid("workspace device byte length is invalid");
  return {
    record,
    hash: copyWorkspaceSessionHash(hash),
    mtimeNs,
    byteLength,
  };
}

function invalidRecordsEqual(
  left: readonly WorkspaceSessionInvalidRecord[],
  right: readonly WorkspaceSessionInvalidRecord[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (record, index) =>
        record.key === right[index]?.key &&
        record.message === right[index]?.message,
    )
  );
}

function isKv(value: unknown): value is WorkspaceSessionKv {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<WorkspaceSessionKv>;
  return (
    typeof candidate.kvPut === "function" &&
    typeof candidate.kvDelete === "function" &&
    typeof candidate.kvFetch === "function" &&
    typeof candidate.watchKv === "function"
  );
}

function defaultRandomUUID(): string {
  const randomUUID = globalThis.crypto?.randomUUID;
  if (!randomUUID)
    throw new Error("crypto.randomUUID is unavailable for device creation");
  return randomUUID.call(globalThis.crypto);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value))
    return value;
  for (const child of Object.values(value as Record<string, unknown>))
    deepFreeze(child);
  return Object.freeze(value) as T;
}

function freezeSnapshot(
  value: WorkspaceSessionDeviceStoreSnapshot,
): WorkspaceSessionDeviceStoreSnapshot {
  for (const record of value.invalidRecords) Object.freeze(record);
  Object.freeze(value.invalidRecords);
  return Object.freeze(value);
}
