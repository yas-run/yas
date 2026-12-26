import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type WebSocket } from "@playwright/test";
import { createTerminal, openFreshWorkspace } from "./workspace-auth";
import { closeAllTerminals, yas } from "./yas-cli";

test.beforeEach(closeAllTerminals);
test.afterAll(closeAllTerminals);

test("dropping a large commit into a terminal keeps the connection live", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const repo = testInfo.outputPath("repo");
  // Cross both the record budget and the byte budget within one file.
  const rowCount = 36_000;
  const longLine = "x".repeat(5 * 1024 * 1024);
  const subject = "Expand a text file";
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  execFileSync("git", ["init", "-q", repo]);
  git("config", "user.name", "YAS");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(repo, "lines.txt"), "Original\n");
  writeFileSync(join(repo, "deleted.txt"), "Removed file\n");
  git("add", "lines.txt", "deleted.txt");
  git("commit", "-qm", "Base");
  git("rm", "-q", "deleted.txt");
  writeFileSync(join(repo, "data.bin"), Uint8Array.of(0, 1, 2));
  writeFileSync(join(repo, "empty.txt"), "");
  writeFileSync(
    join(repo, "lines.txt"),
    "First patch line\n" +
      `start>${longLine}<end\n` +
      ("x".repeat(260) + "\n").repeat(rowCount - 3) +
      "Final patch line\n",
  );
  git("add", "data.bin", "empty.txt", "lines.txt");
  git("commit", "-qm", subject);
  yas("terminal", "start", "--cwd", repo);

  const sockets: WebSocket[] = [];
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname === "/edge") sockets.push(socket);
  });
  await openFreshWorkspace(page);
  // The extension offer can move the source row between mouse down and drag.
  await page.addStyleTag({
    content: ".yas-extensions[data-offer] { display: none !important }",
  });
  await expect(page.getByRole("status", { name: "Connected" })).toBeVisible();
  const panes = page.locator("[data-yas-pane-id]");
  const terminal = panes.locator("canvas");
  await expect(terminal).toBeVisible();
  await page.locator('[data-status-tool="dock"]').click();
  const commit = page
    .locator('[draggable="true"]')
    .filter({ hasText: subject });
  await expect(commit).toBeVisible();

  const socket = sockets[sockets.length - 1];
  await commit.dragTo(panes);
  // A center drop groups the terminal and commit as tabs. The patch crosses
  // the 4096-record limit in the middle of a file and must render it once.
  await expect(terminal).toBeHidden();
  const header = panes.getByTitle("lines.txt", { exact: true });
  await expect(header).toHaveCount(1);
  await expect(header).toContainText(`${rowCount} rows`);
  const patch = panes.locator("[data-patch]");
  // A replacement must show both sides of the aligned row.
  await expect(patch.getByText("Original", { exact: true })).toBeVisible();
  await expect(panes.getByTitle("deleted.txt", { exact: true })).toBeVisible();
  await expect(panes.getByTitle("data.bin", { exact: true })).toContainText(
    "Binary file",
  );
  await expect(panes.getByTitle("empty.txt", { exact: true })).toContainText(
    "No text changes",
  );
  await expect(
    patch.getByText("First patch line", { exact: true }),
  ).toBeVisible();
  // Read the assembled text without copying five MiB out of the browser.
  expect(
    await patch.evaluate(
      (node, length) =>
        node.textContent!.includes(`start>${"x".repeat(length)}<end`),
      longLine.length,
    ),
  ).toBe(true);
  await patch.evaluate((node) => {
    const scroll = node.parentElement!;
    scroll.scrollTop = scroll.scrollHeight;
  });
  const last = patch.getByText("Final patch line", { exact: true });
  await expect(last).toBeInViewport();
  await expect(header).toBeInViewport();
  // Reflow changes the heights of the wrapped rows above the viewport.
  // Switching modes at the bottom must keep the last row in view.
  await page.getByTitle("Switch to side-by-side diff").click();
  await expect(page.getByTitle("Switch to unified diff")).toBeVisible();
  await expect(last).toBeInViewport();
  await expect(header).toBeInViewport();
  await header.click();
  await expect(last).toHaveCount(0);
  await header.click();
  await expect(
    patch.getByText("First patch line", { exact: true }),
  ).toBeVisible();
  await patch.evaluate((node) => {
    const scroll = node.parentElement!;
    scroll.scrollTop = scroll.scrollHeight;
  });
  await expect(last).toBeInViewport();
  await expect(
    patch.getByText(String(rowCount), { exact: true }),
  ).toBeVisible();

  // Unregister the commit from the shared tab list and require another
  // server round trip on the original connection.
  await page.keyboard.press("Control+b");
  await page.keyboard.press("x");
  await expect(terminal).toBeVisible();
  await createTerminal(page);
  await expect(terminal).toHaveCount(2);
  expect(socket.isClosed()).toBe(false);
  expect(sockets[sockets.length - 1]).toBe(socket);
});
