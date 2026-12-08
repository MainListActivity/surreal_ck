import { mergeConfig, type Plugin } from "vite";
import { fileURLToPath } from "node:url";
import base from "../vite.config";

const emptyComponent = fileURLToPath(new URL("./mocks/Empty.svelte", import.meta.url));

function officeMocks(): Plugin {
  return {
    name: "vo04-office-ui-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer?.endsWith("OfficeScreen.svelte")) return null;
      if (source === "../lib/office-runtime") return "\0vo04-office-runtime-mock";
      if (source === "../lib/surreal") return "\0vo04-surreal-mock";
      if (source === "../lib/permissions.svelte") return "\0vo04-permissions-mock";
      if (source === "../lib/workspace-store.svelte") return "\0vo04-workspace-store-mock";
      if (source === "../lib/office-lifecycle") return "\0vo04-lifecycle-mock";
      if (source === "../components/RiskNotificationInbox.svelte" || source === "../components/OfficeOnboardingPanel.svelte") return emptyComponent;
      return null;
    },
    load(id) {
      if (id === "\0vo04-office-runtime-mock") {
        return `export async function openOfficeRuntime(input) { return await window.__officeOpenRuntime(input); }`;
      }
      if (id === "\0vo04-surreal-mock") return `export function getSurreal() { return {}; }`;
      if (id === "\0vo04-permissions-mock") return `export function canWriteSharedStructure() { return window.__officeIsAdmin !== false; }`;
      if (id === "\0vo04-workspace-store-mock") return `export function isWorkspaceWriteLocked() { return false; }`;
      if (id === "\0vo04-lifecycle-mock") return `export function createOfficeLifecycleClient() { return async () => ({ ok: true, status: "paused" }); }`;
      return null;
    },
  };
}

export default mergeConfig(base, {
  plugins: [officeMocks()],
});
