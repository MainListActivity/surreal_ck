export * from "./en-sweep";
export const setCurrentWorkspaceName = () => {};
export const canWriteEntityData = () => true;
export const loadMembers = async () => [{ id: "member:1", displayName: "Example", email: "example@example.invalid", isAdmin: false }];
export const addMember = () => {};
export const removeMember = () => {};
export const updateMemberRole = () => {};
export const editorAccessLevel = () => "editable";

export const getWorkspaceRecoveryNotice = () => "none" as const;

// Private browser role fixtures are selected explicitly by a test-only cookie.
export function getCurrentWorkspace() {
  const role = typeof document === "undefined"
    ? undefined
    : document.cookie.match(/(?:^|; )fixture_roster_role=(admin|participant)/)?.[1];
  return { slug: "fixture", dbName: "ws_fixture", ...(role ? { role } : {}) };
}
