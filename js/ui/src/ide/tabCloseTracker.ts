import { createSignal } from "solid-js";
import { stripConn, tabId, TAB_PREFIX } from "./tabRegistry";

interface ClosingTab {
  operation: number;
  /** Registry record still visible or awaiting its first watch echo. */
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
          const before = previousKeys?.get(key);
          if (now === undefined) {
            // An empty snapshot can precede both the opening put and its
            // removal. Only a transition to absent confirms the close.
            if (before === undefined) continue;
          } else {
            // After a gap or a missed initial put, a different registration
            // can be the first evidence of a peer reopening the tab.
            const closed = state.closedRegistration ?? before;
            if (closed === undefined || now === closed) continue;
            if (!recovered && before !== undefined) continue;
          }
          next ??= new Map(previous);
          next.delete(assignment);
        }
        return next ?? previous;
      });
    },
  };
}
