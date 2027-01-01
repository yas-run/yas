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

test("reloading keeps a background workspace closed after another tab selected it", async ({
  page,
}) => {
  await openFreshWorkspace(page);
  const tabs = (client: Page) =>
    client.getByRole("tablist", { name: "Workspaces" });
  const selected = (client: Page) =>
    tabs(client).getByRole("tab", { selected: true });
  await expect(selected(page)).toBeVisible();
  const original = await selected(page).innerText();

  // Both pages share the last selection in local storage. The original
  // page keeps its own workspace active while the second creates another.
  const peer = await page.context().newPage();
  await peer.goto("/");
  await expect(selected(peer)).toHaveText(original);
  await peer.getByRole("button", { name: "Open workspace manager" }).click();
  await peer.getByRole("button", { name: "Create workspace" }).click();
  await expect(tabs(peer).getByRole("tab")).toHaveCount(2);
  const created = await tabs(peer).getByRole("tab").last().innerText();
  expect(created).not.toBe(original);
  await expect(selected(peer)).toHaveText(created);
  await peer.close();

  await expect(tabs(page).getByRole("tab")).toHaveCount(2);
  await expect(selected(page)).toHaveText(original);
  await tabs(page).getByRole("button").last().click();
  await expect(tabs(page).getByRole("tab")).toHaveCount(1);
  await page.reload();
  await expect(selected(page)).toHaveText(original);
  await expect(tabs(page).getByRole("tab")).toHaveCount(1);
});

test("history navigation without a workspace keeps the selected tab", async ({
  page,
}) => {
  await openFreshWorkspace(page);
  const bar = page.getByRole("tablist", { name: "Workspaces" });
  const tabs = bar.getByRole("tab");
  const selected = bar.getByRole("tab", { selected: true });
  await expect(selected).toBeVisible();
  await page.getByRole("button", { name: "Open workspace manager" }).click();
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(tabs).toHaveCount(2);
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  const created = await selected.innerText();
  const id = await page.evaluate(() =>
    localStorage.getItem("yas.workspaceSession"),
  );
  expect(id).toBeTruthy();
  await tabs.first().click();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  // Back opens the explicit link. Forward carries only unrelated state.
  // Wait for YAS to remove the empty field before checking the selection,
  // since the browser changes the address before it sends popstate.
  await page.evaluate((id) => {
    history.pushState(null, "", "#workspace=" + id + "&view=history");
    history.pushState(null, "", "#view=next&");
    history.back();
  }, id);
  await expect(page).toHaveURL(/#view=history$/);
  await expect(selected).toHaveText(created);
  await page.evaluate(() => history.forward());
  await expect(page).toHaveURL(/#view=next$/);
  await expect(selected).toHaveText(created);
  await page.reload();
  await expect(selected).toHaveText(created);
});

test("closing the active workspace and its neighbor keeps both closed", async ({
  page,
}) => {
  await openFreshWorkspace(page);
  const bar = page.getByRole("tablist", { name: "Workspaces" });
  const tabs = bar.getByRole("tab");
  const selected = bar.getByRole("tab", { selected: true });
  const original = await selected.innerText();
  for (const count of [2, 3]) {
    await page.getByRole("button", { name: "Open workspace manager" }).click();
    await page.getByRole("button", { name: "Create workspace" }).click();
    await expect(tabs).toHaveCount(count);
    await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  }

  // Dispatch both closes before the first device write gets its reply.
  await bar.getByRole("button").evaluateAll((buttons) => {
    (buttons[2] as HTMLElement).click();
    (buttons[1] as HTMLElement).click();
  });
  await expect(selected).toHaveText(original);
  await expect(tabs).toHaveCount(1);
  await page.reload();
  await expect(selected).toHaveText(original);
  await expect(tabs).toHaveCount(1);
});

test("a second page renders and closes a shared Manage pane", async ({
  page,
}) => {
  await openFreshWorkspace(page);
  const connected = (client: Page) =>
    client.getByRole("status", { name: "Connected" });
  const clients = (client: Page) =>
    client.locator('[data-connection-tab="clients"]');
  await expect(connected(page)).toBeVisible();
  const peer = await page.context().newPage();
  await peer.goto("/");
  await expect(connected(peer)).toBeVisible();

  // Both connections can already have a client catalogue by the time the
  // pane mounts, including on the page receiving the layout over its watch.
  await connected(page).click();
  await page
    .getByRole("button", { name: "Manage", exact: true })
    .first()
    .click();
  await expect(clients(page)).toBeVisible();
  await expect(clients(peer)).toBeVisible();
  await paneCommand(peer, "x");
  await expect(clients(peer)).toHaveCount(0);
  await expect(clients(page)).toHaveCount(0);
});

test("creating a workspace on mobile leaves the desktop terminal parked", async ({
  page,
  browser,
  baseURL,
}) => {
  await openFreshWorkspace(page);
  await expect(
    page.getByRole("status", { name: "Connected", exact: true }),
  ).toBeVisible();
  const phone = await browser.newPage({
    baseURL,
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });
  try {
    await openFreshWorkspace(phone);
    const tabs = phone
      .getByRole("tablist", { name: "Workspaces" })
      .getByRole("tab");
    await expect(tabs).toHaveCount(1);

    // The phone knows about this terminal, but does not have a view of it.
    await createTerminal(page);
    await expect(visibleTerminals(page)).toHaveCount(1);
    await expect(phone.getByTitle("Menu", { exact: true })).toContainText("1T");
    await phone.getByRole("button", { name: "Open workspace manager" }).tap();
    await phone.getByRole("button", { name: "Create workspace" }).tap();
    await expect(tabs).toHaveCount(2);
    await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
    const launcher = phone.getByRole("button", { name: /^Start with / });
    await expect(launcher).toBeVisible();
    await expect(visibleTerminals(phone)).toHaveCount(0);

    // Both clients can still edit their own workspace.
    await createTerminal(page);
    await expect(visibleTerminals(page)).toHaveCount(2);
    await phone.reload();
    await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
    await expect(launcher).toBeVisible();
    await createTerminal(phone);
    await expect(visibleTerminals(phone)).toHaveCount(1);
    await expect(visibleTerminals(page)).toHaveCount(2);
  } finally {
    await phone.close();
  }
});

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
