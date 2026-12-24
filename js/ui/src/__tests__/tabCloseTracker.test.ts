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

  it.each([
    { boot: 7n, replyFirst: true },
    { boot: null, replyFirst: true },
    { boot: null, replyFirst: false },
  ])(
    "accepts a new boot's older snapshot (initial boot $boot, reply first $replyFirst)",
    ({ boot, replyFirst }) => {
      const tracker = createTabCloseTracker();
      const assignment = "manage:hound:";
      const operation = tracker.begin(assignment, boot);
      const settle = () => tracker.settle(assignment, operation, 2n);
      if (replyFirst) settle();
      tracker.reconcile("hound", 1n, 7n);
      if (!replyFirst) settle();
      flush();
      expect(tracker.isClosing(assignment)).toBe(true);

      tracker.reconcile("hound", 1n, 8n);
      flush();
      expect(tracker.isClosing(assignment)).toBe(false);
    },
  );

  it("remembers the boot of a delete completed before the first snapshot", () => {
    const tracker = createTabCloseTracker();
    const assignment = "manage:hound:";
    const operation = tracker.begin(assignment);
    tracker.settle(assignment, operation, 10n, 7n);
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
