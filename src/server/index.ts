import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";

export async function startServer() {
  try {
    const config = loadConfig();
    const { app } = await createApp({ config });
    try {
      await app.listen({ host: config.host, port: config.port });
    } catch (error) {
      app.log.error(error);
      await app.close();
      process.exitCode = 1;
    }
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => {
        app.close().catch((error: unknown) => {
          app.log.error(error, "Graceful shutdown failed");
          process.exitCode = 1;
        });
      });
    }
  } catch (error) {
    process.stderr.write(`Octopi could not start: ${error instanceof Error ? error.message : "Startup failed."}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await startServer();
