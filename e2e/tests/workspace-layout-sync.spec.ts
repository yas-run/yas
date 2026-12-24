import { expect, test, type Page } from "@playwright/test";
import { createTerminal, openFreshWorkspace } from "./workspace-auth";
import { closeAllTerminals } from "./yas-cli";

test.beforeEach(closeAllTerminals);
test.afterAll(closeAllTerminals);

function visibleTerminals(page: Page) {
  return page.locator("[data-yas-pane-id] .yas-scroll-surface:visible");
}

async function paneCommand(page: Page, key: string) {
  await page.keyboard.press("Control+b");
  await page.keyboard.press(key);
}

async function split(page: Page, peer: Page) {
  await createTerminal(page);
  await expect(visibleTerminals(page)).toHaveCount(2);
  await expect(visibleTerminals(peer)).toHaveCount(2);
}

async function park(page: Page, peer: Page) {
  await paneCommand(page, "q");
  await expect(page.locator("[data-yas-pane-id]")).toHaveCount(1);
  await expect(peer.locator("[data-yas-pane-id]")).toHaveCount(1);
  await expect(visibleTerminals(peer)).toHaveCount(1);
}

test("devices attached to one workspace share live pane changes", async ({
  page,
  browser,
  baseURL,
}) => {
  await openFreshWorkspace(page);
  await expect(page.getByRole("status", { name: "Connected" })).toBeVisible();
  const id = await page.evaluate(() =>
    localStorage.getItem("yas.workspaceSession"),
  );
  expect(id).toBeTruthy();

  // A separate browser context gets its own device ID. Join the same workspace
  // explicitly, since fresh devices otherwise create independent workspaces.
  const peer = await browser.newPage({ baseURL });
  try {
    await peer.goto(`/#workspace=${id}&psk=test-secret`);
    await expect(peer.getByRole("status", { name: "Connected" })).toBeVisible();
    expect(
      await peer.evaluate(() => localStorage.getItem("yas.workspaceSession")),
    ).toBe(id);

    // Filling the existing empty pane updates only its assignment.
    await createTerminal(page);
    await expect(visibleTerminals(page)).toHaveCount(1);
    await expect(visibleTerminals(peer)).toHaveCount(1);

    await split(page, peer);

    // Share the divider position while the two devices focus opposite panes.
    await visibleTerminals(peer).first().click({ force: true });
    await visibleTerminals(page).last().click({ force: true });
    await paneCommand(page, "Alt+ArrowLeft");
    for (const client of [page, peer]) {
      await expect
        .poll(() =>
          client
            .locator("[data-yas-pane-id]")
            .evaluateAll(
              ([left, right]) =>
                left.getBoundingClientRect().width /
                right.getBoundingClientRect().width,
            ),
        )
        .toBeLessThan(0.9);
    }
    await expect(peer.locator("[data-yas-pane-focused]")).toHaveAttribute(
      "data-yas-pane-id",
      "0",
    );

    await paneCommand(page, "z");
    await expect(visibleTerminals(page)).toHaveCount(1);
    await expect(visibleTerminals(peer)).toHaveCount(1);
    await expect(peer.locator("[data-yas-pane-id]")).toHaveCount(2);

    // Focus is local. Restore from the pane visible on the other device.
    await visibleTerminals(peer).click({ force: true });
    await paneCommand(peer, "z");
    await expect(visibleTerminals(peer)).toHaveCount(2);
    await expect(visibleTerminals(page)).toHaveCount(2);

    await park(peer, page);

    // Reopen after the other device changed the tree. The new assignment may
    // arrive before its terminal appears in the peer catalogue.
    await split(page, peer);
    await park(peer, page);
  } finally {
    await peer.close();
  }
});
