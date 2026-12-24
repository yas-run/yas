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
    assignments: () => closing().keys(),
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
        else next.set(assignment, { ...current, deleteRevision });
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
            if (state.deleteRevision === undefined)
              (next ??= new Map(previous)).set(assignment, {
                ...state,
                watchRevision: revision,
              });
            else if (revision >= state.deleteRevision)
              (next ??= new Map(previous)).delete(assignment);
          }
        }
        return next ?? previous;
      });
    },
  };
}
