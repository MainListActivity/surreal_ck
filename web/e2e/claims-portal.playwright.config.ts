import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = 18763;
const origin = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: ".",
  testMatch: "claims-portal.spec.ts",
  workers: 1,
  forbidOnly: !!process.env.CI,
  outputDir: "../test-results/claims-portal",
  use: { baseURL: origin, browserName: "chromium", locale: "zh-CN", serviceWorkers: "block", trace: "on", screenshot: "on" },
  webServer: {
    command: `pnpm exec vite build --config e2e/claims-portal.vite.config.ts && env -i PATH="$PATH" SURREAL_BINARY="$SURREAL_BINARY" bun run --no-env-file --preload ../server/test/setup-env.ts ../server/test/claims-portal-browser-fixture.ts ${port} ../dist/claims-portal-browser`,
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: `${origin}/__claims_fixture/health`,
    timeout: 120_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  },
});
