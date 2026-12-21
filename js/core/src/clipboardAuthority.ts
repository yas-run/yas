import { imageCanvas } from "./browserImage.js";

/**
 * Browser clipboard authority is page-global, not connection-local.
 *
 * A monotonically increasing epoch lets every YAS connection invalidate a
 * cached Wayland owner after any host copy, including a copy performed by a
 * different connection or by ordinary page UI.
 */
let browserClipboardEpoch = 0n;
let observerCount = 0;
let removeObservers: (() => void) | null = null;
let mirrorEchoUntil = 0;
let mirrorTypes: readonly string[] = [];
const listeners = new Set<(recheck: boolean) => void>();

/** Recheck on focus as well: the target surface may have been inactive
 * when the browser reported the new clipboard. */
export function onBrowserClipboardChange(
  listener: (recheck: boolean) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function currentBrowserClipboardEpoch(): bigint {
  return browserClipboardEpoch;
}

export function noteBrowserClipboardMayHaveChanged(): bigint {
  mirrorEchoUntil = 0;
  browserClipboardEpoch += 1n;
  return browserClipboardEpoch;
}

/** Chromium reports our own write just after the write promise resolves.
 * The write API doesn't return a changeId. Match at most one immediate
 * echo of the formats we wrote, without reading the clipboard to compare bytes. */
export function noteWaylandClipboardExport(types: readonly string[]): bigint {
  const epoch = noteBrowserClipboardMayHaveChanged();
  mirrorTypes = types;
  mirrorEchoUntil = performance.now() + 250;
  return epoch;
}

/** Install one shared observer for all workspaces in this page. */
export function retainBrowserClipboardObserver(): () => void {
  observerCount += 1;
  if (
    removeObservers === null &&
    typeof document !== "undefined" &&
    typeof window !== "undefined"
  ) {
    const clipboard = window.navigator.clipboard;
    let lastChangeId: bigint | undefined;
    const note = () => noteBrowserClipboardMayHaveChanged();
    const notify = () => {
      for (const listener of listeners) listener(false);
    };
    let away = false;
    const focus = () => {
      // Supporting clipboardchange doesn't guarantee the browser delivered
      // an event while the user was in another desktop app.
      const recheck = away;
      away = false;
      for (const listener of listeners) listener(recheck);
    };
    const blur = () => {
      away = true;
      mirrorEchoUntil = 0;
      // With native notifications, a focus round trip alone should not
      // replace a rich Wayland offer with the formats we mirrored from it.
      if (
        !clipboard ||
        !("onclipboardchange" in clipboard) ||
        !navigator.userActivation?.hasBeenActive
      )
        note();
    };
    const changed = (event: Event) => {
      const { changeId, types } = event as Event & {
        changeId?: bigint;
        types?: readonly string[];
      };
      if (changeId !== undefined && changeId === lastChangeId) return;
      lastChangeId = changeId;
      if (
        mirrorEchoUntil > performance.now() &&
        types?.length === mirrorTypes.length &&
        mirrorTypes.every((mime) => types.includes(mime))
      ) {
        mirrorEchoUntil = 0;
        return;
      }
      note();
      notify();
    };
    clipboard?.addEventListener?.("clipboardchange", changed);
    document.addEventListener("copy", note, true);
    document.addEventListener("cut", note, true);
    // Browsers without clipboardchange (or without activation) can miss
    // native copies made while another window has focus.
    window.addEventListener("blur", blur);
    window.addEventListener("focus", focus);
    document.addEventListener("focusin", notify);
    removeObservers = () => {
      clipboard?.removeEventListener?.("clipboardchange", changed);
      document.removeEventListener("copy", note, true);
      document.removeEventListener("cut", note, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
      document.removeEventListener("focusin", notify);
      mirrorEchoUntil = 0;
    };
  }
  let retained = true;
  return () => {
    if (!retained) return;
    retained = false;
    observerCount -= 1;
    if (observerCount === 0) {
      removeObservers?.();
      removeObservers = null;
    }
  };
}

/** One clipboard representation on its way to the Wayland selection. */
export type ClipboardPayload = { mime: string; data: Uint8Array<ArrayBuffer> };

/** Wrap plain text in the MIME type Wayland apps expect for a selection. */
export function textPayload(text: string): ClipboardPayload {
  return {
    mime: "text/plain;charset=utf-8",
    data: new TextEncoder().encode(text),
  };
}

/** Browser import limit, matching the compositor's Wayland clipboard reads. */
export const MAX_CLIPBOARD_BYTES = 8 * 1024 * 1024;

/** Image types to prefer when a clipboard carries several, most portable
 *  first.  `image/png` is what every toolkit asks for. */
export const IMAGE_MIME_PREFERENCE = ["image/png", "image/webp", "image/jpeg"];

/** Capture native files during dispatch, while getAsFile() still works.
 * An advertised but inaccessible image (null) must not be mistaken for a
 * clipboard with no image (undefined) and trigger a stale paste. */
export function pickClipboardFile(
  dt: DataTransfer | null,
): File | null | undefined {
  const images: File[] = [];
  let offered = false;
  for (const item of Array.from(dt?.items ?? [])) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    offered = true;
    const file = item.getAsFile();
    if (file) images.push(file);
  }
  for (const file of Array.from(dt?.files ?? [])) {
    if (file.type.startsWith("image/")) images.push(file);
  }
  for (const mime of IMAGE_MIME_PREFERENCE) {
    const file = images.find((image) => image.type === mime);
    if (file) return file;
  }
  return images[0] ?? (offered ? null : undefined);
}

export function pickClipboardImage(
  items: readonly ClipboardItem[],
): { item: ClipboardItem; mime: string } | undefined {
  const images = items.flatMap((item) =>
    item.types
      .filter((mime) => mime.startsWith("image/"))
      .map((mime) => ({ item, mime })),
  );
  return (
    IMAGE_MIME_PREFERENCE.map((mime) =>
      images.find((image) => image.mime === mime),
    ).find(Boolean) ?? images[0]
  );
}

export async function readClipboardImagePayload(
  items: readonly ClipboardItem[],
): Promise<ClipboardPayload | null> {
  const pick = pickClipboardImage(items);
  if (!pick) return null;
  const blob = await pick.item.getType(pick.mime);
  if (blob.size > MAX_CLIPBOARD_BYTES) {
    console.warn(
      `YAS: clipboard image is ${blob.size} bytes, over the ${MAX_CLIPBOARD_BYTES}-byte paste limit`,
    );
    return null;
  }
  const data = new Uint8Array(await blob.arrayBuffer());
  return data.length <= MAX_CLIPBOARD_BYTES ? { mime: pick.mime, data } : null;
}

async function digest(bytes: BufferSource): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(hash).join(",");
}

/** Compare a focus or menu recheck without retaining clipboard contents.
 * Browsers can re-encode a PNG on write. Compare its dimensions and pixels
 * so different compression or metadata cannot displace the Wayland owner. */
export async function clipboardFingerprint(
  payload: ClipboardPayload | Blob,
): Promise<string> {
  const mime = payload instanceof Blob ? payload.type : payload.mime;
  if (mime === "image/png" && typeof createImageBitmap === "function") {
    try {
      const image =
        payload instanceof Blob
          ? payload
          : new Blob([payload.data], { type: mime });
      const canvas = await imageCanvas(image);
      const { width, height } = canvas;
      const pixels = canvas.getContext("2d")?.getImageData(0, 0, width, height);
      if (pixels) return `rgba:${width}x${height}:${await digest(pixels.data)}`;
    } catch {
      // If decoding or readback is unavailable, compare encoded bytes.
    }
  }
  const bytes =
    payload instanceof Blob ? await payload.arrayBuffer() : payload.data;
  return mime + ":" + (await digest(bytes));
}

/** One read per change, with the same text-before-image policy as paste. */
export async function readBrowserClipboard(): Promise<ClipboardPayload | null> {
  const clipboard = navigator.clipboard;
  if (!clipboard?.read) {
    const text = await clipboard?.readText?.();
    return text ? textPayload(text) : null;
  }
  const items = await clipboard.read();
  for (const item of items) {
    if (!item.types.includes("text/plain")) continue;
    const blob = await item.getType("text/plain");
    if (blob.size > MAX_CLIPBOARD_BYTES) return null;
    const text = await blob.text();
    if (text) return textPayload(text);
  }
  return readClipboardImagePayload(items);
}
