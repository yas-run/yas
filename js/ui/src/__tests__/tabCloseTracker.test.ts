import { describe, expect, it } from "vitest";
import { flush } from "solid-js";
import { createTabCloseTracker } from "../ide/tabCloseTracker";

describe("createTabCloseTracker", () => {
  it("keeps a closed tab hidden until its registry watch catches up", () => {
    const tracker = createTabCloseTracker();
    const assignment = "manage:hound:";
    const operation = tracker.begin(assignment);

    flush();
    expect(tracker.isClosing(assignment)).toBe(true);
    tracker.settle(assignment, operation, 2n);
    tracker.reconcile("hound", 1n);
    tracker.reconcile("other", 2n);
    flush();
    expect(tracker.isClosing(assignment)).toBe(true);

    tracker.reconcile("hound", 2n);
    flush();
    expect(tracker.isClosing(assignment)).toBe(false);
  });

  it.each([1n, 2n, 3n])(
    "checks a watch at revision %s before the delete reply",
    (revision) => {
      const tracker = createTabCloseTracker();
      const assignment = "manage:hound:";
      const operation = tracker.begin(assignment);
      tracker.reconcile("hound", revision);
      flush();
      expect(tracker.isClosing(assignment)).toBe(true);

      tracker.settle(assignment, operation, 2n);
      flush();
      expect(tracker.isClosing(assignment)).toBe(revision < 2n);
    },
  );

  it("uses the first snapshot from a new boot even if its store revision regressed", () => {
    const tracker = createTabCloseTracker();
    const assignment = "manage:hound:";
    const operation = tracker.begin(assignment, 7n);
    tracker.settle(assignment, operation, 2n);
    tracker.reconcile("hound", 1n, 7n);
    flush();
    expect(tracker.isClosing(assignment)).toBe(true);

    tracker.reconcile("hound", 1n, 8n);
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
