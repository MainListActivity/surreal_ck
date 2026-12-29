export const isWorkspaceAdmin = () => location.hash !== "#participant";
export const getCurrentWorkspace = () => ({
  slug: "example", dbName: "ws_example", name: location.hash === "#export" ? "中文样例" : "Example",
  role: isWorkspaceAdmin() ? "admin" : "participant",
});
export const getCurrentUser = () => null;
export const getConnectionState = () => "open";
export const setCurrentWorkspaceName = () => {};
export const canWriteSharedStructure = () => location.search === "?admin" && isWorkspaceAdmin();
export const getToken = () => sessionStorage.getItem("oidc.access_token");
export const parseUserFromToken = (token: string) => ({
  emailVerified: token === "renewed",
});
export async function login(returnTo: string, options: { force: boolean }) {
  sessionStorage.setItem("checkout-login", JSON.stringify({ returnTo, options }));
}
export async function refresh(options: { force: boolean }) {
  if (!options.force || !sessionStorage.getItem("verified")) return getToken();
  sessionStorage.setItem("oidc.access_token", "renewed");
  return getToken();
}
