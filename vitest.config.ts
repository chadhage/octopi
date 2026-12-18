import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    environmentOptions: { jsdom: { url: "http://localhost:3000/" } },
    include: ["tests/web/**/*.test.{ts,tsx}"],
    setupFiles: ["tests/web/setup.ts"],
    testTimeout: 15_000,
    restoreMocks: true,
    coverage: {
      provider: "v8",
      include: ["src/client/**/*.{ts,tsx,js}", "src/shell/**/*.ts", "src/features/**/*.ts", "src/shared/templates.ts", "docs/*.js"],
      reporter: ["text", "json", "lcov", "html"],
      reportsDirectory: "coverage/web",
    },
  },
});
