import { readFileSync } from "node:fs";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import { diagnosticsSchema } from "../shared/contracts.ts";
import type { Store } from "./store.ts";
import type { RunManager } from "./runs.ts";

const version = z.object({ version: z.string() }).parse(
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")),
).version;

export function readiness(store: Store, logger: FastifyBaseLogger) {
  try {
    store.checkReadiness();
    return { status: "ready" as const, code: null };
  } catch (error) {
    logger.error({ err: error }, "Database readiness check failed");
    return { status: "not-ready" as const, code: "DATABASE_UNAVAILABLE" };
  }
}

export function diagnostics(store: Store, runs: RunManager, logger: FastifyBaseLogger, userId: string) {
  return diagnosticsSchema.parse({
    generatedAt: Date.now(),
    version,
    nodeVersion: process.versions.node,
    platform: process.platform,
    schemaVersion: store.schemaVersion,
    readiness: readiness(store, logger),
    counts: store.diagnosticCounts(userId),
    limits: { concurrentRuns: 4, runTimeoutMinutes: 10, approvalTimeoutMinutes: runs.approvalTimeout / 60_000 },
  });
}
