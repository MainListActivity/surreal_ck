export const getCurrentWorkspace = () => ({ slug: "example", name: "Example", role: "admin" });
export const getCurrentUser = () => null;
export const getConnectionState = () => "open";
export const setCurrentWorkspaceName = () => {};
export const isWorkspaceAdmin = () => true;
export const canWriteSharedStructure = () => false;
export const getToken = () => sessionStorage.getItem("oidc.access_token");
export const parseUserFromToken = () => ({ email: "qa-example@qa.maplayer.top" });
export const createAccountSwitchUrl = async () => location.origin + "/mock-resend";
export async function refresh(options: { force: boolean }) {
  if (!options.force || !sessionStorage.getItem("verified")) return getToken();
  sessionStorage.setItem("oidc.access_token", "renewed");
  return getToken();
}
