import * as g from "./generated.js";
import type { YasConnection } from "./session.js";
import { YasResultError } from "./wire.js";

/**
 * Run `send` with a signal that aborts with either parent. The owner can live
 * as long as the connection, so remove its listener once the request settles.
 * `AbortSignal.any` does this natively, but Safari only has it since 17.4.
 */
export async function withRequestSignal<T>(
  owner: AbortSignal,
  caller: AbortSignal | undefined,
  send: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!caller || caller === owner) return send(owner);
  const controller = new AbortController();
  const parents = [owner, caller];
  const abort = () =>
    controller.abort(parents.find((parent) => parent.aborted)?.reason);
  if (parents.some((parent) => parent.aborted)) abort();
  for (const parent of parents) parent.addEventListener("abort", abort);
  try {
    return await send(controller.signal);
  } finally {
    for (const parent of parents) parent.removeEventListener("abort", abort);
  }
}

interface RequestQueue {
  active: number;
  waiting: Set<() => void>;
}

// Several clients may share a connection, and the server admits each family's
// requests per session.
const queues = new WeakMap<YasConnection, Map<number, RequestQueue>>();

/**
 * Wait until fewer than `limit()` requests of `family` are pending. The limit
 * is read again after each wait since a FAMILY_UPDATE can lower it.
 */
export async function scheduleRequest<T>(
  connection: YasConnection,
  family: number,
  limit: () => number,
  signal: AbortSignal | undefined,
  send: () => Promise<T>,
): Promise<T> {
  let families = queues.get(connection);
  if (!families) queues.set(connection, (families = new Map()));
  let queue = families.get(family);
  if (!queue) families.set(family, (queue = { active: 0, waiting: new Set() }));
  const { waiting } = queue;
  while (queue.active >= limit()) {
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        waiting.delete(finish);
        signal?.removeEventListener("abort", cancel);
        removeInvalidation();
        if (error) reject(error);
        else resolve();
      };
      const cancel = () =>
        finish(new YasResultError(g.YAS_STATUS_CANCELLED, new Uint8Array()));
      const removeInvalidation = connection.onInvalidation((event) => {
        if (event.family === undefined || event.family === family)
          finish(event.error);
      });
      if (signal?.aborted) return cancel();
      signal?.addEventListener("abort", cancel, { once: true });
      waiting.add(finish);
    });
  }
  queue.active++;
  try {
    return await send();
  } finally {
    queue.active--;
    waiting.values().next().value?.();
  }
}
