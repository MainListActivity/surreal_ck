import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = 18796;
const origin = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: ".",
  testMatch: "private-meeting.spec.ts",
  workers: 1,
  forbidOnly: !!process.env.CI,
  outputDir: "../test-results/private-meeting",
  use: { baseURL: origin, browserName: "chromium", serviceWorkers: "block", trace: "retain-on-failure" },
  webServer: {
    command: `pnpm exec vite --config e2e/private-meeting.vite.config.ts --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: origin,
    timeout: 90_000,
    reuseExistingServer: false,
  },
});
