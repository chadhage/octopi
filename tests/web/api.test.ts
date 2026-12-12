import { z } from "zod";
import { describe, expect, it, vi } from "vitest";
import { api, ApiError, downloadJson, errorMessage, fetchReadiness, noContent, write } from "../../src/client/api.ts";
import { ApiFixture, failure } from "./fixtures.ts";

describe("browser API boundary", () => {
  it("uses same-origin credentials, validates payloads, and handles empty writes", async () => {
    const router = new ApiFixture().on("GET", "/value", { name: "Fixture" }).on("POST", "/value", { name: "Saved" }).on("DELETE", "/value", undefined);
    const schema = z.object({ name: z.string() });
    expect(await api("/value", schema, { headers: { "X-Fixture": "yes" } })).toEqual({ name: "Fixture" });
    expect(router.fetch).toHaveBeenLastCalledWith("/value", expect.objectContaining({ credentials: "same-origin", headers: { "X-Fixture": "yes" } }));
    await write("/value", "POST", schema, { name: "Saved" });
    expect(router.fetch).toHaveBeenLastCalledWith("/value", expect.objectContaining({ body: '{"name":"Saved"}', headers: { "Content-Type": "application/json" } }));
    expect(await write("/value", "DELETE", noContent)).toBeUndefined();
    router.on("GET", "/value", { name: 7 });
    await expect(api("/value", schema)).rejects.toThrow();
  });

  it("notifies session expiry and distinguishes server codes from malformed errors", async () => {
    const listener = vi.fn(); window.addEventListener("octopi:unauthorized", listener);
    const router = new ApiFixture().on("GET", "/expired", failure(401, "Session expired", "UNAUTHENTICATED"));
    try {
      await expect(api("/expired", z.unknown())).rejects.toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
      expect(listener).toHaveBeenCalledOnce();
    } finally { window.removeEventListener("octopi:unauthorized", listener); }
    router.on("GET", "/broken", Response.json({ unexpected: true }, { status: 503 }));
    await expect(api("/broken", z.unknown())).rejects.toThrow("Request failed (503).");
    expect(errorMessage(new ApiError(400, "Invalid", "INVALID_INPUT"))).toBe("Invalid (INVALID_INPUT)");
    expect(errorMessage(new ApiError(400, "Invalid"))).toBe("Invalid");
    expect(errorMessage("unknown")).toMatch(/Something went wrong/);
  });

  it("accepts explicit not-ready results but rejects contradictory or unavailable readiness", async () => {
    const router = new ApiFixture().on("GET", "/api/ready", { status: "ready", code: null });
    expect(await fetchReadiness()).toEqual({ status: "ready", code: null });
    router.on("GET", "/api/ready", Response.json({ status: "not-ready", code: "DATABASE_UNAVAILABLE" }, { status: 503 }));
    expect((await fetchReadiness()).status).toBe("not-ready");
    router.on("GET", "/api/ready", { status: "not-ready", code: null });
    await expect(fetchReadiness()).rejects.toThrow("inconsistent");
    router.on("GET", "/api/ready", failure(404));
    await expect(fetchReadiness()).rejects.toThrow("unavailable");
  });

  it("downloads the requested JSON and revokes its temporary URL", () => {
    vi.useFakeTimers();
    const make = vi.fn(() => "blob:fixture"), revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL { static createObjectURL = make; static revokeObjectURL = revoke; });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    downloadJson({ safe: true }, "diagnostics.json");
    expect(click).toHaveBeenCalledOnce(); expect(make).toHaveBeenCalledWith(expect.any(Blob));
    expect(document.querySelector("a[download]")).toBeNull();
    vi.advanceTimersByTime(1_000);
    expect(revoke).toHaveBeenCalledWith("blob:fixture");
  });
});
