import { flush } from "solid-js";
import { describe, expect, it } from "vitest";
import type { PreviewController } from "../ide/activeEditor";
import { activeEditor, setActiveEditorFocused } from "../ide/activeEditor";

function controller(path: string): PreviewController {
  return {
    kind: "preview",
    connectionId: "main",
    path,
  };
}

describe("focused tile chrome", () => {
  it("follows pane focus without a background pane clearing the winner", () => {
    const first = controller("/first.ts");
    const second = controller("/second.ts");

    setActiveEditorFocused(first, true);
    flush();
    expect(activeEditor()).toBe(first);

    // Mounting a background layout tile must not take or clear the bar.
    setActiveEditorFocused(second, false);
    flush();
    expect(activeEditor()).toBe(first);

    setActiveEditorFocused(second, true);
    flush();
    expect(activeEditor()).toBe(second);

    // Solid may run the old pane's focus effect after the new pane's. It may
    // only release its own controller, not the newly focused controller.
    setActiveEditorFocused(first, false);
    flush();
    expect(activeEditor()).toBe(second);

    setActiveEditorFocused(second, false);
    flush();
    expect(activeEditor()).toBeNull();
  });
});
