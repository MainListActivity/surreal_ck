export const isWorkspaceAdmin = () => location.hash !== "#participant";
export const getCurrentWorkspace = () => ({
  slug: "example", name: location.hash === "#export" ? "中文样例" : "Example",
  role: isWorkspaceAdmin() ? "admin" : "participant",
});
export const getCurrentUser = () => null;
export const getConnectionState = () => "open";
export const setCurrentWorkspaceName = () => {};
export const canWriteSharedStructure = () => false;
export const getToken = () => sessionStorage.getItem("oidc.access_token");
export const parseUserFromToken = () => ({ email: "qa-example@qa.maplayer.top" });
export async function refresh(options: { force: boolean }) {
  if (!options.force || !sessionStorage.getItem("verified")) return getToken();
  sessionStorage.setItem("oidc.access_token", "renewed");
  return getToken();
}
