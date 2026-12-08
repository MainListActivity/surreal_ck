import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = 18766;
const origin = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: ".",
  testMatch: "shadcn-interaction.spec.ts",
  workers: 1,
  forbidOnly: !!process.env.CI,
  outputDir: "../test-results/shadcn-interaction",
  use: { baseURL: origin, browserName: "chromium", serviceWorkers: "block", trace: "retain-on-failure" },
  webServer: {
    command: `pnpm exec vite --config e2e/shadcn-ui.vite.config.ts --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: `${origin}/e2e/shadcn-harness.html`,
    timeout: 60_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  },
});
