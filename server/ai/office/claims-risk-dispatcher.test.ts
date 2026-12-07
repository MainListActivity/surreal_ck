import { describe, expect, test } from "bun:test";
import type { ClaimsRiskStore } from "./daily-claims-risk";
import {
  CLAIMS_RISK_REASON,
  ensureClaimsRiskEmployee,
  claimsRiskEnabled,
  dispatchClaimsRiskReminder,
  shanghaiDateKey,
  registerClaimsRiskHandler,
  type RootEmployeeProvisioningSession,
} from "./claims-risk-dispatcher";
import type {
  TriggerDelivery,
  TriggerEnvelope,
  TriggerHandler,
  TriggerSession,
} from "./employee-trigger-runtime";

function captureHandler(): {
  runtime: { registerHandler(reason: string, handler: TriggerHandler): void };
  run: (trigger: Partial<TriggerEnvelope>, session: TriggerSession) => Promise<unknown>;
} {
  let handler: TriggerHandler | undefined;
  return {
    runtime: {
      registerHandler(_reason, h) {
        handler = h;
      },
    },
    async run(trigger, session) {
      if (!handler) throw new Error("handler not registered");
      return handler({
        trigger: {
          id: "employee_trigger:t1",
          database: "ws_a",
          employeeId: "user:claims_risk_reminder",
          reason: CLAIMS_RISK_REASON,
          payloadRef: null,
          chainDepth: 0,
          idempotencyKey: "k",
          ...trigger,
        },
        session,
        // VER04 handler ctx：测试直接透传 effect（不写账本）与不可用的 suspend。
        effects: { runEffect: (_key, fn) => fn() },
        suspend: async () => {
          throw new Error("suspend not supported in test");
        },
      });
    },
  };
}

describe("OIP-18 风险提醒 trigger adapter", () => {
  test("没有专用虚拟员工时以 root 仅创建身份和凭证，并返回后续投递所需目标", async () => {
    let hasEmployee = false;
    let secret: string | undefined;
    const root: RootEmployeeProvisioningSession = {
      async query(sql, params) {
        if (sql.includes("FROM user:claims_risk_reminder")) {
          return hasEmployee ? [{ id: "user:claims_risk_reminder", subject: "claims-risk-reminder" }] : [];
        }
        if (sql.includes("CREATE user:claims_risk_reminder")) {
          hasEmployee = true;
          return [];
        }
        if (sql.includes("FROM employee_credential")) {
          return secret ? [{ secret }] : [];
        }
        if (sql.includes("INSERT INTO employee_credential")) {
          secret = String(params?.secret);
          return [];
        }
        return [];
      },
    };

    expect(await ensureClaimsRiskEmployee(root, () => "generated-secret")).toEqual({
      employeeId: "user:claims_risk_reminder",
      subject: "claims-risk-reminder",
      secret: "generated-secret",
    });
  });

  test("资格检查只读已启用的债权工作簿与员工状态", async () => {
    const queries: string[] = [];
    let enabled = false;
    let status: string | undefined;
    const root: TriggerSession = {
      query: (async (sql) => {
        queries.push(sql);
        return [enabled ? [{ id: "workbook:claims" }] : [], status ? [{ status }] : []];
      }) as TriggerSession["query"],
    };
    expect(await claimsRiskEnabled(root)).toBe(false);
    enabled = true;
    expect(await claimsRiskEnabled(root)).toBe(true);
    status = "paused";
    expect(await claimsRiskEnabled(root)).toBe(false);
    status = "active";
    expect(await claimsRiskEnabled(root)).toBe(true);
    expect(queries).toHaveLength(4);
    expect(queries.every((sql) => sql.includes('template.key = "bankruptcy-claims"'))).toBe(true);
    expect(queries.some((sql) => sql.includes("employee_credential"))).toBe(false);
  });

  test("每日触发携带上海日期和稳定幂等键，复用 runtime 对重复触发的处理", async () => {
    const deliveries: TriggerDelivery[] = [];
    let persisted = false;
    const root: TriggerSession = {
      query: (async (sql) => {
        if (sql.includes("FROM employee_trigger")) return [persisted ? ["employee_trigger:t1"] : []];
        if (sql.includes("SELECT id, subject")) return [[{ id: "user:claims_risk_reminder", subject: "claims-risk-reminder" }]];
        return [[{ secret: "fixture-only" }]];
      }) as TriggerSession["query"],
    };
    const queue = {
      async enqueue(delivery: TriggerDelivery) {
        deliveries.push(delivery);
        persisted = true;
        return { outcome: "completed", triggerId: "employee_trigger:t1" } as const;
      },
    };
    const date = shanghaiDateKey(new Date("2026-09-30T16:00:00.000Z"));
    expect((await dispatchClaimsRiskReminder(queue, root, "ws_alpha", date)).outcome).toBe("completed");
    expect(await dispatchClaimsRiskReminder(queue, root, "ws_alpha", date)).toEqual({
      outcome: "coalesced", triggerId: "employee_trigger:t1",
    });
    expect(deliveries).toEqual([{
      database: "ws_alpha",
      employeeId: "user:claims_risk_reminder",
      reason: "daily-claims-risk",
      payloadRef: "2026-10-01",
      chainDepth: 0,
      idempotencyKey: "daily-claims-risk:user:claims_risk_reminder:2026-10-01",
    }]);
  });

  test("handler 用触发的 payloadRef 作为 checkDate，以员工会话跑既有检查逻辑", async () => {
    const { runtime, run } = captureHandler();
    const calls: string[] = [];
    const store: ClaimsRiskStore = {
      async loadEnabledWorkbooks() {
        calls.push("load-workbooks");
        return [];
      },
      async beginDailyRun() {
        throw new Error("must not begin: not-enabled returns early");
      },
      async loadSheetRecords() { return []; },
      async saveReminder() { return false; },
      async completeDailyRun() {},
      async failDailyRun() {},
    };
    registerClaimsRiskHandler(runtime, {
      now: () => new Date("2026-09-30T02:00:00.000Z"),
      storeFor: () => {
        calls.push("store-for");
        return store;
      },
    });

    const session: TriggerSession = { query: async () => [[]] };
    const result = await run({ payloadRef: "2026-09-30" }, session);
    expect(result).toEqual({ status: "not-enabled", remindersCreated: 0 });
    expect(calls).toEqual(["store-for", "load-workbooks"]);
  });
});
