import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach, mock } from "node:test";
import Fastify from "fastify";
import type { FastifyServerOptions } from "fastify";

const state = {
  factoryFailure: undefined as unknown,
  listenFailure: undefined as Error | undefined,
  closeFailure: undefined as Error | undefined,
  listens: [] as unknown[], errors: [] as unknown[][], closed: 0,
  cleanups: [] as (() => Promise<void>)[],
  closing: [] as Promise<void>[],
};
mock.module("fastify", { defaultExport: (options: FastifyServerOptions) => {
  if (state.factoryFailure !== undefined) throw state.factoryFailure;
  const app = Fastify({ ...options, logger: false });
  const close = app.close.bind(app);
  state.cleanups.push(close);
  mock.method(app, "listen", async (options: unknown) => {
    state.listens.push(options);
    await app.ready();
    if (state.listenFailure) throw state.listenFailure;
    return "http://127.0.0.1:3000";
  });
  mock.method(app, "close", () => {
    state.closed++;
    const failure = state.closeFailure;
    const task = close().then(() => { if (failure) throw failure; });
    state.closing.push(task);
    return task;
  });
  mock.method(app.log, "error", (...args: unknown[]) => { state.errors.push(args); });
  return app;
} });
const { startServer } = await import("../src/server/index.ts");
let previous = new Map<string, ReturnType<typeof process.rawListeners>>();
let previousEnvironment = process.env;
let previousDirectory = process.cwd();
let directory = "";
beforeEach(async () => {
  state.factoryFailure = undefined; state.listenFailure = undefined; state.closeFailure = undefined;
  state.listens = []; state.errors = []; state.closed = 0; state.cleanups = []; state.closing = [];
  directory = await mkdtemp(join(tmpdir(), "octopi-startup-"));
  previousDirectory = process.cwd();
  process.chdir(directory);
  previousEnvironment = process.env;
  const environment = { ...process.env };
  for (const name of Object.keys(environment)) if (name.startsWith("OCTOPI_")) delete environment[name];
  process.env = {
    ...environment, NODE_ENV: "test", OCTOPI_HOST: "127.0.0.1", OCTOPI_PORT: "3000",
    OCTOPI_PUBLIC_ORIGIN: "http://localhost:3000", OCTOPI_DATABASE: join(directory, "startup.sqlite"),
    OCTOPI_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  };
  previous = new Map((["SIGINT", "SIGTERM"] as const).map((signal) => [signal, process.rawListeners(signal)]));
});
afterEach(async () => {
  try { await Promise.all(state.cleanups.map((close) => close())); }
  finally {
    process.exitCode = undefined;
    process.env = previousEnvironment;
    process.chdir(previousDirectory);
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const listeners = process.rawListeners(signal).filter((value): value is (...args: unknown[]) => void => typeof value === "function");
      for (const listener of listeners) if (!previous.get(signal)?.includes(listener)) process.removeListener(signal, listener);
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

test("server startup binds the configured interface and closes gracefully for both signals", async () => {
  await startServer();
  assert.deepEqual(state.listens, [{ host: "127.0.0.1", port: 3000 }]);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const handler = process.rawListeners(signal).at(-1); assert.ok(handler);
    handler.call(process);
  }
  await Promise.allSettled(state.closing);
  assert.equal(state.closed, 2); assert.deepEqual(state.errors, []);
});

test("listen and shutdown failures are logged and set a failing exit status", async () => {
  state.listenFailure = new Error("Port is occupied");
  await startServer();
  assert.equal(state.closed, 1); assert.equal(process.exitCode, 1);
  assert.deepEqual(state.errors[0], [state.listenFailure]);
  state.closeFailure = new Error("Close failed");
  const handler = process.rawListeners("SIGTERM").at(-1); assert.ok(handler);
  handler.call(process);
  await Promise.allSettled(state.closing);
  assert.deepEqual(state.errors.at(-1), [state.closeFailure, "Graceful shutdown failed"]);
});

test("startup failures produce readable messages without leaking stacks", async (t) => {
  const output: string[] = [];
  t.mock.method(process.stderr, "write", (value: string | Uint8Array) => { output.push(String(value)); return true; });
  state.factoryFailure = new Error("Fixture configuration failure");
  await startServer();
  state.factoryFailure = "non-error failure";
  await startServer();
  assert.equal(process.exitCode, 1);
  assert.match(output.join(""), /Octopi could not start: Fixture configuration failure/);
  assert.match(output.join(""), /Octopi could not start: Startup failed/);
  assert.doesNotMatch(output.join(""), /at startServer/);
});
