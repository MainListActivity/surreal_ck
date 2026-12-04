import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
export default defineConfig({
  root: path("."),
  plugins: [tailwindcss(), svelte({ compilerOptions: { runes: true } })],
  resolve: { alias: [
    { find: "$lib", replacement: path("../../src/lib") },
    { find: /^\.\.\/lib\/(auth|api|switch-workspace\.svelte|workspace-store\.svelte)$/, replacement: path("mocks.ts") },
  ] },
  server: { host: "127.0.0.1", port: 18524, strictPort: true, fs: { allow: [path("../../..")] } },
});
