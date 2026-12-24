import { createSignal } from "solid-js";
import { stripConn, tabId, TAB_PREFIX } from "./tabRegistry";

interface ClosingTab {
  operation: number;
  /** Registry record still visible when the delete succeeded. */
  closedRegistration?: bigint;
}

/** Hide a closed tab until the registry watch confirms its deletion.
 *
 * Removing a pane is synchronous, while the shared tab registry is not. Without
 * this tombstone the registry's old record makes the closed pane appear in the
 * sidebar until the delete reaches the watch.
 */
export function createTabCloseTracker() {
  const [closing, setClosing] = createSignal<ReadonlyMap<string, ClosingTab>>(
    new Map(),
  );
  let nextOperation = 0;

  const remove = (assignment: string, operation?: number) => {
    setClosing((previous) => {
      const current = previous.get(assignment);
      if (!current || (operation != null && current.operation !== operation))
        return previous;
      const next = new Map(previous);
      next.delete(assignment);
      return next;
    });
  };

  return {
    isClosing(assignment: string): boolean {
      return closing().has(assignment);
    },
    begin(assignment: string): number {
      const operation = ++nextOperation;
      setClosing((previous) => {
        const next = new Map(previous);
        next.set(assignment, { operation });
        return next;
      });
      return operation;
    },
    /** A new open wins over an older close still awaiting its watch delta. */
    reopen(assignment: string): void {
      remove(assignment);
    },
    settle(
      assignment: string,
      operation: number,
      closedRegistration?: bigint,
    ): void {
      if (closedRegistration === undefined) {
        remove(assignment, operation);
        return;
      }
      setClosing((previous) => {
        const current = previous.get(assignment);
        if (!current || current.operation !== operation) return previous;
        const next = new Map(previous);
        next.set(assignment, { ...current, closedRegistration });
        return next;
      });
    },
    reconcile(
      connectionId: string,
      keys: ReadonlyMap<string, bigint>,
      previousKeys?: ReadonlyMap<string, bigint>,
      recovered = false,
    ): void {
      setClosing((previous) => {
        let next: Map<string, ClosingTab> | undefined;
        for (const [assignment, state] of previous) {
          const tab = stripConn(assignment);
          if (tab?.connectionId !== connectionId) continue;
          const key = TAB_PREFIX + tabId(tab.bare);
          const now = keys.get(key);
          // A reset can hide both a deletion and a new registration.
          // Recovery can also precede the delete reply. Compare against
          // the last version we saw before the reset in that case.
          const previousRegistration =
            state.closedRegistration ?? previousKeys?.get(key);
          // An initial empty snapshot can still precede the opening put.
          if (previousRegistration === undefined) continue;
          if (now !== undefined && (!recovered || now === previousRegistration))
            continue;
          next ??= new Map(previous);
          next.delete(assignment);
        }
        return next ?? previous;
      });
    },
  };
}
