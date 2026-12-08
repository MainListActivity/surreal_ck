import { mount } from "svelte";
import OfficeScreen from "../src/screens/OfficeScreen.svelte";

declare global {
  interface Window {
    __officeOpenRuntime?: (input: unknown) => Promise<unknown>;
    __officeIsAdmin?: boolean;
    officeUiState?: { closeCalls: number; refreshCalls: number };
  }
}

const url = new URL(window.location.href);
const scenario = url.searchParams.get("case") ?? "loaded";
window.__officeIsAdmin = url.searchParams.get("admin") !== "0";

function snapshot(kind: "loaded" | "empty" | "reconnecting") {
  const employees = kind === "empty" ? [] : [
    {
      id: "user:ve_pm",
      email: "pm@virtual.test",
      displayName: "项目经理",
      roleKey: "project-manager",
      isVirtual: true,
      isAdmin: false,
      status: "active" as const,
      lastActiveAt: "2026-09-30T01:30:00.000Z",
      createdAt: "2026-09-30T00:00:00.000Z",
    },
    {
      id: "user:human1",
      email: "owner@example.test",
      displayName: "Owner",
      roleKey: null,
      isVirtual: false,
      isAdmin: true,
      status: "provisioning" as const,
      lastActiveAt: null,
      createdAt: "2026-09-30T00:00:00.000Z",
    },
  ];
  const tasks = kind === "empty" ? [] : [{
    id: "office_task:t1",
    goal: "整理债权申报材料",
    status: "in_progress" as const,
    assignerId: "user:human1",
    assigneeId: "user:ve_pm",
    parentId: null,
    depth: 0,
    dueAt: null,
    resultSummary: null,
    createdAt: "2026-09-30T01:00:00.000Z",
    updatedAt: "2026-09-30T01:00:00.000Z",
  }];
  const messages = kind === "empty" ? [] : [{
    id: "office_message:m1",
    authorId: "user:ve_pm",
    taskId: "office_task:t1",
    toId: "user:human1",
    body: "已开始检查材料",
    createdAt: "2026-09-30T01:10:00.000Z",
  }];
  const reports = kind === "empty" ? [] : [{
    id: "office_report:r1",
    authorId: "user:ve_pm",
    toId: "user:human1",
    taskId: "office_task:t1",
    summary: "第一份真实库报告",
    nextSteps: ["补充签收单"],
    blockedBy: null,
    createdAt: "2026-09-30T01:20:00.000Z",
  }];
  const notifications = kind === "empty" ? [] : [{
    id: "user_notification:n1",
    purpose: "claims-risk" as const,
    riskType: "missing-material" as const,
    title: "缺少签收单",
    body: "请补充 2024 年签收单",
    fromEmployeeId: "user:ve_pm",
    toUserId: "user:human1",
    taskId: "office_task:t1",
    payload: {},
    resolvedAt: null,
    resolution: null,
    createdAt: "2026-09-30T01:30:00.000Z",
  }];
  return {
    status: "ready" as const,
    connection: kind === "reconnecting" ? "reconnecting" as const : "connected" as const,
    refreshing: false,
    meta: kind === "empty" ? null : { goal: "完成年度债权申报", state: "active", primaryContactId: "user:human1", updatedAt: "2026-09-30T01:30:00.000Z" },
    employees,
    tasks,
    messages,
    reports,
    notifications,
    activity: kind === "empty" ? [] : [
      { id: "office_task:t1", at: "2026-09-30T01:00:00.000Z", sortKey: "office_task:t1", title: "整理债权申报材料", detail: "整理债权申报材料", taskId: "office_task:t1", kind: "task" as const, status: "in_progress" as const },
      { id: "office_message:m1", at: "2026-09-30T01:10:00.000Z", sortKey: "office_message:m1", title: "已开始检查材料", detail: "已开始检查材料", taskId: "office_task:t1", kind: "message" as const },
      { id: "office_report:r1", at: "2026-09-30T01:20:00.000Z", sortKey: "office_report:r1", title: "第一份真实库报告", detail: "第一份真实库报告", taskId: "office_task:t1", kind: "report" as const },
      { id: "user_notification:n1", at: "2026-09-30T01:30:00.000Z", sortKey: "user_notification:n1", title: "缺少签收单", detail: "请补充 2024 年签收单", taskId: "office_task:t1", kind: "notification" as const, purpose: "claims-risk" as const, riskType: "missing-material" as const },
    ],
    error: null,
  };
}

window.officeUiState = { closeCalls: 0, refreshCalls: 0 };
window.__officeOpenRuntime = async () => {
  if (scenario === "loading") return await new Promise(() => undefined);
  if (scenario === "error") throw new Error("fixture database unavailable");
  const current = snapshot(scenario === "empty" ? "empty" : scenario === "reconnecting" ? "reconnecting" : "loaded");
  return {
    snapshot: current,
    async refresh() { window.officeUiState!.refreshCalls += 1; },
    async resolveNotification() { return { ok: true }; },
    async lifecycleAction() { return { ok: true, status: "paused" }; },
    async close() { window.officeUiState!.closeCalls += 1; },
  };
};

mount(OfficeScreen, { target: document.querySelector("#app")!, props: { slug: "acme" } });
document.body.dataset.ready = "true";
