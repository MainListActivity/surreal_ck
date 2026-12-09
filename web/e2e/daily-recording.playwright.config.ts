import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
const port = 18794;
const baseURL = `http://127.0.0.1:${port}`;
export default defineConfig({ testDir: ".", testMatch: "daily-recording.spec.ts", workers: 1,
  use: { baseURL, browserName: "chromium", serviceWorkers: "block" },
  webServer: { command: `pnpm exec vite --host 127.0.0.1 --port ${port} --strictPort`, cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: baseURL, timeout: 90_000, reuseExistingServer: false } });
