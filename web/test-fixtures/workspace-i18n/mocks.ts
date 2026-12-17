export const refresh = async () => true;
export const logout = async () => {};
export const switchAccount = async () => {};
export const getEnteredWorkspace = () => ({name: "Alpha", slug: "alpha", dbName: "ws_alpha"});
export const getConnectionState = () => "open";
export const loadWorkspaces = async () => ({
  currentDbName: "ws_alpha", canCreate: true,
  workspaces: [
    { name: "Alpha", slug: "alpha", dbName: "ws_alpha", role: "admin" },
    { name: "Beta", slug: "beta", dbName: "ws_beta", role: "participant" },
  ],
});
export const switchWorkspace = async () => ({ ok: false, reason: "forbidden" });
export const api = { api: { "pro-trial": {
  accounts: { $get: async () => Response.json([{ key: "demo", name: "Acme" }]) },
  preview: { $get: async () => Response.json({
    startedAt: "2026-12-04T00:00:00Z", endsAt: "2026-12-11T00:00:00Z",
    revision: "demo", researchRate: 5, allowance: 1000,
    collections: [{ key: "demo", label: "Acme Collection" }], capacity: [{ label: "Acme Tables", limit: 100 }],
    reminderHours: [24, 48], excludes: ["专业模块", "Max API/MCP 与批量复制", "自动充值和自动转付费"],
    expiry: "到期直接进入保留模式，自己的成果保留；全文与追问按当前权限重新核验。", fixture: true,
  }) },
} } };
