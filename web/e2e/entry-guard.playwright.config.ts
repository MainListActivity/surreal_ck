import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = 18816;
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: ".",
  testMatch: ["entry-guard.spec.ts", "public-language.spec.ts"],
  use: { baseURL, browserName: "chromium" },
  webServer: {
    command: `SCK_RELEASE_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa SCK_DEPLOYMENT_ID=1-1 pnpm build && pnpm exec vite preview --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: baseURL,
    timeout: 120_000,
  },
});
