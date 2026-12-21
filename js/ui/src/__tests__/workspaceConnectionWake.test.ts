import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockYasTransport } from "../../../core/src/__tests__/mock-yas-transport";
import { watchWorkspaceConnection } from "../workspaceConnectionWake";

describe("workspace connection after sleep", () => {
  let transport: MockYasTransport;
  let stop: () => void;

  function visibility(state: DocumentVisibilityState) {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    visibility("visible");
    transport = new MockYasTransport();
    stop = watchWorkspaceConnection({
      transport,
      reconnect: () => transport.reconnect(),
    });
  });

  afterEach(() => {
    stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("recovers a silent connection even without a browser wake event", () => {
    vi.advanceTimersByTime(5_000);
    expect(transport.reconnectCount).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(transport.reconnectCount).toBe(1);
  });

  it("gives a live session time to respond after a long hidden period", () => {
    vi.advanceTimersByTime(4_000);
    visibility("hidden");
    vi.advanceTimersByTime(120_000);
    visibility("visible");
    window.dispatchEvent(new Event("online"));
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(4_000);
      transport.receive(new Uint8Array([1]));
    }
    expect(transport.reconnectCount).toBe(0);
  });

  it("does not charge a replacement connection for the previous silence", () => {
    vi.advanceTimersByTime(5_000);
    transport.setStatus("disconnected");
    window.dispatchEvent(new Event("online"));
    expect(transport.reconnectCount).toBe(1);
    vi.advanceTimersByTime(20_000);
    transport.setStatus("authenticating");
    vi.advanceTimersByTime(10_000);
    transport.setStatus("connected");
    vi.advanceTimersByTime(5_000);
    expect(transport.reconnectCount).toBe(1);
  });

  it("leaves rejected authentication and closed connections alone", () => {
    transport.authRejected = true;
    transport.setStatus("error");
    window.dispatchEvent(new Event("online"));
    vi.advanceTimersByTime(30_000);
    transport.close();
    transport.authRejected = false;
    visibility("visible");
    vi.advanceTimersByTime(30_000);
    expect(transport.reconnectCount).toBe(0);
  });

  it("stops checking and listening when the workspace is removed", () => {
    stop();
    vi.advanceTimersByTime(30_000);
    transport.setStatus("disconnected");
    window.dispatchEvent(new Event("online"));
    visibility("visible");
    expect(transport.reconnectCount).toBe(0);
  });
});
