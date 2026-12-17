export * from "./en-sweep";
export const setCurrentWorkspaceName = () => {};
export const canWriteEntityData = () => true;
export const loadMembers = async () => [{ id: "member:1", displayName: "Example", email: "example@example.invalid", isAdmin: false }];
export const addMember = () => {};
export const removeMember = () => {};
export const updateMemberRole = () => {};
export const editorAccessLevel = () => "editable";

export const getWorkspaceRecoveryNotice = () => "none" as const;
