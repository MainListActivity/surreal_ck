import { describe, expect, test } from "bun:test";
import type { OpsAlert } from "./ops-alert";
import { buildConvergenceOpsAlert, createConvergenceOpsAlertSink, type ConvergenceOpsAlertItem } from "./convergence-alert";

function item(overrides: Partial<ConvergenceOpsAlertItem> = {}): ConvergenceOpsAlertItem {
  return {
    objectKey: "workspace:stale-1",
    slug: "stale-1",
    stage: "policy_applied",
    createdAt: "2026-12-04T12:35:00.000Z",
    result: "cleaned",
    ...overrides,
  };
}

describe("convergence ops alert", () => {
  test("一轮多个对象只生成一条汇总告警，内容含 slug、阶段、创建时间与处理结果", () => {
    const alert = buildConvergenceOpsAlert({
      converger: "workspace-provisioning",
      items: [item(), item({ objectKey: "workspace:stale-2", slug: "stale-2" })],
    });
    expect(alert).toMatchObject({
      severity: "warning",
      title: "工作区开通收敛：已补偿清理 2 个卡住开通",
      detail: {
        converger: "workspace-provisioning",
        count: 2,
        items: [
          { slug: "stale-1", stage: "policy_applied", createdAt: "2026-12-04T12:35:00.000Z", result: "cleaned" },
          { slug: "stale-2", stage: "policy_applied", createdAt: "2026-12-04T12:35:00.000Z", result: "cleaned" },
        ],
      },
    });
    expect(alert?.key).toMatch(/^workspace-provisioning:convergence:[a-f0-9]{32}$/u);
    expect(JSON.stringify(alert?.detail)).not.toMatch(/email|activation_url|token|secret/iu);
  });

  test("单轮 20 个最长 slug 的汇总 detail 仍低于公司出口 4KB 限长", () => {
    const alert = buildConvergenceOpsAlert({
      converger: "ops-invitation",
      items: Array.from({ length: 20 }, (_, index) => item({
        objectKey: `ops_invitation:${index}`,
        slug: `${`s${index}`.padEnd(4, "0")}-${"x".repeat(35)}`.slice(0, 40),
        stage: "invite_processing",
        result: "marked_failed",
      })),
    });
    expect(alert).not.toBeNull();
    expect(new TextEncoder().encode(JSON.stringify(alert?.detail)).length).toBeLessThanOrEqual(4_096);
  });

  test("邀请收敛使用 invite_processing 阶段与 marked_failed 结果", () => {
    const alert = buildConvergenceOpsAlert({
      converger: "ops-invitation",
      items: [item({ objectKey: "ops_invitation:stale", slug: "invite-stale", stage: "invite_processing", result: "marked_failed" })],
    });
    expect(alert).toMatchObject({
      title: "邀请开通收敛：已标记 1 个可重试失败",
      detail: {
        converger: "ops-invitation",
        items: [{ slug: "invite-stale", stage: "invite_processing", result: "marked_failed" }],
      },
    });
  });

  test("同一对象跨轮或换组合不重复告警，新对象仍并入下一条汇总", async () => {
    const sent: OpsAlert[] = [];
    const sink = createConvergenceOpsAlertSink({ send: async alert => { sent.push(alert); } });
    const first = item();
    const second = item({ objectKey: "workspace:stale-2", slug: "stale-2" });
    const third = item({ objectKey: "workspace:stale-3", slug: "stale-3" });

    await sink({ converger: "workspace-provisioning", items: [first, second] });
    await sink({ converger: "workspace-provisioning", items: [first] });
    await sink({ converger: "workspace-provisioning", items: [first, third] });

    expect(sent).toHaveLength(2);
    expect((sent[0]?.detail.items as unknown[]).length).toBe(2);
    expect(sent[1]?.detail.items).toEqual([{ slug: "stale-3", stage: "policy_applied", createdAt: "2026-12-04T12:35:00.000Z", result: "cleaned" }]);
  });

  test("没有实际收敛对象时不发送；告警发送失败只记录不抛出", async () => {
    let calls = 0;
    const logs: unknown[] = [];
    const sink = createConvergenceOpsAlertSink({
      send: async () => {
        calls += 1;
        throw new Error("company unavailable");
      },
      logError: (message, details) => { logs.push([message, details]); },
    });

    await sink({ converger: "workspace-provisioning", items: [] });
    expect(calls).toBe(0);
    await expect(sink({ converger: "workspace-provisioning", items: [item()] })).resolves.toBeUndefined();
    expect(calls).toBe(1);
    expect(logs).toEqual([["[ops-alert] 收敛告警发送失败", {
      key: expect.stringMatching(/^workspace-provisioning:convergence:/u),
      reason: "company unavailable",
    }]]);
  });
});
