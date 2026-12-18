import { defineConfig, devices } from "@playwright/test";

const port = process.env.OCTOPI_E2E_PORT ?? "43191";
export default defineConfig({
  testDir: "./tests/platform-e2e",
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  use: {
    ...devices["Desktop Chrome"],
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  },
  webServer: {
    command: "node tests/platform-e2e/server.mjs",
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
    env: { OCTOPI_E2E_PORT: port },
  },
});
