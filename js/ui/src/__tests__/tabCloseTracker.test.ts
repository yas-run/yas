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
    tracker.settle(assignment, operation, true, true);
    tracker.reconcile("hound", new Set([`tabs/${tabId("manage:")}`]));
    tracker.reconcile("other", new Set());
    flush();
    expect(tracker.isClosing(assignment)).toBe(true);

    tracker.reconcile("hound", new Set());
    flush();
    expect(tracker.isClosing(assignment)).toBe(false);
  });

  it("distinguishes an early removal from a snapshot preceding the initial put", () => {
    const tracker = createTabCloseTracker();
    const assignment = "manage:hound:";
    const registered = new Set([`tabs/${tabId("manage:")}`]);
    const operation = tracker.begin(assignment);
    tracker.reconcile("hound", new Set());
    flush();
    expect(tracker.isClosing(assignment)).toBe(true);

    tracker.reconcile("hound", registered);
    tracker.reconcile("hound", new Set(), registered);
    tracker.reconcile("hound", registered, new Set());
    tracker.settle(assignment, operation, true, true);
    flush();
    expect(tracker.isClosing(assignment)).toBe(false);
  });

  it("restores a tab after a failed deletion", () => {
    const tracker = createTabCloseTracker();
    const assignment = "manage:hound:";
    const operation = tracker.begin(assignment);

    tracker.settle(assignment, operation, false, true);
    flush();
    expect(tracker.isClosing(assignment)).toBe(false);
  });

  it("does not let an old close hide a reopened tab", () => {
    const tracker = createTabCloseTracker();
    const assignment = "manage:hound:";
    const operation = tracker.begin(assignment);

    tracker.reopen(assignment);
    tracker.settle(assignment, operation, true, true);
    flush();
    expect(tracker.isClosing(assignment)).toBe(false);
  });
});
