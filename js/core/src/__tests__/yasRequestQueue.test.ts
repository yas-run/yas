import { afterEach, describe, expect, it, vi } from "vitest";
import { scheduleRequest, withRequestSignal } from "../yas/requestQueue";
import type { YasConnection, YasInvalidation } from "../yas/session";

function connection() {
  const listeners = new Set<(event: YasInvalidation) => void>();
  return {
    listeners,
    value: {
      onInvalidation(listener: (event: YasInvalidation) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as YasConnection,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

describe("YAS request scheduling", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("combines signals without AbortSignal.any and removes its listeners", async () => {
    vi.stubGlobal("AbortSignal", { ...AbortSignal, any: undefined });
    for (const source of ["owner", "caller"] as const) {
      const parents = {
        owner: new AbortController(),
        caller: new AbortController(),
      };
      const removed = vi.spyOn(parents.owner.signal, "removeEventListener");
      const reason = new Error(source);
      await withRequestSignal(
        parents.owner.signal,
        parents.caller.signal,
        async (signal) => {
          expect(signal.aborted).toBe(false);
          parents[source].abort(reason);
          expect(signal.aborted).toBe(true);
          expect(signal.reason).toBe(reason);
        },
      );
      expect(removed).toHaveBeenCalledOnce();
      await withRequestSignal(
        parents.owner.signal,
        parents.caller.signal,
        async (signal) => expect(signal.reason).toBe(reason),
      );
    }
  });

  it("queues past the limit of one family without delaying another", async () => {
    const { value, listeners } = connection();
    const first = deferred();
    const started: string[] = [];
    const send = (family: number, name: string, wait?: Promise<void>) =>
      scheduleRequest(
        value,
        family,
        () => 1,
        undefined,
        async () => {
          started.push(name);
          await wait;
        },
      );
    const running = send(1, "first", first.promise);
    const queued = send(1, "second");
    await send(2, "other family");
    expect(started).toEqual(["first", "other family"]);
    first.resolve();
    await Promise.all([running, queued]);
    expect(started).toEqual(["first", "other family", "second"]);
    expect(listeners.size).toBe(0);
  });

  it("stops waiting on cancellation or invalidation", async () => {
    const { value, listeners } = connection();
    const first = deferred();
    const running = scheduleRequest(
      value,
      1,
      () => 1,
      undefined,
      () => first.promise,
    );
    const send = vi.fn(async () => {});
    const abort = new AbortController();
    const cancelled = scheduleRequest(value, 1, () => 1, abort.signal, send);
    const invalidated = scheduleRequest(value, 1, () => 1, undefined, send);
    abort.abort();
    await expect(cancelled).rejects.toThrow();
    const error = new Error("family changed");
    for (const listener of [...listeners])
      listener({ family: 1, error } as YasInvalidation);
    await expect(invalidated).rejects.toBe(error);
    expect(send).not.toHaveBeenCalled();
    first.resolve();
    await running;
  });
});
