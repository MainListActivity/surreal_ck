import { fileURLToPath } from "node:url";
import { mergeConfig, type Plugin } from "vite";
import base, { hostedWebRuntimeConfig, publicRuntimeHtml } from "../vite.config";

// 只 mock 传输层：getSurreal 返回内存查询假连接，
// reference-cache / searchReferenceCandidates 的真实 SQL 组装与裁剪逻辑原样运行。
function shadcnMocks(): Plugin {
  return {
    name: "shadcn-interaction-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (importer?.endsWith("/MeetingScreen.svelte")) {
        if (source === "../../lib/surreal") return "\0shadcn-surreal-mock";
        if (source === "../../lib/meeting/v1-connection") {
          return fileURLToPath(new URL("./mocks/keyboard-meeting.ts", import.meta.url));
        }
      }
      if (importer?.endsWith("/WorkspaceSettingsScreen.svelte") &&
          ["../lib/auth", "../lib/workspace-store.svelte", "../lib/permissions.svelte"].includes(source)) {
        return fileURLToPath(new URL("./mocks/checkout.ts", import.meta.url));
      }
      if (importer && /\/(ContentReaderScreen|ContentEntryScreen|AdminConsoleScreen|HomeScreen|ProfileScreen)\.svelte$/u.test(importer)
        && /^\.\.\/lib\/(content-reader-browser|content-search-browser|workspace-store\.svelte|permissions\.svelte|workbooks\.svelte|workbook-templates\.svelte|profile-data)$/u.test(source)) {
        return fileURLToPath(new URL("./mocks/en-sweep.ts", import.meta.url));
      }
      if (importer?.endsWith("/ChangesPanel.svelte") && source === "../../../lib/surreal") return "\0shadcn-surreal-mock";
      if (source === "../lib/surreal" || source === "./surreal") return "\0shadcn-surreal-mock";
      return null;
    },
    load(id) {
      if (id !== "\0shadcn-surreal-mock") return null;
      return `export * from "/src/lib/surreal.ts";
      import { connectSurreal as realConnectSurreal } from "/src/lib/surreal.ts";
      import { gridRowOrderConn } from "/e2e/mocks/grid-row-order.ts";
      export function connectSurreal(input) {
        return gridRowOrderConn ? Promise.resolve(gridRowOrderConn) : realConnectSurreal(input);
      }
      export function getSurreal() {
        if (gridRowOrderConn) return gridRowOrderConn;
        return {
          async query(_sql, bindings = {}) {
            const rows = window.__refRows ?? [];
            const tb = bindings.tb;
            let rs = tb ? rows.filter((r) => String(r.id).startsWith(tb + ":")) : rows;
            if (bindings.ids) {
              const wanted = new Set(bindings.ids.map((x) => String(x)));
              const norm = (x) => String(x).replace(/[⟨⟩\u27e8\u27e9]/g, "");
              rs = rs.filter((r) => { const idn = norm(r.id); return [...wanted].some((w) => norm(w) === idn); });
            }
            if (bindings.q) {
              rs = rs.filter((r) => Object.values(r).some((v) => typeof v === "string" && v.includes(bindings.q)));
            }
            return rs;
          },
        };
      }
      export function workspaceId() { return "ws-test"; }`;
    },
  };
}

export default mergeConfig(base, {
  // Discover the test graphs before the browser starts its fake clock.
  // A dev-server reload would discard the in-page fetch counters.
  optimizeDeps: { entries: ["e2e/en-sweep.html", "e2e/idle-budget.html", "e2e/shadcn-harness.html"] },
  server: { hmr: false },
  plugins: [shadcnMocks(), publicRuntimeHtml(path => {
    const origin = path === "/e2e/mobile.html" ? "http://127.0.0.1:19261" : "http://127.0.0.1:18766";
    return hostedWebRuntimeConfig({
      VITE_SURREAL_URL: "ws://127.0.0.1:8080/rpc",
      VITE_OIDC_ISSUER: "https://o.example.test/t/ck",
      VITE_OIDC_CLIENT_ID: "shadcn-browser-fixture",
      VITE_OIDC_AUDIENCE: "shadcn-browser-fixture",
      VITE_OIDC_REDIRECT_URI: origin + "/auth/callback",
    })!;
  })],
});
