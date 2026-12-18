import { spawnSync } from "node:child_process";

const port = process.env.OCTOPI_E2E_PORT ?? "43191";
const env = { ...process.env, OCTOPI_E2E_PORT: port, VITE_API_ORIGIN: `http://127.0.0.1:${port}` };
for (const args of [
  ["scripts/build-web.mjs"],
  ["node_modules/@playwright/test/cli.js", "test", "--config", "playwright.platform.config.ts"],
]) {
  const result = spawnSync(process.execPath, args, { env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
