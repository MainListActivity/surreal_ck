import { defineConfig, devices } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = 18766;
const origin = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: ".",
  testMatch: ["shadcn-interaction.spec.ts", "d45-panel.spec.ts", "idle-budget.spec.ts", "en-sweep.spec.ts", "grid-input.spec.ts", "keyboard-viewport.spec.ts", "meeting-exit.spec.ts"],
  workers: 1,
  forbidOnly: !!process.env.CI,
  outputDir: "../test-results/shadcn-interaction",
  use: { baseURL: origin, browserName: "chromium", serviceWorkers: "block", trace: "retain-on-failure" },
  projects: process.env.QA_WEBKIT === "1"
    ? ["iPhone 14", "iPad (gen 7)"].map((name) => ({ name, use: { ...devices[name], browserName: "webkit" } }))
    : undefined,
  webServer: [{
    command: `pnpm exec vite --config e2e/shadcn-ui.vite.config.ts --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: `${origin}/e2e/shadcn-harness.html`,
    timeout: 60_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  }, {
    command: "pnpm exec vite build --config test-fixtures/d45-panel/vite.config.ts && pnpm exec vite preview --config test-fixtures/d45-panel/vite.config.ts --host 127.0.0.1 --port 18778 --strictPort",
    cwd: fileURLToPath(new URL("../", import.meta.url)), url: "http://127.0.0.1:18778",
    reuseExistingServer: false, timeout: 60_000,
  }],
});
