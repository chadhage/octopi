import type { FeatureContext } from "../platform/contracts.js";

export function apiOrigin(value: string | undefined): string {
  if (!value) throw new Error("Set VITE_API_ORIGIN to the composition API origin before building.");
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("VITE_API_ORIGIN must be an HTTP(S) origin without a path.");
  }
  return url.origin;
}

export function featureContext(origin: string, api: string, token: () => Promise<string>): FeatureContext {
  if (!/^\/api\/[a-z][a-z0-9/-]*$/.test(api) || api.includes("//")) throw new Error("Invalid feature API prefix.");
  return {
    api,
    async request<T>(path: string, init: RequestInit = {}): Promise<T> {
      if (!/^\/[a-zA-Z0-9/_?=&%-]*$/.test(path) || path.includes("..") || /%2e|%2f|%5c/i.test(path) || path.includes("//")) {
        throw new Error("Invalid feature API path.");
      }
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${await token()}`);
      headers.set("Accept", "application/json");
      if (init.body !== undefined) headers.set("Content-Type", "application/json");
      const response = await fetch(`${origin}${api}${path}`, { ...init, headers, credentials: "omit", redirect: "error" });
      if (!response.ok) {
        let detail = "";
        try {
          const error = await response.json() as { error?: unknown; message?: unknown };
          const message = error.message ?? error.error;
          if (typeof message === "string") detail = `: ${message.slice(0, 500)}`;
        } catch { /* A non-JSON failure still includes the HTTP status. */ }
        throw new Error(`Request failed (${response.status} ${response.statusText})${detail}`);
      }
      if (response.status === 204) return undefined as T;
      return await response.json() as T;
    },
  };
}
