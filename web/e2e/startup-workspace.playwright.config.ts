import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = 18817;
const baseURL = `http://127.0.0.1:${port}`;
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;

export default defineConfig({
  testDir: ".",
  testMatch: "startup-workspace.spec.ts",
  // Separate output prevents a later suite from clearing earlier browser evidence.
  outputDir: "../test-results/startup-workspace",
  use: { baseURL, browserName: "chromium", launchOptions: { executablePath } },
  webServer: {
    command: `pnpm exec vite build --outDir dist/startup-e2e --emptyOutDir && pnpm exec vite preview --outDir dist/startup-e2e --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: baseURL,
    timeout: 120_000,
    env: {
      SCK_RELEASE_SHA: "a".repeat(40),
      VITE_OIDC_ISSUER: baseURL + "/idp",
      VITE_OIDC_AUDIENCE: "isolated-startup",
      VITE_OIDC_CLIENT_ID: "isolated-startup",
      VITE_OIDC_REDIRECT_URI: baseURL + "/auth/callback",
      VITE_SURREAL_URL: "ws://127.0.0.1:18818/rpc",
      VITE_API_BASE_URL: "",
    },
  },
});
