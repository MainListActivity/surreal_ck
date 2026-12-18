import { fileURLToPath } from "node:url";
import { mergeConfig, type Plugin } from "vite";
import base from "./shadcn-ui.vite.config";

const fixtures: Plugin = {
  name: "mobile-fixtures", enforce: "pre",
  load(id) {
    if (id !== "\0mobile-db") return null;
    return `export * from "/src/lib/surreal.ts";
      export function getSurreal() { return { async query() { return []; }, async liveTable() { return () => {}; } }; }`;
  },
  resolveId(source, importer) {
    if (source.endsWith("/surreal")) return "\0mobile-db";
    if (importer && /\/(WorkspaceScreen|SideNav|WorkspaceSettingsScreen|MeetingScreen|FieldsModal|FieldManagerPanel|GridView|EditorTopbar|InviteMemberDialog)\.svelte$/u.test(importer)
      && /\/lib\/(workspace-store\.svelte|permissions\.svelte|members-data|workbooks\.svelte|workbook-templates\.svelte)$/u.test(source)) {
      return fileURLToPath(new URL("./mocks/mobile.ts", import.meta.url));
    }
    return null;
  },
};
const config = mergeConfig({ plugins: [fixtures] }, {
  ...base,
  optimizeDeps: { entries: ["e2e/mobile.html"], include: ["livekit-client", "marked"] },
});

export default {
  ...config,
  // Production-mode fixture bundle: same UI modules and lazy chunks, only the
  // isolated browser fixture entry and its transport mocks are substituted.
  build: {
    ...config.build,
    outDir: fileURLToPath(new URL("../node_modules/.cache/playwright-mobile-dist/", import.meta.url)),
    reportCompressedSize: false,
    rollupOptions: {
      ...config.build?.rollupOptions,
      input: { mobile: fileURLToPath(new URL("./mobile.html", import.meta.url)) },
    },
  },
};
