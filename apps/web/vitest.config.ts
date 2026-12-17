import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { globSync } from "node:fs";
import path from "path";

// Only pure logic skips the DOM setup. Use the same files for both sides of the partition.
const nodeTests = globSync(
  [
    "src/app/**/*.test.ts",
    "src/features/{access-control,audit,playbooks,inventory,observability,site-runners,licensing,user-settings,webhooks}/**/*.{test,spec}.ts",
    "src/features/connections/connection-config/**/*.test.ts",
    "src/shared/i18n/__tests__/**/*.spec.ts",
  ],
  {
    cwd: import.meta.dirname,
    exclude: [
      "src/app/automationNavigation.test.ts",
      "src/features/playbooks/{playbookPageFormat,targetSetReturnFlow}.test.ts",
      "src/features/inventory/{apiDelete,inventoryFilterBackendParity,inventoryTargetSetFlow,searchDestinations,sync-mapping-precision}.test.ts",
      "src/features/observability/provisioning/api.test.ts",
    ],
  },
).map((file) => file.split(path.sep).join("/"));

export default defineConfig({
  plugins: [react()],
  server: {
    fs: {
      // `src/demo/handlers.ts` imports the generated OpenAPI document with
      // `?raw` from outside this package. A production build resolves that
      // through rollup and never consults this list, so only the transform
      // pipeline needs telling - which is why a test importing the demo
      // handlers failed with "Denied ID" while the demo itself built fine.
      // This file does not inherit vite.config.ts, so the allowance belongs here.
      allow: [path.resolve(import.meta.dirname, "../..")],
    },
  },
  test: {
    globals: true,
    projects: [
      {
        extends: true,
        test: { name: "node", environment: "node", include: nodeTests },
      },
      {
        extends: true,
        test: {
          name: "jsdom",
          environment: "jsdom",
          setupFiles: ["./src/test/setup.ts"],
          include: ["src/**/*.{test,spec}.{ts,tsx}"],
          exclude: nodeTests,
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["lcov", "text-summary"],
      reportsDirectory: "coverage",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/**/*.{test,spec}.{ts,tsx}", "src/test/**", "src/**/*.gen.ts"],
      // A threshold makes coverage a gate rather than a number forwarded to
      // Sonar. The floors sit just below the measured develop baseline
      // (quality:frontend:coverage job 92944, pipeline 11143: statements 46.98,
      // branches 43.81, functions 38.17, lines 48.62), so an ordinary change
      // passes while a real drop fails the job. Raise them with the baseline;
      // never lower a floor to make a red job green.
      thresholds: {
        statements: 46,
        branches: 43,
        functions: 37,
        lines: 48,
      },
    },
  },
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "./src") },
  },
});
