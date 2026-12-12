import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  envDir: "..",
  resolve: {
    alias: {
      $lib: fileURLToPath(new URL("./src/lib", import.meta.url)),
    },
  },
  plugins: [
    {
      name: "workspace-startup-hints",
      apply: "build",
      transformIndexHtml: {
        order: "post",
        handler(_html, { path, bundle }) {
          if (path !== "/index.html" || !bundle) return;
          // 仅预取入口之后的认证、路由与列表客户端，不执行模块或发业务请求。
          // 从构建图读取哈希和静态依赖，避免硬编码文件名或跨发布引用旧包。
          const files = new Set<string>();
          function include(file: string) {
            const chunk = bundle?.[file];
            if (!chunk || chunk.type !== "chunk" || files.has(file) || chunk.isEntry) return;
            files.add(file);
            chunk.imports.forEach(include);
          }
          for (const chunk of Object.values(bundle)) {
            if (chunk.type === "chunk" && chunk.moduleIds.some((id) => /\/src\/lib\/(auth|route|api)\.ts$/.test(id))) {
              include(chunk.fileName);
            }
          }
          if (!files.size) return;
          return [{
            tag: "script",
            injectTo: "body",
            children: `(() => {
              if (location.pathname !== "/" && !location.pathname.startsWith("/w/")) return;
              try {
                if (!(Number(sessionStorage.getItem("oidc.exp")) * 1000 > Date.now())) return;
              } catch { return; }
              for (const file of ${JSON.stringify([...files])}) {
                if (document.querySelector('link[href="/' + file + '"]')) continue;
                const link = document.createElement("link");
                link.rel = "modulepreload";
                link.crossOrigin = "";
                link.href = "/" + file;
                document.head.append(link);
              }
            })();`,
          }];
        },
      },
    },
    {
      name: "runtime-release",
      generateBundle() {
        const sha = process.env.SCK_RELEASE_SHA;
        const deploymentId = process.env.SCK_DEPLOYMENT_ID;
        this.emitFile({ type: "asset", fileName: "runtime-version.json", source: JSON.stringify(
          sha && /^[a-f0-9]{40}$/.test(sha) && deploymentId && /^[0-9]+-[0-9]+$/.test(deploymentId)
            ? { sha, deploymentId } : { sha: null, deploymentId: null },
        ) });
      },
    },
    tailwindcss(),
    svelte({
      compilerOptions: {
        runes: true,
      },
    }),
  ],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:8080",
        ws: true,
        changeOrigin: true,
      },
      "/ws": {
        target: "ws://localhost:8080",
        ws: true,
        changeOrigin: true,
      },
    },
  },
  optimizeDeps: {
    entries: ["index.html"],
    exclude: ["@revolist/svelte-datagrid", "@revolist/revogrid"],
  },
  build: {
    target: "esnext",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        authEmbed: fileURLToPath(new URL("./auth/embed.html", import.meta.url)),
      },
    },
  },
});
