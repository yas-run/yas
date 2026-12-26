import type { WorkspaceSessionKv } from "./workspaceSessionKv.js";

/** The workspace catalogue and device store each own one queue. Requests
 * keep their submission order across resets. Watch updates share the state
 * queue, so they can restore readiness while requests wait outside it. */
export class WorkspaceSessionQueue {
  private requestTail = Promise.resolve();
  private stateTail = Promise.resolve();

  constructor(
    private readonly store: {
      start(): Promise<void>;
      getSnapshot(): { status: string };
    },
    private readonly currentKv: () => WorkspaceSessionKv | null,
  ) {}

  request<T>(operation: (kv: WorkspaceSessionKv) => Promise<T>): Promise<T> {
    const result = this.requestTail.then(async () => {
      for (;;) {
        await this.store.start();
        const completed = await this.update(async () => {
          // A reset may have started while waiting for the state queue.
          if (this.store.getSnapshot().status !== "ready") return null;
          const kv = this.currentKv();
          if (!kv) throw new Error("Workspace KV is unavailable");
          return { value: await operation(kv) };
        });
        if (completed) return completed.value;
      }
    });
    this.requestTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  update<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.stateTail.then(operation);
    this.stateTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
