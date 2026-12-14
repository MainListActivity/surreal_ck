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
        handler(html, { path, bundle }) {
          if (path !== "/index.html" || !bundle) return;
          // 预取首屏模块，不执行代码或发业务请求。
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
          // 登录后的 App 和直连 SDK 在列表请求之后才会执行。提前传输这两个
          // 大模块，不递归抢占连接，也不把页面、图表或会议模块引入其他路由。
          for (const chunk of Object.values(bundle)) {
            if (chunk.type !== "chunk" || !chunk.moduleIds.some((id) => id.endsWith("/src/App.svelte"))) continue;
            files.add(chunk.fileName);
            for (const dep of chunk.imports) {
              const shared = bundle[dep];
              if (shared?.type === "chunk" && shared.moduleIds.some((id) => id.includes("/node_modules/surrealdb/"))) {
                files.add(dep);
              }
            }
          }
          // 只传输首屏页面本身，延迟执行与失败恢复仍归 App 和 LazyScreen。
          const screens: Record<string, string> = {};
          for (const chunk of Object.values(bundle)) {
            if (chunk.type !== "chunk") continue;
            if (chunk.facadeModuleId?.endsWith("/screens/EditorScreen.svelte")) screens.editor = chunk.fileName;
            if (chunk.facadeModuleId?.endsWith("/screens/WorkspaceScreen.svelte")) screens.home = chunk.fileName;
          }
          // 普通内联脚本会等前面的样式表。保留入口守护及 Vite 入口预载的优先级，
          // 在第一个样式表之前启动剩余预载，避免重复请求入口已经引用的模块。
          const marker = '<link rel="stylesheet"';
          const hints = [...files].filter((file) => !html.includes(`href="/${file}"`));
          if (!hints.length || !html.includes(marker)) return;
          const script = `<script>(() => {
            if (location.pathname !== "/" && !location.pathname.startsWith("/w/")) return;
            try {
              if (!(Number(sessionStorage.getItem("oidc.exp")) * 1000 > Date.now())) return;
            } catch { return; }
            const hints = ${JSON.stringify(hints)};
            const screens = ${JSON.stringify(screens)};
            const path = location.pathname.split("/");
            if (path[3] === "wb" && path[4] && screens.editor) hints.push(screens.editor);
            else if ((location.pathname === "/" || (path[2] && !path[3])) && screens.home) hints.push(screens.home);
            for (const file of hints) {
              const link = document.createElement("link");
              link.rel = "modulepreload";
              link.crossOrigin = "";
              link.href = "/" + file;
              document.head.append(link);
            }
          })();</script>`;
          return html.replace(marker, () => script + marker);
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
