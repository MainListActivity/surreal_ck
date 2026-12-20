export { createBrowserContentReader, getCurrentWorkspace } from "../../test-fixtures/research-citation/mocks";
export const isWorkspaceAdmin = () => true;
export const isWorkspaceWriteLocked = () => false;
export const getWorkspaceWriteStatus = () => "writable" as const;
export const createBrowserContentSearch = () => ({
  open: async () => "ready",
  close: async () => {},
  deadlineSeconds: () => Date.now() / 1000 + 300,
  search: async () => ({
    total: 1, nextCursor: null,
    items: [{ id: "example", publicId: "a-v1", title: "测试内容 · 固定版本", kind: "legislation", revision: 1, sourceUrl: "https://example.invalid" }],
  }),
});
export const searchBrowserLegalSemantics = async () => ({ items: [], capability: "keyword" });
export const getConnectionState = () => "open";
export const getCurrentUser = () => ({ displayName: "Example" });
export const canWriteSharedStructure = () => true;
export const workbooksStore = { workbooks: [], trashWorkbooks: [], loading: false, error: null, load: async () => {}, listTrash: async () => [] };
export const workbookTemplatesStore = { templates: [], loading: false, error: null, loadedDb: null, load: async () => {}, ensureLoaded: async () => {} };
export const setCurrentUserDisplayName = () => {};
export const loadCurrentUser = async () => ({ displayName: "Example", isAdmin: true });
export const saveDisplayName = async () => {};
