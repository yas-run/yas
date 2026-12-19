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
 * text-only echo, without reading the user's clipboard to compare bytes. */
export function noteWaylandClipboardExport(): bigint {
  const epoch = noteBrowserClipboardMayHaveChanged();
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
      // replace a rich Wayland offer with the text we mirrored from it.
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
        types?.length === 1 &&
        types[0] === "text/plain"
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

/**
 * Largest clipboard payload admitted to the native Surface operation.
 *
 * Screenshots are the common case and land far below the family limit;
 * anything above it is not suitable for an inline paste.
 */
export const MAX_CLIPBOARD_BYTES = 8 * 1024 * 1024;

/** Image types to prefer when a clipboard carries several, most portable
 *  first.  `image/png` is what every toolkit asks for. */
export const IMAGE_MIME_PREFERENCE = ["image/png", "image/webp", "image/jpeg"];

export async function readClipboardImagePayload(
  items: readonly ClipboardItem[],
): Promise<ClipboardPayload | null> {
  const images = items.flatMap((item) =>
    item.types
      .filter((mime) => mime.startsWith("image/"))
      .map((mime) => ({ item, mime })),
  );
  const pick =
    IMAGE_MIME_PREFERENCE.map((mime) =>
      images.find((image) => image.mime === mime),
    ).find(Boolean) ?? images[0];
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

/** Compare a focus or menu recheck without retaining clipboard contents. */
export async function clipboardFingerprint(
  payload: ClipboardPayload,
): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", payload.data);
  return payload.mime + ":" + new Uint8Array(bytes).join(",");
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
