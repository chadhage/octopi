import { resolve } from "node:path";
import { test as base, expect } from "@playwright/test";
import { createApp } from "../../src/server/app.ts";
import { account, config } from "../fixtures.ts";
import { startToolServer } from "../mcp-fixture.ts";

export { expect };
export const test = base.extend<{ harness: { url: string } }>({
  harness: [async ({}, use) => {
    const port = Number(process.env.OCTOPI_E2E_PORT ?? 43190);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Invalid E2E fixture port.");
    const tools = await startToolServer();
    const settings = config();
    settings.port = port;
    settings.publicOrigin = `http://localhost:${port}`;
    settings.allowedOrigins = [tools.origin];
    settings.staticDirectory = process.env.OCTOPI_E2E_STATIC_DIR ?
      resolve(process.env.OCTOPI_E2E_STATIC_DIR) : resolve("dist", "client");
    let service: Awaited<ReturnType<typeof createApp>> | undefined;
    try {
      service = await createApp({ config: settings, logger: false });
      const { app, store } = service;
      await account(store, "browser-test");
      await account(store, "collaborator");
      app.get("/api/e2e/config", async () => ({
        modelBaseUrl: `${tools.origin}/v1`, mcpUrl: `${tools.origin}/mcp`, toolExecutions: tools.executions(),
      }));
      await app.listen({ host: "127.0.0.1", port });
      const url = `http://127.0.0.1:${port}`;
      const ready = await fetch(`${url}/api/ready`);
      if (!ready.ok) throw new Error("The isolated browser fixture is not ready.");
      await use({ url });
    } finally {
      try { await service?.app.close(); }
      finally { await tools.close(); }
    }
  }, { auto: true }],
});
