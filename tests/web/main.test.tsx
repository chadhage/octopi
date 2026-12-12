import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("react-dom/client", () => ({ createRoot: vi.fn(() => ({ render: vi.fn() })) }));
vi.mock("../../src/client/App.tsx", () => ({ App: () => null }));
beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); document.body.innerHTML = '<div id="root"></div>'; });

it("bootstraps the application root and rejects a missing mount element explicitly", async () => {
  vi.stubEnv("PROD", false);
  await import("../../src/client/main.tsx");
  expect(createRoot).toHaveBeenCalledWith(document.getElementById("root"));
  document.body.replaceChildren(); vi.resetModules();
  await expect(import("../../src/client/main.tsx")).rejects.toThrow("Application root is missing.");
});

it("skips offline registration outside production or when the browser lacks service workers", async () => {
  const register = vi.fn(async () => {});
  vi.stubGlobal("navigator", { serviceWorker: { register } }); vi.stubEnv("PROD", false);
  await import("../../src/client/main.tsx");
  expect(register).not.toHaveBeenCalled();
  vi.resetModules(); vi.stubEnv("PROD", true); vi.stubGlobal("navigator", {});
  await import("../../src/client/main.tsx");
  expect(register).not.toHaveBeenCalled();
});

it.each([false, true])("registers the production worker and reports registration failure=%s", async (fails) => {
  const problem = new Error("Fixture registration failed");
  const register = vi.fn(async () => { if (fails) throw problem; });
  vi.stubGlobal("navigator", { serviceWorker: { register } }); vi.stubEnv("PROD", true);
  const events = vi.spyOn(window, "addEventListener");
  const report = vi.spyOn(console, "error").mockImplementation(() => {});
  await import("../../src/client/main.tsx");
  const listener = events.mock.calls.find(([type]) => type === "load")?.[1];
  if (typeof listener !== "function") throw new Error("Production worker load handler was not registered");
  window.removeEventListener("load", listener);
  listener.call(window, new Event("load"));
  await Promise.resolve();
  expect(register).toHaveBeenCalledWith("/sw.js");
  if (fails) expect(report).toHaveBeenCalledWith("Octopi offline shell registration failed:", problem);
  else expect(report).not.toHaveBeenCalled();
});
