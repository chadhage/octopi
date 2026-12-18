import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, getByRole, waitFor } from "@testing-library/dom";
import type { FeatureContext } from "../../src/platform/contracts.js";

const oidc = vi.hoisted(() => ({
  getUser: vi.fn(),
  signin: vi.fn(),
  callback: vi.fn(),
  signout: vi.fn(),
  settings: vi.fn(),
  storage: vi.fn(),
  expiry: vi.fn(),
}));
const feature = vi.hoisted(() => ({
  context: undefined as FeatureContext | undefined,
  cleanup: vi.fn(),
}));
vi.mock("../../src/shell/lifecycle.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/shell/lifecycle.js")>();
  return {
    ...actual,
    createFeatureHost: (host: HTMLElement) => actual.createFeatureHost(host, async () => ({
      mount(element, context) {
        feature.context = context;
        element.textContent = "Mounted feature";
        return feature.cleanup;
      },
    })),
  };
});
vi.mock("oidc-client-ts", () => ({
  UserManager: class {
    constructor(settings: unknown) { oidc.settings(settings); }
    getUser = oidc.getUser;
    signinRedirect = oidc.signin;
    signinRedirectCallback = oidc.callback;
    signoutRedirect = oidc.signout;
    events = { addAccessTokenExpired: oidc.expiry };
  },
  WebStorageStateStore: class {
    constructor(settings: unknown) { oidc.storage(settings); }
  },
}));

const composition = {
  version: 1,
  identity: { authority: "https://identity.example.test", clientId: "octopi-browser", scope: "openid profile octopi" },
  features: [],
};
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  feature.context = undefined;
  vi.stubEnv("VITE_API_ORIGIN", "https://api.example.test");
  document.body.replaceChildren();
  for (const id of ["app", "status", "features", "session"]) {
    const element = document.createElement("div");
    element.id = id;
    document.body.append(element);
  }
  oidc.getUser.mockResolvedValue(null);
  oidc.signin.mockResolvedValue(undefined);
  oidc.callback.mockResolvedValue(undefined);
  oidc.signout.mockResolvedValue(undefined);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(composition))));
});
afterEach(() => { document.body.replaceChildren(); });

describe("platform OIDC shell", () => {
  it("bootstraps public metadata without credentials and uses authorization code with session-only stores", async () => {
    await import("../../src/shell/main.js");
    await waitFor(() => expect(getByRole(document.body, "button", { name: "Sign in" })).toBeVisible());
    expect(fetch).toHaveBeenCalledWith("https://api.example.test/api/composition", { credentials: "omit", redirect: "error" });
    expect(oidc.settings).toHaveBeenCalledWith(expect.objectContaining({
      authority: composition.identity.authority,
      client_id: "octopi-browser",
      response_type: "code",
      redirect_uri: "http://localhost:3000/",
    }));
    expect(oidc.storage).toHaveBeenCalledTimes(2);
    expect(oidc.storage).toHaveBeenCalledWith({ store: window.sessionStorage });
    fireEvent.click(getByRole(document.body, "button", { name: "Sign in" }));
    await waitFor(() => expect(oidc.signin).toHaveBeenCalledOnce());
  });
  it("processes callback state before loading the user and removes callback credentials from the URL", async () => {
    history.replaceState(null, "", "/?code=one-time-code&state=state-value");
    oidc.getUser.mockResolvedValue({ expired: false, access_token: "secret", profile: { sub: "person", name: "<img src=x>" } });
    await import("../../src/shell/main.js");
    await waitFor(() => expect(getByRole(document.body, "button", { name: "Sign out" })).toBeVisible());
    expect(oidc.callback).toHaveBeenCalledOnce();
    expect(location.search).toBe("");
    expect(document.body).toHaveTextContent("<img src=x>");
    expect(document.querySelector("img")).toBeNull();
    expect(document.body).not.toHaveTextContent("secret");
    fireEvent.click(getByRole(document.body, "button", { name: "Sign out" }));
    await waitFor(() => expect(oidc.signout).toHaveBeenCalledOnce());
  });
  it("surfaces bootstrap failures without starting authentication or loading a feature", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 503 })));
    await import("../../src/shell/main.js");
    await waitFor(() => expect(getByRole(document.body, "alert")).toHaveTextContent("503"));
    expect(oidc.settings).not.toHaveBeenCalled();
    expect(oidc.signin).not.toHaveBeenCalled();
  });
  it.each(["signout", "expiry event", "expired user"] as const)("%s unmounts the feature and blocks requests through its old context", async cause => {
    const fetch = vi.fn(async (url: string) => new Response(JSON.stringify(
      url.endsWith("/api/composition") ? {
        ...composition,
        features: [{ id: "agents", name: "Agents", version: 1, module: "/features/agents.js", api: "/api/workspace" }],
      } : { agents: [] },
    )));
    vi.stubGlobal("fetch", fetch);
    oidc.getUser.mockResolvedValue({ expired: false, access_token: "secret", profile: { sub: "person" } });
    await import("../../src/shell/main.js");
    await waitFor(() => expect(document.querySelector("#app")).toHaveTextContent("Mounted feature"));
    const context = feature.context!;
    await context.request("/agents");
    expect(fetch).toHaveBeenCalledTimes(2);
    if (cause === "signout") {
      fireEvent.click(getByRole(document.body, "button", { name: "Sign out" }));
      await waitFor(() => expect(oidc.signout).toHaveBeenCalledOnce());
    } else if (cause === "expiry event") {
      oidc.expiry.mock.calls[0]![0]();
    } else {
      oidc.getUser.mockResolvedValue({ expired: true, profile: { sub: "person" } });
      await expect(context.request("/agents")).rejects.toThrow("expired");
    }
    expect(feature.cleanup).toHaveBeenCalledOnce();
    expect(document.querySelector("#app")).toBeEmptyDOMElement();
    expect(document.querySelector("#features")).toBeEmptyDOMElement();
    expect(getByRole(document.body, "button", { name: "Sign in" })).toBeVisible();
    await expect(context.request("/agents")).rejects.toThrow("Sign in again");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
