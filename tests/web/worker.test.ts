import { beforeEach, expect, it, vi } from "vitest";

beforeEach(() => { vi.resetModules(); });
type RequestData = { url: string; method: string; mode: string };
async function worker() {
  const handlers = new Map<string, (event: object) => void>();
  const cache = { addAll: vi.fn(async (_urls: string[]) => {}), put: vi.fn(async (_request: unknown, _value: Response) => {}) };
  const storage = {
    open: vi.fn(async (_name: string) => cache),
    keys: vi.fn(async () => ["octopi-shell-v0", "octopi-shell-v1", "another-application"]),
    delete: vi.fn(async (_name: string) => true),
    match: vi.fn(async (_request: unknown): Promise<Response | undefined> => undefined),
  };
  const claim = vi.fn(async () => {});
  vi.stubGlobal("self", {
    location: { origin: "http://localhost:3000" }, clients: { claim },
    addEventListener(name: string, listener: (event: object) => void) { handlers.set(name, listener); },
  });
  const fetch = vi.fn(async (_request: unknown) => basicResponse());
  vi.stubGlobal("caches", storage); vi.stubGlobal("fetch", fetch);
  await import("../../src/client/public/sw.js");
  function dispatch(type: string, request?: RequestData) {
    let task: Promise<unknown> | undefined;
    const handler = handlers.get(type); if (!handler) throw new Error(`Missing worker handler: ${type}`);
    handler({ request, waitUntil(value: Promise<unknown>) { task = value; }, respondWith(value: Promise<unknown>) { task = value; } });
    return task;
  }
  return { cache, storage, fetch, claim, dispatch };
}
function basicResponse(status = 200, type = "basic") {
  const value = new Response("Fixture shell", { status });
  Object.defineProperty(value, "type", { value: type });
  return value;
}
function request(path: string, mode = "cors", method = "GET"): RequestData {
  return { url: new URL(path, "http://localhost:3000").href, mode, method };
}

it("installs only the public shell and removes only obsolete Octopi caches", async () => {
  const sw = await worker();
  await sw.dispatch("install");
  expect(sw.cache.addAll).toHaveBeenCalledWith(["/", "/icon.svg", "/manifest.webmanifest"]);
  await sw.dispatch("activate");
  expect(sw.storage.delete).toHaveBeenCalledExactlyOnceWith("octopi-shell-v0");
  expect(sw.claim).toHaveBeenCalledOnce();
});

it("never intercepts private API traffic, writes, foreign origins, its own script, or unknown assets", async () => {
  const sw = await worker();
  for (const value of [
    request("/api/account/sessions", "navigate"), request("/api/providers"), request("/assets/app.js", "cors", "POST"),
    request("https://external.example/assets/app.js"), request("/sw.js"), request("/private-file.json"),
  ]) expect(sw.dispatch("fetch", value)).toBeUndefined();
  expect(sw.storage.match).not.toHaveBeenCalled(); expect(sw.fetch).not.toHaveBeenCalled();
  expect(sw.cache.put).not.toHaveBeenCalled();
});

it("uses fresh navigation responses, caching successful public shells but not server failures", async () => {
  const sw = await worker(), fresh = basicResponse();
  sw.fetch.mockResolvedValueOnce(fresh);
  expect(await sw.dispatch("fetch", request("/", "navigate"))).toBe(fresh);
  expect(sw.cache.put).toHaveBeenCalledWith("/", expect.any(Response));
  sw.cache.put.mockClear();
  const failed = basicResponse(503);
  sw.fetch.mockResolvedValueOnce(failed);
  expect(await sw.dispatch("fetch", request("/", "navigate"))).toBe(failed);
  expect(sw.cache.put).not.toHaveBeenCalled();
});

it("falls back to the public shell offline and returns an explicit network error when no shell exists", async () => {
  const sw = await worker(), offline = basicResponse();
  sw.fetch.mockRejectedValue(new Error("Offline"));
  sw.storage.match.mockResolvedValueOnce(offline);
  expect(await sw.dispatch("fetch", request("/", "navigate"))).toBe(offline);
  expect(await sw.dispatch("fetch", request("/", "navigate"))).toHaveProperty("type", "error");
});

it("serves cached assets and only caches successful same-origin basic asset responses", async () => {
  const sw = await worker(), cached = basicResponse();
  sw.storage.match.mockResolvedValueOnce(cached);
  expect(await sw.dispatch("fetch", request("/assets/app.js"))).toBe(cached);
  expect(sw.fetch).not.toHaveBeenCalled();
  await sw.dispatch("fetch", request("/icon.svg"));
  expect(sw.cache.put).toHaveBeenCalledOnce();
  sw.cache.put.mockClear();
  sw.fetch.mockResolvedValueOnce(basicResponse(404)).mockResolvedValueOnce(basicResponse(200, "cors"));
  await sw.dispatch("fetch", request("/assets/missing.js"));
  await sw.dispatch("fetch", request("/assets/cross-origin.js"));
  expect(sw.cache.put).not.toHaveBeenCalled();
});
