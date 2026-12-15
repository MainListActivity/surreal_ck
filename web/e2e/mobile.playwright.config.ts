import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = 19261;
const baseURL = `http://127.0.0.1:${port}`;
export default defineConfig({
  testDir: ".",
  testMatch: "mobile.spec.ts",
  workers: 1,
  forbidOnly: !!process.env.CI,
  use: { baseURL, browserName: "chromium", isMobile: true, hasTouch: true, serviceWorkers: "block" },
  webServer: {
    command: `pnpm exec vite --config e2e/mobile.vite.config.ts --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: baseURL + "/e2e/mobile.html",
    timeout: 60_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  },
});
