import { createSignal } from "solid-js";
import { stripConn } from "./tabRegistry";

interface ClosingTab {
  operation: number;
  bootGeneration: bigint | null;
  deleteRevision?: bigint;
  watchRevision?: bigint;
}

/** Hide a closed tab until the registry watch reaches its delete revision.
 * The watch can lag behind several puts, skip the delete during recovery,
 * or show a peer's subsequent reopen before the delete reply arrives. */
export function createTabCloseTracker() {
  const [closing, setClosing] = createSignal<ReadonlyMap<string, ClosingTab>>(
    new Map(),
  );
  let nextOperation = 0;

  return {
    // A pending DELETE or a lagging live watch could reopen the old tab.
    // Once DELETE commits, a fresh GET can resolve a peer's reopen during
    // watch recovery. Keep the retained dock snapshot hidden meanwhile.
    *blockedReads(hasLiveWatch: (connectionId: string) => boolean) {
      for (const [assignment, state] of closing()) {
        const tab = stripConn(assignment);
        if (
          state.deleteRevision == null ||
          (tab && hasLiveWatch(tab.connectionId))
        )
          yield assignment;
      }
    },
    isClosing(assignment: string): boolean {
      return closing().has(assignment);
    },
    begin(assignment: string, bootGeneration: bigint | null = null): number {
      const operation = ++nextOperation;
      setClosing((previous) => {
        const next = new Map(previous);
        next.set(assignment, { operation, bootGeneration });
        return next;
      });
      return operation;
    },
    /** A new open wins over an older close still awaiting its watch delta. */
    reopen(assignment: string): void {
      setClosing((previous) => {
        if (!previous.has(assignment)) return previous;
        const next = new Map(previous);
        next.delete(assignment);
        return next;
      });
    },
    settle(
      assignment: string,
      operation: number,
      deleteRevision?: bigint,
      bootGeneration: bigint | null = null,
    ): void {
      setClosing((previous) => {
        const current = previous.get(assignment);
        if (!current || current.operation !== operation) return previous;
        const next = new Map(previous);
        if (
          deleteRevision === undefined ||
          (current.watchRevision ?? 0n) >= deleteRevision
        )
          next.delete(assignment);
        else
          next.set(assignment, {
            ...current,
            bootGeneration: current.bootGeneration ?? bootGeneration,
            deleteRevision,
          });
        return next;
      });
    },
    reconcile(
      connectionId: string,
      revision: bigint | undefined,
      bootGeneration: bigint | null = null,
    ): void {
      setClosing((previous) => {
        let next: Map<string, ClosingTab> | undefined;
        for (const [assignment, state] of previous) {
          if (stripConn(assignment)?.connectionId !== connectionId) continue;
          // A restarted server may have recovered an older revision.
          if (
            bootGeneration != null &&
            state.bootGeneration != null &&
            bootGeneration !== state.bootGeneration
          ) {
            (next ??= new Map(previous)).delete(assignment);
          } else if (revision !== undefined) {
            if (
              state.deleteRevision != null &&
              revision >= state.deleteRevision
            )
              (next ??= new Map(previous)).delete(assignment);
            else if (
              state.deleteRevision == null ||
              state.bootGeneration == null
            )
              // A close begun before HELLO learns its boot from the first
              // snapshot, even if the DELETE reply arrived first.
              (next ??= new Map(previous)).set(assignment, {
                ...state,
                bootGeneration: state.bootGeneration ?? bootGeneration,
                watchRevision: revision,
              });
          }
        }
        return next ?? previous;
      });
    },
  };
}
