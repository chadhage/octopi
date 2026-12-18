import { pathToFileURL } from "node:url";
import type { FastifyInstance } from "fastify";
import { configuration, databaseUrl } from "./config.ts";
import type { Configuration, Environment } from "./config.ts";
import { postgres } from "./db.ts";
import type { Database } from "./db.ts";
import { oidcAuthentication } from "./auth.ts";
import { buildApp } from "./app.ts";
import { migrate } from "./migrate.ts";
import { ExecutionStore } from "./store.ts";
import { backendFor, operatorTools, runWorker } from "./worker.ts";

export interface ServiceDependencies {
  database: typeof postgres;
  authenticate: typeof oidcAuthentication;
  app: typeof buildApp;
  migrate: typeof migrate;
  tools: typeof operatorTools;
  worker: typeof runWorker;
  fetch: typeof globalThis.fetch;
  listen: (app: FastifyInstance, config: Configuration) => Promise<void>;
  failure: () => void;
  forceExit: () => void;
}
export interface StartedService {
  app: FastifyInstance | undefined;
  stop: () => Promise<void>;
}

export async function startService(
  env: Environment = process.env,
  overrides: Partial<ServiceDependencies> = {},
): Promise<StartedService> {
  const dependencies: ServiceDependencies = {
    database: postgres, authenticate: oidcAuthentication, app: buildApp, migrate,
    tools: operatorTools, worker: runWorker, fetch: globalThis.fetch,
    listen: async (app, config) => { await app.listen({ host: config.host, port: config.port }); },
    failure: () => { process.exitCode = 1; },
    forceExit: () => { process.exit(1); },
    ...overrides,
  };
  if (env.SERVICE === "migrate") {
    await dependencies.migrate(env);
    return { app: undefined, stop: async () => {} };
  }
  const config = configuration(env);
  const stop = new AbortController();
  let db: Database | undefined;
  let tools: Awaited<ReturnType<typeof operatorTools>> | undefined;
  let app: FastifyInstance | undefined;
  let worker: Promise<void> | undefined;
  let shutdown: Promise<void> | undefined;
  const shutdownService = (): Promise<void> => {
    if (shutdown) return shutdown;
    stop.abort();
    process.removeListener("SIGINT", requestShutdown);
    process.removeListener("SIGTERM", requestShutdown);
    shutdown = (async () => {
      const timeout = setTimeout(dependencies.forceExit, 20_000);
      timeout.unref();
      try {
        let failureCount = 0;
        for (const close of [
          async () => { await worker; },
          async () => { await app?.close(); },
          async () => { await tools?.close(); },
          async () => { await db?.close(); },
        ]) {
          try { await close(); } catch { failureCount++; }
        }
        if (failureCount) {
          dependencies.failure();
          app?.log.error({ event: "shutdown_failed", failureCount });
        }
      } finally { clearTimeout(timeout); }
    })();
    return shutdown;
  };
  const requestShutdown = () => {
    void shutdownService().catch(() => {
      dependencies.failure();
      app?.log.error({ event: "shutdown_failed" });
    });
  };
  try {
    if (["workspace", "execution", "worker"].includes(config.service)) {
      db = dependencies.database(databaseUrl(config.service, env));
    }
    const authenticate = ["workspace", "execution"].includes(config.service)
      ? await dependencies.authenticate(config) : undefined;
    if (config.service === "worker") tools = await dependencies.tools(env, stop.signal);
    app = await dependencies.app({
      config, ...(db ? { db } : {}), ...(authenticate ? { authenticate } : {}),
      ready: async () => {
        if (stop.signal.aborted) throw new Error("Stopping");
        if (config.service === "gateway") {
          await Promise.all([config.workspaceUrl, config.executionUrl, config.compositionUrl].map(async (url) => {
            const response = await dependencies.fetch(new URL("ready", url), {
              signal: AbortSignal.timeout(3_000), redirect: "error",
            });
            if (!response.ok) throw new Error("Upstream not ready");
          }));
        }
      },
    });
    await dependencies.listen(app, config);
    const logger = app.log;
    worker = config.service === "worker" && db ? dependencies.worker(new ExecutionStore(db), stop.signal, {
      tools: tools?.tools ?? [], backend: (claim) => backendFor(claim.agent.provider, env),
      log: (event) => logger.info(event),
    }).catch(() => {
      dependencies.failure();
      logger.error({ event: "worker_stopped_unexpectedly" });
      requestShutdown();
    }) : undefined;
    process.once("SIGINT", requestShutdown);
    process.once("SIGTERM", requestShutdown);
    return { app, stop: shutdownService };
  } catch (error) {
    await shutdownService();
    throw error;
  }
}

const isMain = "main" in import.meta ? import.meta.main === true
  : !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await startService();
