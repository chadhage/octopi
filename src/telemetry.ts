import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { NodeSDK } from "@opentelemetry/sdk-node";

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  const sdk = new NodeSDK({
    instrumentations: [getNodeAutoInstrumentations({
      "@opentelemetry/instrumentation-fs": { enabled: false },
      "@opentelemetry/instrumentation-pg": { enhancedDatabaseReporting: false },
    })],
  });
  sdk.start();
  process.once("SIGTERM", () => {
    void sdk.shutdown().catch((error: unknown) => {
      console.error("Telemetry shutdown failed.", error instanceof Error ? error.message : "Unknown error");
    });
  });
}
