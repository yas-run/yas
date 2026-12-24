import { describe, expect, it } from "vitest";
import { flush } from "solid-js";
import { createTabCloseTracker } from "../ide/tabCloseTracker";
import { tabId } from "../ide/tabRegistry";

describe("createTabCloseTracker", () => {
  it("keeps a closed tab hidden until its registry watch catches up", () => {
    const tracker = createTabCloseTracker();
    const assignment = "manage:hound:";
    const operation = tracker.begin(assignment);

    flush();
    expect(tracker.isClosing(assignment)).toBe(true);
    tracker.settle(assignment, operation, 1n);
    const registered = new Map([[`tabs/${tabId("manage:")}`, 1n]]);
    tracker.reconcile("hound", registered);
    tracker.reconcile("other", new Map());
    flush();
    expect(tracker.isClosing(assignment)).toBe(true);

    tracker.reconcile("hound", new Map(), registered);
    flush();
    expect(tracker.isClosing(assignment)).toBe(false);
  });

  it("distinguishes an early removal from a snapshot preceding the initial put", () => {
    const tracker = createTabCloseTracker();
    const assignment = "manage:hound:";
    const registered = new Map([[`tabs/${tabId("manage:")}`, 1n]]);
    const operation = tracker.begin(assignment);
    tracker.reconcile("hound", new Map());
    flush();
    expect(tracker.isClosing(assignment)).toBe(true);

    tracker.reconcile("hound", registered);
    tracker.reconcile("hound", new Map(), registered);
    tracker.reconcile("hound", registered, new Map());
    tracker.settle(assignment, operation, 1n);
    flush();
    expect(tracker.isClosing(assignment)).toBe(false);
  });

  it("keeps a closed tab hidden through a reset that repeats the same record", () => {
    const tracker = createTabCloseTracker();
    const assignment = "manage:hound:";
    const registered = new Map([[`tabs/${tabId("manage:")}`, 1n]]);
    const operation = tracker.begin(assignment);
    tracker.settle(assignment, operation, 1n);
    tracker.reconcile("hound", registered, registered, true);
    flush();
    expect(tracker.isClosing(assignment)).toBe(true);

    // Reattaching the host can lose the old snapshot entirely.
    tracker.reconcile(
      "hound",
      new Map([[`tabs/${tabId("manage:")}`, 2n]]),
      undefined,
      true,
    );
    flush();
    expect(tracker.isClosing(assignment)).toBe(false);
  });

  it("restores a tab after a failed deletion", () => {
    const tracker = createTabCloseTracker();
    const assignment = "manage:hound:";
    const operation = tracker.begin(assignment);

    tracker.settle(assignment, operation);
    flush();
    expect(tracker.isClosing(assignment)).toBe(false);
  });

  it("does not let an old close hide a reopened tab", () => {
    const tracker = createTabCloseTracker();
    const assignment = "manage:hound:";
    const operation = tracker.begin(assignment);

    tracker.reopen(assignment);
    tracker.settle(assignment, operation, 1n);
    flush();
    expect(tracker.isClosing(assignment)).toBe(false);
  });
});
