import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = 19261;
const baseURL = `http://127.0.0.1:${port}`;
export default defineConfig({
  testDir: ".",
  testMatch: "mobile.spec.ts",
  outputDir: "../test-results/mobile",
  workers: 1,
  forbidOnly: !!process.env.CI,
  use: { baseURL, browserName: "chromium", isMobile: true, hasTouch: true, serviceWorkers: "block" },
  webServer: {
    // Serve the actual production-mode fixture bundle without Vite's on-demand
    // development optimizer. Browser sessions still cold-load the output.
    command: `pnpm exec vite build --config e2e/mobile.vite.config.ts && pnpm exec vite preview --config e2e/mobile.vite.config.ts --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: baseURL + "/e2e/mobile.html",
    timeout: 60_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  },
});
