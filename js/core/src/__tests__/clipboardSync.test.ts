import { webcrypto } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  currentBrowserClipboardEpoch,
  retainBrowserClipboardObserver,
} from "../clipboardAuthority";
import { YasNativeWorkspaceConnection } from "../YasNativeWorkspaceConnection";
import { YasSurfaceCanvas } from "../YasSurfaceCanvas";
import {
  YAS_SELECTION_OWNER_EXTERNAL,
  YAS_SELECTION_OWNER_NONE,
  YAS_SELECTION_OWNER_SESSION,
  YAS_SELECTION_SLOT_CLIPBOARD,
  YAS_SELECTION_SLOT_PRIMARY,
} from "../yas/generated";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function fixture() {
  const clipboard = Object.assign(new EventTarget(), {
    onclipboardchange: null,
    readText: vi.fn().mockResolvedValue("host"),
    writeText: vi.fn().mockResolvedValue(undefined),
  });
  const activation = { isActive: true, hasBeenActive: true };
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("navigator", { clipboard, userActivation: activation });
  vi.stubGlobal("ClipboardItem", undefined);
  cleanups.push(retainBrowserClipboardObserver());
  const get = vi.fn().mockResolvedValue({
    bytes: async () => new TextEncoder().encode("app"),
  });
  const set = vi.fn().mockResolvedValue(1n);
  const listeners = new Set<() => void>();
  const connection = Object.assign(
    Object.create(YasNativeWorkspaceConnection.prototype),
    {
      listeners,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      session: { ready: true, operationAdvertised: () => true },
      surface: {},
      selectionClient: { get, set },
      selectionSlots: [],
      selectionWrites: new Map(),
      waylandClipboardExpectationTimer: null,
    },
  );
  const focus = vi
    .spyOn(YasSurfaceCanvas, "focusedConnection")
    .mockReturnValue(connection);
  const offer = (
    revision: bigint,
    ownerKind: number = YAS_SELECTION_OWNER_EXTERNAL,
    mimeTypes = ["text/plain", "text/html"],
  ) =>
    connection.applySelectionSlots([
      { slot: YAS_SELECTION_SLOT_CLIPBOARD, revision, ownerKind, mimeTypes },
    ]);
  const change = (changeId: bigint, types = ["text/plain"]) =>
    clipboard.dispatchEvent(
      Object.assign(new Event("clipboardchange"), { changeId, types }),
    );
  const enable = (onError = vi.fn()) => {
    const stop = connection.startClipboardSync(onError);
    cleanups.push(stop);
    return stop;
  };
  return {
    connection,
    get,
    set,
    clipboard,
    activation,
    focus,
    offer,
    change,
    enable,
  };
}

function enableClipboardItems(clipboard: EventTarget) {
  class Item {
    readonly types: string[];
    constructor(readonly blobs: Record<string, Promise<Blob>>) {
      this.types = Object.keys(blobs);
    }
    getType(mime: string) {
      return this.blobs[mime];
    }
  }
  vi.stubGlobal("ClipboardItem", Item);
  let contents: Pick<Item, "types" | "getType">[] = [];
  const read = vi.fn(async () => contents);
  const write = vi.fn(async (items: Item[]) => {
    await Promise.all(Object.values(items[0].blobs));
    contents = items;
  });
  Object.assign(clipboard, { write, read });
  return { write, read };
}

it("observes native changes once per page without reading until opted in", () => {
  const { connection, clipboard, offer, change } = fixture();
  const release = retainBrowserClipboardObserver();
  offer(1n);
  const epoch = currentBrowserClipboardEpoch();
  change(7n);
  change(7n);
  expect(currentBrowserClipboardEpoch()).toBe(epoch + 1n);
  expect(connection.usesWaylandClipboard()).toBe(false);
  expect(clipboard.readText).not.toHaveBeenCalled();
  release();
  release();
  change(8n);
  expect(currentBrowserClipboardEpoch()).toBe(epoch + 2n);
  cleanups.pop()!();
  change(9n);
  expect(currentBrowserClipboardEpoch()).toBe(epoch + 2n);
});

it("exports a menu copy once, preserves the rich owner on echo, then imports the newer host copy", async () => {
  const { connection, get, set, clipboard, offer, change, enable } = fixture();
  offer(1n);
  expect(get).not.toHaveBeenCalled();
  enable();
  offer(2n);
  await flush();
  expect(get).toHaveBeenCalledExactlyOnceWith({
    target: { kind: "slot", slot: YAS_SELECTION_SLOT_CLIPBOARD, revision: 2n },
    mime: "text/plain",
  });
  expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith("app");
  change(10n);
  expect(clipboard.readText).not.toHaveBeenCalled();
  clipboard.readText.mockResolvedValueOnce("app");
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new Event("focus"));
  await connection.syncClipboardForInput(true);
  expect(connection.usesWaylandClipboard()).toBe(true);
  expect(clipboard.readText).toHaveBeenCalledOnce();
  expect(set).not.toHaveBeenCalled();
  change(11n);
  await flush();
  expect(connection.usesWaylandClipboard()).toBe(false);
  expect(set).toHaveBeenCalledExactlyOnceWith(
    YAS_SELECTION_SLOT_CLIPBOARD,
    expect.any(Uint8Array),
    [
      {
        mime: "text/plain;charset=utf-8",
        data: new TextEncoder().encode("host"),
      },
    ],
  );
  offer(3n, YAS_SELECTION_OWNER_SESSION);
  expect(clipboard.writeText).toHaveBeenCalledOnce();
});

it("exports Copy Image as a promised PNG and keeps the Wayland source on echo and recheck", async () => {
  const { connection, get, set, clipboard, activation, offer, change, enable } =
    fixture();
  const { write, read } = enableClipboardItems(clipboard);
  const images = ["image/jpeg", "image/png", "image/webp", "text/html"];
  activation.isActive = false;
  enable();
  offer(1n, YAS_SELECTION_OWNER_EXTERNAL, images);
  offer(2n, YAS_SELECTION_OWNER_SESSION, images);
  expect(get).not.toHaveBeenCalled();
  const bytes = new Uint8Array(100_000).fill(0xff);
  get.mockResolvedValueOnce({ bytes: async () => bytes });
  offer(3n, YAS_SELECTION_OWNER_EXTERNAL, images);
  expect(write).toHaveBeenCalledOnce();
  expect(get).toHaveBeenCalledExactlyOnceWith({
    target: { kind: "slot", slot: YAS_SELECTION_SLOT_CLIPBOARD, revision: 3n },
    mime: "image/png",
  });
  await flush();
  const item = write.mock.calls[0][0][0];
  expect(item.types).toEqual(["image/png"]);
  const png = await item.getType("image/png");
  expect(png.type).toBe("image/png");
  expect(new Uint8Array(await png.arrayBuffer())).toEqual(bytes);
  expect(clipboard.writeText).not.toHaveBeenCalled();
  change(10n, ["image/png"]);
  expect(read).not.toHaveBeenCalled();
  await connection.syncClipboardForInput(true);
  expect(read).toHaveBeenCalledOnce();
  expect(set).not.toHaveBeenCalled();
  expect(connection.usesWaylandClipboard()).toBe(true);
  read.mockResolvedValueOnce([
    {
      types: ["image/png"],
      getType: async () => new Blob(["new image"], { type: "image/png" }),
    },
  ]);
  change(11n, ["image/png"]);
  await flush();
  expect(set).toHaveBeenCalledOnce();
});

it("compares PNG pixels on recheck even when the browser re-encodes the image", async () => {
  const { connection, get, set, clipboard, offer, enable } = fixture();
  const { read } = enableClipboardItems(clipboard);
  const bitmap = { width: 1, height: 1, close: vi.fn() };
  vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(bitmap));
  let red = 128;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
    getImageData: () => ({ data: new Uint8ClampedArray([red, 0, 0, 255]) }),
  } as unknown as CanvasRenderingContext2D);
  enable();
  offer(1n);
  get.mockResolvedValueOnce({ bytes: async () => new Uint8Array([1]) });
  offer(2n, YAS_SELECTION_OWNER_EXTERNAL, ["image/png"]);
  await flush();
  read.mockResolvedValue([
    {
      types: ["image/png"],
      getType: async () => new Blob(["re-encoded"], { type: "image/png" }),
    },
  ]);
  await connection.syncClipboardForInput(true);
  expect(set).not.toHaveBeenCalled();
  expect(connection.usesWaylandClipboard()).toBe(true);
  red++;
  await connection.syncClipboardForInput(true);
  expect(set).toHaveBeenCalledOnce();
});

it("preserves both image and text on the same host item", async () => {
  const { connection, get, clipboard, offer, change } = fixture();
  const { write } = enableClipboardItems(clipboard);
  offer(1n);
  get.mockImplementation(async ({ mime }) => ({
    bytes: async () => new TextEncoder().encode(mime),
  }));
  offer(2n, YAS_SELECTION_OWNER_EXTERNAL, [
    "image/png",
    "text/plain;charset=utf-8",
  ]);
  await flush();
  expect(write).toHaveBeenCalledOnce();
  const item = write.mock.calls[0][0][0];
  expect(await (await item.getType("text/plain")).text()).toBe(
    "text/plain;charset=utf-8",
  );
  expect((await item.getType("image/png")).type).toBe("image/png");
  change(1n, ["image/png", "text/plain"]);
  expect(connection.usesWaylandClipboard()).toBe(true);
  change(2n, ["text/plain"]);
  expect(connection.usesWaylandClipboard()).toBe(false);
});

it("converts a JPEG-only offer to PNG for the browser clipboard", async () => {
  const { clipboard, get, offer } = fixture();
  const { write } = enableClipboardItems(clipboard);
  const bitmap = { width: 10, height: 20, close: vi.fn() };
  const decode = vi.fn().mockResolvedValue(bitmap);
  vi.stubGlobal("createImageBitmap", decode);
  const png = new Blob(["png"], { type: "image/png" });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
    (callback) => callback(png),
  );
  offer(1n);
  offer(2n, YAS_SELECTION_OWNER_EXTERNAL, ["image/jpeg"]);
  await flush();
  expect(get.mock.calls[0][0].mime).toBe("image/jpeg");
  expect(decode.mock.calls[0][0].type).toBe("image/jpeg");
  expect(bitmap.close).toHaveBeenCalledOnce();
  expect(await write.mock.calls[0][0][0].getType("image/png")).toBe(png);
});

it("drops a pending image export after a newer device copy", async () => {
  const { connection, clipboard, offer, change } = fixture();
  const { write, read } = enableClipboardItems(clipboard);
  offer(1n);
  offer(2n, YAS_SELECTION_OWNER_EXTERNAL, ["image/png"]);
  change(1n, ["text/plain"]);
  await expect(write.mock.results[0].value).rejects.toThrow(
    "clipboard changed",
  );
  expect(await read()).toEqual([]);
  expect(clipboard.writeText).not.toHaveBeenCalled();
  expect(connection.usesWaylandClipboard()).toBe(false);
});

it("only exports live app text in an active view and never duplicates shortcut writes", async () => {
  const { connection, get, clipboard, activation, focus, offer } = fixture();
  offer(1n);
  offer(1n);
  connection.applySelectionSlots([
    ...connection.selectionSlots,
    { slot: YAS_SELECTION_SLOT_PRIMARY, revision: 2n },
  ]);
  offer(3n, YAS_SELECTION_OWNER_NONE);
  offer(4n, YAS_SELECTION_OWNER_SESSION);
  offer(5n, YAS_SELECTION_OWNER_EXTERNAL, ["image/png"]);
  focus.mockReturnValue(null);
  offer(6n);
  focus.mockReturnValue(connection);
  activation.isActive = false;
  offer(7n);
  connection.applySelectionSlots([]);
  activation.isActive = true;
  offer(8n);
  expect(get).not.toHaveBeenCalled();
  connection.noteWaylandClipboardMayHaveChanged();
  connection.copyWaylandClipboardToHost();
  offer(9n);
  await flush();
  expect(get).toHaveBeenCalledOnce();
  expect(clipboard.writeText).toHaveBeenCalledOnce();
  offer(10n);
  await flush();
  expect(clipboard.writeText).toHaveBeenCalledTimes(2);
});

it("drops a delayed export when the browser changes or the app loses focus", async () => {
  const { connection, clipboard, change, focus, offer } = fixture();
  offer(1n);
  offer(2n);
  change(1n);
  await flush();
  expect(connection.usesWaylandClipboard()).toBe(false);
  offer(3n);
  focus.mockReturnValue(null);
  await flush();
  expect(clipboard.writeText).not.toHaveBeenCalled();
});

it("catches up on surface focus and drops reads superseded by a new owner or disabling sync", async () => {
  const { connection, clipboard, focus, offer, change, set, enable } =
    fixture();
  offer(1n);
  const stop = enable();
  focus.mockReturnValue(null);
  change(1n);
  expect(clipboard.readText).not.toHaveBeenCalled();
  focus.mockReturnValue(connection);
  document.dispatchEvent(new Event("focusin"));
  document.dispatchEvent(new Event("focusin"));
  await flush();
  expect(set).toHaveBeenCalledOnce();
  change(2n);
  offer(2n);
  await flush();
  change(3n, ["text/plain", "text/html"]);
  stop();
  change(4n);
  await flush();
  expect(clipboard.readText).toHaveBeenCalledTimes(3);
  expect(set).toHaveBeenCalledOnce();
});

it("preserves paste fallbacks on browsers without native events or clipboard read permission", async () => {
  const { clipboard, offer, set, enable } = fixture();
  Reflect.deleteProperty(clipboard, "onclipboardchange");
  offer(1n);
  const denied = new Error("denied");
  clipboard.readText.mockRejectedValue(denied);
  const error = vi.fn();
  enable(error);
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new Event("focus"));
  await flush();
  expect(error).toHaveBeenCalledWith(denied);
  expect(set).not.toHaveBeenCalled();
});

it("only publishes the newest host change, preferring text and retaining image-only copies", async () => {
  const { clipboard, set, offer, change, enable } = fixture();
  offer(1n);
  enable();
  const read = vi.fn();
  Object.assign(clipboard, { read });
  const item = (types: string[]) => ({
    types,
    getType: async (type: string) => new Blob([type], { type }),
  });
  read
    .mockResolvedValueOnce([item(["text/plain"])])
    .mockResolvedValueOnce([item(["image/png"])]);
  change(1n);
  change(2n, ["image/png"]);
  await flush();
  expect(set).toHaveBeenCalledOnce();
  expect(set.mock.calls[0][2][0].mime).toBe("image/png");
  read.mockResolvedValueOnce([item(["image/png", "text/plain"])]);
  change(3n, ["image/png", "text/plain"]);
  await flush();
  expect(set.mock.calls[1][2][0].mime).toBe("text/plain;charset=utf-8");
});

it("keeps a late shortcut reply from overwriting a newer host copy", async () => {
  const { connection, clipboard, offer, change, set, enable } = fixture();
  offer(1n);
  enable();
  connection.noteWaylandClipboardMayHaveChanged();
  connection.copyWaylandClipboardToHost();
  change(1n);
  expect(connection.usesWaylandClipboard()).toBe(false);
  offer(2n);
  await flush();
  expect(clipboard.writeText).not.toHaveBeenCalled();
  expect(set).toHaveBeenCalledOnce();
});

it("keeps the newest host copy queued across an earlier SET acknowledgement", async () => {
  const { clipboard, offer, change, set, enable } = fixture();
  offer(1n);
  enable();
  let resolve!: () => void;
  set.mockReturnValueOnce(
    new Promise<void>((done) => {
      resolve = done;
    }),
  );
  change(1n);
  await flush();
  clipboard.readText.mockResolvedValueOnce("newest");
  change(2n);
  await flush();
  expect(set).toHaveBeenCalledOnce();
  offer(2n, YAS_SELECTION_OWNER_SESSION);
  resolve();
  await flush();
  expect(set).toHaveBeenCalledTimes(2);
  expect(new TextDecoder().decode(set.mock.calls[1][2][0].data)).toBe("newest");
});

it("cancels a pending automatic export when sync is disabled", async () => {
  const { clipboard, activation, offer, enable } = fixture();
  offer(1n);
  const stop = enable();
  activation.isActive = false;
  offer(2n);
  stop();
  await flush();
  expect(clipboard.writeText).not.toHaveBeenCalled();
});

it("retries on refocus when the app lost focus during a host read", async () => {
  const { connection, focus, offer, change, set, enable } = fixture();
  offer(1n);
  enable();
  change(1n);
  focus.mockReturnValue(null);
  await flush();
  expect(set).not.toHaveBeenCalled();
  focus.mockReturnValue(connection);
  document.dispatchEvent(new Event("focusin"));
  await flush();
  expect(set).toHaveBeenCalledOnce();
});

it("requests access on first input and rechecks on right-click without a clipboardchange event", async () => {
  const { connection, offer, clipboard, activation, set, enable } = fixture();
  offer(1n, YAS_SELECTION_OWNER_NONE);
  activation.hasBeenActive = false;
  const stop = enable();
  document.dispatchEvent(new Event("focusin"));
  expect(clipboard.readText).not.toHaveBeenCalled();
  activation.hasBeenActive = true;
  const first = connection.syncClipboardForInput();
  expect(clipboard.readText).toHaveBeenCalledOnce();
  expect(connection.syncClipboardForInput(true)).toBe(first);
  await first;
  offer(2n, YAS_SELECTION_OWNER_SESSION);
  await connection.syncClipboardForInput();
  expect(clipboard.readText).toHaveBeenCalledOnce();
  await connection.syncClipboardForInput(true);
  expect(set).toHaveBeenCalledOnce();
  clipboard.readText.mockResolvedValue("new Mac copy");
  await connection.syncClipboardForInput(true);
  expect(set).toHaveBeenCalledTimes(2);
  expect(new TextDecoder().decode(set.mock.calls[1][2][0].data)).toBe(
    "new Mac copy",
  );
  stop();
  await connection.syncClipboardForInput(true);
  expect(clipboard.readText).toHaveBeenCalledTimes(3);
});

it("imports a missed device copy on return even if the browser advertises clipboardchange", async () => {
  const { connection, offer, change, set, enable } = fixture();
  offer(1n);
  enable();
  offer(2n);
  await flush();
  change(1n);
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new Event("focus"));
  await connection.syncClipboardForInput(true);
  expect(connection.usesWaylandClipboard()).toBe(false);
  expect(set).toHaveBeenCalledOnce();
});
