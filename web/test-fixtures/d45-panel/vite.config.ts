import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { fileURLToPath } from "node:url";
const local = (s:string) => fileURLToPath(new URL(s, import.meta.url));
export default defineConfig({
  root:local("."), cacheDir:local("../../node_modules/.vite-d45-panel"), plugins:[{name:"d45-fixture",enforce:"pre",resolveId(src, importer){
    if (!importer) return;
    if (importer.endsWith("/App.svelte") && src.endsWith(".svelte") && !src.includes("/lib/")) {
      // 保留真实异步挂载边界，只替换容器内的业务页面。
      if (src === "./components/LazyScreen.svelte") return;
      return src.endsWith("/WorkspaceScreen.svelte") ? local("Workspace.svelte") : local("../../e2e/mocks/Empty.svelte");
    }
    if (importer.endsWith("/WorkspaceSwitcherPanel.svelte") && ["./CreateWorkspaceDialog.svelte","./WorkspaceLanguagePicker.svelte"].includes(src))
      return local("../../e2e/mocks/Empty.svelte");
    if (/\/(auth|api|surreal|profile-data|editor-store\.svelte|editor-ui\.svelte|dashboard-store\.svelte)$/.test(src)) return local("mocks.ts");
  }},svelte({compilerOptions:{runes:true}})],
  server:{host:"127.0.0.1",fs:{allow:[local("../../..")]}},
});
