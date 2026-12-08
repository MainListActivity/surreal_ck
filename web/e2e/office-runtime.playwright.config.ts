import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = 18765;
const origin = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: ".",
  testMatch: "office-runtime.spec.ts",
  workers: 1,
  forbidOnly: !!process.env.CI,
  outputDir: "../test-results/office-runtime",
  use: { baseURL: origin, browserName: "chromium", serviceWorkers: "block", trace: "retain-on-failure" },
  webServer: {
    command: `pnpm exec vite --config e2e/office-ui.vite.config.ts --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: `${origin}/e2e/office-runtime.html`,
    timeout: 60_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  },
});
