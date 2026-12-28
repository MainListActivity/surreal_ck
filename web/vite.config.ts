import { defineConfig, loadEnv, normalizePath, type Plugin } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isWorkbookEditPreloadAsset, workbookEditPreloadName } from "./src/lib/workbook-edit-preload";

import { injectWebRuntimeConfig, validateWebRuntimeConfig, WEB_RUNTIME_CONFIG_PLACEHOLDER } from "@surreal-ck/shared/web-runtime-config";
import type { WebRuntimeConfig } from "@surreal-ck/shared/web-runtime-config";

const rootEnvDirectory = fileURLToPath(new URL("../", import.meta.url));
const hostedProfile = {
  appOrigin: "https://l.maplayer.top",
  checkoutOrigin: "https://www.maplayer.top",
  interactiveOidc: {
    issuer: "https://o.maplayer.top/t/ck",
    audience: "https://auth.maplayer.top",
    authorizeUrl: "https://auth.maplayer.top/api/t/ck/authorize",
  },
} as const;

/** Preserve Vite's existing values; validate before writing any hosted HTML. */
export function hostedWebRuntimeConfig(values: Record<string, string | undefined>): WebRuntimeConfig | undefined {
  const names = ["VITE_SURREAL_URL", "VITE_OIDC_ISSUER", "VITE_OIDC_CLIENT_ID", "VITE_OIDC_REDIRECT_URI", "VITE_OIDC_AUDIENCE"] as const;
  if (!names.every(name => !!values[name])) return undefined;
  const redirectUri = values.VITE_OIDC_REDIRECT_URI!;
  return validateWebRuntimeConfig({
    schemaVersion: 1, mode: "hosted", apiBaseUrl: values.VITE_API_BASE_URL ?? "",
    surrealUrl: values.VITE_SURREAL_URL,
    oidc: { issuer: values.VITE_OIDC_ISSUER, clientId: values.VITE_OIDC_CLIENT_ID, redirectUri, audience: values.VITE_OIDC_AUDIENCE },
    ...(values.VITE_MEETING_STREAM_ORIGIN?.trim() ? { meetingStreamOrigin: values.VITE_MEETING_STREAM_ORIGIN.trim() } : {}),
    ...(values.VITE_TURNSTILE_SITEKEY?.trim() ? { turnstileSiteKey: values.VITE_TURNSTILE_SITEKEY.trim() } : {}),
    hosted: hostedProfile,
  }, { pageOrigin: new URL(redirectUri).origin });
}

export function publicRuntimeHtml(fixture?: (path: string) => WebRuntimeConfig): Plugin {
  let runtime: WebRuntimeConfig | undefined;
  return {
    name: "public-runtime-html",
    config(config, { mode }) {
      if (fixture) return;
      const values = config.envDir === false ? process.env : loadEnv(mode, rootEnvDirectory, "VITE_");
      return { define: { "import.meta.env.VITE_SURREAL_LOG_QUERIES": JSON.stringify(values.VITE_SURREAL_LOG_QUERIES ?? "") } };
    },
    configResolved(config) {
      if (fixture) return;
      // Neutral customer-delivery archives deliberately contain only the template, not hosted settings.
      if (process.env.SCK_WEB_DELIVERY_TEMPLATE === "1") {
        if (/^\d+-\d+$/u.test(process.env.SCK_DEPLOYMENT_ID ?? "")) throw new Error("Hosted release requires filled Web runtime settings");
        return;
      }
      const values = config.envDir === false ? process.env : loadEnv(config.mode, config.envDir, "VITE_");
      runtime = hostedWebRuntimeConfig(values);
      if (!runtime && /^\d+-\d+$/u.test(process.env.SCK_DEPLOYMENT_ID ?? "")) {
        throw new Error("Missing required public Web runtime settings for hosted release");
      }
    },
    transformIndexHtml: {
      order: "pre",
      handler(html, ctx) {
        const selected = fixture?.(ctx.path) ?? runtime;
        if (!selected || (process.env.SCK_WEB_DELIVERY_TEMPLATE === "1")) return html;
        // Isolated Vite harnesses are not in the released bundle.
        if (fixture && ctx.path.startsWith("/e2e/") && !html.includes(WEB_RUNTIME_CONFIG_PLACEHOLDER)) {
          html = html.replace("<head>", "<head>" + WEB_RUNTIME_CONFIG_PLACEHOLDER);
        }
        if (!html.includes(WEB_RUNTIME_CONFIG_PLACEHOLDER)) return html;
        return injectWebRuntimeConfig(html, selected, { pageOrigin: new URL(selected.oidc.redirectUri).origin });
      },
    },
  };
}

const zodEntries = new Set(["zod", "zod/mini", "zod/v4", "zod/v4/mini", "zod/v4/core"]);
const zodGuard = normalizePath(fileURLToPath(new URL("./src/zod-jitless.ts", import.meta.url)));
const zodBridge = "\0sck:zod-with-jitless:";
const upstreamZod = "virtual:sck-unwrapped-zod:";

/** Zod-bearing features keep a single static evaluation barrier, not a serial import. */
export function browserZodJitless(): Plugin {
  return {
    name: "browser-zod-jitless",
    enforce: "pre",
    config(_config, { command }) {
      if (command === "serve") {
        // The virtual module hides bare imports from Vite's initial dependency scan.
        // Include both upfront so optimization cannot replace Svelte's runtime mid-mount.
        return { optimizeDeps: { include: ["zod", "zod/mini"] } };
      }
    },
    resolveId(source, importer, options) {
      if (source.startsWith(upstreamZod) && importer?.startsWith(zodBridge)) {
        const dependency = source.slice(upstreamZod.length);
        if (zodEntries.has(dependency)) return this.resolve(dependency, zodGuard, { skipSelf: true });
      }
      if (options.ssr || !importer || !zodEntries.has(source)) return;
      const caller = normalizePath(importer).split("?")[0];
      if (caller === zodGuard || caller?.includes("/node_modules/") || caller?.startsWith("\0")) return;
      return zodBridge + source;
    },
    load(id) {
      if (!id.startsWith(zodBridge)) return;
      const dependency = id.slice(zodBridge.length);
      if (!zodEntries.has(dependency)) return;
      const upstream = JSON.stringify(upstreamZod + dependency);
      const reexport = dependency === "zod" || dependency === "zod/v4" ? `export { default } from ${upstream};\n` : "";
      return `import ${JSON.stringify(zodGuard)};\nexport * from ${upstream};\n${reexport}`;
    },
  };
}

// 开发/本地 preview 与 Pages 静态路由一致，仅重写 HTML GET。
function claimsDocument(req: IncomingMessage, _res: ServerResponse, next: () => void) {
  if (req.method === "GET" && /^\/claims\/[^/?]+\/[^/?]+\/?(?:\?.*)?$/u.test(req.url ?? "")) {
    const queryAt = req.url?.indexOf("?") ?? -1;
    req.url = "/claims-start.html" + (queryAt >= 0 ? req.url?.slice(queryAt) : "");
  }
  next();
}

export default defineConfig({
  define: { "import.meta.env.SCK_RELEASE_SHA": JSON.stringify(process.env.SCK_RELEASE_SHA ?? "") },
  envDir: "..",
  envPrefix: [],
  resolve: {
    alias: {
      $lib: fileURLToPath(new URL("./src/lib", import.meta.url)),
    },
  },
  plugins: [
    publicRuntimeHtml(),
    {
      name: "collaboration-design-preview",
      apply: "serve",
      transformIndexHtml: {
        order: "pre",
        handler(html, { path, originalUrl }) {
          if (path !== "/index.html" || originalUrl?.split("?")[0] !== "/collaboration") return;
          return html.replace("/src/main.ts", "/src/collaboration/preview.ts")
            .replace("<title>吉吉</title>", "<title>吉吉 · 团队协作</title>");
        },
      },
    },
    browserZodJitless(),
    {
      name: "claims-static-document",
      configureServer(server) { server.middlewares.use(claimsDocument); },
      configurePreviewServer(server) { server.middlewares.use(claimsDocument); },
    },
    {
      name: "workspace-startup-hints",
      apply: "build",
      transformIndexHtml: {
        order: "post",
        handler(html, { path, bundle }) {
          if ((path !== "/index.html" && path !== "/claims-start.html") || !bundle) return;
          // 预取首屏模块，不执行代码或发业务请求。
          // 从构建图读取哈希和静态依赖，避免硬编码文件名或跨发布引用旧包。
          const files = new Set<string>();
          const loginFiles = new Set<string>();
          const signInFiles = new Set<string>();
          const signInStyles = new Set<string>();
          const connection = new Set<string>();
          const list = new Set<string>();
          function include(file: string, target: Set<string>) {
            const chunk = bundle?.[file];
            if (!chunk || chunk.type !== "chunk" || target.has(file) || chunk.isEntry) return;
            target.add(file);
            chunk.imports.forEach(dep => include(dep, target));
          }
          if (path === "/claims-start.html") {
            // 与入口脚本并行下载申报模块，仍由入口在首帧后执行并核验链接。
            for (const chunk of Object.values(bundle)) {
              if (chunk.type === "chunk" && chunk.moduleIds.some(id => id.endsWith("/src/claims-startup.ts"))) {
                include(chunk.fileName, files);
              }
            }
            return [...files].map(file => ({
              tag: "link", attrs: { rel: "modulepreload", crossorigin: "", href: "/" + file }, injectTo: "body" as const,
            }));
          }
          for (const chunk of Object.values(bundle)) {
            if (chunk.type !== "chunk") continue;
            if (chunk.moduleIds.some(id => id.includes("/node_modules/surrealdb/") || id.endsWith("/src/lib/quota/rejection.ts"))) connection.add(chunk.fileName);
            if (chunk.moduleIds.some(id => id.endsWith("/src/lib/surreal.ts"))) connection.add(chunk.fileName);
            if (chunk.moduleIds.some(id => id.endsWith("/src/lib/workbook-list.ts"))) list.add(chunk.fileName);
            if (chunk.moduleIds.some((id) => /\/src\/lib\/(auth|route|api)\.ts$/.test(id))) include(chunk.fileName, files);
            if (chunk.moduleIds.some((id) => id.endsWith("/src/lib/auth.ts"))) include(chunk.fileName, loginFiles);
            if (chunk.moduleIds.some((id) => id.endsWith("/src/routes/auth/login.svelte"))) {
              include(chunk.fileName, signInFiles);
            }
          }
          // 只预取当前构建的静态文件。预取不挂载登录页，不读取用户、不开会话。
          for (const file of signInFiles) {
            const chunk = bundle[file];
            if (chunk?.type === "chunk") {
              for (const css of chunk.viteMetadata?.importedCss ?? []) signInStyles.add(css);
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
          // 普通内联脚本会等前面的样式表。保留入口守护及 Vite 入口预载的优先级，
          // 在第一个样式表之前启动剩余预载，避免重复请求入口已经引用的模块。
          const marker = '<link rel="stylesheet"';
          const hints = [...files].filter((file) => !html.includes(`href="/${file}"`));
          const authHints = [...loginFiles].filter((file) => !html.includes(`href="/${file}"`));
          const loginView = [...signInFiles].filter((file) => !loginFiles.has(file) && !html.includes(`href="/${file}"`));
          const loginCss = [...signInStyles].filter((file) => !html.includes(`href="/${file}"`));
          if ((!hints.length && !authHints.length && !loginView.length) || !html.includes(marker)) return;
          const script = `<script>(() => {
            const path = location.pathname;
            let selected, preloadLogin = false;
            if (path === "/auth/login" || path === "/auth/callback") {
              selected = ${JSON.stringify(authHints)};
              preloadLogin = path === "/auth/login" && location.search === "";
            } else if (path === "/" || path.startsWith("/w/")) {
              let live = false;
              try { live = Number(sessionStorage.getItem("oidc.exp")) * 1000 > Date.now(); } catch {}
              // 只预载通用静态代码。是否有会话、是否跳转、能否兑换码仍通过原有入口判定。
              selected = live ? ${JSON.stringify(hints)} : ${JSON.stringify(authHints)};
              preloadLogin = !live && path === "/";
            } else { return; }
            if (preloadLogin && path !== "/") {
              selected = selected.concat(${JSON.stringify(loginView)});
              for (const file of ${JSON.stringify(loginCss)}) {
                const link = document.createElement("link");
                link.rel = "preload"; link.as = "style"; link.crossOrigin = ""; link.href = "/" + file;
                document.head.append(link);
              }
            }
            for (const file of selected) {
              const link = document.createElement("link");
              link.rel = "modulepreload";
              link.crossOrigin = "";
              if (preloadLogin) link.fetchPriority = "high";
              link.href = "/" + file;
              document.head.append(link);
            }
            // 手动停留的登录页可预暖同源静态分包。匿名首页马上离站，不能让
            // 跨导航的低优先级预取抢占 OIDC 带宽；返站后仍走原构建图。
            if (preloadLogin && path !== "/" && window.self === window.top) {
              for (const file of ${JSON.stringify([...connection])}) {
                fetch("/" + file, { priority: "low", keepalive: true }).catch(() => {});
              }
            }
          })();</script>`;
          return html.replace(marker, () => `<meta name="workbook-list-preload" content="${[...list].join(" ")}">` + script + marker);
        },
      },
    },
    {
      name: "workbook-edit-static-hint",
      apply: "build",
      transformIndexHtml: {
        order: "post",
        handler(_html, { path, bundle }) {
          if (path !== "/index.html" || !bundle) return;
          const modules = Object.values(bundle).filter(chunk => chunk.type === "chunk"
            && isWorkbookEditPreloadAsset(`/${chunk.fileName}`)
            && chunk.moduleIds.some(id => id.includes("/node_modules/@revolist/revogrid/")));
          if (!modules.length) return;
          // An inert marker: the browser fetches nothing until App opens a workbook.
          return [{ tag: "meta", attrs: { name: workbookEditPreloadName, content: modules.map(chunk => `/${chunk.fileName}`).join(" ") }, injectTo: "head" }];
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
    entries: ["index.html", "claims-start.html"],
    exclude: ["@revolist/svelte-datagrid", "@revolist/revogrid"],
  },
  build: {
    target: "esnext",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        codeSplitting: {
          // 合并选择器和工作簿首页的碎片请求，避免把共享依赖的整棵子树拉入回调页。
          groups: [{
            // Database transport and error constructors are used by real workspace
            // sessions, never by the public JSON filing form or its shared avatar.
            name: "database-sdk",
            test: /\/node_modules\/surrealdb\/dist\//,
            includeDependenciesRecursively: false,
          }, {
            name: "workspace-actions",
            test: /\/src\/components\/(AccountActions|WriteIssueNotice)\.svelte(?:\?|$)/,
            includeDependenciesRecursively: false,
          }, {
            name: "support-widget",
            test: /\/src\/(lib\/keyboard-viewport\.ts|components\/JijiSupportWidget\.svelte(?:\?|$))/,
            includeDependenciesRecursively: false,
          }, {
            // The login receipt only preloads the reader; leave writes/templates to their existing App imports.
            name: "workbook-list",
            test: /\/src\/lib\/workbook-list\.ts$/,
            includeDependenciesRecursively: false,
          }, {
            name: "workspace-connection",
            test: /\/(?:shared\/src\/(?:surreal-query-log|workspace-member-recheck)|src\/lib\/(?:i18n\/workbook-read(?:\.(?:zh|en))?|surreal|surreal-reconnect|surreal-close|record-id|reference-(cache(?:\.svelte)?|updates)|quota\/transaction-retry))\.ts$/,
            includeDependenciesRecursively: false,
          }, {
            name: "workspace-icons",
            test: /\/@lucide\/svelte\/dist\/icons\/(arrow-left-right|building-2|circle-alert|clipboard-list|clock|log-out|pin|plus|refresh-cw|search|x)\.svelte$/,
            includeDependenciesRecursively: false,
          }, {
            name: "picker-rows",
            test: /\/src\/(components\/(InviteVerificationHint|WorkspaceChoiceRows)\.svelte|lib\/i18n\/startup-picker(?:\.(?:en|zh))?\.ts)(?:\?|$)/,
            includeDependenciesRecursively: false,
          }, {
            // The public claims entry shares URL construction, not the
            // workspace client. Mixing them can pull SPA side effects into it.
            name: "public-api-url",
            test: /\/src\/lib\/api-url\.ts$/,
            includeDependenciesRecursively: false,
          }, {
            name: "workspace-request",
            test: /\/(?:src\/lib\/(?:startup-workspace|auth-embed-protocol|workspace-read-request|workspace-selection-receipt)|(?:shared\/src|src\/lib)\/workspace-request-observation)\.ts$/,
            includeDependenciesRecursively: false,
          }],
        },
      },
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        claims: fileURLToPath(new URL("./claims-start.html", import.meta.url)),
        authEmbed: fileURLToPath(new URL("./auth/embed.html", import.meta.url)),
      },
    },
  },
});
