import { test, expect, type Page } from "@playwright/test";
import { openReturningWorkspace, openSwitcher } from "./workspace-auth";

/**
 * The software keyboard is toggle-only, and the key line tracks the keyboard.
 *
 * Two properties, both directions each:
 *  - Tapping a terminal focuses it but must NOT raise an IME: the textarea
 *    carries inputmode="none" until the status-bar toggle is hit, which
 *    removes it (the browser owns the actual IME decision; the attribute is
 *    the whole contract we can pin from here).
 *  - The extra-keys line appears only while a keyboard actually occludes the
 *    viewport, and vanishes the moment it is reduced — not a settling period
 *    later.  The keyboard is emulated by shrinking the device metrics with
 *    the width held constant, which is exactly the signal the occlusion
 *    tracker reads off visualViewport.
 */
test.use({
  hasTouch: true,
  isMobile: true,
  viewport: { width: 480, height: 800 },
});

async function authenticate(page: Page) {
  await openReturningWorkspace(page);
  await expect(page.getByRole("status", { name: "Connected" })).toBeVisible({
    timeout: 10_000,
  });
  await page.keyboard.press("Escape");
  // Terminal creation goes over the mux; wait for it, not just the UI shell.
  await expect(page.getByRole("status")).toHaveAttribute(
    "aria-label",
    "Connected",
    { timeout: 15_000 },
  );
  await page.waitForTimeout(500);
}

/** Live terminal count from the status bar's `{count}T` badge. */
async function terminalCount(page: Page) {
  const text = await page.locator('button[title="Menu"]').first().innerText();
  const match = /(\d+)T/.exec(text);
  if (!match) throw new Error(`no terminal count in ${JSON.stringify(text)}`);
  return Number(match[1]);
}

const focusedTerminalSelector =
  '[data-yas-pane-focused="true"] textarea[aria-label="Terminal input"]:not([readonly])';

function focusedTerminalInput(page: Page) {
  return page.locator(focusedTerminalSelector).first();
}

async function newTerminal(page: Page) {
  const before = await terminalCount(page);
  const button = page.getByRole("button", { name: "New terminal" }).first();
  if (await button.isVisible()) {
    await button.click();
  } else {
    await page.keyboard.press("Control+b");
    await page.keyboard.press("Enter");
  }
  await expect
    .poll(() => terminalCount(page), { timeout: 10_000 })
    .toBe(before + 1);
  await expect(page.locator("canvas").first()).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(300);
}

test("keyboard rises only from the toggle and the key line tracks it", async ({
  page,
  context,
}) => {
  await authenticate(page);
  await newTerminal(page);

  const input = focusedTerminalInput(page);
  const keyLine = page.getByRole("button", { name: "Esc" });

  // A terminal on a touch device suppresses the IME from the start.
  await expect(input).toHaveAttribute("inputmode", "none");

  // Tapping the terminal takes focus — for hardware keys and scrollback —
  // but keeps the IME suppressed and raises no key line.
  await page.locator(".yas-scroll-surface").first().tap();
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute("inputmode", "none");
  await expect(keyLine).toHaveCount(0);

  // The status-bar toggle is the one thing that clears the suppression.
  await page.getByTitle("Show keyboard").tap();
  await expect(input).not.toHaveAttribute("inputmode", "none");
  // Intent alone does not show the key line; the keyboard has not risen.
  await expect(keyLine).toHaveCount(0);

  // The keyboard rising = the visual viewport shrinking under a constant
  // width.  The key line appears with it.
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 480,
    height: 500,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await expect(keyLine).toBeVisible();

  // Extra keys travel through the terminal's keyboard path, where cursor
  // application mode and one-shot modifiers are encoded. Raw workspace bytes
  // bypassed that state and made the row fail inside TUIs.
  await page.evaluate((selector) => {
    const input = document.querySelector<HTMLTextAreaElement>(selector);
    if (!input) throw new Error("no terminal input");
    const log: string[] = [];
    (
      window as unknown as { __terminalExtraKeys: string[] }
    ).__terminalExtraKeys = log;
    for (const type of ["keydown", "keyup"] as const) {
      input.addEventListener(type, (event) => {
        log.push(`${type}:${event.key}:${event.code}`);
      });
    }
  }, focusedTerminalSelector);
  await page.getByRole("button", { name: "↑", exact: true }).tap();
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __terminalExtraKeys: string[] })
          .__terminalExtraKeys,
    ),
  ).toEqual(["keydown:ArrowUp:ArrowUp", "keyup:ArrowUp:ArrowUp"]);

  // iPad's software keyboard can deliver text only through beforeinput. The
  // toolbar's Ctrl state must still reach the workspace prefix before the
  // terminal turns Ctrl+B into a byte for the remote process.
  await page.getByRole("button", { name: "Ctrl", exact: true }).tap();
  const typeSoftKey = (key: string) =>
    input.evaluate((element, data) => {
      const event = new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data,
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    }, key);
  expect(await typeSoftKey("b")).toBe(true);
  expect(await typeSoftKey("k")).toBe(true);
  await expect(page.locator('div[role="dialog"]')).toBeVisible();
  await page.keyboard.press("Escape");

  // Reducing the keyboard removes the key line immediately, expires the
  // toggle's intent, and re-arms the suppression.
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 480,
    height: 800,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await expect(keyLine).toHaveCount(0);
  await expect(page.getByTitle("Show keyboard")).toBeVisible();
  await expect(input).toHaveAttribute("inputmode", "none");
});

/**
 * With a hardware keyboard attached, iPadOS can park its small shortcut bar
 * over the visual viewport instead of raising the full software keyboard.
 * It is still keyboard UI: the status button must report it as open and take
 * the hide branch, or every tap just retries the unavailable full keyboard.
 */
test("the iPadOS shortcut bar counts as an open keyboard", async ({ page }) => {
  // Let the workspace finish mounting before installing the viewport/focus
  // fixture, so initialization cannot reset keyboard intent during the test.
  await authenticate(page);
  await expect(page.getByTitle("Show keyboard")).toBeVisible();
  await page.evaluate(() => {
    const input = document.createElement("textarea");
    input.setAttribute("aria-label", "Terminal input");
    input.dataset.testid = "shortcut-bar-terminal-input";
    input.name = "yas-e2e-shortcut-bar-input";
    input.tabIndex = 0;
    Object.assign(input.style, {
      position: "fixed",
      top: "0",
      left: "0",
      width: "1px",
      height: "1px",
    });
    // Keep the fixture outside Solid-owned DOM so a workspace reconciliation
    // cannot remove it while the keyboard state changes.
    document.body.append(input);
    input.focus();
  });

  const input = page.getByTestId("shortcut-bar-terminal-input");
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute("inputmode", "none");

  // Unlike a window resize, the shortcut bar changes visualViewport.height
  // while the layout viewport stays put.  Reproduce its roughly 55px band.
  await page.evaluate(() => {
    const vv = window.visualViewport!;
    const fullHeight = vv.height;
    Object.defineProperty(vv, "height", { get: () => fullHeight - 55 });
    vv.dispatchEvent(new Event("resize"));
  });

  // Reality latches intent even though the bar appeared outside the toggle.
  await expect(page.getByTitle("Hide keyboard")).toBeVisible();
  await expect(page.getByTitle("Escape")).toBeVisible();
  await expect(input).not.toHaveAttribute("inputmode", "none");

  // The button now dismisses the input panel instead of retrying "show".
  // Chromium focuses buttons during a synthetic touch tap, unlike iPadOS.
  // Dispatch the iPadOS click shape so the terminal remains the active input
  // until the hide handler deliberately blurs it.
  await page.getByTitle("Hide keyboard").dispatchEvent("click");
  await expect(page.getByTitle("Show keyboard")).toBeVisible();
  await expect(input).not.toBeFocused();
  await expect(input).toHaveAttribute("inputmode", "none");
  await expect(page.getByTitle("Escape")).toHaveCount(0);
});

/**
 * A tap on the toggle means "put the keyboard away" only when a keyboard is
 * genuinely up.  When the IME refused the focus transition — iPadOS with the
 * textarea already focused, or a tap landing while the last keyboard was
 * still draining — intent stays lit over a keyboard that never rose, and the
 * next tap is the user asking again, not asking to hide.  Taking the hide
 * branch there is exactly backwards: it made a missed raise cost extra taps.
 */
test("a tap while the keyboard failed to rise retries instead of hiding", async ({
  page,
  context,
}) => {
  await authenticate(page);
  await newTerminal(page);

  const input = focusedTerminalInput(page);
  const keyLine = page.getByRole("button", { name: "Esc" });

  // Intent lights, but no keyboard ever rises (no viewport shrink) — the
  // icon keeps offering the keyboard rather than claiming one is up.
  await page.getByTitle("Show keyboard").tap();
  await expect(input).not.toHaveAttribute("inputmode", "none");
  await expect(page.getByTitle("Show keyboard")).toBeVisible();
  await expect(page.getByTitle("Hide keyboard")).toHaveCount(0);

  // The next tap retries the raise: intent stays lit and focus is
  // re-asserted, instead of the old hide branch re-arming the suppression.
  await page.getByTitle("Show keyboard").tap();
  await expect(input).not.toHaveAttribute("inputmode", "none");
  await expect(input).toBeFocused();

  // The canvas height follows the server's grid. The pane alone can grow
  // back to full height while a TUI's footer stays at the keyboard height.
  const canvas = input.locator("..").locator("canvas");
  await expect(canvas).toHaveAttribute("height", /^\d+$/);
  const gridHeight = () => canvas.evaluate((el) => el.clientHeight);
  const fullHeight = await gridHeight();

  // And the retried intent still tracks a keyboard that does rise.
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 480,
    height: 500,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await expect(keyLine).toBeVisible();
  await expect(page.getByTitle("Hide keyboard")).toBeVisible();
  await expect.poll(gridHeight).toBeLessThan(fullHeight);

  // A tap with the keyboard genuinely up still puts it away.
  await page.getByTitle("Hide keyboard").tap();
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 480,
    height: 800,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await expect(keyLine).toHaveCount(0);
  await expect(input).toHaveAttribute("inputmode", "none");
  await expect.poll(gridHeight).toBe(fullHeight);
});

/**
 * iOS does not merely shrink the visual viewport when the software keyboard
 * rises — it also pans it (offsetTop > 0) to keep the focused input visible.
 * The app pins <main> to the visible band. It previously used a transform,
 * making it the containing block for position:fixed: an overlay rendered
 * inside <main> added its own band offset on top and landed off-screen.
 * Chrome's metrics override cannot pan the visual viewport, so the test stubs
 * window.visualViewport to reproduce the iOS reading exactly.
 */
test("the switcher stays in view when the keyboard pans the visual viewport", async ({
  page,
}) => {
  await authenticate(page);
  await newTerminal(page);

  // Intent lit and a terminal input holding focus, as with a real keyboard.
  await page.getByTitle("Show keyboard").tap();

  // The iOS reading with a keyboard up: height shrunk by 300, panned by 150.
  // Shadow the getters on the real visualViewport — the app attached its
  // listeners to it at mount, so replacing the object would miss them.
  await page.evaluate(() => {
    const vv = window.visualViewport!;
    Object.defineProperty(vv, "height", { get: () => 500 });
    Object.defineProperty(vv, "offsetTop", { get: () => 150 });
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
  });

  // The app believes a keyboard occludes 300px: the key line shows and
  // <main> pins to the band.
  await expect(page.getByRole("button", { name: "Esc" })).toBeVisible();

  await openSwitcher(page);
  const dialog = page.locator('div[role="dialog"]');
  await expect(dialog).toBeVisible({ timeout: 5_000 });

  // The dialog must cover the visible band [150, 650] in page coordinates —
  // not sit under it. Before the portal fix it rendered at [300, 800].
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(148);
  expect(box!.y).toBeLessThanOrEqual(152);
  expect(box!.y + box!.height).toBeLessThanOrEqual(652);
});

test("keyboard panning keeps the terminal input aligned with the visible cursor", async ({
  page,
}) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await authenticate(page);
  await newTerminal(page);

  const input = focusedTerminalInput(page);
  await input.focus();
  // Put the prompt on the last row, where an extra viewport offset would
  // move the hidden keyboard caret below the keyboard's visible band.
  await page.keyboard.type("seq 1 100");
  await page.keyboard.press("Enter");
  const cursorGap = () =>
    input.evaluate((input) => {
      const canvas = input.parentElement!.querySelector("canvas")!;
      return (
        canvas.getBoundingClientRect().bottom -
        input.getBoundingClientRect().bottom
      );
    });
  await expect.poll(cursorGap).toBeGreaterThanOrEqual(-1);
  await expect.poll(cursorGap).toBeLessThanOrEqual(1);
  await page.getByTitle("Show keyboard").tap();

  await page.evaluate(() => {
    const vv = window.visualViewport!;
    Object.defineProperty(vv, "height", { configurable: true, get: () => 600 });
    Object.defineProperty(vv, "offsetTop", {
      configurable: true,
      get: () => 150,
    });
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
  });
  await expect(page.getByTitle("Escape")).toBeVisible();
  await expect
    .poll(() =>
      input.evaluate((input) => {
        const canvas = input
          .parentElement!.querySelector("canvas")!
          .getBoundingClientRect();
        const caret = input.getBoundingClientRect();
        return {
          aligned: Math.abs(canvas.bottom - caret.bottom) <= 1,
          visible: caret.top >= 150 && caret.bottom <= 750,
        };
      }),
    )
    .toEqual({ aligned: true, visible: true });
  // Exercise the browser's reveal path, including delayed keyboard reveal.
  // The native scrollback overlay is a sibling: moving an ancestor instead
  // strands the text where scrolling the terminal cannot bring it back.
  const canvas = input.locator("..").locator("canvas");
  const before = await canvas.boundingBox();
  await input.evaluate((element) => element.scrollIntoView());
  expect(await canvas.boundingBox()).toEqual(before);
  expect(
    await input.evaluate((element) => {
      for (
        let ancestor = element.parentElement;
        ancestor;
        ancestor = ancestor.parentElement
      ) {
        if (ancestor.scrollTop !== 0) return false;
      }
      return true;
    }),
  ).toBe(true);
});

test("key-line taps cancel the touch so the keyboard stays up", async ({
  page,
  context,
}) => {
  await authenticate(page);
  await newTerminal(page);

  const input = focusedTerminalInput(page);
  const keyLine = page.getByRole("button", { name: "Esc" });

  await page.getByTitle("Show keyboard").tap();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 480,
    height: 500,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await expect(keyLine).toBeVisible();

  // iPadOS blurs the focused terminal textarea when a tap lands on a
  // non-editable element, and cancelling pointerdown does not stop it — the
  // touchstart itself has to be cancelled or the software keyboard drops on
  // every key-line tap.  Watch for the cancellation at document level, where
  // it is visible once the button's own listener has run.
  await page.evaluate((selector) => {
    const state = window as unknown as {
      __touchCancelled?: boolean;
      __toolbarExtraKeys: string[];
    };
    state.__touchCancelled = undefined;
    state.__toolbarExtraKeys = [];
    document.addEventListener("touchstart", (e) => {
      state.__touchCancelled = e.defaultPrevented;
    });
    const input = document.querySelector<HTMLTextAreaElement>(selector);
    if (!input) throw new Error("no terminal input");
    for (const type of ["keydown", "keyup"] as const) {
      input.addEventListener(type, (event) => {
        state.__toolbarExtraKeys.push(`${type}:${event.key}:${event.code}`);
      });
    }
  }, focusedTerminalSelector);
  const touchCancelled = () =>
    page.evaluate(
      () =>
        (window as unknown as { __touchCancelled?: boolean }).__touchCancelled,
    );

  // Ctrl is one-shot and the terminal's earlier key listener consumes the
  // following modified key before this probe. Exercise the arrow first, then
  // leave Ctrl last: modifier activation itself is covered by touch cancel.
  for (const name of ["Esc", "←", "Ctrl"]) {
    await page.getByRole("button", { name, exact: true }).tap();
    expect(await touchCancelled()).toBe(true);
  }
  // A touch activates each key exactly once, and releasing the arrow stops its
  // repeat timer before the 300ms hold threshold.
  await page.waitForTimeout(400);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __toolbarExtraKeys: string[] })
          .__toolbarExtraKeys,
    ),
  ).toEqual([
    "keydown:Escape:Escape",
    "keyup:Escape:Escape",
    "keydown:ArrowLeft:ArrowLeft",
    "keyup:ArrowLeft:ArrowLeft",
  ]);

  // Focus never left the terminal and the key line is still up.
  await expect(input).toBeFocused();
  await expect(keyLine).toBeVisible();

  // Paste keeps focus too, then authorizes its clipboard read directly in
  // touchend without relying on the later compatibility click.
  await page.getByRole("button", { name: "Paste" }).tap();
  expect(await touchCancelled()).toBe(true);
});

/**
 * Surface panes must not override the icon: a canvas is not editable, so an
 * IME dismisses over it — which used to expire the toggle's intent.  Focus
 * landing on a surface canvas has to reach the surface's hidden IME textarea
 * (which routes keys into the surface) instead, and that textarea carries the
 * same inputmode="none" suppression while the keyboard is not wanted.
 *
 * YasSurfaceCanvas now performs that handoff itself, on every platform, so
 * that a composition can start at all.  What this test covers is the
 * Workspace-level redirect behind it: a capture-phase net for any canvas in a
 * pane, which is what a synthetic one exercises.  A real surface needs a
 * Wayland client this stack does not run, so the test plants the DOM shape
 * YasSurfaceCanvas.attach() produces — a tabindex=0 canvas with a labeled
 * textarea beside it — and holds the Workspace policy to it on its own.
 */
test("the icon's keyboard survives focus landing on a surface canvas", async ({
  page,
  context,
}) => {
  await authenticate(page);
  await newTerminal(page);

  await page.evaluate(() => {
    const pane =
      document.querySelector<HTMLElement>('[data-yas-pane-focused="true"]') ??
      document.querySelector<HTMLElement>(
        '[data-yas-workspace-focus-owner="main"]',
      );
    if (!pane) throw new Error("no focused pane");
    for (const input of pane.querySelectorAll<HTMLTextAreaElement>(
      'textarea[aria-label="Terminal input"][tabindex]:not([readonly])',
    )) {
      input.readOnly = true;
    }
    const holder = document.createElement("div");
    const ta = document.createElement("textarea");
    ta.setAttribute("aria-label", "Surface input");
    ta.tabIndex = -1;
    const canvas = document.createElement("canvas");
    canvas.tabIndex = 0;
    canvas.dataset.testid = "fake-surface-canvas";
    canvas.style.width = "60px";
    canvas.style.height = "60px";
    holder.append(ta, canvas);
    pane.prepend(holder);
  });
  const surfaceInput = page.locator('textarea[aria-label="Surface input"]');
  const surfaceCanvas = page.getByTestId("fake-surface-canvas");

  // While the keyboard is not wanted, the surface textarea is suppressed
  // exactly like a terminal's (the MutationObserver stamps it on mount),
  // and tapping the surface parks focus on the canvas — hardware keys and
  // pointer input want it there, and nothing must shove an IME up.
  await expect(surfaceInput).toHaveAttribute("inputmode", "none");
  await surfaceCanvas.tap();
  await expect(surfaceCanvas).toBeFocused();

  // Raise the keyboard from the icon and emulate it occluding the viewport.
  await page.getByTitle("Show keyboard").tap();
  await expect(surfaceInput).not.toHaveAttribute("inputmode", "none");
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 480,
    height: 500,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await expect(page.getByRole("button", { name: "Esc" })).toBeVisible();

  // Tapping the surface focuses its canvas; the redirect must park focus on
  // the IME textarea instead, and the icon's intent must survive.
  await surfaceCanvas.tap();
  await expect(surfaceInput).toBeFocused();
  await expect(page.getByTitle("Hide keyboard")).toBeVisible();

  // The extra row belongs to the keyboard-holding input, not to the last
  // terminal session. Surface panes used to show the row while every key in
  // it was still written to a stale terminal. Observe keydown at window
  // capture: Escape is also a workspace shortcut, and its handler reconciles
  // this synthetic holder away before a target-phase listener can run.
  await page.evaluate(() => {
    const input = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Surface input"]',
    );
    if (!input) throw new Error("no surface input");
    const log: string[] = [];
    (window as unknown as { __surfaceExtraKeys: string[] }).__surfaceExtraKeys =
      log;
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.target === input) {
          log.push(`${event.key}:${event.code}`);
        }
      },
      true,
    );
  });
  // Send the ordinary key while the fake holder is still attached, then prove
  // Escape was also dispatched to that input before reconciliation removes it.
  await page.getByRole("button", { name: "/", exact: true }).tap();
  await page.getByRole("button", { name: "Esc", exact: true }).tap();
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __surfaceExtraKeys: string[] })
          .__surfaceExtraKeys,
    ),
  ).toEqual(["/:Slash", "Escape:Escape"]);
});

/**
 * iPadOS only answers a focus CHANGE: focus() on the element that already
 * holds focus is a no-op, and blur+focus within one tap nets to zero — no
 * keyboard.  (The tell on device: switching panes raised the keyboard,
 * because that lands focus on a different element.)  The show path
 * therefore hops focus through a neutral host textarea when the target
 * already holds focus, then hands focus back.  navigator.platform is
 * stubbed to take the iOS branch under Chromium.
 */
test("iOS keeps the keyboard host focused during streaming until the keyboard rises", async ({
  page,
  context,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { get: () => "iPad" });
  });
  await authenticate(page);
  await newTerminal(page);

  const input = focusedTerminalInput(page);
  // The pane-focus effect has the terminal input holding focus from the
  // start — the case a plain focus() cannot raise a keyboard from.
  await expect(input).toBeFocused();

  // Keep frames arriving while the keyboard takes longer than the 300ms
  // blur keep-alive to rise. The keep-alive must not cut the focus hop short.
  await page.keyboard.type(
    'for i in $(seq 1 300); do printf "streaming %s\\n" "$i"; sleep 0.01; done',
  );
  await page.keyboard.press("Enter");

  await page.getByTitle("Show keyboard").tap();
  const host = page.locator('textarea[aria-label="Keyboard host"]');
  await expect(host).toBeFocused();
  // Record even a transient early handoff: a later assertion on focus alone
  // could miss the transition that made WebKit abandon the keyboard request.
  const prematureBlur = await host.evaluate(
    (el) =>
      new Promise<boolean>((resolve) => {
        let blurred = false;
        const onBlur = () => (blurred = true);
        el.addEventListener("blur", onBlur);
        setTimeout(() => {
          el.removeEventListener("blur", onBlur);
          resolve(blurred);
        }, 400);
      }),
  );
  expect(prematureBlur).toBe(false);
  await expect(host).toBeFocused();

  // ...and the handback is driven by the keyboard actually rising, not a
  // fixed delay: emulate the occlusion now and focus must return to the
  // real target well ahead of the 600ms fallback.
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 480,
    height: 500,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await expect(input).toBeFocused({ timeout: 550 });
  await expect(input).not.toHaveAttribute("inputmode", "none");
  await expect(page.getByRole("button", { name: "Esc" })).toBeVisible();
  await page.keyboard.press("Control+c");
});
