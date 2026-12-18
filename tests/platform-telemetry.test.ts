import assert from "node:assert/strict";
import test, { mock } from "node:test";

const state = { started: 0, stopped: 0, options: {} as Record<string, unknown> };
mock.module("@opentelemetry/auto-instrumentations-node", {
  namedExports: { getNodeAutoInstrumentations(options: Record<string, unknown>) { state.options = options; return []; } },
});
mock.module("@opentelemetry/sdk-node", {
  namedExports: { NodeSDK: class {
    start() { state.started++; }
    async shutdown() { state.stopped++; }
  } },
});

test("configured telemetry excludes enhanced SQL payload reporting and flushes on shutdown", async () => {
  const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const listeners = process.rawListeners("SIGTERM");
  try {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
    await import("../src/telemetry.ts");
    assert.equal(state.started, 1);
    assert.deepEqual(state.options["@opentelemetry/instrumentation-pg"], { enhancedDatabaseReporting: false });
    const handler = process.rawListeners("SIGTERM").find(value => !listeners.includes(value));
    assert.ok(handler);
    handler.call(process);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.stopped, 1);
  } finally {
    if (previous === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous;
    const current = process.rawListeners("SIGTERM").filter(
      (value): value is (...args: unknown[]) => void => typeof value === "function",
    );
    for (const listener of current) {
      if (!listeners.includes(listener)) process.removeListener("SIGTERM", listener);
    }
  }
});
