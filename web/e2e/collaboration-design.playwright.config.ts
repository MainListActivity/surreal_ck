import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = 18819;
const origin = `http://127.0.0.1:${port}`;

// Development preview only. It must not be replaced with vite build/preview.
export default defineConfig({
  testDir: ".",
  testMatch: "collaboration-design.spec.ts",
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  outputDir: "../test-results/collaboration-design-reference",
  use: {
    baseURL: origin,
    browserName: "chromium",
    locale: "zh-CN",
    timezoneId: "UTC",
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
    colorScheme: "light",
    serviceWorkers: "block",
  },
  projects: [
    { name: "desktop-1440x900", use: { viewport: { width: 1440, height: 900 } } },
    { name: "compact-1024x768", use: { viewport: { width: 1024, height: 768 } } },
    { name: "mobile-360x800", use: { viewport: { width: 360, height: 800 } } },
  ],
  webServer: {
    command: `pnpm exec vite --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: origin + "/collaboration",
    timeout: 120_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  },
});
