import { render } from "@solidjs/web";
import { initWasm } from "./wasm";
import { App } from "./App";
import { preferredPalette } from "./storage";
import { applySystemChrome } from "./systemChrome";

// Paint standalone/browser chrome from the saved palette before asynchronous
// WASM startup. Workspace keeps it synchronized when the choice changes.
applySystemChrome(preferredPalette());

initWasm().then((wasm) => {
  // Not `getElementById("root")!` — that assertion turned a missing mount
  // point into "Uncaught (in promise) Error: The `element` passed to
  // render(...) doesn't exist", which names the symptom and not the cause.
  // The usual cause is a document that is not index.html (a stray dev
  // entry, a stale tab), so say that.
  const root = document.getElementById("root");
  if (!root) {
    throw new Error(
      "yas: no #root element in this document — index.html is the only " +
        "page that hosts the app; a stale or hand-written entry will not work",
    );
  }
  render(() => <App wasm={wasm} />, root);
});
