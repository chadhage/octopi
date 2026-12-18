import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { startService } from "../src/platform/index.ts";
import type { ServiceDependencies } from "../src/platform/index.ts";
import { buildApp } from "../src/platform/app.ts";
import type { Database } from "../src/platform/db.ts";

const env = {
  SERVICE: "composition", OIDC_ISSUER: "https://identity.example.test", OIDC_AUDIENCE: "api",
  OIDC_CLIENT_ID: "public-client", OIDC_SCOPE: "openid api",
  WORKSPACE_DATABASE_URL: "postgresql://workspace.invalid/workspace",
  EXECUTION_DATABASE_URL: "postgresql://execution.invalid/execution",
};
const testDependencies: Partial<ServiceDependencies> = {
  app: (options) => buildApp({ ...options, logger: false }),
  listen: async (app) => { await app.listen({ port: 0, host: "127.0.0.1" }); },
};
function fakeDatabase(close: () => Promise<void> = async () => {}): Database {
  const db: Database = {
    query: async () => ({ rows: [], rowCount: 0, command: "", oid: 0, fields: [] }),
    transaction: (work) => work(db), close,
  };
  return db;
}

test("composition bootstrap listens, serves metadata, and stops idempotently without opening a store", async () => {
  const signals = process.listenerCount("SIGTERM");
  const service = await startService(env, {
    ...testDependencies, database: () => { throw new Error("Composition must not open a database"); },
  });
  try {
    assert.equal(service.app?.server.listening, true);
    assert.equal((await service.app!.inject("/api/composition")).statusCode, 200);
    assert.equal((await service.app!.inject("/ready")).statusCode, 200);
  } finally { await Promise.all([service.stop(), service.stop()]); }
  assert.equal(service.app?.server.listening, false);
  assert.equal(process.listenerCount("SIGTERM"), signals);
});

test("migration bootstrap needs only the target environment and never starts HTTP", async () => {
  const migrationEnv = { SERVICE: "migrate", MIGRATION_TARGET: "execution", EXECUTION_DATABASE_URL: env.EXECUTION_DATABASE_URL };
  let migrated = false;
  const service = await startService(migrationEnv, {
    migrate: async (received) => { assert.equal(received, migrationEnv); migrated = true; },
    app: async () => { throw new Error("Migration must not start HTTP"); },
  });
  assert.equal(migrated, true);
  assert.equal(service.app, undefined);
  await service.stop();
});

test("workspace readiness detects missing migration and startup auth failure closes its owning pool", async () => {
  let closed = 0;
  const db = fakeDatabase(async () => { closed++; });
  const queries: string[] = [];
  db.query = async (text) => {
    queries.push(text);
    throw new Error("relation platform_agents does not exist");
  };
  const service = await startService({ ...env, SERVICE: "workspace" }, {
    ...testDependencies, database: (url) => {
      assert.equal(url, env.WORKSPACE_DATABASE_URL);
      return db;
    },
    authenticate: async () => async () => ({ issuer: env.OIDC_ISSUER, subject: "user" }),
  });
  try {
    assert.equal((await service.app!.inject("/health")).statusCode, 200);
    const readiness = await service.app!.inject("/ready");
    assert.equal(readiness.statusCode, 503);
    assert.deepEqual(readiness.json(), { status: "not_ready", reason: "database_schema_unavailable" });
    assert.match(queries[0]!, /platform_agents/);
  } finally { await service.stop(); }
  assert.equal(closed, 1);
  await assert.rejects(startService({ ...env, SERVICE: "workspace" }, {
    ...testDependencies, database: () => db,
    authenticate: async () => { throw new Error("Discovery unavailable"); },
  }), /Discovery unavailable/);
  assert.equal(closed, 2);
});

test("execution readiness requires every durable table, not merely an available connection", async () => {
  const queries: string[] = [];
  const db = fakeDatabase();
  db.query = async (text) => {
    queries.push(text);
    if (text.includes("platform_commands")) throw new Error("missing migration");
    return { rows: [], rowCount: 0, command: "", oid: 0, fields: [] };
  };
  const service = await startService({ ...env, SERVICE: "execution" }, {
    ...testDependencies, database: () => db,
    authenticate: async () => async () => ({ issuer: env.OIDC_ISSUER, subject: "user" }),
  });
  try {
    assert.equal((await service.app!.inject("/ready")).statusCode, 503);
    for (const table of ["conversations", "runs", "commands", "events", "approvals"]) {
      assert.ok(queries[0]?.includes(`platform_${table}`));
    }
  } finally { await service.stop(); }
});

test("worker bootstrap aborts work before tools and the owning database are closed", async () => {
  const order: string[] = [];
  const service = await startService({ ...env, SERVICE: "worker" }, {
    ...testDependencies,
    database: (url) => {
      assert.equal(url, env.EXECUTION_DATABASE_URL);
      return fakeDatabase(async () => { order.push("database"); });
    },
    tools: async () => ({ tools: [], close: async () => { order.push("tools"); } }),
    worker: async (_store, signal) => new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => { order.push("worker"); resolve(); }, { once: true });
    }),
  });
  await service.stop();
  assert.deepEqual(order, ["worker", "tools", "database"]);
});

test("fatal worker rejection shuts down HTTP and still closes the database if tool cleanup fails", async () => {
  let failures = 0;
  let closed = 0;
  const service = await startService({ ...env, SERVICE: "worker" }, {
    ...testDependencies,
    failure: () => { failures++; },
    database: () => fakeDatabase(async () => { closed++; }),
    tools: async () => ({ tools: [], close: async () => { throw new Error("Cleanup failure"); } }),
    worker: async () => { throw new Error("Fatal polling failure"); },
  });
  await setImmediate();
  await service.stop();
  assert.equal(service.app?.server.listening, false);
  assert.equal(closed, 1);
  assert.equal(failures, 2);
});

test("gateway readiness checks all private upstreams and reports dependency failure", async () => {
  const urls: string[] = [];
  const service = await startService({ ...env, SERVICE: "gateway" }, {
    ...testDependencies,
    fetch: async (url) => { urls.push(String(url)); return new Response("", { status: 503 }); },
  });
  try {
    const readiness = await service.app!.inject("/ready");
    assert.equal(readiness.statusCode, 503);
    assert.equal(readiness.json<{ reason: string }>().reason, "dependency_unavailable");
    assert.equal(urls.length, 3);
  } finally { await service.stop(); }
});
