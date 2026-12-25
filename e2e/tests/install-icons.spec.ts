import { expect, test } from "@playwright/test";

// An installer must be able to discover and download the icons without
// starting the SPA or keeping its document alive.
test.use({ javaScriptEnabled: false });

test("YAS install icons are reachable from the initial HTML", async ({
  page,
  request,
}) => {
  await page.goto("/nested/path/");
  const origin = new URL(page.url()).origin;
  const link = (rel: string) =>
    page
      .locator(`head link[rel="${rel}"]`)
      .evaluate((el: HTMLLinkElement) => el.href);

  const manifestUrl = await link("manifest");
  const touchIcon = await link("apple-touch-icon");
  await page.close();

  expect(manifestUrl.startsWith(`${origin}/`)).toBe(true);
  const response = await request.get(manifestUrl);
  expect(response.headers()["content-type"]).toContain(
    "application/manifest+json",
  );
  const manifest = await response.json();

  async function checkIcon(url: string, size: number) {
    expect(url.startsWith(`${origin}/`)).toBe(true);
    const icon = await request.get(url);
    expect(icon.headers()["content-type"]).toContain("image/png");
    const png = await icon.body();
    expect(png.toString("ascii", 1, 4)).toBe("PNG");
    // PNG IHDR width and height.
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
  }

  await checkIcon(touchIcon, 180);
  for (const size of [192, 512, 1024]) {
    const icon = manifest.icons.find(
      (entry: { sizes: string }) => entry.sizes === `${size}x${size}`,
    );
    expect(icon.type).toBe("image/png");
    expect(icon.purpose ?? "any").toBe(size === 1024 ? "maskable" : "any");
    await checkIcon(new URL(icon.src, manifestUrl).href, size);
  }
});
