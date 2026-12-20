import { createServer } from "node:http";
import type { Server } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, expect } from "@playwright/test";

let server: Server, siteUrl: string;
test.beforeAll(async () => {
  const assets = new Map(await Promise.all([
    ["/octopi/", "index.html", "text/html; charset=utf-8"],
    ["/octopi/theme.js", "theme.js", "text/javascript; charset=utf-8"],
    ["/octopi/site.js", "site.js", "text/javascript; charset=utf-8"],
  ].map(async ([route, file, contentType]) => {
    if (!route || !file || !contentType) throw new Error("Incomplete microsite asset fixture");
    return [route, { body: await readFile(resolve("docs", file)), contentType }] as const;
  })));
  server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const asset = assets.get(url.pathname);
    if (!asset) { response.writeHead(404).end("Not found"); return; }
    response.writeHead(200, { "Content-Type": asset.contentType, "Content-Length": asset.body.length }).end(asset.body);
  });
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); ready(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Microsite fixture has no TCP address");
  siteUrl = `http://127.0.0.1:${address.port}/octopi/`;
  expect((await fetch(siteUrl)).status).toBe(200);
});
test.afterAll(async () => {
  if (server?.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

test("the public guide loads its real relative scripts, six sections, theme controls, and copy feedback", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      async writeText(value: string) { document.documentElement.dataset.copiedText = value; },
    } });
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(siteUrl);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("main .section[id]")).toHaveCount(6);
  await expect(page.locator('script[src="./theme.js"]')).toHaveCount(1);
  await expect(page.locator('script[src="./site.js"]')).toHaveCount(1);
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  expect(new URL(page.url()).searchParams.get("clawpilotTheme")).toBe("light");
  expect(new URL(page.url()).pathname).toBe("/octopi/");
  await page.locator("[data-copy-setup]").click();
  await expect(page.locator("[data-copy-label]")).toHaveText("Copied");
  expect(await page.locator("html").getAttribute("data-copied-text")).toBe((await page.locator("#setup-commands").textContent())?.trim());
  expect(errors).toEqual([]);
});

test("the phone layout respects explicit theme, closes navigation on Escape/link/resize, and does not overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(`${siteUrl}?clawpilotTheme=light`);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const menu = page.getByRole("button", { name: "Toggle navigation" });
  await menu.click(); await expect(menu).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await expect(menu).toBeFocused();
  await menu.click();
  await page.getByRole("navigation", { name: "Primary navigation" }).getByRole("link", { name: "Architecture", exact: true }).click();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  expect(new URL(page.url()).hash).toBe("#what");
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth }));
  expect(size.content).toBeLessThanOrEqual(size.viewport + 1);
  await menu.click();
  await page.setViewportSize({ width: 1_024, height: 768 });
  await expect(page.locator("[data-menu-toggle]")).toHaveAttribute("aria-expanded", "false");
});
