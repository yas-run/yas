import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  discoverEdgeWebTransport,
  fetchEdgeCertificateHashes,
} from "../edgeWebTransport";

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebTransport", class {});
  vi.stubEnv("VITE_YAS_WEBTRANSPORT_HOST", "edge.test");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function advertisement(
  certificateHash?: unknown,
  nextCertificateHash?: unknown,
) {
  return {
    ok: true,
    json: async () => ({
      webTransport: { port: 4433, certificateHash, nextCertificateHash },
    }),
  };
}

describe("edge WebTransport discovery", () => {
  it("fetches the latest certificate hash without caching the initial discovery", async () => {
    const oldHash = "ab".repeat(32);
    const newHash = "cd".repeat(32);
    fetchMock
      .mockResolvedValueOnce(advertisement(oldHash))
      .mockResolvedValueOnce(advertisement(newHash));
    expect(await discoverEdgeWebTransport()).toEqual({
      url: "https://edge.test:4433/edge",
      certificateHashes: [oldHash],
    });

    const signal = new AbortController().signal;
    expect(await fetchEdgeCertificateHashes(signal)).toEqual([newHash]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith("/edge-transport.json", {
      cache: "no-store",
      signal,
    });
  });

  it("returns both pins across a managed certificate rollover", async () => {
    const current = "01".repeat(32),
      next = "02".repeat(32),
      later = "03".repeat(32);
    fetchMock
      .mockResolvedValueOnce(advertisement(current, next))
      .mockResolvedValueOnce(advertisement(next, later));
    const signal = new AbortController().signal;
    expect(await fetchEdgeCertificateHashes(signal)).toEqual([current, next]);
    expect(await fetchEdgeCertificateHashes(signal)).toEqual([next, later]);
  });

  it.each([
    ["aa".repeat(32), "bad"],
    [undefined, "bb".repeat(32)],
  ])("rejects malformed rollover metadata", async (current, next) => {
    fetchMock.mockResolvedValue(advertisement(current, next));
    await expect(
      fetchEdgeCertificateHashes(new AbortController().signal),
    ).rejects.toThrow();
  });

  it("allows public certificates without a pin", async () => {
    fetchMock.mockResolvedValue(advertisement());
    expect(
      await fetchEdgeCertificateHashes(new AbortController().signal),
    ).toBeUndefined();
  });

  it.each(["http", "network", "disabled", "invalid pin"])(
    "fails the connection attempt when discovery returns %s",
    async (failure) => {
      if (failure === "http") fetchMock.mockResolvedValue({ ok: false });
      else if (failure === "network")
        fetchMock.mockRejectedValue(new Error("offline"));
      else if (failure === "disabled")
        fetchMock.mockResolvedValue({
          ok: true,
          json: async () => ({ webTransport: null }),
        });
      else fetchMock.mockResolvedValue(advertisement("invalid"));

      await expect(
        fetchEdgeCertificateHashes(new AbortController().signal),
      ).rejects.toThrow("Edge WebTransport configuration unavailable");
    },
  );
});
