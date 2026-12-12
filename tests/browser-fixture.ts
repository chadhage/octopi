import { randomInt } from "node:crypto";
import { resolve } from "node:path";
import { createApp } from "../src/server/app.ts";
import { account, config, password } from "./fixtures.ts";
import { startToolServer } from "./mcp-fixture.ts";

const tools = await startToolServer();
const settings = config();
settings.port = process.env.OCTOPI_E2E_PORT ? Number(process.env.OCTOPI_E2E_PORT) : randomInt(40_000, 50_000);
settings.publicOrigin = `http://localhost:${settings.port}`;
settings.allowedOrigins = [tools.origin];
settings.staticDirectory = process.env.OCTOPI_E2E_STATIC_DIR ? resolve(process.env.OCTOPI_E2E_STATIC_DIR) : resolve("dist", "client");
const { app, store } = await createApp({ config: settings, logger: false });
await account(store, "browser-test");
app.get("/api/e2e/config", async () => ({
  modelBaseUrl: `${tools.origin}/v1`, mcpUrl: `${tools.origin}/mcp`, toolExecutions: tools.executions(),
}));
await app.listen({ host: settings.host, port: settings.port });
console.log(JSON.stringify({
  appUrl: settings.publicOrigin, modelBaseUrl: `${tools.origin}/v1`, mcpUrl: `${tools.origin}/mcp`,
  username: "browser-test", password, credential: "local-fixture-key-not-a-real-credential",
}));
async function close() { await app.close(); await tools.close(); }
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    close().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
  });
}
