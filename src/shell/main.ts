import { UserManager, WebStorageStateStore } from "oidc-client-ts";
import { compositionSchema } from "../platform/contracts.js";
import { apiOrigin, featureContext } from "./http.js";
import { createFeatureHost } from "./lifecycle.js";
import "./style.css";

const root = document.querySelector<HTMLElement>("#app")!;
const status = document.querySelector<HTMLElement>("#status")!;
const navigation = document.querySelector<HTMLElement>("#features")!;
const session = document.querySelector<HTMLElement>("#session")!;
const featureHost = createFeatureHost(root);

function button(text: string, action: () => Promise<unknown>) {
  const element = document.createElement("button");
  element.textContent = text;
  element.addEventListener("click", () => {
    element.disabled = true;
    void action().catch(showError).finally(() => { element.disabled = false; });
  });
  return element;
}
function showError(error: unknown) {
  status.setAttribute("role", "alert");
  status.textContent = error instanceof Error ? error.message : String(error);
}

async function start() {
  const origin = apiOrigin(import.meta.env.VITE_API_ORIGIN);
  const response = await fetch(`${origin}/api/composition`, { credentials: "omit", redirect: "error" });
  if (!response.ok) throw new Error(`Composition unavailable (${response.status}).`);
  const composition = compositionSchema.parse(await response.json());
  const manager = new UserManager({
    authority: composition.identity.authority,
    client_id: composition.identity.clientId,
    scope: composition.identity.scope,
    response_type: "code",
    redirect_uri: `${location.origin}/`,
    post_logout_redirect_uri: `${location.origin}/`,
    userStore: new WebStorageStateStore({ store: window.sessionStorage }),
    stateStore: new WebStorageStateStore({ store: window.sessionStorage }),
    automaticSilentRenew: false,
  });
  if (new URLSearchParams(location.search).has("state") &&
      (new URLSearchParams(location.search).has("code") || new URLSearchParams(location.search).has("error"))) {
    try { await manager.signinRedirectCallback(); }
    finally { history.replaceState(null, "", "/"); }
  }
  const user = await manager.getUser();
  if (!user || user.expired) {
    status.textContent = "Sign in to your Octopi workspace.";
    session.append(button("Sign in", () => manager.signinRedirect()));
    return;
  }
  status.textContent = `Signed in as ${user.profile.name ?? user.profile.sub}`;
  let sessionActive = true;
  const clearSession = (message = "Your session expired. Sign in again.") => {
    sessionActive = false;
    featureHost.dispose();
    navigation.replaceChildren();
    session.replaceChildren(button("Sign in", () => manager.signinRedirect()));
    status.textContent = message;
  };
  session.append(button("Sign out", () => {
    clearSession("Signed out. Sign in again.");
    return manager.signoutRedirect();
  }));
  manager.events.addAccessTokenExpired(() => clearSession());
  const token = async () => {
    if (!sessionActive) throw new Error("Your session ended. Sign in again.");
    const current = await manager.getUser();
    if (!sessionActive || !current || current.expired) {
      clearSession();
      throw new Error("Your session expired. Sign in again.");
    }
    return current.access_token;
  };
  for (const feature of composition.features) {
    const item = button(feature.name, async () => {
      for (const sibling of navigation.querySelectorAll("button")) sibling.removeAttribute("aria-current");
      item.setAttribute("aria-current", "page");
      await featureHost.show(feature.module, featureContext(origin, feature.api, token));
    });
    navigation.append(item);
  }
  (navigation.querySelector("button") as HTMLButtonElement | null)?.click();
  if (!composition.features.length) root.textContent = "No features are available for this workspace.";
  window.addEventListener("pagehide", () => featureHost.dispose(), { once: true });
}

void start().catch(showError);
