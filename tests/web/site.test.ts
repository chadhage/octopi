import { readFileSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { fireEvent } from "@testing-library/dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const markup = readFileSync(new FileURL("../../docs/index.html", import.meta.url), "utf8");
let documentListeners: Parameters<Document["addEventListener"]>[] = [];
beforeEach(() => { vi.resetModules(); });
afterEach(() => {
  for (const [type, listener, options] of documentListeners) {
    document.removeEventListener(type, listener, options);
  }
  documentListeners = [];
  document.body.replaceChildren();
});

it.each([
  { query: "?clawpilotTheme=dark", os: false, expected: "dark" },
  { query: "?clawpilotTheme=light", os: true, expected: "light" },
  { query: "", os: true, expected: "dark" },
  { query: "", os: false, expected: "light" },
])("loads the initial $expected theme from '$query' and OS=$os", async ({ query, os, expected }) => {
  window.history.replaceState(null, "", `/octopi/${query}`);
  const media = vi.fn(() => ({ matches: os }));
  vi.stubGlobal("matchMedia", media);
  await import("../../docs/theme.js");
  expect(document.documentElement).toHaveAttribute("data-theme", expected);
  if (query) expect(media).not.toHaveBeenCalled();
});

async function loadSite(observer = true) {
  document.body.innerHTML = new DOMParser().parseFromString(markup, "text/html").body.innerHTML;
  window.history.replaceState(null, "", "/octopi/?fixture=keep#why");
  const changes: ((event: { matches: boolean }) => void)[] = [];
  vi.stubGlobal("matchMedia", vi.fn(() => ({
    addEventListener(_type: string, handler: (event: { matches: boolean }) => void) { changes.push(handler); },
  })));
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  let observeEntries: ((entries: { isIntersecting: boolean; target: Element }[]) => void) | undefined;
  const observed: Element[] = [];
  if (observer) vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: NonNullable<typeof observeEntries>) { observeEntries = callback; }
    observe(element: Element) { observed.push(element); }
  });
  const listeners = vi.spyOn(document, "addEventListener");
  await import("../../docs/site.js");
  documentListeners = listeners.mock.calls;
  const button = (selector: string) => {
    const element = document.querySelector(selector);
    if (!(element instanceof HTMLButtonElement)) throw new Error(`Missing microsite button: ${selector}`);
    return element;
  };
  return { changes, writeText, observed, observeEntries, theme: button("[data-theme-toggle]"), menu: button("[data-menu-toggle]"), copy: button("[data-copy-setup]") };
}

it("keeps theme URLs, mobile navigation, escape focus, and scroll navigation synchronized", async () => {
  const site = await loadSite();
  fireEvent.click(site.theme);
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(window.location.search).toContain("fixture=keep");
  expect(window.location.search).toContain("clawpilotTheme=light");
  expect(site.theme).toHaveAccessibleName("Switch to dark theme");
  fireEvent.click(site.theme);
  expect(document.documentElement.dataset.theme).toBe("dark");
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.click(site.menu);
  expect(site.menu).toHaveAttribute("aria-expanded", "true");
  fireEvent.keyDown(document, { key: "a" });
  expect(site.menu).toHaveAttribute("aria-expanded", "true");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(site.menu).toHaveFocus();
  expect(site.menu).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(site.menu); fireEvent.click(site.menu);
  expect(site.menu).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(site.menu);
  const navigation = document.getElementById("primary-navigation"); expect(navigation).not.toBeNull();
  const link = navigation?.querySelector("a"); if (!link) throw new Error("Missing section navigation");
  link.addEventListener("click", (event) => event.preventDefault(), { once: true });
  fireEvent.click(link);
  expect(site.menu).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(site.menu);
  site.changes[0]?.({ matches: false });
  expect(site.menu).toHaveAttribute("aria-expanded", "true");
  site.changes[0]?.({ matches: true });
  expect(site.menu).toHaveAttribute("aria-expanded", "false");
  expect(site.observed).toHaveLength(6);
  const section = document.getElementById("what"); if (!section) throw new Error("Missing what section");
  site.observeEntries?.([{ isIntersecting: false, target: section }, { isIntersecting: true, target: section }]);
  expect(navigation?.querySelector('a[href="#what"]')).toHaveAttribute("aria-current", "location");
  expect(navigation?.querySelectorAll('[aria-current="location"]')).toHaveLength(1);
});

it("copies actual setup commands, restores the label, and gives usable failure guidance without an observer", async () => {
  vi.useFakeTimers();
  const site = await loadSite(false);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  fireEvent.click(site.copy);
  expect(site.copy).toBeDisabled();
  await Promise.resolve();
  expect(site.writeText).toHaveBeenCalledWith(document.getElementById("setup-commands")?.textContent?.trim());
  expect(document.querySelector("[data-copy-label]")).toHaveTextContent("Copied");
  expect(site.copy).toBeEnabled();
  vi.advanceTimersByTime(3_000);
  expect(document.querySelector("[data-copy-label]")).toHaveTextContent("Copy commands");
  const denied = new Error("Clipboard permission denied");
  site.writeText.mockRejectedValueOnce(denied);
  fireEvent.click(site.copy);
  await Promise.resolve();
  expect(document.getElementById("copy-feedback")).toHaveTextContent("copy them manually");
  expect(site.copy).toBeEnabled();
  expect(warning).toHaveBeenCalledWith("Could not copy the Octopi setup commands.", denied);
});

it("keeps the microsite setup commands in sync with the README and starts only after configuration", () => {
  const page = new DOMParser().parseFromString(markup, "text/html");
  const readme = readFileSync(new FileURL("../../README.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const quickStart = readme.split("## Quick start")[1]?.split("### 2. Create a local sign-in")[0];
  const blocks = [...(quickStart ?? "").matchAll(/```powershell\n([\s\S]+?)\n```/g)].map(([, commands]) => commands);
  const setup = page.querySelector("#setup-commands")?.textContent?.trim();
  const start = page.querySelector("#start-command")?.textContent?.trim();
  expect(setup).toContain("Copy-Item .env.platform.example .env.platform");
  expect(setup).not.toContain("start.ps1");
  expect(start).toContain("-EnvironmentFile .env.platform");
  expect([setup, start]).toEqual(blocks);
});
