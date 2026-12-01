import { expect, test } from "@playwright/test";
import { openFreshWorkspace } from "./workspace-auth";

test("opens the workspace over WebSocket when the WebTransport handshake fails", async ({
  page,
}) => {
  await page.route("**/edge-transport.json", (route) =>
    route.fulfill({ json: { webTransport: { port: 4433 } } }),
  );
  await page.addInitScript(() => {
    Object.assign(window, {
      WebTransport: class {
        constructor() {
          performance.mark("edge-handshake-attempt");
        }
        ready = Promise.reject(new Error("Opening handshake failed."));
        closed = Promise.reject(new Error("Opening handshake failed."));
        close() {}
      },
    });
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const sockets: string[] = [];
  page.on("websocket", (ws) => sockets.push(new URL(ws.url()).pathname));
  await openFreshWorkspace(page);
  await expect(page.getByRole("status", { name: "Connected" })).toBeVisible();
  expect(sockets).toContain("/edge");
  expect(
    await page.evaluate(
      () => performance.getEntriesByName("edge-handshake-attempt").length,
    ),
  ).toBe(1);
  expect(errors).toEqual([]);
});

test("opens the workspace when transport discovery never responds", async ({
  page,
}) => {
  await page.route("**/edge-transport.json", () => {});
  await openFreshWorkspace(page);
  await expect(page.getByRole("status", { name: "Connected" })).toBeVisible();
});
