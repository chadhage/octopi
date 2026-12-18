import type { FeatureContext, FeatureModule } from "../platform/contracts.js";

export function modulePath(path: string): string {
  if (!/^\/features\/[a-z][a-z0-9-]*\.js$/.test(path)) throw new Error("Feature module must be a local /features/*.js module.");
  return path;
}

export function createFeatureHost(
  host: HTMLElement,
  load: (path: string) => Promise<FeatureModule> = path => import(/* @vite-ignore */ path),
) {
  let generation = 0;
  let cleanup: (() => void) | undefined;
  return {
    async show(path: string, context: FeatureContext) {
      const current = ++generation;
      cleanup?.();
      cleanup = undefined;
      host.replaceChildren();
      const panel = document.createElement("section");
      panel.textContent = "Loading feature…";
      host.append(panel);
      try {
        const feature = await load(modulePath(path));
        if (current !== generation) return;
        if (typeof feature.mount !== "function") throw new Error("Feature does not export mount().");
        panel.textContent = "";
        cleanup = feature.mount(panel, context) || undefined;
      } catch (error) {
        if (current !== generation) return;
        panel.setAttribute("role", "alert");
        panel.textContent = `Unable to load feature: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    dispose() {
      ++generation;
      cleanup?.();
      cleanup = undefined;
      host.replaceChildren();
    },
  };
}
