import { mergeConfig } from "vite";
import base from "../vite.config";
import { testSitekey } from "./turnstile-fixture";

export default mergeConfig(base, {
  envDir: false,
  envPrefix: [],
  define: { "import.meta.env.VITE_TURNSTILE_SITEKEY": JSON.stringify(testSitekey) },
  build: { outDir: "../dist/claims-portal-browser", emptyOutDir: true },
});
